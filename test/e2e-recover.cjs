// 补回测试：页面刷新 / 新开标签页后，服务器上的回复能补回聊天，且只出现一次、不被旧页面覆盖
const { chromium } = require('playwright');
let pass = 0, fail = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`); cond ? pass++ : fail++; };
const seq = t => { const ids = [...String(t).matchAll(/第(\d+)句/g)].map(m => +m[1]); return { n: ids.length, ok: ids.every((v, i) => v === i) }; };

async function openST(ctx) {
  const page = await ctx.newPage();
  await page.goto('http://127.0.0.1:8000/', { waitUntil: 'networkidle' });
  await page.waitForFunction(() => document.getElementById('ka_server_hint')?.textContent, null, { timeout: 60000 });
  await page.waitForTimeout(1500);
  for (let i = 0; i < 3; i++) { const ok = page.locator('dialog[open] .popup-button-ok:visible'); if (await ok.count()) { await ok.first().click(); await page.waitForTimeout(800); } }
  await enterChat(page);
  return page;
}
/** 进入第一个角色的聊天（页面停在欢迎页时等同于用户手动点开聊天，同样会触发补回检查） */
async function enterChat(page) {
  await page.evaluate(async () => {
    const c = SillyTavern.getContext();
    if (c.characterId === undefined) { await c.selectCharacterById(0); }
  });
  await page.waitForFunction(() => SillyTavern.getContext().characterId !== undefined && SillyTavern.getContext().onlineStatus !== 'no_connection', null, { timeout: 20000 }).catch(() => {});
}
async function setupApi(page) {
  await page.evaluate(async () => {
    const $ = window.jQuery;
    $('#main_api').val('openai').trigger('change');
    $('#chat_completion_source').val('custom').trigger('change');
    $('#custom_api_url_text').val('http://127.0.0.1:9001/v1').trigger('input');
    $('#custom_model_id').val('mock-n40-d150').trigger('input');
    $('#stream_toggle').prop('checked', true).trigger('change');
    await new Promise(r => setTimeout(r, 500));
    // 和日常使用一致：打开页面自动连 API、自动进入上次的聊天
    $('#auto-connect-checkbox').prop('checked', true).trigger('input').trigger('change');
    $('#auto-load-chat-checkbox').prop('checked', true).trigger('input').trigger('change');
    const c = SillyTavern.getContext();
    if (c.characterId === undefined) { await c.selectCharacterById(0); await new Promise(r => setTimeout(r, 1500)); }
    $('#api_button_openai').trigger('click');
  });
  await page.waitForFunction(() => SillyTavern.getContext().onlineStatus !== 'no_connection', null, { timeout: 20000 });
  await page.waitForTimeout(2500); // 等设置保存
}
/** 在聊天记录里找到这条用户消息之后的 AI 回复 */
const repliesAfter = (page, tag) => page.evaluate(tag => {
  const chat = SillyTavern.getContext().chat; const i = chat.findIndex(m => m.is_user && m.mes === tag);
  return { found: i >= 0, replies: i < 0 ? [] : chat.slice(i + 1).map(m => ({ is_user: m.is_user, mes: m.mes })) };
}, tag);
const fakeHidden = (page, hidden) => page.evaluate(h => {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => h });
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => h ? 'hidden' : 'visible' });
  document.dispatchEvent(new Event('visibilitychange'));
}, hidden);
const waitReply = (page, tag, ms = 25000) => page.waitForFunction(tag => {
  const chat = SillyTavern.getContext().chat; const i = chat.findIndex(m => m.is_user && m.mes === tag);
  return i >= 0 && /第39句/.test(chat[i + 1]?.mes || '');
}, tag, { timeout: ms }).then(() => true, () => false);
async function verifySaved(b, tag, label) {
  const ctx = await b.newContext(); const p = await openST(ctx); await p.waitForTimeout(3000);
  const r = await repliesAfter(p, tag);
  const s = r.replies.length === 1 ? seq(r.replies[0].mes) : { n: 0, ok: false };
  check(`${label}：重新打开后聊天记录里恰好 1 条完整回复`, r.found && r.replies.length === 1 && !r.replies[0].is_user && s.n === 40 && s.ok,
    `回复 ${r.replies.length} 条，${s.n}/40 段`);
  await ctx.close();
}

(async () => {
  const b = await chromium.launch();
  const ctx0 = await b.newContext(); const p0 = await openST(ctx0); await setupApi(p0); await ctx0.close();

  // ---------- 1. 生成中途刷新页面 ----------
  { const ctx = await b.newContext(); const page = await openST(ctx);
    const tag = `刷新测试-${Date.now()}`;
    await page.fill('#send_textarea', tag); await page.click('#send_but');
    await page.waitForTimeout(1500);
    await page.reload({ waitUntil: 'networkidle' }); await enterChat(page);
    const ok = await waitReply(page, tag);
    const r = await repliesAfter(page, tag);
    check('中途刷新：自动接上仍在生成的回复', ok && r.replies.length === 1, `回复 ${r.replies.length} 条`);
    await page.waitForTimeout(2000); await ctx.close();
    await verifySaved(b, tag, '中途刷新');
  }

  // ---------- 2. 原标签页切后台（连接断开、页面挂起），点通知新开标签页 ----------
  // iOS 上后台页面的连接会被掐断、JS 停住；这里用「切后台 + 断网」模拟。新标签页放在另一个浏览器环境里，不受断网影响
  { const ctxA = await b.newContext(); const pageA = await openST(ctxA);
    const tag = `新标签测试-${Date.now()}`;
    await pageA.fill('#send_textarea', tag); await pageA.click('#send_but');
    await pageA.waitForTimeout(1500);
    await fakeHidden(pageA, true); await pageA.waitForTimeout(300);
    await ctxA.setOffline(true);
    await pageA.evaluate(() => globalThis.__stKeepAlive.kickAll()); // 掐断已建立的连接（断网模拟切不断它）
    let savedByA = 0; pageA.on('request', r => { if (r.url().includes('/api/chats/save')) savedByA++; });
    await new Promise(r => setTimeout(r, 7000)); // 服务器上生成完成
    const before = await repliesAfter(pageA, tag);
    check('原标签页挂起期间：回复确实没收完（模拟有效）', !/第39句/.test(before.replies[0]?.mes || ''), `原标签页里 ${seq(before.replies[0]?.mes).n}/40 段`);
    const ctxB = await b.newContext(); const pageB = await openST(ctxB); // 点通知：Safari 新开标签页
    let claimed = false; pageB.on('request', r => { if (r.url().includes('/st-keep-alive/claim/')) claimed = true; });
    const okB = await waitReply(pageB, tag);
    check('新标签页：补回已完成的回复', okB && claimed);
    await pageB.waitForTimeout(2500); await ctxB.close();
    let reloaded = false; pageA.on('load', () => { reloaded = true; });
    await ctxA.setOffline(false);
    await fakeHidden(pageA, false);
    await pageA.waitForTimeout(6000);
    check('原标签页醒来：发现已被补回，自动刷新而不保存旧状态', reloaded && savedByA === 0, `刷新=${reloaded}，旧页面保存聊天 ${savedByA} 次`);
    await ctxA.close();
    await verifySaved(b, tag, '新标签页');
  }

  // ---------- 3. 正常收完：刷新后不重复补回 ----------
  { const ctx = await b.newContext(); const page = await openST(ctx);
    const tag = `正常测试-${Date.now()}`;
    await page.fill('#send_textarea', tag); await page.click('#send_but');
    const ok = await waitReply(page, tag); await page.waitForTimeout(2500);
    let replayed = false; page.on('request', r => { if (r.url().includes('/st-keep-alive/claim/')) replayed = true; });
    await page.reload({ waitUntil: 'networkidle' }); await enterChat(page); await page.waitForTimeout(5000);
    const r = await repliesAfter(page, tag);
    check('正常收完后刷新：不会重复补回', ok && !replayed && r.replies.length === 1, `回复 ${r.replies.length} 条`);
    await ctx.close();
  }

  await b.close();
  console.log(`\n补回：${pass} 通过，${fail} 失败`);
})();
