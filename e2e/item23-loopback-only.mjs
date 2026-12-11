// For the synthetic app, model and Vite processes. Browser isolation is
// handled separately by the stage 6 browser guard and deny-only proxy.
import dns from 'node:dns';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';

const allowed = new Set((process.env.DOVUN_ITEM23_LOOPBACK_PORTS ?? '').split(',').map(Number).filter(port => port > 0));
if (allowed.size !== 4) throw new Error('The isolated test requires four reserved loopback ports');
const blocked = () => Object.assign(new Error('Item 23 fixture blocked a connection outside its ports'), { code: 'ITEM23_NETWORK_DENIED' });
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const [first, second] = Array.isArray(args[0]) ? args[0] : args;
  const options = typeof first === 'object' && first !== null ? first : { port: first, host: second };
  if (options.path != null || options.host !== '127.0.0.1' || !allowed.has(Number(options.port))) throw blocked();
  return connect.apply(this, args);
};
for (const resolver of [dns, dns.promises]) {
  const lookup = resolver.lookup;
  resolver.lookup = function (hostname, ...args) {
    if (hostname !== '127.0.0.1') throw blocked();
    return lookup.call(this, hostname, ...args);
  };
}
syncBuiltinESMExports();
