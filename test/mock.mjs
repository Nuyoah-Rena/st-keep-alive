import http from 'node:http';
const NN = Number(process.env.N || 40), DD = Number(process.env.DELAY || 150);
http.createServer(async (req, res) => {
  let body=''; for await (const c of req) body+=c;
  console.log('MOCK', req.method, req.url);
  if (req.url.includes('/models')) { res.setHeader('content-type','application/json'); return res.end(JSON.stringify({data:[{id:'mock'}]})); }
  const j = body ? JSON.parse(body) : {};
  const mm = /n(\d+)-d(\d+)/.exec(j.model||''); const N = mm ? +mm[1] : NN, DELAY = mm ? +mm[2] : DD;
  if (!j.stream) { await new Promise(r=>setTimeout(r, N*DELAY)); res.setHeader('content-type','application/json');
    return res.end(JSON.stringify({choices:[{message:{role:'assistant',content:Array.from({length:N},(_,i)=>`第${i}句。`).join('')}}]})); }
  res.writeHead(200, {'content-type':'text/event-stream'});
  for (let i=0;i<N;i++){ res.write(`data: ${JSON.stringify({choices:[{delta:{content:`第${i}句。`}}]})}\n\n`); await new Promise(r=>setTimeout(r,DELAY)); }
  res.end('data: [DONE]\n\n');
}).listen(9001);
http.createServer(async (req,res)=>{ let b=''; for await (const c of req) b+=c; console.log('BARK', req.method, req.url, b); res.setHeader('content-type','application/json'); res.end('{"code":200}'); }).listen(9002);
