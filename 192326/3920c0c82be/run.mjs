import http from 'node:http';import fs from 'node:fs';import {spawn} from 'node:child_process';import {randomBytes} from 'node:crypto';
const root=process.cwd()+'/.artifacts/a2a-local';const port=38917,pport=38918;
const tok=randomBytes(16).toString('hex'),peer=randomBytes(16).toString('hex');
const write=(local)=>{fs.mkdirSync(root+'/state',{recursive:true});fs.writeFileSync(root+'/openclaw.json',JSON.stringify({gateway:{mode:'local',port,bind:'loopback',trustedProxies:['127.0.0.1','::1'],auth:{mode:'token',token:tok},controlUi:{enabled:false}},channels:{a2a:{enabled:true,...(local===undefined?{}:{localIngressOnly:local}),peers:{alpha:{token:peer}}}}},null,1));};
const env={...process.env,OPENCLAW_STATE_DIR:root+'/state',OPENCLAW_CONFIG_PATH:root+'/openclaw.json',OPENCLAW_HOME:root,OPENCLAW_SKIP_CRON:'1'};
for(const k of Object.keys(env))if(/API_KEY|TELEGRAM|DISCORD|SLACK/i.test(k))delete env[k];
const proxy=(hdrs)=>http.createServer((q,r)=>{const u=http.request({host:'127.0.0.1',port,path:q.url,method:q.method,headers:{...q.headers,...hdrs}},x=>{r.writeHead(x.statusCode,x.headers);x.pipe(r)});u.on('error',()=>{r.writeHead(502);r.end()});q.pipe(u)});
const p1=proxy({'x-forwarded-for':'198.51.100.20','x-forwarded-proto':'https','x-forwarded-host':'gw.example.test'}).listen(pport,'127.0.0.1');
const p2=proxy({'x-forwarded-prefix':''}).listen(pport+1,'127.0.0.1');
const rpc=(m,p)=>JSON.stringify({jsonrpc:'2.0',id:1,method:m,params:p});
const hit=async(label,base,path,o={})=>{const r=await fetch(base+path,o);const t=await r.text();let s=t.slice(0,160);console.log(`${label} | ${o.method??'GET'} ${path} | ${r.status} | ${s.replaceAll('\n',' ')}`)};
const run=async(local)=>{write(local);const log=fs.createWriteStream(root+`/gw-${local}.log`);
const g=spawn(process.execPath,['dist/entry.js','gateway','run'],{env});g.stdout.pipe(log);g.stderr.pipe(log);
const d=`http://127.0.0.1:${port}`;let ok=false;for(let i=0;i<120;i++){try{const r=await fetch(d+'/.well-known/agent-card.json');if(r.status===200||r.status===403){ok=true;break}}catch{}await new Promise(r=>setTimeout(r,1000))}
console.log(`\n== localIngressOnly=${local} pid ${g.pid} ready ${ok}`);
const J={'content-type':'application/json'},A={...J,authorization:'Bearer '+peer};
for(const [n,b] of [['direct IPv4',d],['trusted proxy',`http://127.0.0.1:${pport}`],['empty forwarding header',`http://127.0.0.1:${pport+1}`]]){
 await hit(n,b,'/healthz');await hit(n,b,'/.well-known/agent-card.json');await hit(n,b,'/.well-known/agent.json');
 await hit(n+' no token',b,'/a2a/v1',{method:'POST',headers:J,body:rpc('GetTask',{id:'missing'})});
 await hit(n+' peer token',b,'/a2a/v1',{method:'POST',headers:A,body:rpc('GetTask',{id:'missing'})});}
await hit('direct send',d,'/a2a/v1',{method:'POST',headers:A,body:rpc('SendMessage',{message:{role:'ROLE_USER',messageId:'m'+local,parts:[{text:'hello'}]},configuration:{returnImmediately:true}})});
try{await hit('direct IPv6',`http://[::1]:${port}`,'/.well-known/agent-card.json')}catch(e){console.log('direct IPv6 | not listening')}
g.kill();await new Promise(r=>g.once('exit',r));};
try{await run(true);await run(undefined)}finally{p1.close();p2.close()}
console.log('GWDONE');process.exit(0);
