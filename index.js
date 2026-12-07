/**
 * st-keep-alive — SillyTavern 前端扩展
 *
 * 主方案（需要同仓库的服务端插件 server/index.mjs）：
 *   拦截酒馆发往生成接口的请求 → 交给服务端插件托管 → 手机切后台 / 断网时生成照常在服务器上跑完
 *   → 回到前台后按字节偏移续传，酒馆原生逻辑（正则、世界书、自动保存）照常工作
 *   → 完成后由服务器推送 Bark。全程不碰音频，不影响看视频听歌。
 *
 * 后备方案（服务端插件不可用时）：
 *   可选的「近乎静音音频」保活 + 前端发 Bark。音频会和其他 App 的声音互相打断，默认关闭。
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
    hostOnServer: true,        // 服务端托管（主方案）
    ignoreQuiet: true,         // 静默生成（摘要等）不推送
    wakeLock: true,            // 前台时阻止自动锁屏
    audioMode: 'off',          // 后备：'off' | 'ambient' | 'playback'
    maxMinutes: 15,            // 后备音频的兜底时长
    barkEnabled: false,
    barkServer: 'https://api.day.app',
    barkKey: '',
    barkOnlyHidden: true,
    barkPreviewLen: 80,
    barkGroup: 'SillyTavern',
    barkSound: '',
    barkLevel: 'active',
    barkOpenUrl: true,
    barkOnStop: false,
});

const ctx = () => SillyTavern.getContext();
const originalFetch = window.fetch.bind(window);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const abortError = () => new DOMException('The user aborted a request.', 'AbortError');

/** 每个页面实例一个 ID：手机和电脑同时开酒馆时，前后台状态互不覆盖。
 *  crypto.randomUUID 只在 HTTPS 下可用，HTTP 访问时退回随机字符串 */
const clientId = (globalThis.crypto?.randomUUID?.() ??
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`);

let settingsRef = null;
function settings() {
    const store = ctx().extensionSettings;
    if (settingsRef && store[MODULE] === settingsRef) return settingsRef;
    const obj = store[MODULE] && typeof store[MODULE] === 'object' ? store[MODULE] : {};
    for (const [k, v] of Object.entries(DEFAULTS)) if (!(k in obj)) obj[k] = v;
    store[MODULE] = settingsRef = obj;
    return obj;
}

function barkConfig() {
    const s = settings();
    return {
        server: s.barkServer,
        key: s.barkKey,
        group: s.barkGroup,
        sound: s.barkSound,
        level: s.barkLevel,
        url: s.barkOpenUrl ? location.href.split('#')[0] : '',
    };
}

const state = {
    serverOk: false,
    generating: false,
    genType: '',
    hostedThisGen: false,
    startedAt: 0,
    wentHidden: false,
    timer: null,
};

/** 正在续传的托管流，回到前台时要逐个踢一下 */
const liveStreams = new Set();

/* ================================================================== */
/* 主方案：服务端托管 + 断线续传                                        */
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

async function hostedFetch(target, init) {
    const signal = init.signal;
    if (signal?.aborted) throw abortError();
    const s = settings();

    const notify = {
        // 每次生成只为第一个请求推送，避免生成途中夹带的其他请求重复通知
        enabled: s.barkEnabled && !!s.barkKey && state.generating && !state.hostedThisGen &&
            !(state.genType === 'quiet' && s.ignoreQuiet),
        onlyHidden: s.barkOnlyHidden,
        previewLen: s.barkPreviewLen,
        charName: ctx().groupId ? (ctx().groups?.find(g => g.id === ctx().groupId)?.name || '群聊') : (ctx().name2 || ''),
        bark: barkConfig(),
    };

    let submit;
    try {
        submit = await originalFetch(`${PLUGIN}/submit`, {
            method: 'POST',
            headers: ctx().getRequestHeaders(),
            body: JSON.stringify({ target, body: init.body, notify, clientId }),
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

    const live = { offset: 0, conn: null, userAborted: false, kick: () => live.conn?.abort() };
    liveStreams.add(live);

    const onAbort = () => {
        live.userAborted = true;
        live.conn?.abort();
        originalFetch(`${PLUGIN}/abort/${taskId}`, { method: 'POST', headers: ctx().getRequestHeaders() }).catch(() => {});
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
                const r = await originalFetch(`${PLUGIN}/stream/${taskId}?offset=${live.offset}`, {
                    headers: ctx().getRequestHeaders(),
                    cache: 'no-store',
                    signal: live.conn.signal,
                });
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
                if (e.fatal || attempt >= 30) throw e;
                await sleep(Math.min(500 * 2 ** attempt, 5000));
            }
        }
    };

    let first;
    try {
        first = await connect();
    } catch (e) {
        done();
        throw e;
    }
    const status = Number(first.headers.get('X-KA-Status')) || 502;
    const contentType = first.headers.get('X-KA-Content-Type') || 'application/octet-stream';

    let reader = first.body.getReader();
    let idleTimer = null;
    const armIdle = () => {
        clearTimeout(idleTimer);
        const armedConn = live.conn;
        // 40 秒没有新数据：问一下服务器，若服务器那边已经有更多数据，说明连接已经半死，重连
        idleTimer = setTimeout(async () => {
            if (live.conn !== armedConn) return; // 已经换了新连接，旧定时器作废
            try {
                const m = await (await originalFetch(`${PLUGIN}/meta/${taskId}`, { headers: ctx().getRequestHeaders() })).json();
                if (live.conn !== armedConn) return;
                if (m.total > live.offset || m.status !== 'running') live.kick();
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
                    const m = await (await originalFetch(`${PLUGIN}/meta/${taskId}`, { headers: ctx().getRequestHeaders() })).json();
                    if (m.status !== 'running' && live.offset >= m.total) {
                        if (m.status === 'aborted') throw abortError();
                        clearTimeout(idleTimer);
                        done();
                        controller.close();
                        originalFetch(`${PLUGIN}/ack/${taskId}`, { method: 'POST', headers: ctx().getRequestHeaders() }).catch(() => {});
                        return;
                    }
                } catch (e) {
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
        {
            const s = settings();
            if (!(s.enabled && s.hostOnServer && state.serverOk) || !init || typeof init.body !== 'string') {
                return originalFetch(input, init);
            }
            const method = String(init.method || 'GET').toUpperCase();
            const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url;
            if (method !== 'POST' || !rawUrl) return originalFetch(input, init);
            const url = new URL(rawUrl, location.href);
            if (url.origin !== location.origin || !TARGETS.has(url.pathname)) return originalFetch(input, init);

            const hosted = await hostedFetch(url.pathname, init);
            return hosted ?? originalFetch(input, init);
        }
    };
}

let lastDetect = 0;
/** 启动时检测失败（网络抖动、酒馆重启中）不应让整次会话永久降级：回到前台 / 重新联网时再测 */
function maybeRedetect() {
    const s = settings();
    if (state.serverOk || !s.enabled || !s.hostOnServer) return;
    if (Date.now() - lastDetect < 10_000) return;
    detectServer();
}

async function detectServer() {
    lastDetect = Date.now();
    try {
        const r = await originalFetch(`${PLUGIN}/ping`, { headers: ctx().getRequestHeaders(), cache: 'no-store' });
        state.serverOk = r.ok && (await r.json())?.ok === true;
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
/* 后备方案：近乎静音的音频（仅在服务端插件不可用时有意义）               */
/* ================================================================== */

let audioEl = null;
let audioUnlocked = false;

function makeQuietWavUrl() {
    const rate = 8000, n = rate * 2;
    const buf = new ArrayBuffer(44 + n * 2);
    const v = new DataView(buf);
    const w = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
    w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE');
    w(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    w(36, 'data'); v.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, (i & 1) ? 1 : -1, true);
    return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}

function getAudio() {
    if (audioEl) return audioEl;
    audioEl = document.createElement('audio');
    audioEl.src = makeQuietWavUrl();
    audioEl.loop = true;
    audioEl.setAttribute('playsinline', '');
    audioEl.style.display = 'none';
    document.body.appendChild(audioEl);
    return audioEl;
}

function applyAudioSession(mode) {
    if (!('audioSession' in navigator)) return;
    try { navigator.audioSession.type = mode; } catch { /* ignore */ }
}

function installAudioUnlock() {
    const unlock = async () => {
        const s = settings();
        if (audioUnlocked || !s.enabled || s.audioMode === 'off') return;
        try {
            applyAudioSession(s.audioMode);
            const a = getAudio();
            a.muted = true;
            await a.play();
            a.pause();
            a.muted = false;
            audioUnlocked = true;
        } catch { /* retry next gesture */ }
    };
    ['touchend', 'click', 'keydown'].forEach(t => document.addEventListener(t, unlock, true));
}

async function startAudio() {
    const mode = settings().audioMode;
    if (mode === 'off') return;
    applyAudioSession(mode);
    try { await getAudio().play(); } catch (e) { console.warn(LOG, 'audio play failed', e); }
}

function stopAudio() {
    if (!audioEl) return;
    audioEl.pause();
    applyAudioSession('auto');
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

async function onGenerationStarted(type, _params, dryRun) {
    if (dryRun || !settings().enabled || state.generating) return;
    Object.assign(state, {
        generating: true, genType: type || '', hostedThisGen: false,
        startedAt: Date.now(), wentHidden: document.hidden,
    });
    setStatus(state.serverOk && settings().hostOnServer ? '🟢 生成中（服务端托管）' : '🟡 生成中（无服务端托管）');
    acquireWakeLock();
    if (!(state.serverOk && settings().hostOnServer) && !(type === 'quiet' && settings().ignoreQuiet)) {
        await startAudio();
        clearTimeout(state.timer);
        state.timer = setTimeout(() => finish('timeout'), Math.max(1, settings().maxMinutes) * 60_000);
    }
}

async function finish(reason) {
    if (!state.generating) return;
    state.generating = false;
    clearTimeout(state.timer);
    const s = settings();
    try {
        // 托管的生成由服务器推送；这里只处理没走托管的情况
        const notify = !state.hostedThisGen && s.barkEnabled && s.barkKey &&
            !(state.genType === 'quiet' && s.ignoreQuiet) &&
            (!s.barkOnlyHidden || document.hidden || state.wentHidden) &&
            (reason !== 'stopped' || s.barkOnStop);
        if (notify) {
            const { title, body } = buildMessage(reason);
            await sendBarkFromClient(title, body);
        }
    } catch (e) {
        console.warn(LOG, 'Bark failed', e);
    } finally {
        stopAudio();
        releaseWakeLock();
        setStatus(`⚪ 空闲（上次：${reason}，${Math.round((Date.now() - state.startedAt) / 1000)}s）`);
    }
}

function stripText(t) {
    return String(t ?? '').replace(/<[^>]+>/g, '').replace(/[*_`~#>]/g, '').replace(/\s+/g, ' ').trim();
}

function buildMessage(reason) {
    const c = ctx();
    const last = c.chat?.[c.chat.length - 1];
    const name = c.groupId ? (last?.name || '群聊') : (c.name2 || 'SillyTavern');
    const preview = stripText(last?.mes).slice(0, Math.max(0, Number(settings().barkPreviewLen) || 0));
    if (reason === 'timeout') return { title: `${name}：保活超时`, body: '超过设定时长仍未完成' };
    if (reason === 'stopped') return { title: `${name}：生成已停止`, body: preview };
    if (!last || last.is_user) return { title: `${name}：生成失败`, body: '没有收到回复' };
    return { title: `${name} 回复了`, body: preview || '生成完成' };
}

/** 前端直发 Bark（no-cors，看不到结果，但请求会发出） */
async function sendBarkFromClient(title, body) {
    const b = barkConfig();
    if (!b.key) throw new Error('未填写 Bark Key');
    const server = (b.server || DEFAULTS.barkServer).replace(/\/+$/, '');
    const q = new URLSearchParams();
    if (b.group) q.set('group', b.group);
    if (b.sound) q.set('sound', b.sound);
    if (b.level && b.level !== 'active') q.set('level', b.level);
    if (b.url) q.set('url', b.url);
    const url = `${server}/${encodeURIComponent(b.key.trim())}/${encodeURIComponent(title)}/${encodeURIComponent(body || ' ')}?${q}`;
    await originalFetch(url, { mode: 'no-cors', keepalive: true, cache: 'no-store' });
}

/* ================================================================== */
/* UI                                                                 */
/* ================================================================== */

function setStatus(text) {
    const el = document.getElementById('ka_status');
    if (el) el.textContent = text;
}

function updateServerHint() {
    const el = document.getElementById('ka_server_hint');
    if (!el) return;
    el.textContent = state.serverOk
        ? '✅ 已检测到服务端插件：切后台、看视频都不会中断生成（完成后服务器暂存结果 30 分钟，请在此期间切回页面查收）'
        : '❌ 未检测到服务端插件（见 README 安装步骤）；目前只能用下方的音频后备方案';
    updateFallbackSection();
}

/** 服务端托管生效时，后备音频设置用不上：置灰并说明，避免误以为要填 */
function updateFallbackSection() {
    const box = document.getElementById('ka_fallback');
    if (!box) return;
    const hosted = state.serverOk && settings().hostOnServer;
    box.classList.toggle('ka-inactive', hosted);
    box.querySelectorAll('input, select').forEach(el => { el.disabled = hosted; });
    const note = document.getElementById('ka_fallback_note');
    if (note) note.style.display = hosted ? '' : 'none';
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

      <h4>服务端托管（推荐）</h4>
      <small class="ka-hint" id="ka_server_hint"></small>
      <div class="ka-buttons"><div class="menu_button" id="ka_redetect">重新检测服务端插件</div></div>
      <label class="checkbox_label"><input type="checkbox" data-k="hostOnServer"> 由服务器托管生成，切后台不中断</label>
      <label class="checkbox_label"><input type="checkbox" data-k="wakeLock"> 前台时阻止自动锁屏</label>

      <h4>Bark 通知</h4>
      <label class="checkbox_label"><input type="checkbox" data-k="barkEnabled"> 生成完成后推送</label>
      <label>服务器 <input class="text_pole" type="text" data-k="barkServer" placeholder="https://api.day.app"></label>
      <label>Key <input class="text_pole" type="password" data-k="barkKey" placeholder="Bark App 里复制的 key"></label>
      <label class="checkbox_label"><input type="checkbox" data-k="barkOnlyHidden"> 仅在切到后台 / 锁屏时推送</label>
      <label class="checkbox_label"><input type="checkbox" data-k="ignoreQuiet"> 静默生成（摘要等）不推送</label>
      <label class="checkbox_label"><input type="checkbox" data-k="barkOpenUrl"> 点击通知打开酒馆</label>
      <label>预览字数 <input class="text_pole" type="number" min="0" max="300" data-k="barkPreviewLen"></label>
      <label>分组 <input class="text_pole" type="text" data-k="barkGroup"></label>
      <label>铃声 <input class="text_pole" type="text" data-k="barkSound" placeholder="留空默认，如 minuet"></label>
      <label>级别
        <select class="text_pole" data-k="barkLevel">
          <option value="active">active（默认）</option>
          <option value="timeSensitive">timeSensitive（专注模式下也提醒）</option>
          <option value="passive">passive（静默进通知中心）</option>
        </select>
      </label>
      <div class="ka-buttons"><div class="menu_button" id="ka_test_bark">测试 Bark</div></div>

      <div id="ka_fallback">
      <h4>后备：音频保活（仅在没有服务端插件时使用）</h4>
      <small class="ka-hint" id="ka_fallback_note" style="display:none">当前已由服务端托管，以下设置不生效，无需填写。</small>
      <label>模式
        <select class="text_pole" data-k="audioMode">
          <option value="off">关闭（推荐）</option>
          <option value="ambient">ambient 混音（不打断其他声音，保活不可靠）</option>
          <option value="playback">playback（较稳，但会暂停其他 App 的声音）</option>
        </select>
      </label>
      <label class="checkbox_label"><input type="checkbox" data-k="barkOnStop"> 手动停止也推送（仅后备方案）</label>
      <label>最长保活（分钟）<input class="text_pole" type="number" min="1" max="120" data-k="maxMinutes"></label>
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
            if (k === 'audioMode') audioUnlocked = false;
            if (k === 'hostOnServer') updateFallbackSection();
        });
    });

    root.querySelector('#ka_redetect').addEventListener('click', async () => {
        toastr.info((await detectServer()) ? '已连接服务端插件' : '仍未检测到服务端插件');
    });

    root.querySelector('#ka_test_bark').addEventListener('click', async () => {
        try {
            if (state.serverOk) {
                const r = await originalFetch(`${PLUGIN}/bark-test`, {
                    method: 'POST',
                    headers: ctx().getRequestHeaders(),
                    body: JSON.stringify({ bark: barkConfig() }),
                });
                const j = await r.json();
                if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
                toastr.success('服务器已推送，请查看手机通知');
            } else {
                await sendBarkFromClient('SillyTavern 测试', '前端直发成功（服务端插件未安装）');
                toastr.info('已从前端发出，请查看手机通知');
            }
        } catch (e) {
            toastr.error(String(e.message || e));
        }
    });
}

/* ================================================================== */

(async function init() {
    const c = ctx();
    const ev = c.eventTypes || c.event_types;
    settings();

    installFetchProxy();
    installAudioUnlock();

    const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    const wrap = document.createElement('div');
    wrap.innerHTML = settingsHtml();
    host?.appendChild(wrap);
    bindSettings(wrap);

    c.eventSource.on(ev.GENERATION_STARTED, onGenerationStarted);
    c.eventSource.on(ev.GENERATION_ENDED, () => finish('ended'));
    c.eventSource.on(ev.GENERATION_STOPPED, () => finish('stopped'));

    document.addEventListener('visibilitychange', () => {
        reportVisibility();
        if (document.hidden) {
            if (state.generating) state.wentHidden = true;
            return;
        }
        // 回到前台：主动踢掉可能已经半死的连接，立即续传
        for (const live of liveStreams) live.kick();
        maybeRedetect();
        if (state.generating) {
            acquireWakeLock();
            if (audioEl?.paused && settings().audioMode !== 'off' && !state.hostedThisGen) startAudio();
        }
    });
    window.addEventListener('pagehide', reportVisibility);
    window.addEventListener('online', maybeRedetect);

    await detectServer();
    reportVisibility();
    console.log(LOG, 'loaded', { serverHosted: state.serverOk });
})();
