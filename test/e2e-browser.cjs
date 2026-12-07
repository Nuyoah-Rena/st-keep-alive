const { chromium } = require('playwright');
let pass=0, fail=0; const check=(name,cond,extra='')=>{ console.log(`${cond?'PASS':'FAIL'}  ${name}${extra?'  — '+extra:''}`); cond?pass++:fail++; };
const seq = t => { const ids=[...String(t).matchAll(/第(\d+)句/g)].map(m=>+m[1]); return {n:ids.length, ok:ids.every((v,i)=>v===i)}; };
async function openST(ctx, beforeLoad) {
  const page = await ctx.newPage(); if (beforeLoad) await beforeLoad(page);
  await page.goto('http://127.0.0.1:8000/', { waitUntil: 'networkidle' });
  await page.waitForFunction(() => document.getElementById('ka_server_hint')?.textContent, null, {timeout:60000});
  await page.waitForTimeout(1500);
  // 关闭首次启动的欢迎弹窗
  for (let i=0;i<3;i++){ const ok = page.locator('dialog[open] .popup-button-ok:visible'); if (await ok.count()) { await ok.first().click(); await page.waitForTimeout(800); } }
  return page;
}
async function setupApi(page, model) {
  await page.evaluate(async (model) => {
    const $ = window.jQuery;
    $('#main_api').val('openai').trigger('change');
    $('#chat_completion_source').val('custom').trigger('change');
    $('#custom_api_url_text').val('http://127.0.0.1:9001/v1').trigger('input');
    $('#custom_model_id').val(model).trigger('input');
    $('#stream_toggle').prop('checked', true).trigger('change');
    await new Promise(r=>setTimeout(r,500));
    const c = SillyTavern.getContext();
    await c.selectCharacterById(0); await new Promise(r=>setTimeout(r,1500));
  }, model);
}
async function send(page, text) {
  await page.fill('#send_textarea', text); await page.click('#send_but');
}
const lastMes = page => page.evaluate(() => { const c=SillyTavern.getContext().chat; const m=c[c.length-1]; return {mes:m?.mes, is_user:m?.is_user, len:c.length}; });

(async () => {
  const b = await chromium.launch();
  // ---------- A. 界面真实发送 + 中途断网 4 秒 ----------
  { const ctx = await b.newContext(); const page = await openST(ctx);
    const errors=[]; page.on('pageerror', e=>errors.push(e.message));
    const toastErr = () => page.evaluate(()=>[...document.querySelectorAll('.toast-error')].map(e=>e.textContent));
    check('扩展加载并检测到服务端插件', (await page.textContent('#ka_server_hint')).includes('✅'));
    await setupApi(page, 'mock-n40-d150');
    const hosted=[]; page.on('request', r=>{ if(r.url().includes('/st-keep-alive/submit')) hosted.push(r.url()); });
    await send(page, '你好');
    let streamReqsA = 0; page.on('request', r => { if (r.url().includes('/st-keep-alive/stream/')) streamReqsA++; });
    await page.waitForTimeout(1500); await ctx.setOffline(true);
    await page.evaluate(() => globalThis.__stKeepAlive.kickAll()); // 断网模拟切不断已建立的连接，手动掐断
    await page.waitForTimeout(4000); await ctx.setOffline(false);
    await page.waitForFunction(() => /第39句/.test(SillyTavern.getContext().chat.at(-1)?.mes || ''), null, {timeout:30000}).catch(()=>{});
    await page.waitForTimeout(1500);
    const m = await lastMes(page); const s = seq(m.mes);
    check('界面发送走了服务端托管', hosted.length===1);
    check('界面发送 + 中途断网 4 秒：回复完整写入聊天', !m.is_user && s.n===40 && s.ok && streamReqsA >= 2, `${s.n}/40 段，有序=${s.ok}，断开后重连 ${streamReqsA - 1} 次`);
    check('无报错弹窗 / 页面异常', (await toastErr()).length===0 && errors.length===0, JSON.stringify([...(await toastErr()), ...errors]).slice(0,200));
    // ---------- B. 点停止按钮 ----------
    const abortReqs=[]; page.on('request', r=>{ if(r.url().includes('/st-keep-alive/abort/')) abortReqs.push(1); });
    await send(page, '再来'); await page.waitForTimeout(1500);
    await page.click('#mes_stop'); await page.waitForTimeout(1500);
    const m2 = await lastMes(page); const s2 = seq(m2.mes);
    check('点停止：通知服务器中止，保留已生成部分，无报错', abortReqs.length===1 && s2.n>0 && s2.n<40 && (await toastErr()).length===0, `停止时已有 ${s2.n} 段`);
    // ---------- C. 长非流式：202 不空转 ----------
    let streamReqs=0; page.on('request', r=>{ if(r.url().includes('/st-keep-alive/stream/')) streamReqs++; });
    const t0=Date.now();
    const res = await page.evaluate(async () => {
      const c=SillyTavern.getContext();
      const r = await fetch('/api/backends/chat-completions/generate',{method:'POST',headers:c.getRequestHeaders(),
        body:JSON.stringify({chat_completion_source:'custom',custom_url:'http://127.0.0.1:9001/v1',model:'mock-n40-d800',stream:false,messages:[{role:'user',content:'x'}]})});
      return (await r.json()).choices[0].message.content;
    });
    check('长非流式（32 秒）：结果完整，轮询不空转', seq(res).n===40 && streamReqs<=3, `${((Date.now()-t0)/1000).toFixed(1)}s 内 /stream 请求 ${streamReqs} 次`);
    await ctx.close();
  }
  // ---------- D. 启动时检测失败 → 重新联网后自动恢复 ----------
  { const ctx = await b.newContext(); let block=true;
    const page = await openST(ctx, p => p.route('**/st-keep-alive/ping', r => block ? r.abort() : r.continue()));
    const before = await page.textContent('#ka_server_hint');
    block=false; await page.evaluate(()=>window.dispatchEvent(new Event('online'))); await page.waitForTimeout(1500);
    const mid = await page.textContent('#ka_server_hint'); console.log('   立即重试（10 秒节流内）:', mid.slice(0,12));
    await page.waitForTimeout(10000); await page.evaluate(()=>window.dispatchEvent(new Event('online'))); await page.waitForTimeout(1500);
    const after = await page.textContent('#ka_server_hint');
    console.log('   启动时:', before.slice(0,12), ' 10 秒后再次联网:', after.slice(0,12));
    check('启动检测失败后，重新联网自动恢复托管', before.includes('❌') && after.includes('✅'));
    await ctx.close();
  }
  await b.close();
  console.log(`\n浏览器：${pass} 通过，${fail} 失败`);
})();
