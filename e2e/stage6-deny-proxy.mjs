// Deny-by-default loopback proxy for the stage 6 acceptance run. Loopback
// origins are reached directly (bypass list); every other origin is refused
// here so a real browser has no sanctioned path off this machine.
import { createServer } from 'node:http';

const port = Number(process.env.STAGE6_PROXY_PORT ?? '4210');
const marker = 'dovun-loopback-proxy-denied';

const server = createServer((req, res) => {
  req.on('error', () => {});
  res.on('error', () => {});
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' }).end('ok');
    return;
  }
  console.log(JSON.stringify({ event: 'denied', method: req.method, url: req.url }));
  res.writeHead(403, { 'Content-Type': 'text/plain' }).end(marker);
});
server.on('connect', (req, socket) => {
  socket.on('error', () => {});
  console.log(JSON.stringify({ event: 'denied-connect', url: req.url }));
  socket.end('HTTP/1.1 405 Method Not Allowed\r\n\r\n');
});
server.on('clientError', (_error, socket) => socket.destroy());
server.listen(port, '127.0.0.1', () => {
  console.log(`stage6 deny-only proxy listening on http://127.0.0.1:${port}`);
});
