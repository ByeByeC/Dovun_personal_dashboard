import type { Server } from 'node:http';

export const registeredTestServers = new WeakMap<Function, Server>();

export function useSharedTestServer(app: Function, server: Server) {
  const address = server.address();
  if (!address || typeof address === 'string' || address.address !== '127.0.0.1') {
    throw new Error('Shared test server must already be bound to IPv4 loopback');
  }
  registeredTestServers.set(app, server);
}
