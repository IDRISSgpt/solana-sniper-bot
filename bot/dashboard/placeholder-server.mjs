import http from 'http';
const srv = http.createServer((req,res)=>{ res.end('ok'); });
srv.listen(3000, '127.0.0.1', ()=> console.log('placeholder server listening on 127.0.0.1:3000'));
