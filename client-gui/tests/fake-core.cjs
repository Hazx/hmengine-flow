'use strict';
const fs=require('node:fs'); const http=require('node:http'); const net=require('node:net');
const args=process.argv.slice(2); const config=JSON.parse(fs.readFileSync(args[args.indexOf('-f')+1],'utf8'));
if(args.includes('-t'))process.exit(config['mixed-port'] ? 0 : 1);
const endpoint=config['external-controller-pipe']||config['external-controller-unix'];
const mixed=net.createServer(c=>c.end()); mixed.on('error',()=>process.exit(2));
mixed.listen(config['mixed-port'],'127.0.0.1');
http.createServer((req,res)=>{
 let body=''; req.on('data',p=>body+=p); req.on('end',()=>{
 if(req.url==='/version'){res.end(JSON.stringify({version:'fake'}));return;}
 if(req.url.includes('/delay?')){res.end(JSON.stringify({delay:47}));return;}
 if(req.url==='/proxies/FLOW'&&req.method==='PUT'){fs.writeFileSync(args[args.indexOf('-d')+1]+'/selected.json',body);res.writeHead(204);res.end();return;}
 if(req.url.startsWith('/configs')){const value=JSON.parse(body);JSON.parse(fs.readFileSync(value.path,'utf8'));res.writeHead(204);res.end();return;}
 res.writeHead(404);res.end();
 });
}).listen(endpoint);
if(process.env.HMFLOW_PARENT_WATCH==='1'){process.stdin.resume();process.stdin.on('end',()=>process.exit(0));}
