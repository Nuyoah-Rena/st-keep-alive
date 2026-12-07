// 通知头像 + 「刷新网页」菜单测试。需要酒馆开启 Basic Auth：
//   config.yaml: basicAuthMode: true，basicAuthUser: { username: test, password: test }
// 用法：MOCKLOG=/tmp/mock.log node test/e2e-icon.cjs
const fs = require('node:fs');
const { chromium, devices } = require('playwright');
const B = 'http://127.0.0.1:8000';
const AUTH = { username: 'test', password: 'test' };
let pass = 0, fail = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`); cond ? pass++ : fail++; };
const barkLines = () => fs.readFileSync(process.env.MOCKLOG, 'utf8').split('\n').filter(l => l.startsWith('BARK'));
const lastBark = () => { const l = barkLines().at(-1) || ''; try { return JSON.parse(l.slice(l.indexOf('{'))); } catch { return {}; } };
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** 读 JPEG 的宽高（找 SOF0/SOF2 段） */
function jpegSize(buf) {
  let i = 2;
  while (i < buf.length) {
    if (buf[i] !== 0xFF) return null;
    const marker = buf[i + 1], len = buf.readUInt16BE(i + 2);
    if (marker === 0xC0 || marker === 0xC2) return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
    i += 2 + len;
  }
  return null;
}
/** 模拟 iPhone 通知扩展：不带任何 Cookie / Authorization 的 GET */
async function bareGet(url) {
  const r = await fetch(url, { headers: {}, redirect: 'manual' });
  const buf = Buffer.from(await r.arrayBuffer());
  return { status: r.status, type: r.headers.get('content-type') || '', buf };
}

(async () => {
  const b = await chromium.launch();
  const ctx = await b.newContext({ ...devices['iPhone 13'], httpCredentials: AUTH });
  const page = await ctx.newPage();
  await page.goto(B + '/', { waitUntil: 'networkidle' });
  await page.waitForFunction(() => document.getElementById('ka_server_hint')?.textContent, null, { timeout: 60000 });
  await page.waitForTimeout(1500);
  for (let i = 0; i < 3; i++) { const ok = page.locator('dialog[open] .popup-button-ok:visible'); if (await ok.count()) { await ok.first().click(); await page.waitForTimeout(800); } }
  await page.evaluate(async () => {
    const $ = window.jQuery;
    $('#main_api').val('openai').trigger('change');
    $('#chat_completion_source').val('custom').trigger('change');
    $('#custom_api_url_text').val('http://127.0.0.1:9001/v1').trigger('input');
    $('#custom_model_id').val('mock-n20-d100').trigger('input');
    $('#stream_toggle').prop('checked', true).trigger('change');
    const c = SillyTavern.getContext();
    if (c.characterId === undefined) await c.selectCharacterById(0);
    $('#api_button_openai').trigger('click');
    Object.assign(c.extensionSettings.ios_keep_alive_bark, {
      barkEnabled: true, barkServer: 'http://127.0.0.1:9002', barkKey: 'K', barkOnlyHidden: false,
      barkIcon: true, barkIconUrl: '', barkPrivacy: false,
    });
  });
  await page.waitForFunction(() => SillyTavern.getContext().onlineStatus !== 'no_connection', null, { timeout: 20000 });
  const clickTestBark = async () => { const n = barkLines().length; await page.evaluate(() => document.getElementById('ka_test_bark').click()); for (let i = 0; i < 40 && barkLines().length === n; i++) await sleep(100); return lastBark(); };

  // ---------- 鉴权确实开着 ----------
  const ping = await bareGet(B + '/api/plugins/st-keep-alive/ping');
  check('前提：酒馆开着鉴权，插件普通接口不带鉴权被拒', ping.status === 401, `GET /ping → ${ping.status}`);

  // ---------- 测试 Bark 带头像 ----------
  const t1 = await clickTestBark();
  check('测试 Bark：带上了当前角色头像链接', /^http:\/\/127\.0\.0\.1:8000\/api\/plugins\/st-keep-alive\/icon\/[a-f0-9]{32}\.jpg$/.test(t1.icon || ''), t1.icon);
  const img = t1.icon ? await bareGet(t1.icon) : { status: 0, type: '', buf: Buffer.alloc(0) };
  const size = img.buf[0] === 0xFF ? jpegSize(img.buf) : null;
  check('不带任何 Cookie / 鉴权头 GET 头像：200 + image/jpeg', img.status === 200 && img.type === 'image/jpeg', `${img.status} ${img.type}`);
  check('头像是 120×120 的 JPEG', img.buf[0] === 0xFF && img.buf[1] === 0xD8 && size?.w === 120 && size?.h === 120, `${img.buf.length} 字节，${size ? size.w + '×' + size.h : '无法解析'}`);

  // ---------- 只放行头像，不多放 ----------
  const guess = await bareGet(B + '/api/plugins/st-keep-alive/icon/' + '0'.repeat(32) + '.jpg');
  const badFmt = await bareGet(B + '/api/plugins/st-keep-alive/icon/abc.jpg');
  const meta = await bareGet(B + '/api/plugins/st-keep-alive/meta/x');
  check('只放行头像：猜 token 404，格式不对 / 其他接口仍需鉴权', guess.status === 404 && badFmt.status === 401 && meta.status === 401,
    `猜 token ${guess.status}，非法格式 ${badFmt.status}，/meta ${meta.status}`);

  // ---------- 真实生成的完成通知也带头像（同一头像复用同一链接） ----------
  const tag = `头像测试-${Date.now()}`;
  const n0 = barkLines().length;
  await page.fill('#send_textarea', tag); await page.click('#send_but');
  for (let i = 0; i < 100 && barkLines().length === n0; i++) await sleep(100);
  const done = lastBark();
  check('生成完成通知带头像，且与测试时同一链接（不重复存）', done.title?.includes('回复了') && done.icon === t1.icon, `${done.title} / ${done.icon === t1.icon ? '同一链接' : done.icon}`);

  // ---------- 隐私模式：不自动带角色头像 ----------
  await page.evaluate(() => { SillyTavern.getContext().extensionSettings.ios_keep_alive_bark.barkPrivacy = true; });
  const t2 = await clickTestBark();
  check('隐私模式：不自动带角色头像', !t2.icon, t2.icon || '无 icon');
  // ---------- 自定义直链 ----------
  await page.evaluate(() => { Object.assign(SillyTavern.getContext().extensionSettings.ios_keep_alive_bark, { barkIconUrl: 'https://example.com/me.png' }); });
  const t3 = await clickTestBark();
  check('自定义直链：原样使用（隐私模式下也用）', t3.icon === 'https://example.com/me.png', t3.icon);
  // ---------- 关掉头像 ----------
  await page.evaluate(() => { Object.assign(SillyTavern.getContext().extensionSettings.ios_keep_alive_bark, { barkIcon: false, barkPrivacy: false }); });
  const t4 = await clickTestBark();
  check('关闭「通知显示角色头像」：不带 icon', !t4.icon, t4.icon || '无 icon');
  await page.evaluate(() => { Object.assign(SillyTavern.getContext().extensionSettings.ios_keep_alive_bark, { barkIcon: true, barkIconUrl: '', barkEnabled: false }); SillyTavern.getContext().saveSettingsDebounced(); });

  // ---------- 「刷新网页」菜单项 ----------
  await page.click('#options_button'); await page.waitForTimeout(500);
  const item = await page.evaluate(() => {
    const menu = document.querySelector('#options .options-content');
    const links = [...menu.querySelectorAll(':scope > a')];
    const last = links.at(-1);
    const ref = document.getElementById('option_regenerate');
    const cs = el => { const s = getComputedStyle(el); return [s.display, s.paddingTop, s.color, s.columnGap].join('|'); };
    return { lastId: last?.id, text: last?.textContent.trim(), tag: last?.tagName, hasSvg: !!last?.querySelector('svg'), sameStyle: last && ref ? cs(last) === cs(ref) : false, visible: !!last?.offsetParent };
  });
  check('「刷新网页」在输入框左侧菜单的最底部，<a> + SVG 图标，样式与「重新生成」一致',
    item.lastId === 'option_ka_reload' && item.text === '刷新网页' && item.tag === 'A' && item.hasSvg && item.sameStyle && item.visible, JSON.stringify(item));
  await page.locator('#options .options-content').screenshot({ path: process.env.SHOT || '/dev/null' }).catch(() => {});
  let reloaded = false; page.once('load', () => { reloaded = true; });
  await page.click('#option_ka_reload'); await page.waitForTimeout(3000);
  check('点「刷新网页」会重新加载页面', reloaded);

  await b.close();
  console.log(`\n头像与菜单：${pass} 通过，${fail} 失败`);
})();
