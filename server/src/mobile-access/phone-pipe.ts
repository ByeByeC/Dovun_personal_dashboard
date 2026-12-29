import { startRelayChannel } from './relay-channel.js';
import type { PairChannel } from './handshake.js';

export const DIRECT_WINDOW_MS = 3500;
export const PIPE_SETUP_MS = 12_000;

// WebSocket carries no task-level framing. Only the two end points see
// plaintext, and the normal invitation + signed challenge still runs first.
export function pipeEndpoint(side: 'desktop' | 'browser', room: string, send: (text: string) => void,
  stop: () => void, onOpen: (channel: PairChannel) => void) {
  let ended = false;
  let transport: ReturnType<typeof startRelayChannel> | undefined;
  const timeout = setTimeout(close, PIPE_SETUP_MS);
  function close() {
    if (ended) return;
    ended = true;
    clearTimeout(timeout);
    transport?.close();
    stop();
  }
  function receive(text: unknown) {
    if (ended) return;
    try {
      if (typeof text !== 'string') return close();
      if (transport) return transport.receive(text);
      if (text !== 'ready') return close();
      transport = startRelayChannel(side, room, { close, send }, channel => {
        if (ended) return channel.close();
        clearTimeout(timeout);
        onOpen(channel);
      });
    } catch { close(); }
  }
  return { close, receive };
}
