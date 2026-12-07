/**
 * iOS Keep-Alive + Bark  —  SillyTavern UI extension
 *
 * 1. 生成期间在 iOS Safari / PWA 中播放一段「近乎静音」的音频，让 WebKit 认为
 *    页面在播放媒体，从而切到后台 / 锁屏后不被冻结，流式生成不中断。
 * 2. 生成结束后通过 Bark 推送通知（可选：仅在页面处于后台时推送）。
 *
 * 关于「不影响看视频 / 听音频」：
 *   - 音频只在生成期间播放，生成一结束立即释放音频会话。
 *   - 支持 Audio Session API（iOS 17+ Safari）的设备上，可选 "ambient(混音)" 模式，
 *     不会打断其他 App 的声音；但 iOS 对 ambient 的后台保活力度更弱，需要自行实测。
 *   - "playback(强保活)" 模式最稳，但会像任何音乐播放器一样暂停其他 App 的音视频。
 */

const MODULE = 'ios_keep_alive_bark';
const LOG = '[KeepAlive]';

const DEFAULTS = Object.freeze({
    enabled: true,
    onlyOnIOS: false,
    audioMode: 'ambient',      // 'ambient' | 'playback' | 'off'
    wakeLock: true,            // 前台时阻止自动锁屏
    maxMinutes: 15,            // 保活兜底时长
    ignoreQuiet: true,         // 忽略后台 quiet 生成（摘要、表情等）
    barkEnabled: false,
    barkServer: 'https://api.day.app',
    barkKey: '',
    barkOnlyHidden: true,      // 仅在页面不可见时推送
    barkPreviewLen: 80,
    barkGroup: 'SillyTavern',
    barkSound: '',
    barkLevel: 'active',       // active | timeSensitive | passive
    barkOpenUrl: true,         // 点击通知回到酒馆
    barkOnStop: false,         // 手动停止也推送
});

const ctx = () => SillyTavern.getContext();

function settings() {
    const store = ctx().extensionSettings;
    store[MODULE] = Object.assign({}, DEFAULTS, store[MODULE] || {});
    return store[MODULE];
}

const isIOS = () =>
    /iP(hone|od|ad)/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

/* ------------------------------------------------------------------ */
/* 近乎静音的音频                                                      */
/* ------------------------------------------------------------------ */

let audioEl = null;
let audioUnlocked = false;
let weStoppedAudio = false;

/** 生成 2 秒 8kHz 16bit 单声道 WAV，样本为 ±1 的抖动（-90dBFS，人耳听不见，但不是纯 0） */
function makeQuietWavUrl() {
    const rate = 8000, seconds = 2, n = rate * seconds;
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
    audioEl.preload = 'auto';
    audioEl.setAttribute('playsinline', '');
    audioEl.setAttribute('x-webkit-airplay', 'deny');
    audioEl.style.display = 'none';
    audioEl.addEventListener('pause', () => {
        // 被其他 App（例如开始看视频）打断
        if (!weStoppedAudio && state.generating) {
            console.warn(LOG, 'audio interrupted by system / other app');
            setStatus('⚠️ 保活音频被其他 App 打断（playback 模式下这是正常的）');
        }
    });
    document.body.appendChild(audioEl);
    return audioEl;
}

function applyAudioSession(mode) {
    // https://w3c.github.io/audio-session/  — Safari 16.4+/iOS 17+
    if (!('audioSession' in navigator)) return false;
    try {
        navigator.audioSession.type = mode === 'playback' ? 'playback' : 'ambient';
        return true;
    } catch (e) {
        console.warn(LOG, 'audioSession set failed', e);
        return false;
    }
}

/** iOS 要求首次 play() 发生在用户手势里：第一次点屏幕时预热一下 */
function installUnlock() {
    const unlock = async () => {
        if (audioUnlocked) return;
        const s = settings();
        if (!s.enabled || s.audioMode === 'off') return;
        try {
            applyAudioSession(s.audioMode);
            const a = getAudio();
            a.muted = true;
            await a.play();
            a.pause();
            a.muted = false;
            a.currentTime = 0;
            audioUnlocked = true;
            console.debug(LOG, 'audio unlocked');
            ['touchend', 'click', 'keydown'].forEach(t => document.removeEventListener(t, unlock, true));
        } catch (e) {
            console.debug(LOG, 'unlock attempt failed, will retry', e);
        }
    };
    ['touchend', 'click', 'keydown'].forEach(t => document.addEventListener(t, unlock, true));
}

async function startAudio() {
    const s = settings();
    if (s.audioMode === 'off') return;
    applyAudioSession(s.audioMode);
    const a = getAudio();
    weStoppedAudio = false;
    try {
        a.volume = 1; // 样本本身已经是 -90dBFS
        await a.play();
        if ('mediaSession' in navigator && s.audioMode === 'playback') {
            navigator.mediaSession.metadata = new MediaMetadata({
                title: `${ctx().name2 || 'SillyTavern'} 正在回复…`,
                artist: 'SillyTavern Keep-Alive',
            });
        }
    } catch (e) {
        console.warn(LOG, 'audio play failed (先在页面上点一下以解锁音频)', e);
        setStatus('⚠️ 音频未解锁：先在酒馆页面任意处点一下再发送');
    }
}

function stopAudio() {
    if (!audioEl) return;
    weStoppedAudio = true;
    audioEl.pause();
    audioEl.currentTime = 0;
    if ('mediaSession' in navigator) {
        navigator.mediaSession.metadata = null;
        navigator.mediaSession.playbackState = 'none';
    }
    // 交还音频会话，让其他 App 的声音恢复
    if ('audioSession' in navigator) {
        try { navigator.audioSession.type = 'auto'; } catch { /* ignore */ }
    }
}

/* ------------------------------------------------------------------ */
/* Screen Wake Lock（只在前台有效：防止生成途中自动锁屏）              */
/* ------------------------------------------------------------------ */

let wakeLock = null;
async function acquireWakeLock() {
    if (!settings().wakeLock || !('wakeLock' in navigator) || document.hidden) return;
    try {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; });
    } catch (e) {
        console.debug(LOG, 'wakeLock failed', e);
    }
}
function releaseWakeLock() {
    wakeLock?.release().catch(() => {});
    wakeLock = null;
}

/* ------------------------------------------------------------------ */
/* Bark                                                               */
/* ------------------------------------------------------------------ */

function stripText(t) {
    return String(t ?? '')
        .replace(/<[^>]+>/g, '')
        .replace(/[*_`~#>]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

async function sendBark(title, body) {
    const s = settings();
    if (!s.barkKey) throw new Error('未填写 Bark Key');
    const server = (s.barkServer || DEFAULTS.barkServer).replace(/\/+$/, '');
    const q = new URLSearchParams();
    if (s.barkGroup) q.set('group', s.barkGroup);
    if (s.barkSound) q.set('sound', s.barkSound);
    if (s.barkLevel && s.barkLevel !== 'active') q.set('level', s.barkLevel);
    if (s.barkOpenUrl) q.set('url', location.href.split('#')[0]);
    const url = `${server}/${encodeURIComponent(s.barkKey.trim())}/${encodeURIComponent(title)}/${encodeURIComponent(body || ' ')}?${q}`;
    // no-cors：Bark 服务器无需 CORS，fire-and-forget；keepalive 让请求在页面将被挂起时仍能发出
    await fetch(url, { method: 'GET', mode: 'no-cors', keepalive: true, cache: 'no-store' });
}

/* ------------------------------------------------------------------ */
/* 生成生命周期                                                         */
/* ------------------------------------------------------------------ */

const state = { generating: false, startedAt: 0, timer: null, wentHidden: false, stopped: false };

function shouldRun() {
    const s = settings();
    return s.enabled && (!s.onlyOnIOS || isIOS());
}

async function onGenerationStarted(type, _params, dryRun) {
    if (dryRun || !shouldRun()) return;
    if (type === 'quiet' && settings().ignoreQuiet) return;
    if (state.generating) return;

    Object.assign(state, { generating: true, startedAt: Date.now(), wentHidden: document.hidden, stopped: false });
    setStatus('🟢 生成中，保活已开启');
    await startAudio();
    await acquireWakeLock();

    clearTimeout(state.timer);
    state.timer = setTimeout(() => finish('timeout'), Math.max(1, settings().maxMinutes) * 60_000);
}

async function finish(reason) {
    if (!state.generating) return;
    state.generating = false;
    clearTimeout(state.timer);
    const s = settings();

    // 先发通知，再释放音频（避免释放后页面立即被冻结导致请求发不出）
    try {
        const notify = s.barkEnabled && s.barkKey &&
            (!s.barkOnlyHidden || document.hidden || state.wentHidden) &&
            (reason !== 'stopped' || s.barkOnStop);
        if (notify) {
            const { title, body } = buildMessage(reason);
            await sendBark(title, body);
        }
    } catch (e) {
        console.warn(LOG, 'Bark failed', e);
    } finally {
        stopAudio();
        releaseWakeLock();
        const secs = Math.round((Date.now() - state.startedAt) / 1000);
        setStatus(`⚪ 空闲（上次：${reason}，${secs}s）`);
    }
}

function buildMessage(reason) {
    const c = ctx();
    const chat = c.chat || [];
    const last = chat[chat.length - 1];
    const name = c.groupId ? (last?.name || '群聊') : (c.name2 || 'SillyTavern');
    const len = Math.max(0, Number(settings().barkPreviewLen) || 0);
    const preview = len ? stripText(last?.mes).slice(0, len) : '';

    if (reason === 'timeout') return { title: `${name}：保活超时`, body: '超过设定时长仍未完成，已停止保活' };
    if (reason === 'stopped') return { title: `${name}：生成已停止`, body: preview };
    if (!last || last.is_user) return { title: `${name}：生成失败`, body: '没有收到回复，可能是 API 报错或连接被中断' };
    return { title: `${name} 回复了`, body: preview || '生成完成' };
}

/* ------------------------------------------------------------------ */
/* UI                                                                 */
/* ------------------------------------------------------------------ */

function setStatus(text) {
    const el = document.getElementById('ka_status');
    if (el) el.textContent = text;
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

      <h4>保活</h4>
      <label class="checkbox_label"><input type="checkbox" data-k="enabled"> 启用</label>
      <label class="checkbox_label"><input type="checkbox" data-k="onlyOnIOS"> 仅在 iOS / iPadOS 上生效</label>
      <label class="checkbox_label"><input type="checkbox" data-k="ignoreQuiet"> 忽略后台静默生成（摘要等）</label>
      <label class="checkbox_label"><input type="checkbox" data-k="wakeLock"> 前台时阻止自动锁屏（Wake Lock）</label>
      <label>音频保活模式
        <select class="text_pole" data-k="audioMode">
          <option value="ambient">ambient 混音（不打断其他音视频，保活较弱）</option>
          <option value="playback">playback 强保活（会暂停其他 App 的声音）</option>
          <option value="off">关闭音频保活</option>
        </select>
      </label>
      <small class="ka-hint" id="ka_as_hint"></small>
      <label>最长保活（分钟）<input class="text_pole" type="number" min="1" max="120" data-k="maxMinutes"></label>

      <h4>Bark 通知</h4>
      <label class="checkbox_label"><input type="checkbox" data-k="barkEnabled"> 生成完成后推送</label>
      <label>服务器 <input class="text_pole" type="text" data-k="barkServer" placeholder="https://api.day.app"></label>
      <label>Key <input class="text_pole" type="password" data-k="barkKey" placeholder="Bark App 里复制的 key"></label>
      <label class="checkbox_label"><input type="checkbox" data-k="barkOnlyHidden"> 仅在切到后台 / 锁屏时推送</label>
      <label class="checkbox_label"><input type="checkbox" data-k="barkOnStop"> 手动停止也推送</label>
      <label class="checkbox_label"><input type="checkbox" data-k="barkOpenUrl"> 点击通知打开酒馆</label>
      <label>预览字数 <input class="text_pole" type="number" min="0" max="300" data-k="barkPreviewLen"></label>
      <label>分组 <input class="text_pole" type="text" data-k="barkGroup"></label>
      <label>铃声 <input class="text_pole" type="text" data-k="barkSound" placeholder="留空默认，如 minuet"></label>
      <label>级别
        <select class="text_pole" data-k="barkLevel">
          <option value="active">active（默认）</option>
          <option value="timeSensitive">timeSensitive（专注模式下也提醒）</option>
          <option value="passive">passive（静默入通知中心）</option>
        </select>
      </label>
      <div class="ka-buttons">
        <div class="menu_button" id="ka_test_bark">测试 Bark</div>
        <div class="menu_button" id="ka_test_bg">测试后台保活（30 秒）</div>
      </div>
      <small class="ka-hint">「测试后台保活」：点完后立刻切到别的 App 或锁屏，30 秒后若收到 Bark 通知，说明当前模式在你的设备上有效。</small>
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
            const v = el.type === 'checkbox' ? el.checked : el.type === 'number' ? Number(el.value) : el.value;
            settings()[k] = v;
            ctx().saveSettingsDebounced();
            if (k === 'audioMode') audioUnlocked = false;
        });
    });

    const hint = root.querySelector('#ka_as_hint');
    hint.textContent = 'audioSession' in navigator
        ? '✅ 当前浏览器支持 Audio Session API，ambient/playback 可区分。'
        : '⚠️ 当前浏览器不支持 Audio Session API（需 iOS 17+ Safari），两种模式效果相同：都会打断其他音频。';

    root.querySelector('#ka_test_bark').addEventListener('click', async () => {
        try {
            await sendBark('SillyTavern 测试', '如果你看到这条，Bark 配置正确 ✅');
            toastr.success('已发送，请查看手机通知');
        } catch (e) {
            toastr.error(String(e.message || e));
        }
    });

    root.querySelector('#ka_test_bg').addEventListener('click', async () => {
        if (state.generating) return toastr.info('正在生成中，稍后再试');
        Object.assign(state, { generating: true, startedAt: Date.now(), wentHidden: true });
        await startAudio();
        setStatus('🧪 测试中：现在切到后台…');
        const t0 = Date.now();
        setTimeout(async () => {
            state.generating = false;
            const drift = Math.round((Date.now() - t0) / 1000);
            try {
                await sendBark('保活测试完成', `计时 ${drift}s（应≈30s；明显更长说明页面曾被冻结）`);
            } catch (e) { console.warn(LOG, e); }
            stopAudio();
            setStatus(`⚪ 测试结束：实际 ${drift}s`);
        }, 30_000);
    });
}

/* ------------------------------------------------------------------ */

(function init() {
    const c = ctx();
    const ev = c.eventTypes || c.event_types;
    settings();

    const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    const wrap = document.createElement('div');
    wrap.innerHTML = settingsHtml();
    host?.appendChild(wrap);
    bindSettings(wrap);

    installUnlock();

    c.eventSource.on(ev.GENERATION_STARTED, onGenerationStarted);
    c.eventSource.on(ev.GENERATION_ENDED, () => finish('ended'));
    c.eventSource.on(ev.GENERATION_STOPPED, () => finish('stopped'));

    document.addEventListener('visibilitychange', () => {
        if (!state.generating) return;
        if (document.hidden) {
            state.wentHidden = true;
        } else {
            // 回到前台：如果音频被打断了，重新拉起；重新申请 wake lock（切后台会自动释放）
            if (audioEl?.paused && settings().audioMode !== 'off') startAudio();
            acquireWakeLock();
        }
    });

    console.log(LOG, 'loaded', { iOS: isIOS(), audioSession: 'audioSession' in navigator });
})();
