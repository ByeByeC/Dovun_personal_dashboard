import { createPathMetrics, type PathReport } from './path-metrics.js';
import { DIRECT_WINDOW_MS, pipeEndpoint } from '../../../server/src/mobile-access/phone-pipe.js';
import { roomId } from '../../../server/src/mobile-access/handshake.js';
import {
  CHANNEL, DIRECT_UNAVAILABLE, NEGOTIATION_MS, PIPE_PATH, SIGNAL_LIMIT, ROOM_NOT_FOUND, binding, loopbackSdp, pilotSdp, parseSignal, signalUrl, wrapDataChannel,
  type MobileChannel, type SignalFrame,
} from '../../../server/src/mobile-access/signaling.js';

export type { MobileChannel } from '../../../server/src/mobile-access/signaling.js';

// The public Web app and the legacy phone page use the same registered
// signaling path. Never include the current route or invitation in a dial.
function transportEntry() {
  return location.protocol === 'https:' && (location.pathname === '/' || location.pathname === '/index.html')
    ? location.origin + PIPE_PATH : location.href;
}

type Observe = (report: PathReport) => void;
type BrowserChannel = MobileChannel & { readPipeBytes?: () => { sent: number; received: number } };
function socketFor(path: 'signal' | 'pipe', route?: string) {
  const url = signalUrl(transportEntry(), path);
  if (route === undefined) return new WebSocket(url);
  if (url.protocol !== 'wss:') throw Error('INVALID_ROUTE');
  return new WebSocket(url, 'dovun.v1.' + roomId.parse(route));
}
function dial(room: string, signal: AbortSignal, observe?: Observe, relay = false, route?: string): Promise<MobileChannel> {
  const pilot = location.protocol === 'https:';
  const network = pilot && new URL(transportEntry()).pathname === PIPE_PATH;
  const sanitize = pilot ? pilotSdp : loopbackSdp;
  return new Promise((resolve, reject) => {
    const ws = socketFor('signal', route);
    let sampling: ReturnType<typeof setInterval> | undefined;
    const timeout = setTimeout(() => fail(answered && !relayed ? 'DIRECT_FAILED' : 'NEGOTIATION_TIMEOUT'), network ? DIRECT_WINDOW_MS : NEGOTIATION_MS);
    let relayed = false;
    let peer: RTCPeerConnection | undefined;
    let channel: MobileChannel | undefined;
    let answered = false;
    let closed = false;
    function stop() {
      if (closed) return;
      closed = true;
      clearTimeout(timeout);
      clearInterval(sampling);
      signal.removeEventListener('abort', abort);
      ws.close();
      peer?.close();
    }
    function fail(reason = 'NEGOTIATION_FAILED') {
      if (closed) return;
      if (channel) return channel.close();
      stop();
      reject(Error(reason));
    }
    function abort() { fail('ABORTED'); }
    signal.addEventListener('abort', abort, { once: true });
    ws.onopen = () => {
      if (!closed) ws.send(JSON.stringify({ type: 'dial', room, ...(relay && { relay: true }) }));
    };
    ws.onclose = event => {
      if (!peer && event.code === ROOM_NOT_FOUND) return fail('ROOM_NOT_FOUND');
      if (!peer && network && event.code === DIRECT_UNAVAILABLE) return fail('DIRECT_FAILED');
      if (!peer && event.code === 1008) return fail('SIGNAL_REJECTED');
      if (!channel && (!answered || event.code !== 1000)) fail(peer ? 'NEGOTIATION_FAILED' : 'SIGNAL_UNAVAILABLE');
    };
    ws.onerror = () => { if (!channel) fail('SIGNAL_UNAVAILABLE'); };
    ws.onmessage = event => {
      if (closed || signal.aborted) return;
      try {
        const frame = parseSignal(event.data, pilot);
        if (peer || frame.type !== 'offer' || (relay && !frame.ice)) return fail();
        relayed = !!frame.ice;
        if (network && !globalThis.RTCPeerConnection) return fail('DIRECT_FAILED');
        peer = new RTCPeerConnection({
          iceServers: frame.ice ? [frame.ice] : [], iceTransportPolicy: frame.ice ? 'relay' : 'all',
        });
        void answer(peer, frame).catch(() => fail());
      } catch { fail(); }
    };

    async function answer(pc: RTCPeerConnection, offer: Extract<SignalFrame, { type: 'offer' }>) {
      pc.onconnectionstatechange = () => {
        if (['disconnected', 'failed', 'closed'].includes(pc.connectionState)) {
          fail(answered && !relayed ? 'DIRECT_FAILED' : 'NEGOTIATION_FAILED');
        }
      };
      pc.ondatachannel = ({ channel: raw }) => {
        if (closed || channel || raw.label !== CHANNEL || !raw.ordered) return fail();
        const opened = () => {
          if (closed || channel) return fail();
          try {
            const wrapped = wrapDataChannel(raw, binding(pc.remoteDescription, pc.localDescription), stop);
            channel = wrapped.channel;
            raw.onmessage = event => wrapped.deliver(event.data);
            clearTimeout(timeout);
            if (pilot && observe) {
              const meter = createPathMetrics(pc);
              const sample = () => void meter.sample().then(report => { if (!closed) observe(report); }).catch(() => {});
              sampling = setInterval(sample, 3000);
              sample();
            }
            resolve(channel);
          } catch { fail(); }
        };
        raw.onclose = raw.onerror = () => fail();
        if (raw.readyState === 'open') opened();
        else raw.onopen = opened;
      };
      await pc.setRemoteDescription({ type: 'offer', sdp: sanitize(offer.sdp).sdp });
      if (closed) return;
      const answer = await pc.createAnswer();
      if (closed) return;
      await pc.setLocalDescription(answer);
      if (closed) return;
      function sendAnswer() {
        if (closed || answered || pc.iceGatheringState !== 'complete') return;
        try {
          if (!pc.localDescription || ws.readyState !== WebSocket.OPEN) return fail();
          const { sdp } = sanitize(pc.localDescription.sdp, { local: true, answer: !offer.ice });
          ws.send(JSON.stringify({ type: 'answer', id: offer.id, sdp }));
          answered = true;
        } catch { fail(); }
      }
      pc.onicegatheringstatechange = sendAnswer;
      sendAnswer();
    }
  });
}

export async function connectMobile(room: string, signal: AbortSignal, observe?: Observe, route?: string): Promise<BrowserChannel> {
  if (!roomId.safeParse(room).success) throw Error('INVALID_ROOM');
  for (let attempt = 0; ; attempt++) {
    if (signal.aborted) throw Error('ABORTED');
    try { return await dial(room, signal, observe, false, route); }
    catch (error) {
      if (!signal.aborted && location.protocol === 'https:' && new URL(transportEntry()).pathname === PIPE_PATH && error instanceof Error &&
          ['DIRECT_FAILED', 'NEGOTIATION_TIMEOUT', 'NEGOTIATION_FAILED'].includes(error.message)) {
        return openPipe(room, signal, route);
      }
      if (!signal.aborted && location.protocol === 'https:' && error instanceof Error && error.message === 'DIRECT_FAILED') {
        // Only a valid, answered direct offer may spend one relay allocation.
        return dial(room, signal, observe, true, route);
      }
      if (attempt >= 2 || signal.aborted || !(error instanceof Error) ||
          !['ROOM_NOT_FOUND', 'SIGNAL_UNAVAILABLE'].includes(error.message)) {
        throw error;
      }
    }
    await new Promise<void>(resolve => {
      const timer = setTimeout(done, 200 * 2 ** attempt);
      function done() {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      }
      signal.addEventListener('abort', done, { once: true });
    });
  }
}

// The relay rendezvous is separate from ICE. Reuse exactly the same signed
// device proof above this channel, including for a first scan.
function openPipe(room: string, signal: AbortSignal, route?: string): Promise<BrowserChannel> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(Error('ABORTED'));
    const socket = socketFor('pipe', route);
    let reason = 'RELAY_UNAVAILABLE';
    // Only ASCII relay frames, including the end-to-end handshake, pass between
    // peers. The service handles dial and ready locally. Keep no frame contents.
    let sent = 0, received = 0;
    const link = pipeEndpoint('browser', room, text => {
      if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > SIGNAL_LIMIT * 4) throw Error('CHANNEL_BUSY');
      socket.send(text);
      sent += text.length;
    }, () => {
      signal.removeEventListener('abort', link.close);
      socket.close();
      reject(Error(signal.aborted ? 'ABORTED' : reason));
    }, channel => resolve({ ...channel, readPipeBytes: () => ({ sent, received }) }));
    signal.addEventListener('abort', link.close, { once: true });
    socket.onopen = () => {
      if (!signal.aborted) socket.send(JSON.stringify({ dial: room }));
    };
    socket.onmessage = event => {
      if (typeof event.data === 'string' && event.data !== 'ready') received += event.data.length;
      link.receive(event.data);
    };
    socket.onerror = link.close;
    socket.onclose = event => {
      if (event.code === ROOM_NOT_FOUND) reason = 'ROOM_NOT_FOUND';
      link.close();
    };
  });
}
