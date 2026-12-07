// 服务端 E2E：直接按前端协议调用插件
const B='http://127.0.0.1:8000', P=B+'/api/plugins/st-keep-alive';
const r0 = await fetch(B+'/csrf-token'); const cookie = r0.headers.getSetCookie().map(c=>c.split(';')[0]).join('; ');
const {token} = await r0.json(); const H={'content-type':'application/json','x-csrf-token':token,cookie};
const sleep = ms => new Promise(r=>setTimeout(r,ms));
let pass=0, fail=0; const check=(name,cond,extra='')=>{ console.log(`${cond?'PASS':'FAIL'}  ${name}${extra?'  — '+extra:''}`); cond?pass++:fail++; };
const barkLog = async () => (await import('node:fs')).readFileSync(process.env.MOCKLOG,'utf8').split('\n').filter(l=>l.startsWith('BARK'));
const notify=(tag)=>({enabled:true,onlyHidden:true,previewLen:24,charName:tag,bark:{server:'http://127.0.0.1:9002',key:'K'}});
const base={chat_completion_source:'custom',custom_url:'http://127.0.0.1:9001/v1',model:'mock-n40-d150',messages:[{role:'user',content:'hi'}]};
const submit = async (gen, tag, clientId) => (await (await fetch(P+'/submit',{method:'POST',headers:H,body:JSON.stringify({target:'/api/backends/chat-completions/generate',body:JSON.stringify(gen),notify:notify(tag),clientId})})).json()).taskId;
const vis = (clientId, hidden) => fetch(P+'/visibility',{method:'POST',headers:H,body:JSON.stringify({clientId,hidden})});
const seq = t => { const ids=[...t.matchAll(/第(\d+)句/g)].map(m=>+m[1]); return {n:ids.length, ok:ids.every((v,i)=>v===i)}; };
const hasBark = async tag => (await barkLog()).some(l=>l.includes(`"title":"${tag}`));

// 1. 断线续传
{ await vis('phone',true);
  const id = await submit({...base,stream:true},'T1续传','phone');
  const ac=new AbortController(); const r=await fetch(`${P}/stream/${id}?offset=0`,{headers:H,signal:ac.signal}); const rd=r.body.getReader();
  const parts=[]; let off=0; const t0=Date.now(); while(Date.now()-t0<1000){const {value,done}=await rd.read(); if(done)break; parts.push(value); off+=value.length;}
  ac.abort(); await sleep(6500);
  const r2=await fetch(`${P}/stream/${id}?offset=${off}`,{headers:H}); parts.push(new Uint8Array(await r2.arrayBuffer()));
  const t=Buffer.concat(parts).toString(); const s=seq(t);
  check('断线续传：内容完整且有序', s.n===40 && s.ok && t.includes('[DONE]'), `断开于 ${off} 字节，续传后 ${s.n}/40 段`);
  await sleep(300); check('后台完成后推送 Bark 且带预览', (await barkLog()).some(l=>l.includes('T1续传 回复了') && l.includes('第0句')));
}
// 2. 多设备：手机切后台(连接半死仍挂着)，电脑在前台 → 仍应推送
{ await vis('phone2',false);
  const id = await submit({...base,stream:true},'T2多设备','phone2');
  const ac=new AbortController(); fetch(`${P}/stream/${id}`,{headers:H,signal:ac.signal}).then(r=>r.body.getReader().read()).catch(()=>{}); // 模拟手机那条“半死”连接一直挂着
  await sleep(300); await vis('phone2',true); await sleep(200); await vis('desktop',false); // 电脑后上报“前台”，不应覆盖手机
  await sleep(6500); ac.abort();
  check('多设备：电脑前台不覆盖手机后台状态，照常推送', await hasBark('T2多设备'));
}
// 3. 前台且在线 → 不推送
{ await vis('phone3',false);
  const id = await submit({...base,stream:true},'T3前台','phone3');
  const t = await (await fetch(`${P}/stream/${id}`,{headers:H})).text(); await sleep(300);
  check('前台且一直在线：不推送', seq(t).n===40 && !(await hasBark('T3前台')));
}
// 4. 前台上报但连接全断（上报没来得及发 / 被杀）→ 兜底推送
{ await vis('phone4',false);
  const id = await submit({...base,stream:true},'T4兜底','phone4');
  await sleep(6500);
  check('无上报但无活跃连接：兜底推送', await hasBark('T4兜底'));
}
// 5. 手动停止
{ const id = await submit({...base,stream:true},'T5停止','phone');
  await sleep(800); await fetch(`${P}/abort/${id}`,{method:'POST',headers:H});
  const m = await (await fetch(`${P}/meta/${id}`,{headers:H})).json(); await sleep(300);
  check('手动停止：任务中止且不推送', m.status==='aborted' && !(await hasBark('T5停止')), `status=${m.status}`);
}
// 6. 上游报错
{ const id = await submit({...base,custom_url:'http://127.0.0.1:9999/v1',stream:false},'T6报错','phone');
  const r = await fetch(`${P}/stream/${id}`,{headers:H}); const body=await r.text(); await sleep(300);
  check('上游报错：传回真实状态码 + 推送失败通知', r.headers.get('x-ka-status')==='502' && body.includes('error') && await hasBark('T6报错'), `X-KA-Status=${r.headers.get('x-ka-status')}`);
}
// 7. 长非流式（32s > 25s）：先拿到 202，再等到结果
{ const id = await submit({...base,model:'mock-n40-d800',stream:false},'T7非流式','phone');
  const t0=Date.now(); let n202=0, r;
  for(;;){ r=await fetch(`${P}/stream/${id}`,{headers:H}); if(r.status!==202)break; n202++; await sleep(300); }
  const j = JSON.parse(await r.text()); const s=seq(j.choices[0].message.content);
  check('长非流式：202 等待后拿到完整结果', n202>=1 && s.n===40, `收到 ${n202} 次 202，耗时 ${((Date.now()-t0)/1000).toFixed(1)}s`);
}
// 9. 隐私模式：完成通知用自定义文字，不含正文；失败通知照常显示原因、标题不带角色名
{ await vis('phone9',true);
  const sub = async (gen, tag, privacy) => (await (await fetch(P+'/submit',{method:'POST',headers:H,body:JSON.stringify({target:'/api/backends/chat-completions/generate',body:JSON.stringify(gen),notify:{...notify(tag),privacy},clientId:'phone9'})})).json()).taskId;
  await sub({...base,stream:true},'秘密角色',{title:'备忘录',body:'{{char}} 提醒你喝水'});
  await sleep(6800);
  const line = (await barkLog()).find(l=>l.includes('"title":"备忘录"')) || '';
  check('隐私模式：完成通知显示自定义文字、不含正文', line.includes('秘密角色 提醒你喝水') && !line.includes('第0句'), line.replace(/^BARK POST \/push /,''));
  await sub({...base,custom_url:'http://127.0.0.1:9999/v1',stream:false},'秘密角色2',{title:'x',body:'y'});
  await sleep(800);
  const fl = (await barkLog()).find(l=>l.includes('生成失败') && l.includes('9999')&& l.includes('"title":"SillyTavern')) || '';
  check('隐私模式：失败通知照常显示原因、标题不带角色名', !!fl && !fl.includes('秘密角色2'), fl.replace(/^BARK POST \/push /,'').slice(0,90));
}
// 8. 安全
{ const st = (await fetch(P+'/submit',{method:'POST',headers:H,body:JSON.stringify({target:'/api/backends/../users/x',body:'{}'})})).status;
  const st2 = (await fetch(`${P}/stream/00000000-0000-0000-0000-000000000000`,{headers:H})).status;
  check('非法路径被拒 / 不存在的任务 404', st===400 && st2===404, `${st} / ${st2}`);
}
console.log(`\n服务端：${pass} 通过，${fail} 失败`);
