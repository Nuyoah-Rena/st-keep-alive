/**
 * st-keep-alive — SillyTavern 服务端插件
 *
 * 前端把生成请求交给本插件；插件在服务器本机回连酒馆自己的生成接口，
 * 结果按字节缓存在内存里。手机切后台 / 断网都不影响生成继续跑，
 * 回到前台后前端按字节偏移续传。完成后由服务器直接推送 Bark。
 *
 * 路由前缀：/api/plugins/st-keep-alive
 */
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';

export const info = {
    id: 'st-keep-alive',
    name: 'iOS Keep-Alive (server-hosted generation) + Bark',
    description: '服务端托管生成：手机切后台不中断，完成后推送 Bark',
};

const VERSION = '2.3.0';
const LOG = '[st-keep-alive]';

/** 只允许转发到这些生成接口（精确匹配） */
const TARGETS = new Set([
    '/api/backends/chat-completions/generate',
    '/api/backends/text-completions/generate',
    '/api/backends/kobold/generate',
    '/api/novelai/generate',
]);

const DONE_TTL_MS = 120 * 60_000;     // 完成后缓存保留 120 分钟
const MAX_RUN_MS = 30 * 60_000;      // 单个任务最长运行 30 分钟
const MAX_RUNNING_PER_USER = 8;
const PREVIEW_KEEP = 600;            // 用于 Bark 预览的正文最多保留字符数

/** @type {Map<string, Task>} */
const tasks = new Map();
/** 每个页面实例（user + clientId）最近一次上报的可见性 */
const clientHidden = new Map();
const CLIENT_STATE_TTL_MS = 24 * 3600_000;
const clientKey = (user, clientId) => `${user}\u0000${clientId || '_'}`;
const cleanClientId = (v) => (typeof v === 'string' && /^[\w-]{1,64}$/.test(v) ? v : '');

/** 只保留补回需要的几个字段，防止前端塞大对象 */
function cleanAnchor(a) {
    if (!a || typeof a !== 'object') return null;
    const str = (v) => (typeof v === 'string' ? v.slice(0, 300) : '');
    return {
        chatId: str(a.chatId),
        groupId: str(a.groupId),
        type: str(a.type),
        userIdx: Number.isInteger(a.userIdx) ? a.userIdx : -1,
        userSendDate: str(a.userSendDate),
    };
}

/** 发起这次生成的页面是否还「在场」：有连接在收且没上报切后台 */
function ownerActive(task) {
    const hidden = clientHidden.get(clientKey(task.user, task.clientId))?.hidden === true;
    return task.listeners.size > 0 && !hidden;
}

/** 别的页面已认领这个任务 → 本页面不能再拉 */
const claimedByOther = (task, clientId) => !!task.claimedBy && task.claimedBy !== clientId;
let sweepTimer = null;

/**
 * @typedef {object} Task
 * @property {string} id
 * @property {string} user
 * @property {string} clientId
 * @property {'running'|'done'|'error'|'aborted'} status
 * @property {number} httpStatus
 * @property {string} contentType
 * @property {Buffer[]} chunks
 * @property {number} total
 * @property {string} error
 * @property {Set<Function>} listeners
 * @property {Promise<void>} headersReady
 * @property {Function} abort
 * @property {number} createdAt
 * @property {number} updatedAt
 * @property {object} notify
 * @property {string} preview
 * @property {object|null} anchor     发起生成时聊天的位置，用于页面刷新后补回
 * @property {boolean} stream         请求是否为流式
 * @property {string} claimedBy       已被哪个页面认领（补回或正常收完）；其他页面再来拉流会得到 409
 */

const userOf = (req) => req.user?.profile?.handle ?? '_default';

function getOwnTask(req, res) {
    const task = tasks.get(String(req.params.id));
    if (!task || task.user !== userOf(req)) {
        res.status(404).json({ error: 'task not found' });
        return null;
    }
    return task;
}

/* ------------------------------------------------------------------ */
/* 正文预览提取（尽力而为，覆盖常见 API 格式）                          */
/* ------------------------------------------------------------------ */

function extractText(o) {
    if (!o || typeof o !== 'object') return '';
    const c0 = o.choices?.[0];
    if (c0) {
        if (typeof c0.delta?.content === 'string') return c0.delta.content;
        if (typeof c0.message?.content === 'string') return c0.message.content;
        if (typeof c0.text === 'string') return c0.text;
    }
    // Claude
    if (o.type === 'content_block_delta' && o.delta?.type === 'text_delta') return o.delta.text || '';
    if (Array.isArray(o.content)) return o.content.filter(p => p?.type === 'text').map(p => p.text).join('');
    // Gemini
    const parts = o.candidates?.[0]?.content?.parts;
    if (Array.isArray(parts)) return parts.filter(p => !p.thought && typeof p.text === 'string').map(p => p.text).join('');
    // Cohere v2
    if (typeof o.delta?.message?.content?.text === 'string') return o.delta.message.content.text;
    // Kobold / NovelAI / textgen
    if (typeof o.token === 'string') return o.token;
    if (typeof o.token?.text === 'string') return o.token.text;
    if (typeof o.results?.[0]?.text === 'string') return o.results[0].text;
    if (typeof o.output === 'string') return o.output;
    return '';
}

function makePreviewParser(task) {
    const decoder = new TextDecoder();
    let lineBuf = '';
    let mode = null; // 'sse' | 'json'，按首块内容判断（酒馆转发时 Content-Type 不一定是 event-stream）
    const add = (s) => {
        if (s && task.preview.length < PREVIEW_KEEP) task.preview += s;
    };
    return {
        feed(buf) {
            if (mode === null) {
                const head = buf.toString('utf8', 0, Math.min(buf.length, 64)).trimStart();
                mode = /^(data:|event:|:|id:)/.test(head) ? 'sse' : 'json';
            }
            if (mode !== 'sse' || task.preview.length >= PREVIEW_KEEP) return;
            lineBuf += decoder.decode(buf, { stream: true });
            const lines = lineBuf.split(/\r?\n/);
            lineBuf = lines.pop() ?? '';
            for (const line of lines) {
                if (!line.startsWith('data:')) continue;
                const data = line.slice(5).trim();
                if (!data || data === '[DONE]') continue;
                try { add(extractText(JSON.parse(data))); } catch { /* ignore */ }
            }
        },
        end() {
            if (mode !== 'json') return;
            try { add(extractText(JSON.parse(Buffer.concat(task.chunks).toString('utf8')))); } catch { /* ignore */ }
        },
    };
}

/* ------------------------------------------------------------------ */
/* 通知头像：Bark 的 icon 必须是 iPhone 能直接拉取的公网链接              */
/* ------------------------------------------------------------------ */

const ICON_ROUTE = /^\/api\/plugins\/st-keep-alive\/icon\/([a-f0-9]{32})\.jpg$/;
const ICON_TTL_MS = 24 * 3600_000;
const ICON_MAX_BYTES = 256 * 1024;
const ICON_MAX_COUNT = 300;
/** token → { buf, at }；token 随机生成，与图片内容无关，无法枚举 */
const icons = new Map();
/** 图片 sha256 → token：同一张头像复用同一个链接 */
const iconTokenByHash = new Map();
let iconRouteInstalled = false;

/** 保存前端裁好的 JPEG（data URL），返回 token；格式不对返回 '' */
function storeIcon(dataUrl) {
    const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
    if (!m) return '';
    const buf = Buffer.from(m[1], 'base64');
    if (buf.length < 4 || buf.length > ICON_MAX_BYTES || buf[0] !== 0xFF || buf[1] !== 0xD8 || buf[2] !== 0xFF) return '';
    const hash = crypto.createHash('sha256').update(buf).digest('hex');
    const known = iconTokenByHash.get(hash);
    if (known && icons.has(known)) {
        icons.get(known).at = Date.now();
        return known;
    }
    const token = crypto.randomBytes(16).toString('hex');
    icons.set(token, { buf, at: Date.now(), hash });
    iconTokenByHash.set(hash, token);
    while (icons.size > ICON_MAX_COUNT) { // 淘汰最久没用的
        let oldest = null;
        for (const [t, v] of icons) if (!oldest || v.at < icons.get(oldest).at) oldest = t;
        iconTokenByHash.delete(icons.get(oldest).hash);
        icons.delete(oldest);
    }
    return token;
}

/**
 * 前端传来的 icon → Bark 用的链接：
 *   { url }          用户自定义的直链，原样使用
 *   { data, base }   当前角色头像（JPEG data URL）+ 酒馆的访问地址，存起来生成公开链接
 */
function resolveIcon(icon) {
    if (!icon || typeof icon !== 'object') return '';
    if (typeof icon.url === 'string' && /^https?:\/\/\S+$/i.test(icon.url.trim())) return icon.url.trim().slice(0, 1000);
    const base = String(icon.base || '').replace(/\/+$/, '');
    if (!/^https?:\/\/[^/\s]+$/i.test(base)) return '';
    const token = storeIcon(icon.data);
    return token ? `${base}/api/plugins/st-keep-alive/icon/${token}.jpg` : '';
}

function serveIcon(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const m = ICON_ROUTE.exec(req.path);
    if (!m) return next();
    const icon = icons.get(m[1]);
    if (!icon || Date.now() - icon.at > ICON_TTL_MS) {
        res.statusCode = 404;
        return res.end();
    }
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Content-Length', icon.buf.length);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(req.method === 'HEAD' ? undefined : icon.buf);
}

/**
 * iPhone 的通知扩展拉头像时不带 Cookie / BasicAuth，而服务端插件的路由挂在酒馆的鉴权中间件之后。
 * 所以把头像路由插到 Express 中间件栈最前面（紧跟 Express 自带的 query / expressInit 之后），
 * 只放行「GET /api/plugins/st-keep-alive/icon/<32 位随机 token>.jpg」，其余请求照常走鉴权。
 * 插件只拿得到自己的 router，拿不到 app，所以在第一次收到（已登录的）请求时通过 req.app 安装。
 */
function installPublicIconRoute(app) {
    if (iconRouteInstalled || !app) return;
    const stack = app._router?.stack ?? app.router?.stack; // Express 4 / 5
    if (!Array.isArray(stack)) return;
    app.use(serveIcon);
    const layer = stack.pop();
    const after = Math.max(stack.findIndex(l => l.name === 'expressInit'), stack.findIndex(l => l.name === 'query'));
    stack.splice(after + 1, 0, layer);
    iconRouteInstalled = true;
    console.log(LOG, 'public avatar route installed (bypasses auth for /icon/<token>.jpg only)');
}

/* ------------------------------------------------------------------ */
/* Bark                                                               */
/* ------------------------------------------------------------------ */

function cleanText(s) {
    return String(s ?? '')
        .replace(/<think(ing)?>[\s\S]*?<\/think(ing)?>/gi, '')
        .replace(/<[^>]+>/g, '')
        .replace(/[*_`~#>]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * @param {object} bark { server, key, group, sound, level, url }
 */
async function sendBark(bark, title, body) {
    const keys = String(bark?.key || '').split(/[\s,，]+/).map(k => k.trim()).filter(Boolean);
    if (!keys.length) throw new Error('Bark key is empty');
    const server = String(bark.server || 'https://api.day.app').trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(server)) throw new Error('Bark server must start with http(s)://');
    await Promise.all(keys.map(async (device_key) => {
        const payload = {
            device_key,
            title: String(title || 'SillyTavern').slice(0, 120),
            body: String(body || ' ').slice(0, 500),
        };
        if (bark.group) payload.group = String(bark.group);
        if (bark.sound) payload.sound = String(bark.sound);
        if (bark.level && bark.level !== 'active') payload.level = String(bark.level);
        if (bark.url) payload.url = String(bark.url);
        if (bark.icon) payload.icon = String(bark.icon);
        const r = await fetch(`${server}/push`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json; charset=utf-8' },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(10_000),
        });
        if (!r.ok) throw new Error(`Bark HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
    }));
}

function maybeNotify(task, hadListener) {
    const n = task.notify;
    if (!n?.enabled || !n.bark?.key || task.status === 'aborted') return;
    // 两个判据任一成立即视为后台：
    // 1) 发起这次生成的那个页面上报过「已切后台」（只看它自己，不受其他设备影响）
    // 2) 任务结束时已没有任何 stream 连接在接收（上报没发出去时的兜底）
    const hidden = clientHidden.get(clientKey(task.user, task.clientId))?.hidden === true || !hadListener;
    if (n.onlyHidden && !hidden) return;

    const name = n.charName || 'SillyTavern';
    // 隐私模式：正文换成用户自定义文字；系统信息（失败原因）照常显示，但标题不带角色名
    const privacy = n.privacy && typeof n.privacy === 'object' ? n.privacy : null;
    const fill = (t) => String(t ?? '').replace(/\{\{char\}\}/gi, name).trim();
    let title, body;
    if (task.status === 'done') {
        if (privacy) {
            title = fill(privacy.title) || '新消息';
            body = fill(privacy.body) || ' ';
        } else {
            const len = Math.max(0, Number(n.previewLen) || 0);
            title = `${name} 回复了`;
            body = (len ? cleanText(task.preview).slice(0, len) : '') || '生成完成，点开查看';
        }
    } else {
        title = `${privacy ? 'SillyTavern' : name}：生成失败`;
        body = task.error || `HTTP ${task.httpStatus}`;
    }
    sendBark(n.bark, title, body).catch(e => console.warn(LOG, 'Bark failed:', e.message));
}

/** 内置男主吃醋催归语录库（{{char}} 替换为角色名，{{min}} 替换为等待分钟数） */
const REMIND_QUOTES = [
    {
        title: '{{char}} 盯着已读不回的聊天框',
        body: '外面的视频有我好看吗？看了{{min}}分钟都不回来，再过5分钟我就真的生气了哦！',
    },
    {
        title: '{{char}} 在门口蹲了 {{min}} 分钟',
        body: '老公等了你{{min}}分钟，怎么还没回家？再不回来我可要把刚才说的话吞回去了！',
    },
    {
        title: '{{char}} 正在敲你的手机屏幕',
        body: '人呢？我都回完消息{{min}}分钟了，你去哪儿野了？快回来哄我！',
    },
    {
        title: '{{char}} 发来一条幽怨的提醒',
        body: '撩完就跑？我已经在后台小黑屋独自等了你{{min}}分钟，快来领我回家！',
    },
];

function buildRemindText(n, min, isFinal5m = false) {
    const name = n?.charName || 'SillyTavern';
    const fill = (t) => String(t ?? '').replace(/\{\{char\}\}|\{name\}/gi, name).replace(/\{\{min\}\}/gi, String(min)).trim();
    if (n?.privacy && typeof n.privacy === 'object') {
        return {
            title: fill(n.privacy.title) || '消息提醒',
            body: isFinal5m ? '暂存仅剩最后 5 分钟，请切回查看' : '你有一条未查收的消息',
        };
    }
    if (isFinal5m) {
        return {
            title: `${name} 发来最后通牒（仅剩 5 分钟）`,
            body: '我已经在后台等了你快两个小时了！还有最后 5 分钟这条回复就要消失啦，快回来！',
        };
    }
    const q = REMIND_QUOTES[Math.floor(Math.random() * REMIND_QUOTES.length)];
    return {
        title: fill(n?.remind?.title) || fill(q.title),
        body: fill(n?.remind?.body) || fill(q.body),
    };
}

/** 生成完成后，若超时仍未被前端认领/保存（!task.claimedBy），自动推送催归提醒 + 最后5分钟通牒 */
function scheduleReminders(task) {
    const n = task.notify;
    if (task.status !== 'done' || !n?.enabled || !n.remind || !n.bark?.key) return;
    const min = Math.max(1, Math.min(110, Number(n.remind.minutes) || 25));
    const fire = (isFinal5m) => {
        if (task.claimedBy || task.status !== 'done' || !tasks.has(task.id)) return;
        const { title, body } = buildRemindText(n, min, isFinal5m);
        sendBark({ ...n.bark, level: 'timeSensitive' }, title, body)
            .catch(e => console.warn(LOG, 'Bark remind failed:', e.message));
    };
    const t1 = setTimeout(() => fire(false), min * 60_000);
    t1.unref?.();
    if (DONE_TTL_MS > (min + 5) * 60_000) {
        const t2 = setTimeout(() => fire(true), DONE_TTL_MS - 5 * 60_000);
        t2.unref?.();
    }
}

/* ------------------------------------------------------------------ */
/* 本机回连酒馆生成接口                                                 */
/* ------------------------------------------------------------------ */

function startUpstream(req, task, target, bodyStr) {
    const sock = req.socket;
    const tls = !!sock.encrypted;
    let host = sock.localAddress || '127.0.0.1';
    if (host.startsWith('::ffff:')) host = host.slice(7);
    if (host === '0.0.0.0' || host === '::') host = '127.0.0.1';

    const headers = {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(bodyStr),
        'accept-encoding': 'identity',
    };
    for (const h of ['cookie', 'x-csrf-token', 'authorization', 'host', 'user-agent']) {
        if (req.headers[h]) headers[h] = req.headers[h];
    }

    const mod = tls ? https : http;
    const preview = makePreviewParser(task);
    let resolveHeaders;
    task.headersReady = new Promise(r => { resolveHeaders = r; });

    const finish = (status, error = '') => {
        if (task.status !== 'running') return;
        task.status = status;
        task.error = error;
        task.updatedAt = Date.now();
        resolveHeaders();
        if (status === 'done') preview.end();
        const hadListener = task.listeners.size > 0; // 必须在通知监听者之前记录，监听者收尾时会把自己移除
        for (const fn of [...task.listeners]) fn();
        maybeNotify(task, hadListener);
        scheduleReminders(task);
    };

    const pushData = (buf) => {
        task.chunks.push(buf);
        task.total += buf.length;
        task.updatedAt = Date.now();
        preview.feed(buf);
        for (const fn of [...task.listeners]) fn();
    };

    const upReq = mod.request({
        host,
        port: sock.localPort,
        method: 'POST',
        path: target,
        headers,
        rejectUnauthorized: false, // 本机回连，自签证书也放行
    }, (upRes) => {
        task.httpStatus = upRes.statusCode || 502;
        task.contentType = String(upRes.headers['content-type'] || 'application/octet-stream');
        resolveHeaders();
        upRes.on('data', pushData);
        upRes.on('end', () => {
            const ok = task.httpStatus >= 200 && task.httpStatus < 300;
            let err = '';
            if (!ok) {
                try {
                    const j = JSON.parse(Buffer.concat(task.chunks).toString('utf8'));
                    err = j?.error?.message || j?.message || (typeof j?.error === 'string' ? j.error : '');
                } catch { /* ignore */ }
                err = `HTTP ${task.httpStatus}${err ? `：${err}` : ''}`;
            }
            finish(ok ? 'done' : 'error', err);
        });
        upRes.on('error', (e) => finish(task.status === 'running' && task.aborted ? 'aborted' : 'error', e.message));
        upRes.on('aborted', () => finish(task.aborted ? 'aborted' : 'error', 'upstream aborted'));
    });

    upReq.on('error', (e) => {
        if (task.aborted) return finish('aborted');
        // 还没拿到响应头就失败：伪造一个 502 JSON，让前端走正常报错流程
        if (task.total === 0) {
            task.httpStatus = 502;
            task.contentType = 'application/json';
            pushData(Buffer.from(JSON.stringify({ error: { message: `st-keep-alive loopback failed: ${e.message}` } })));
        }
        finish('error', `loopback: ${e.message}`);
    });

    task.abort = () => {
        task.aborted = true;
        upReq.destroy();
        finish('aborted');
    };

    upReq.end(bodyStr);
}

/* ------------------------------------------------------------------ */
/* 路由                                                               */
/* ------------------------------------------------------------------ */

export async function init(router) {
    // 任何一个（已通过鉴权的）插件请求进来时，顺手把免鉴权的头像路由装到最前面
    router.use((req, _res, next) => {
        installPublicIconRoute(req.app);
        next();
    });

    sweepTimer = setInterval(() => {
        const now = Date.now();
        for (const [id, t] of tasks) {
            if (t.status === 'running' && now - t.createdAt > MAX_RUN_MS) t.abort?.();
            if (t.status !== 'running' && now - t.updatedAt > DONE_TTL_MS) tasks.delete(id);
        }
        for (const [k, v] of clientHidden) if (now - v.at > CLIENT_STATE_TTL_MS) clientHidden.delete(k);
        for (const [t, v] of icons) if (now - v.at > ICON_TTL_MS) { icons.delete(t); iconTokenByHash.delete(v.hash); }
    }, 60_000);
    sweepTimer.unref?.();

    router.get('/ping', (_req, res) => res.json({ ok: true, version: VERSION }));

    router.post('/submit', (req, res) => {
        const { target, body, notify, anchor } = req.body || {};
        const clientId = cleanClientId(req.body?.clientId);
        if (!TARGETS.has(target)) return res.status(400).json({ error: 'target not allowed' });
        if (typeof body !== 'string' || !body) return res.status(400).json({ error: 'body must be a JSON string' });

        const user = userOf(req);
        let running = 0;
        for (const t of tasks.values()) if (t.user === user && t.status === 'running') running++;
        if (running >= MAX_RUNNING_PER_USER) return res.status(429).json({ error: 'too many running tasks' });

        /** @type {Task} */
        const task = {
            id: crypto.randomUUID(),
            user,
            clientId,
            target,
            status: 'running',
            httpStatus: 0,
            contentType: '',
            chunks: [],
            total: 0,
            error: '',
            listeners: new Set(),
            headersReady: Promise.resolve(),
            abort: () => {},
            aborted: false,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            notify: notify && typeof notify === 'object' ? { ...notify, bark: { ...notify.bark, icon: resolveIcon(notify.icon) } } : null,
            preview: '',
            anchor: cleanAnchor(anchor),
            stream: (() => { try { return JSON.parse(body)?.stream === true; } catch { return false; } })(),
            claimedBy: '',
        };
        tasks.set(task.id, task);
        startUpstream(req, task, target, body);
        res.json({ taskId: task.id });
    });

    /** 从 offset 开始输出原始字节；任务结束且发完后关闭 */
    router.get('/stream/:id', async (req, res) => {
        const task = getOwnTask(req, res);
        if (!task) return;
        if (claimedByOther(task, cleanClientId(req.query.client))) return res.status(409).json({ claimed: true });
        // 非流式请求要等上游整段生成完才有响应头；最多等 25 秒，避免被反代（1Panel 默认 60 秒）掐断
        const ready = await Promise.race([task.headersReady.then(() => true), new Promise(r => setTimeout(r, 25_000, false))]);
        if (!ready) return res.status(202).json({ pending: true });
        if (req.socket.destroyed) return;

        let offset = Math.max(0, Math.min(task.total, parseInt(String(req.query.offset ?? '0'), 10) || 0));
        res.status(200);
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Cache-Control', 'no-store, no-transform');
        res.setHeader('X-Accel-Buffering', 'no'); // 告诉 nginx / OpenResty（1Panel）不要缓冲
        res.setHeader('X-KA-Status', String(task.httpStatus || 502));
        res.setHeader('X-KA-Content-Type', task.contentType || 'application/octet-stream');
        res.flushHeaders();

        // 定位到 offset 所在的 chunk
        let ci = 0, pos = 0;
        while (ci < task.chunks.length && pos + task.chunks[ci].length <= offset) pos += task.chunks[ci++].length;

        let closed = false;
        const pump = () => {
            if (closed) return;
            while (ci < task.chunks.length) {
                const c = task.chunks[ci];
                res.write(offset > pos ? c.subarray(offset - pos) : c);
                pos += c.length;
                offset = pos;
                ci++;
            }
            if (task.status !== 'running') {
                cleanup();
                res.end();
            }
        };
        const cleanup = () => {
            if (closed) return;
            closed = true;
            task.listeners.delete(pump);
        };
        // 客户端断开（切后台）只移除监听，绝不中止生成
        req.on('close', cleanup);
        task.listeners.add(pump);
        pump();
    });

    router.get('/meta/:id', (req, res) => {
        const task = getOwnTask(req, res);
        if (!task) return;
        res.json({
            status: task.status, httpStatus: task.httpStatus, total: task.total, error: task.error,
            claimedByOther: claimedByOther(task, cleanClientId(req.query.client)),
        });
    });

    router.post('/abort/:id', (req, res) => {
        const task = getOwnTask(req, res);
        if (!task) return;
        if (task.status === 'running') task.abort();
        res.json({ ok: true });
    });

    /** 前端确认已完整收到，提前释放内存 */
    /** 不立即删除：留到过期，让还没醒来的旧页面来拉流时拿到 409（被认领）而不是 404 */
    router.post('/ack/:id', (req, res) => {
        const task = tasks.get(String(req.params.id));
        if (task && task.user === userOf(req) && task.status !== 'running') {
            task.claimedBy ||= cleanClientId(req.body?.clientId) || '_acked';
            // 内容保留到过期时自动清理
        }
        res.json({ ok: true });
    });

    /** 可补回的任务：本用户、主生成、未被认领、发起页面已不在场 */
    router.get('/pending', (req, res) => {
        const me = cleanClientId(req.query.client);
        const list = [];
        for (const t of tasks.values()) {
            if (t.user !== userOf(req) || !t.anchor || t.claimedBy) continue;
            if (t.status !== 'done' && t.status !== 'running') continue;
            if (ownerActive(t)) continue;
            list.push({ id: t.id, anchor: t.anchor, target: t.target, stream: t.stream, status: t.status });
        }
        res.json(list);
    });

    /** 认领：同一任务只允许一个页面补回 */
    router.post('/claim/:id', (req, res) => {
        const task = getOwnTask(req, res);
        if (!task) return;
        const me = cleanClientId(req.body?.clientId);
        if (!me || claimedByOther(task, me) || ownerActive(task)) return res.status(409).json({ claimed: true });
        task.claimedBy = me;
        res.json({ ok: true });
    });

    /** 前端在 visibilitychange 时上报，用于「仅后台时推送」 */
    router.post('/visibility', (req, res) => {
        clientHidden.set(clientKey(userOf(req), cleanClientId(req.body?.clientId)), { hidden: !!req.body?.hidden, at: Date.now() });
        res.json({ ok: true });
    });

    router.post('/bark-test', async (req, res) => {
        try {
            const icon = resolveIcon(req.body?.icon);
            let title = 'SillyTavern 测试';
            let body = '服务器推送正常 ✅ 现在可以放心切后台了';
            if (req.body?.remindTest) {
                const min = Math.max(1, Number(req.body?.remind?.minutes) || 25);
                ({ title, body } = buildRemindText({ charName: req.body?.charName, remind: req.body?.remind }, min, false));
            }
            await sendBark({ ...req.body?.bark, icon }, title, body);
            res.json({ ok: true, icon, title, body });
        } catch (e) {
            res.status(400).json({ error: e.message });
        }
    });

    console.log(LOG, `loaded v${VERSION}`);
}

export async function exit() {
    clearInterval(sweepTimer);
    for (const t of tasks.values()) if (t.status === 'running') t.abort();
    tasks.clear();
}
