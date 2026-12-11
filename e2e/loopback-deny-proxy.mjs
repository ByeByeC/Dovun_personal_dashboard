// Deny-by-default loopback proxy for isolated acceptance runs. Loopback is
// reached directly through the browser bypass list; anything else is refused.
import { createServer } from 'node:http';

const port = Number(process.env.DENY_PROXY_PORT ?? process.env.STAGE6_PROXY_PORT ?? '4210');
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
  console.log(`loopback deny-only proxy listening on http://127.0.0.1:${port}`);
});
