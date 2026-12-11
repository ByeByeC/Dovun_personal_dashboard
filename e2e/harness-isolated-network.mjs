import dns from 'node:dns';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';

const host = '127.0.0.1';

// Installed in the fixture process before importing Dovun. Both fetch/Undici
// and node:http(s) ultimately open Node TCP sockets here, including redirects.
export function installFixtureNetwork() {
  const ports = new Set();
  const denied = () => Object.assign(new Error('Harness fixture blocked a connection outside this run'), {
    code: 'HARNESS_FIXTURE_NETWORK_DENIED',
  });
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    // net.connect passes Node's normalized [options, callback] argument.
    const [first, second] = Array.isArray(args[0]) ? args[0] : args;
    const options = typeof first === 'object' && first !== null ? first : { port: first, host: second };
    if (options.path != null || options.host !== host || !ports.has(Number(options.port))) throw denied();
    return connect.apply(this, args);
  };

  // Dovun also performs explicit DNS lookups before opening some sockets.
  for (const resolver of [dns, dns.promises]) {
    const lookup = resolver.lookup;
    resolver.lookup = function (name, ...args) {
      if (name !== host) throw denied();
      return lookup.call(this, name, ...args);
    };
  }
  syncBuiltinESMExports();

  return async (handler) => {
    const server = createServer(handler);
    server.listen(0, host);
    await once(server, 'listening');
    const { port } = server.address();
    ports.add(port);
    return {
      server,
      origin: `http://${host}:${port}`,
      close() {
        ports.delete(port);
        const closed = once(server, 'close');
        server.close();
        server.closeAllConnections();
        return closed;
      },
    };
  };
}
