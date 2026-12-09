/**
 * st-keep-alive — SillyTavern 前端扩展
 *
 * 需要同仓库的服务端插件 server/index.mjs：
 *   拦截酒馆发往生成接口的请求 → 交给服务端插件托管 → 手机切后台 / 断网时生成照常在服务器上跑完
 *   → 回到前台后按字节偏移续传，酒馆原生逻辑（正则、世界书、自动保存）照常工作
 *   → 完成后由服务器推送 Bark。全程不碰音频，不影响看视频听歌。
 *   → 页面被刷新 / 新开标签页（比如点 Bark 通知）后，自动把服务器上的回复补回聊天
 */

const MODULE = 'ios_keep_alive_bark';
const LOG = '[KeepAlive]';
const PLUGIN = '/api/plugins/st-keep-alive';
const TARGETS = new Set([
    '/api/backends/chat-completions/generate',
    '/api/backends/text-completions/generate',
    '/api/backends/kobold/generate',
    '/api/novelai/generate',
]);

const DEFAULTS = Object.freeze({
    enabled: true,
    hostOnServer: true,        // 服务端托管
    ignoreQuiet: true,         // 静默生成（摘要等）不推送
    wakeLock: true,            // 前台时阻止自动锁屏
    barkEnabled: false,
    barkServer: 'https://api.day.app',
    barkKey1: '',
    barkKey2: '',
    barkOnlyHidden: true,
    barkPreviewLen: 80,
    barkPrivacy: false,              // 隐私模式：通知不显示正文
    barkCustomTitle: '新消息',
    barkCustomBody: '你有一条新消息',
    barkIcon: true,                  // 通知左侧显示角色头像
    barkIconUrl: '',                 // 自定义头像直链（留空用当前角色头像）
    barkGroup: 'SillyTavern',
    barkSound: '',
    barkLevel: 'active',
    barkOpenUrl: false,
    barkRemindEnabled: true,         // 超时未查收发送男主催归提醒 + 最后5分钟通牒
    barkRemindMinutes: 25,           // 多少分钟没回来就发催归（默认 25 分钟）
    barkRemindTitle: '',             // 自定义催归标题（留空则随机内置几套话术）
    barkRemindBody: '',              // 自定义催归内容（留空则随机内置几套话术）
});

/** 旧版本留下的设置项（已移除的音频后备方案），读到就删掉 */
const LEGACY_KEYS = ['audioMode', 'maxMinutes', 'barkOnStop', 'onlyOnIOS'];

const ctx = () => SillyTavern.getContext();
const originalFetch = window.fetch.bind(window);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const abortError = () => new DOMException('The user aborted a request.', 'AbortError');

/** 每个页面实例一个 ID：手机和电脑同时开酒馆时，前后台状态互不覆盖。
 *  crypto.randomUUID 只在 HTTPS 下可用，HTTP 访问时退回随机字符串 */
const clientId = (globalThis.crypto?.randomUUID?.() ??
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`);

const LOCAL_BARK_DEVS = 'st_ka_local_bark_devs';
function getLocalDevs() {
    try {
        const d = JSON.parse(localStorage.getItem(LOCAL_BARK_DEVS) || 'null');
        if (d && typeof d === 'object') return { dev1: !!d.dev1, dev2: !!d.dev2 };
    } catch { /* ignore */ }
    return { dev1: false, dev2: false };
}
function setLocalDev(k, v) {
    const d = getLocalDevs();
    d[k] = !!v;
    try { localStorage.setItem(LOCAL_BARK_DEVS, JSON.stringify(d)); } catch { /* ignore */ }
}
function activeBarkKey() {
    const s = settings();
    const d = getLocalDevs();
    const keys = [];
    if (d.dev1 && String(s.barkKey1 || '').trim()) keys.push(String(s.barkKey1).trim());
    if (d.dev2 && String(s.barkKey2 || '').trim()) keys.push(String(s.barkKey2).trim());
    return keys.join(',');
}

let settingsRef = null;
function settings() {
    const store = ctx().extensionSettings;
    if (settingsRef && store[MODULE] === settingsRef) return settingsRef;
    const obj = store[MODULE] && typeof store[MODULE] === 'object' ? store[MODULE] : {};
    if (!('barkKey1' in obj) && obj.barkKey) obj.barkKey1 = obj.barkKey;
    for (const [k, v] of Object.entries(DEFAULTS)) if (!(k in obj)) obj[k] = v;
    for (const k of LEGACY_KEYS) delete obj[k];
    store[MODULE] = settingsRef = obj;
    return obj;
}

/* ------------------------------------------------------------------ */
/* 通知头像                                                            */
/* ------------------------------------------------------------------ */

/** 裁好的头像缓存：头像地址 → JPEG data URL */
const avatarCache = new Map();

/** 当前角色的头像地址；群聊取正在发言的角色，没有再取群头像 */
function currentAvatarSrc() {
    const c = ctx();
    const ch = c.characters?.[c.characterId];
    if (ch?.avatar && ch.avatar !== 'none') {
        return c.getThumbnailUrl ? c.getThumbnailUrl('avatar', ch.avatar) : `/thumbnail?type=avatar&file=${encodeURIComponent(ch.avatar)}`;
    }
    if (c.groupId) {
        const g = c.groups?.find(x => x.id === c.groupId);
        if (g?.avatar_url) return g.avatar_url;
    }
    return '';
}

/** 把头像裁成 120×120 的 JPEG（取水平居中、偏上的正方形，人像的脸一般在上部） */
async function cropAvatar(src) {
    if (avatarCache.has(src)) return avatarCache.get(src);
    const img = new Image();
    img.src = src;
    await img.decode();
    const w = img.naturalWidth, h = img.naturalHeight, side = Math.min(w, h);
    if (!side) return '';
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 120;
    const g = canvas.getContext('2d');
    g.fillStyle = '#fff'; // 透明 PNG 转 JPEG 时避免变成黑底
    g.fillRect(0, 0, 120, 120);
    g.drawImage(img, (w - side) / 2, Math.max(0, (h - side) * 0.2), side, side, 0, 0, 120, 120);
    const url = canvas.toDataURL('image/jpeg', 0.82);
    avatarCache.set(src, url);
    return url;
}

/**
 * 通知用的头像：自定义直链优先；否则用当前角色头像（交给服务端生成 iPhone 能直接拉取的链接）。
 * 隐私模式下不自动带角色头像（头像本身也会暴露是谁），只用自定义直链。
 */
async function notifyIcon() {
    const s = settings();
    if (!s.barkIcon) return null;
    const custom = String(s.barkIconUrl || '').trim();
    if (custom) return /^https?:\/\/\S+$/i.test(custom) ? { url: custom } : null;
    const src = currentAvatarSrc();
    if (!src) return null;
    try {
        const data = await Promise.race([cropAvatar(src), sleep(1500).then(() => '')]);
        return data ? { data, base: location.origin } : null;
    } catch (e) {
        console.debug(LOG, 'avatar crop failed', e);
        return null;
    }
}

function barkConfig() {
    const s = settings();
    return {
        server: s.barkServer,
        key: activeBarkKey(),
        group: s.barkGroup,
        sound: s.barkSound,
        level: s.barkLevel,
        url: s.barkOpenUrl ? location.href.split('#')[0] : '',
    };
}

const state = {
    serverOk: false,
    serverVersion: '',
    generating: false,
    genType: '',
    hostedThisGen: false,
    startedAt: 0,
    replay: null,       // 补回时要重放的任务 { id, target, stream }
};

/** 正在续传的托管流，回到前台时要逐个踢一下 */
const liveStreams = new Set();

/** 已收完但聊天还没保存的任务：taskId → chatId */
const unacked = new Map();
function ackSaved() {
    const c = ctx();
    const last = c.chat?.[c.chat.length - 1];
    if (!last || last.is_user) return; // 回复还没进聊天
    const chatId = String(c.getCurrentChatId?.() ?? '');
    for (const [taskId, id] of unacked) {
        if (id !== chatId) continue;
        unacked.delete(taskId);
        originalFetch(`${PLUGIN}/ack/${taskId}`, {
            method: 'POST',
            headers: c.getRequestHeaders(),
            body: JSON.stringify({ clientId }),
        }).catch(() => {});
    }
}

/* ================================================================== */
/* 服务端托管 + 断线续传                                                */
/* ================================================================== */

function waitVisible() {
    if (!document.hidden) return Promise.resolve();
    return new Promise(resolve => {
        const on = () => {
            if (!document.hidden) {
                document.removeEventListener('visibilitychange', on);
                resolve();
            }
        };
        document.addEventListener('visibilitychange', on);
    });
}

/** 发起生成时记下聊天位置（最后一条用户消息），页面刷新后据此判断回复是否缺失 */
function makeAnchor() {
    const c = ctx();
    const chat = c.chat || [];
    let i = chat.length - 1;
    while (i >= 0 && !chat[i]?.is_user) i--;
    return {
        chatId: String(c.getCurrentChatId?.() ?? ''),
        groupId: c.groupId ? String(c.groupId) : '',
        type: state.genType || 'normal',
        userIdx: i,
        userSendDate: i >= 0 ? String(chat[i].send_date ?? '') : '',
    };
}

async function hostedFetch(target, init) {
    const signal = init.signal;
    if (signal?.aborted) throw abortError();
    const s = settings();
    const isMain = state.generating && !state.hostedThisGen && state.genType !== 'quiet';

    const notify = {
        // 每次生成只为第一个请求推送，避免生成途中夹带的其他请求重复通知
        enabled: s.barkEnabled && !!activeBarkKey() && state.generating && !state.hostedThisGen &&
            !(state.genType === 'quiet' && s.ignoreQuiet),
        onlyHidden: s.barkOnlyHidden,
        previewLen: s.barkPreviewLen,
        charName: ctx().groupId ? (ctx().groups?.find(g => g.id === ctx().groupId)?.name || '群聊') : (ctx().name2 || ''),
        privacy: s.barkPrivacy ? { title: s.barkCustomTitle, body: s.barkCustomBody } : null,
        remind: s.barkRemindEnabled ? { minutes: s.barkRemindMinutes, title: s.barkRemindTitle, body: s.barkRemindBody } : null,
        bark: barkConfig(),
    };
    if (notify.enabled) notify.icon = await notifyIcon();
    // 服务端插件还是旧版（不认识 privacy）时：不发角色名、不发预览，避免正文泄露
    if (notify.privacy && !serverSupportsPrivacy()) {
        notify.previewLen = 0;
        notify.charName = '';
    }

    let submit;
    try {
        submit = await originalFetch(`${PLUGIN}/submit`, {
            method: 'POST',
            headers: ctx().getRequestHeaders(),
            body: JSON.stringify({ target, body: init.body, notify, clientId, anchor: isMain ? makeAnchor() : null }),
            signal,
        });
    } catch (e) {
        if (signal?.aborted) throw abortError();
        console.warn(LOG, 'submit failed, falling back to direct request', e);
        return null;
    }
    if (!submit.ok) {
        if (submit.status === 404) { state.serverOk = false; updateServerHint(); }
        console.warn(LOG, `submit HTTP ${submit.status}, falling back to direct request`);
        return null;
    }

    const { taskId } = await submit.json();
    if (state.generating) state.hostedThisGen = true;
    console.debug(LOG, 'hosted task', taskId);
    return streamTask(taskId, signal);
}

/** 这条回复已被另一个页面补回：本页面的状态已过时，不能再让酒馆保存，直接刷新 */
let reloading = false;
/** 页面正在卸载（刷新 / 关闭 / 被 Safari 重新加载） */
let unloading = false;

/**
 * 页面卸载时酒馆会停止流式接收并保存半截回复。若生成还托管在服务器上没收完，
 * 这次保存只会留下半截内容（还可能覆盖别的页面补回的完整回复），所以拦下来；
 * 完整回复留在服务器上，下次打开聊天时补回。被别的页面补回后（reloading）同理。
 */
function shouldBlockChatSave(url) {
    if (!/^\/api\/chats\/(group\/)?save$/.test(url.pathname)) return false;
    if (reloading) return true;
    return unloading && [...liveStreams].some(l => !l.finished);
}
function onTakenOver() {
    if (!reloading) {
        reloading = true;
        toastr.info('这条回复已在另一个页面补回，正在刷新…');
        setTimeout(() => location.reload(), 800);
    }
    return new Promise(() => {}); // 让酒馆一直等着，刷新前不会走到保存
}

/** 拉取服务端任务的输出（断线自动续传），包装成酒馆能直接用的 Response */
async function streamTask(taskId, signal) {
    const q = (offset) => `?client=${encodeURIComponent(clientId)}${offset === undefined ? '' : `&offset=${offset}`}`;
    const meta = async () => (await originalFetch(`${PLUGIN}/meta/${taskId}${q()}`, { headers: ctx().getRequestHeaders() })).json();

    const live = { offset: 0, conn: null, userAborted: false, finished: false, kick: () => live.conn?.abort() };
    liveStreams.add(live);

    const onAbort = () => {
        if (unloading) return; // 页面卸载时酒馆取消请求，不是用户点「停止」
        live.userAborted = true;
        live.conn?.abort();
        // 页面刷新 / 关闭时酒馆也会取消请求，那不是用户点了「停止」，服务器上的生成不能跟着中止。
        // 延迟一下再通知服务器：页面正在卸载的话，这个定时器根本不会执行。
        setTimeout(() => {
            originalFetch(`${PLUGIN}/abort/${taskId}`, { method: 'POST', headers: ctx().getRequestHeaders() }).catch(() => {});
        }, 250);
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const done = () => {
        liveStreams.delete(live);
        signal?.removeEventListener('abort', onAbort);
    };

    /** 打开 /stream，失败就退避重试；切到后台时先等回到前台 */
    const connect = async () => {
        for (let attempt = 0; ; attempt++) {
            if (live.userAborted) throw abortError();
            await waitVisible();
            live.conn = new AbortController();
            try {
                const r = await originalFetch(`${PLUGIN}/stream/${taskId}${q(live.offset)}`, {
                    headers: ctx().getRequestHeaders(),
                    cache: 'no-store',
                    signal: live.conn.signal,
                });
                if (r.status === 409) throw Object.assign(new Error('taken over'), { takenOver: true });
                if (r.status === 404) throw Object.assign(new Error('后台任务已过期或不存在'), { fatal: true });
                if (r.status === 202) { // 上游还没出响应头：稍等再问，不计入失败次数
                    attempt = -1;
                    await sleep(300);
                    continue;
                }
                if (!r.ok) throw new Error(`stream HTTP ${r.status}`);
                return r;
            } catch (e) {
                if (live.userAborted) throw abortError();
                if (e.fatal || e.takenOver || attempt >= 30) throw e;
                await sleep(Math.min(500 * 2 ** attempt, 5000));
            }
        }
    };

    let first;
    try {
        first = await connect();
    } catch (e) {
        done();
        if (e.takenOver) return onTakenOver();
        throw e;
    }
    const status = Number(first.headers.get('X-KA-Status')) || 502;
    const contentType = first.headers.get('X-KA-Content-Type') || 'application/octet-stream';

    let reader = first.body.getReader();
    let idleTimer = null;
    const armIdle = () => {
        clearTimeout(idleTimer);
        if (document.hidden) return;
        const armedConn = live.conn;
        // 40 秒没有新数据：问一下服务器，若服务器那边已经有更多数据，说明连接已经半死，重连
        idleTimer = setTimeout(async () => {
            if (live.conn !== armedConn) return; // 已经换了新连接，旧定时器作废
            try {
                const m = await meta();
                if (live.conn !== armedConn) return;
                if (m.total > live.offset || m.status !== 'running' || m.claimedByOther) live.kick();
                else armIdle();
            } catch { if (live.conn === armedConn) armIdle(); }
        }, 40_000);
    };

    const body = new ReadableStream({
        async pull(controller) {
            for (;;) {
                try {
                    armIdle();
                    const { done: eof, value } = await reader.read();
                    if (eof) clearTimeout(idleTimer);
                    if (!eof) {
                        live.offset += value.byteLength;
                        controller.enqueue(value);
                        return;
                    }
                    // 这一段连接结束了：是真的完成，还是被代理 / 系统掐断？
                    const m = await meta();
                    if (m.claimedByOther) throw Object.assign(new Error('taken over'), { takenOver: true });
                    if (m.status !== 'running' && live.offset >= m.total) {
                        if (m.status === 'aborted') throw abortError();
                        live.finished = true;
                        clearTimeout(idleTimer);
                        done();
                        controller.close();
                        
                        unacked.set(taskId, String(ctx().getCurrentChatId?.() ?? ''));
                        return;
                    }
                } catch (e) {
                    if (e?.takenOver) {
                        clearTimeout(idleTimer);
                        done();
                        return onTakenOver();
                    }
                    if (live.userAborted || e?.name === 'AbortError' && !live.conn?.signal.aborted) {
                        clearTimeout(idleTimer);
                        done();
                        controller.error(abortError());
                        return;
                    }
                    if (e?.fatal) {
                        clearTimeout(idleTimer);
                        done();
                        controller.error(e);
                        return;
                    }
                    console.debug(LOG, 'stream interrupted, resuming at', live.offset, e?.message);
                }
                clearTimeout(idleTimer);
                // 重连续传
                try {
                    reader = (await connect()).body.getReader();
                } catch (e) {
                    clearTimeout(idleTimer);
                    done();
                    if (e?.takenOver) return onTakenOver();
                    controller.error(e);
                    return;
                }
            }
        },
        cancel() {
            clearTimeout(idleTimer);
            live.conn?.abort();
            done();
        },
    });

    return new Response(body, { status, headers: { 'Content-Type': contentType } });
}

function installFetchProxy() {
    window.fetch = async function (input, init) {
        if (reloading || unloading) {
            const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url;
            if (raw && shouldBlockChatSave(new URL(raw, location.href))) {
                console.log(LOG, 'blocked chat save of a partial reply; it stays on the server for recovery');
                return new Response(JSON.stringify({ result: 'ok' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
            }
        }
        const s = settings();
        const saveUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url;
        if (unacked.size && saveUrl && /^\/api\/chats\/(group\/)?save$/.test(new URL(saveUrl, location.href).pathname)) {
            const res = await originalFetch(input, init);
            if (res.ok) ackSaved();
            return res;
        }
        if (!(s.enabled && s.hostOnServer && state.serverOk) || !init || typeof init.body !== 'string') {
            return originalFetch(input, init);
        }
        const method = String(init.method || 'GET').toUpperCase();
        const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url;
        if (method !== 'POST' || !rawUrl) return originalFetch(input, init);
        const url = new URL(rawUrl, location.href);
        if (url.origin !== location.origin || !TARGETS.has(url.pathname)) return originalFetch(input, init);

        // 补回：这次生成是为了重放服务器上已有的结果，不发起新的生成
        const replay = state.replay;
        if (replay && state.generating && url.pathname === replay.target) {
            state.replay = null;
            let wantStream = null;
            try { wantStream = JSON.parse(init.body)?.stream === true; } catch { /* ignore */ }
            if (wantStream === replay.stream) {
                state.hostedThisGen = true;
                return streamTask(replay.id, init.signal);
            }
            console.warn(LOG, 'replay skipped: stream setting changed');
        }

        const hosted = await hostedFetch(url.pathname, init);
        return hosted ?? originalFetch(input, init);
    };
}

/* ================================================================== */
/* 输入框左侧菜单底部的「刷新网页」：主屏幕 PWA 没有刷新键                 */
/* ================================================================== */

const RELOAD_ICON = '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2.2" ' +
    'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>';

function installReloadMenuItem() {
    const menu = document.querySelector('#options_content, #options .options-content');
    if (!menu || document.getElementById('option_ka_reload')) return;
    menu.appendChild(document.createElement('hr'));
    const a = document.createElement('a');
    a.id = 'option_ka_reload';
    a.innerHTML = `<i class="fa-lg ka-svg-icon">${RELOAD_ICON}</i><span>刷新网页</span>`;
    a.addEventListener('click', () => location.reload());
    menu.appendChild(a);
}

/* ================================================================== */
/* 页面刷新 / 新开标签页后，补回服务器上已完成（或仍在生成）的回复         */
/* ================================================================== */

let recovering = false;

async function waitOnline(timeoutMs) {
    const t0 = Date.now();
    while (ctx().onlineStatus === 'no_connection') {
        if (Date.now() - t0 > timeoutMs) return false;
        await sleep(500);
    }
    return true;
}

async function tryRecover() {
    const s = settings();
    if (document.hidden || recovering || reloading || state.generating || !state.serverOk || !s.enabled || !s.hostOnServer) return;
    recovering = true;
    try {
        const c = ctx();
        const chatId = String(c.getCurrentChatId?.() ?? '');
        const chat = c.chat || [];
        const last = chat[chat.length - 1];
        // 只处理「最后一条是用户消息、AI 回复缺失」的单人聊天
        if (!chatId || c.groupId || !last?.is_user) return;

        const r = await originalFetch(`${PLUGIN}/pending?client=${encodeURIComponent(clientId)}`, { headers: c.getRequestHeaders(), cache: 'no-store' });
        if (!r.ok) return;
        const task = (await r.json()).reverse().find(t => t.anchor && t.anchor.chatId === chatId && !t.anchor.groupId &&
            ['normal', 'regenerate'].includes(t.anchor.type) &&
            t.anchor.userIdx === chat.length - 1 && t.anchor.userSendDate === String(last.send_date ?? ''));
        if (!task) return;

        if (!(await waitOnline(20_000))) {
            toastr.warning('检测到后台已完成的回复：连接 API 后会自动补回');
            const ev = c.eventTypes || c.event_types;
            const once = () => { c.eventSource.removeListener?.(ev.ONLINE_STATUS_CHANGED, once); setTimeout(tryRecover, 500); };
            c.eventSource.on(ev.ONLINE_STATUS_CHANGED, once);
            return;
        }
        // 等待期间用户可能已经切了聊天或开始新的生成
        if (state.generating || String(ctx().getCurrentChatId?.() ?? '') !== chatId || ctx().chat?.length !== chat.length) return;

        const claim = await originalFetch(`${PLUGIN}/claim/${task.id}`, {
            method: 'POST',
            headers: c.getRequestHeaders(),
            body: JSON.stringify({ clientId }),
        });
        if (!claim.ok) return;

        console.log(LOG, 'recovering task', task.id);
        toastr.info(task.status === 'done' ? '正在补回后台已完成的回复…' : '正在接上后台仍在生成的回复…');
        state.replay = { id: task.id, target: task.target, stream: task.stream };
        await ctx().generate('regenerate');
    } catch (e) {
        console.warn(LOG, 'recover failed', e);
    } finally {
        state.replay = null;
        recovering = false;
    }
}

let lastDetect = 0;
/** 启动时检测失败（网络抖动、酒馆重启中）不应让整次会话永久降级：回到前台 / 重新联网时再测 */
function maybeRedetect() {
    const s = settings();
    if (state.serverOk || !s.enabled || !s.hostOnServer) return;
    if (Date.now() - lastDetect < 10_000) return;
    detectServer();
}

function serverSupportsPrivacy() {
    const [a, b] = String(state.serverVersion).split('.').map(Number);
    return a > 2 || (a === 2 && b >= 1);
}

async function detectServer() {
    lastDetect = Date.now();
    try {
        const r = await originalFetch(`${PLUGIN}/ping`, { headers: ctx().getRequestHeaders(), cache: 'no-store' });
        const j = r.ok ? await r.json() : null;
        state.serverOk = j?.ok === true;
        state.serverVersion = String(j?.version || '');
    } catch {
        state.serverOk = false;
    }
    updateServerHint();
    return state.serverOk;
}

function reportVisibility() {
    if (!state.serverOk) return;
    // keepalive：切后台的瞬间页面即将被冻结，确保请求能发出去
    originalFetch(`${PLUGIN}/visibility`, {
        method: 'POST',
        headers: ctx().getRequestHeaders(),
        body: JSON.stringify({ hidden: document.hidden, clientId }),
        keepalive: true,
    }).catch(() => {});
}

/* ================================================================== */
/* Wake Lock                                                          */
/* ================================================================== */

let wakeLock = null;
async function acquireWakeLock() {
    if (!settings().wakeLock || !('wakeLock' in navigator) || document.hidden || wakeLock) return;
    try {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; });
    } catch { /* ignore */ }
}
function releaseWakeLock() {
    wakeLock?.release().catch(() => {});
    wakeLock = null;
}

/* ================================================================== */
/* 生成生命周期                                                         */
/* ================================================================== */

function onGenerationStarted(type, _params, dryRun) {
    if (dryRun || !settings().enabled || state.generating) return;
    Object.assign(state, { generating: true, genType: type || '', hostedThisGen: false, startedAt: Date.now() });
    setStatus(state.serverOk && settings().hostOnServer ? '🟢 生成中（服务端托管）' : '🟡 生成中（未托管，切后台会中断）');
    acquireWakeLock();
}

function finish(reason) {
    if (!state.generating) return;
    state.generating = false;
    releaseWakeLock();
    setStatus(`⚪ 空闲（上次：${reason}，${Math.round((Date.now() - state.startedAt) / 1000)}s）`);
}

/* ================================================================== */
/* UI                                                                 */
/* ================================================================== */

function setStatus(text) {
    const el = document.getElementById('ka_status');
    if (el) el.textContent = text;
}

/** 隐私模式开着时显示自定义文字输入框、隐藏「预览字数」，反之亦然 */
function updatePrivacyUI() {
    const on = !!settings().barkPrivacy;
    const fields = document.getElementById('ka_privacy_fields');
    const len = document.getElementById('ka_preview_len');
    const iconFields = document.getElementById('ka_icon_fields');
    if (iconFields) iconFields.style.display = settings().barkIcon ? '' : 'none';
    const remindFields = document.getElementById('ka_remind_fields');
    if (remindFields) remindFields.style.display = settings().barkRemindEnabled ? '' : 'none';
    const warn = document.getElementById('ka_privacy_warn');
    if (fields) fields.style.display = on ? '' : 'none';
    if (len) len.style.display = on ? 'none' : '';
    if (warn) warn.style.display = on && state.serverOk && !serverSupportsPrivacy() ? '' : 'none';
}

function updateServerHint() {
    updatePrivacyUI();
    const el = document.getElementById('ka_server_hint');
    if (!el) return;
    el.textContent = state.serverOk
        ? '✅ 已检测到服务端插件：切后台、看视频都不会中断生成（完成后服务器暂存结果 2 小时，请在此期间切回页面查收）'
        : '❌ 未检测到服务端插件（见 README 安装步骤）：切后台会中断生成，也无法推送 Bark';
}


function settingsHtml() {
    return `
<div class="ka-settings">
  <div class="inline-drawer">
    <div class="inline-drawer-toggle inline-drawer-header">
      <b>iOS 后台保活 + Bark 通知</b>
      <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
    </div>
    <div class="inline-drawer-content">
      <small id="ka_status">⚪ 空闲</small>
      <label class="checkbox_label"><input type="checkbox" data-k="enabled"> 启用插件</label>

      <h4>服务端托管</h4>
      <small class="ka-hint" id="ka_server_hint"></small>
      <div class="ka-buttons"><div class="menu_button" id="ka_redetect">重新检测服务端插件</div></div>
      <label class="checkbox_label"><input type="checkbox" data-k="hostOnServer"> 由服务器托管生成，切后台不中断</label>
      <label class="checkbox_label"><input type="checkbox" data-k="wakeLock"> 前台时阻止自动锁屏</label>

      <h4>Bark 通知</h4>
      <label class="checkbox_label"><input type="checkbox" data-k="barkEnabled"> 生成完成后推送</label>
      <label>服务器 <input class="text_pole" type="text" data-k="barkServer" placeholder="https://api.day.app"></label>
      <label class="checkbox_label"><input type="checkbox" data-local="dev1"> 设备1：</label>
      <label style="display:block"><input class="text_pole" type="password" data-k="barkKey1" placeholder="设备1 的 Bark Key"></label>
      <label class="checkbox_label"><input type="checkbox" data-local="dev2"> 设备2：</label>
      <label style="display:block"><input class="text_pole" type="password" data-k="barkKey2" placeholder="设备2 的 Bark Key"></label>
      <label class="checkbox_label"><input type="checkbox" data-k="barkOnlyHidden"> 仅在切到后台 / 锁屏时推送</label>
      <label class="checkbox_label"><input type="checkbox" data-k="ignoreQuiet"> 静默生成（摘要等）不推送</label>
      <label class="checkbox_label"><input type="checkbox" data-k="barkOpenUrl"> 点击通知打开酒馆</label>
      <label class="checkbox_label"><input type="checkbox" data-k="barkPrivacy"> 隐私模式：不显示回复正文，改用自定义文字</label>
      <div id="ka_privacy_fields">
        <label>通知标题 <input class="text_pole" type="text" data-k="barkCustomTitle" placeholder="新消息"></label>
        <label>通知内容 <input class="text_pole" type="text" data-k="barkCustomBody" placeholder="你有一条新消息"></label>
        <small class="ka-hint">可用 {{char}} 代表角色名；不想露出角色名就别写。生成失败等系统通知照常显示原因，但标题不带角色名。</small>
        <small class="ka-hint" id="ka_privacy_warn" style="display:none">⚠️ 服务端插件是旧版，暂不支持自定义文字：目前会推送「SillyTavern 回复了 / 生成完成，点开查看」，不含正文和角色名。在服务器上更新插件并重启即可。</small>
      </div>
      <label class="checkbox_label"><input type="checkbox" data-k="barkIcon"> 通知显示角色头像</label>
      <div id="ka_icon_fields">
        <label>自定义通知头像直链（可选，留空自动使用当前角色头像）<input class="text_pole" type="text" data-k="barkIconUrl" placeholder="https://…/avatar.jpg"></label>
        <small class="ka-hint">头像由 iPhone 直接从酒馆地址拉取，酒馆需要能从公网用 https 访问。隐私模式下不自动使用角色头像，只用这里填的直链。</small>
      </div>
      <label id="ka_preview_len">预览字数 <input class="text_pole" type="number" min="0" max="300" data-k="barkPreviewLen"></label>
      <label>分组 <input class="text_pole" type="text" data-k="barkGroup"></label>
      <label>铃声 <input class="text_pole" type="text" data-k="barkSound" placeholder="留空默认，如 minuet"></label>
      <label>级别
        <select class="text_pole" data-k="barkLevel">
          <option value="active">active（默认）</option>
          <option value="timeSensitive">timeSensitive（专注模式下也提醒）</option>
          <option value="passive">passive（静默进通知中心）</option>
        </select>
      </label>
      <label class="checkbox_label"><input type="checkbox" data-k="barkRemindEnabled"> 超时未回家发送男主催归提醒（+ 过期前 5 分钟最后通牒）</label>
      <div id="ka_remind_fields">
        <label>催归等待时间（分钟）<input class="text_pole" type="number" min="1" max="110" data-k="barkRemindMinutes"></label>
        <label>自定义催归标题（可选，留空随机内置几套吃醋话术）<input class="text_pole" type="text" data-k="barkRemindTitle" placeholder="如：{{char}} 盯着已读不回的聊天框"></label>
        <label>自定义催归内容（可选，留空随机内置几套吃醋话术）<input class="text_pole" type="text" data-k="barkRemindBody" placeholder="如：外面的视频有我好看吗？看了{{min}}分钟都不回来…"></label>
        <small class="ka-hint">留空会自动从内置的 4 套怨夫/吃醋语录里随机抽一条（可用 {{char}} 代表角色名、{{min}} 代表分钟数）；距离 2 小时缓存销毁仅剩最后 5 分钟时还会再发一条最后通牒。</small>
      </div>
      <div class="ka-buttons">
        <div class="menu_button" id="ka_test_bark">测试 Bark</div>
        <div class="menu_button" id="ka_test_remind">测试催归语录</div>
      </div>
    </div>
  </div>
</div>`;
}

function bindSettings(root) {
    const s = settings();
    root.querySelectorAll('[data-k]').forEach(el => {
        const k = el.dataset.k;
        if (el.type === 'checkbox') el.checked = !!s[k];
        else el.value = s[k];
        el.addEventListener(el.type === 'checkbox' || el.tagName === 'SELECT' ? 'change' : 'input', () => {
            settings()[k] = el.type === 'checkbox' ? el.checked : el.type === 'number' ? Number(el.value) : el.value;
            ctx().saveSettingsDebounced();
            if (k === 'barkPrivacy' || k === 'barkIcon' || k === 'barkRemindEnabled') updatePrivacyUI();
        });
    });
    const devs = getLocalDevs();
    root.querySelectorAll('[data-local]').forEach(el => {
        const k = el.dataset.local;
        el.checked = !!devs[k];
        el.addEventListener('change', () => setLocalDev(k, el.checked));
    });

    root.querySelector('#ka_redetect').addEventListener('click', async () => {
        toastr.info((await detectServer()) ? '已连接服务端插件' : '仍未检测到服务端插件');
    });

    const sendTest = async (remindTest) => {
        try {
            if (!state.serverOk) throw new Error('未检测到服务端插件：Bark 由服务器推送，请先安装服务端插件');
            const s = settings();
            const charName = ctx().groupId ? (ctx().groups?.find(g => g.id === ctx().groupId)?.name || '群聊') : (ctx().name2 || '男主');
            const r = await originalFetch(`${PLUGIN}/bark-test`, {
                method: 'POST',
                headers: ctx().getRequestHeaders(),
                body: JSON.stringify({
                    bark: barkConfig(),
                    icon: await notifyIcon(),
                    remindTest,
                    charName,
                    remind: { minutes: s.barkRemindMinutes, title: s.barkRemindTitle, body: s.barkRemindBody },
                }),
            });
            const j = await r.json();
            if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
            toastr.success(j.icon ? '服务器已推送（带角色头像），请查看手机通知' : '服务器已推送，请查看手机通知');
        } catch (e) {
            toastr.error(String(e.message || e));
        }
    };

    root.querySelector('#ka_test_bark').addEventListener('click', () => sendTest(false));
    root.querySelector('#ka_test_remind').addEventListener('click', () => sendTest(true));
}

/* ================================================================== */

(async function init() {
    const c = ctx();
    const ev = c.eventTypes || c.event_types;
    settings();

    installFetchProxy();
    installReloadMenuItem();

    const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    const wrap = document.createElement('div');
    wrap.innerHTML = settingsHtml();
    host?.appendChild(wrap);
    bindSettings(wrap);
    updatePrivacyUI();

    c.eventSource.on(ev.GENERATION_STARTED, onGenerationStarted);
    c.eventSource.on(ev.GENERATION_ENDED, () => finish('ended'));
    c.eventSource.on(ev.GENERATION_STOPPED, () => finish('stopped'));
    // 打开 / 切换聊天后检查：有没有回复还留在服务器上、没进聊天记录（例如点通知后页面被刷新）
    // 切后台时主动释放高耗显存的毛玻璃、动画与聊天图层绘制（保留滚动条位置不乱跳），回前台瞬间恢复
    const sleepStyle = document.createElement('style');
    sleepStyle.id = 'ka_bg_sleep_style';
    sleepStyle.textContent =
        'html.ka-bg-sleep #chat{visibility:hidden!important}' +
        'html.ka-bg-sleep *,html.ka-bg-sleep *::before,html.ka-bg-sleep *::after{' +
        'animation-play-state:paused!important;transition:none!important;' +
        'backdrop-filter:none!important;-webkit-backdrop-filter:none!important}';
    document.head.appendChild(sleepStyle);

    let recoverTimer = null;
    const scheduleRecover = (ms) => {
        clearTimeout(recoverTimer);
        recoverTimer = setTimeout(tryRecover, ms);
    };

    c.eventSource.on(ev.CHAT_CHANGED, () => scheduleRecover(800));

    document.addEventListener('visibilitychange', () => {
        reportVisibility();
        document.documentElement.classList.toggle('ka-bg-sleep', document.hidden);
        // 切后台瞬间立即主动断流装死 + 取消待命的补回定时器（防“看一眼就盖回去”在后台偷跑）
        for (const live of liveStreams) live.kick();
        if (document.hidden) {
            clearTimeout(recoverTimer);
            return;
        }
        maybeRedetect();
        scheduleRecover(1500);
        if (state.generating) acquireWakeLock(); // 切后台时系统会自动释放屏幕常亮，回来重新申请
    });
    window.addEventListener('pagehide', reportVisibility);
    // 捕获阶段注册：要赶在酒馆自己的 beforeunload（停止流式并保存）之前把标记设上
    window.addEventListener('beforeunload', () => {
        unloading = true;
        // 酒馆可能弹「确定离开？」而用户选择留下：3 秒后复位（真卸载的话这个定时器不会执行）
        setTimeout(() => { unloading = false; }, 3000);
    }, true);
    window.addEventListener('pageshow', (e) => { if (e.persisted) unloading = false; }); // 从往返缓存恢复

    // 测试用：主动切断所有托管连接（模拟 iOS 切后台时连接被掐断）
    globalThis.__stKeepAlive = { kickAll: () => { for (const l of liveStreams) l.kick(); } };
    window.addEventListener('online', maybeRedetect);

    await detectServer();
    reportVisibility();
    setTimeout(tryRecover, 800);
    setTimeout(tryRecover, 3000);
    setTimeout(tryRecover, 6000);
    console.log(LOG, 'loaded', { serverHosted: state.serverOk });
})();
