import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';

// 一次性会合。它只知道两段协商信息和临时中继凭据，不代理业务帧。
export async function coordinate({ script, offer, iceServers, onAnswer }) {
  const ticket = randomBytes(32).toString('base64url');
  const expiresAt = Date.now() + 15_000;
  let next = '/offer';
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; connect-src 'self'");
    const send = (status, body, mime = 'text/plain') => {
      res.writeHead(status, { 'Content-Type': mime });
      res.end(body);
    };
    if ('http://' + req.headers.host !== origin) return send(403);
    if (req.method === 'GET' && req.url === '/') {
      return send(200, '<!doctype html><meta charset=utf-8><script src="/probe.js"></script>', 'text/html');
    }
    if (req.method === 'GET' && req.url === '/probe.js') return send(200, script, 'text/javascript');
    if (req.method !== 'POST' || req.headers.origin !== origin || req.headers['x-probe-ticket'] !== ticket ||
        Date.now() >= expiresAt || req.url !== next) return send(403);
    if (next === '/offer') {
      next = '/answer';
      return send(200, JSON.stringify({ offer, iceServers }), 'application/json');
    }
    next = null;
    try {
      let sdp = '', size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 16_384) return send(413);
        sdp += chunk.toString();
      }
      const candidates = sdp.split(/\r?\n/).filter(line => line.startsWith('a=candidate:'));
      if (!candidates.every(line => line.split(' ')[4] === '127.0.0.1')) return send(403);
      await onAnswer({ type: 'answer', sdp });
      send(204);
    } catch {
      send(400);
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  return { ticket, origin, close() { server.close(); server.closeAllConnections(); } };
}
