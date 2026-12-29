import { RTCPeerConnection } from 'werift';
import { WebSocket } from 'ws';
import { pipeEndpoint } from './phone-pipe.js';
import { MAX_MOBILE_FRAME_BYTES } from './protocol.js';
import {
  CHANNEL, NEGOTIATION_MS, SIGNAL_LIMIT, binding, loopbackSdp, pilotEndpoint, pilotSdp, parseSignal,
  PIPE_PATH, pipeRequest, roomsSchema, signalUrl, wrapDataChannel, type MobileChannel, type SignalFrame,
} from './signaling.js';

export type { MobileChannel } from './signaling.js';
type Pending = { room: string; cancel(): void; answer(sdp: string): void };
const heartbeatLimit = 35_000;
const fastRetries = 6;

// A provisioned desktop authenticates to the same origin as its mobile page.
// The isolated /mobile.html probe still has no access to the workspace relay.
type Pilot = { token: string; stun?: string; ca?: Buffer; udp4?: string; automatic?: boolean };
export function listenMobile(webUrl: string, onOpen: (room: string, channel: MobileChannel) => void, pilot?: Pilot) {
  const origin = new URL(webUrl);
  if ((origin.protocol === 'https:') !== !!pilot || origin.username || origin.password || origin.search || origin.hash ||
      (pilot && (!/^[a-f0-9]{64}$/.test(pilot.token) || !['/mobile.html', PIPE_PATH].includes(origin.pathname) ||
        (pilot.stun !== undefined && !pilotEndpoint(pilot.stun, true))))) throw Error('INVALID_PILOT');
  const url = signalUrl(webUrl);
  const network = !!pilot && origin.pathname === PIPE_PATH;
  const options = {
    ...(pilot && { headers: { Authorization: (pilot.automatic ? 'Dovun ' : 'Bearer ') + pilot.token },
      ca: pilot.ca, rejectUnauthorized: true }),
    origin: origin.origin, maxPayload: SIGNAL_LIMIT, perMessageDeflate: false, handshakeTimeout: 5000,
  };
  const sanitize = pilot ? pilotSdp : loopbackSdp;
  const pending = new Map<string, Pending>();
  const channels = new Set<MobileChannel>();
  let rooms: string[] = [];
  let socket: WebSocket | undefined;
  let retry: NodeJS.Timeout | undefined;
  let failures = 0;
  let established = false;
  let lostRegistration = false;
  let awaiting = 0;
  let acknowledgement: NodeJS.Timeout | undefined;
  function clearRegistration() {
    clearTimeout(acknowledgement);
    awaiting = 0;
  }
  let stopped = false;
  let slow: NodeJS.Timeout | undefined;
  function pipe(id: string, room: string) {
    if (!network || !rooms.includes(room) || pending.has(id) || pending.size >= 8 || channels.size >= 40) return;
    const ws = new WebSocket(signalUrl(webUrl, 'pipe'), options);
    let channel: MobileChannel | undefined;
    let heartbeat: NodeJS.Timeout | undefined;
    const endpoint = pipeEndpoint('desktop', room, text => {
      if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > 4 * SIGNAL_LIMIT) throw Error('CHANNEL_BUSY');
      ws.send(text);
    }, () => {
      clearTimeout(heartbeat);
      pending.delete(id);
      if (channel) channels.delete(channel);
      ws.terminate();
    }, opened => {
      if (stopped || !rooms.includes(room) || !pending.has(id)) return opened.close();
      channel = opened;
      pending.delete(id);
      channels.add(channel);
      onOpen(room, channel);
    });
    pending.set(id, { room, cancel: endpoint.close, answer: endpoint.close });
    ws.on('open', () => ws.send(JSON.stringify({ join: id })));
    ws.on('ping', () => {
      clearTimeout(heartbeat);
      heartbeat = setTimeout(endpoint.close, heartbeatLimit);
    });
    ws.on('message', (bytes, binary) => binary ? endpoint.close() : endpoint.receive(bytes.toString('utf8')));
    ws.on('close', endpoint.close);
    ws.on('error', endpoint.close);
  }

  function send(ws: WebSocket, frame: SignalFrame) {
    if (ws !== socket || ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > SIGNAL_LIMIT * 4) return false;
    ws.send(JSON.stringify(frame));
    if (pilot?.automatic && frame.type === 'listen' && ++awaiting === 1) {
      // An invitation may be added while the initial resume room is still
      // being registered. Wait for all ordered acknowledgements before QR.
      acknowledgement = setTimeout(() => ws.terminate(), 5000);
    }
    return true;
  }

  function call(ws: WebSocket, id: string, room: string) {
    if (!rooms.includes(room) || pending.has(id) || pending.size >= 8 || channels.size >= 40) {
      send(ws, { type: 'cancel', id });
      return;
    }
    const peer = new RTCPeerConnection({
      iceServers: pilot?.stun ? [{ urls: pilot.stun }] : [], iceUseDefaultStunServer: false, iceUseIpv6: false,
      ...(!pilot || pilot.udp4 ? { iceInterfaceAddresses: { udp4: pilot?.udp4 ?? '127.0.0.1' } } : {}), certificateScope: 'standard',
      maxMessageSize: MAX_MOBILE_FRAME_BYTES,
    });
    const raw = peer.createDataChannel(CHANNEL);
    let channel: MobileChannel | undefined;
    let closed = false;
    let answered = false;
    const timeout = setTimeout(cancel, NEGOTIATION_MS);
    function stop() {
      if (closed) return;
      closed = true;
      clearTimeout(timeout);
      pending.delete(id);
      if (channel) channels.delete(channel);
      void peer.close().catch(() => {});
    }
    function cancel() {
      if (closed) return;
      if (channel) return channel.close();
      if (!answered) send(ws, { type: 'cancel', id });
      stop();
    }

    raw.onclose = raw.onerror = cancel;
    peer.ondatachannel = cancel;
    peer.onconnectionstatechange = () => {
      if (['disconnected', 'failed', 'closed'].includes(peer.connectionState)) cancel();
    };
    raw.onopen = () => {
      if (closed || !rooms.includes(room) || ws !== socket) return cancel();
      try {
        const wrapped = wrapDataChannel(raw, binding(peer.localDescription, peer.remoteDescription), stop);
        channel = wrapped.channel;
        raw.onmessage = event => wrapped.deliver(event.data);
        clearTimeout(timeout);
        pending.delete(id);
        channels.add(channel);
        onOpen(room, channel);
      } catch { cancel(); }
    };
    pending.set(id, {
      room, cancel,
      answer(sdp) {
        if (answered) return cancel();
        answered = true;
        try { void peer.setRemoteDescription({ type: 'answer', sdp: sanitize(sdp, { answer: true }).sdp }).catch(cancel); }
        catch { cancel(); }
      },
    });
    function noOffer() {
      if (!network || closed) return cancel();
      send(ws, { type: 'cancel', id, noOffer: true });
      stop();
    }
    void (async () => {
      const offer = await peer.createOffer();
      if (closed) return;
      await peer.setLocalDescription(offer);
      if (closed || !peer.localDescription) return noOffer();
      const { sdp } = sanitize(peer.localDescription.sdp, { local: true });
      if (!send(ws, { type: 'offer', id, sdp })) cancel();
    })().catch(noOffer);
  }

  function connect() {
    if (stopped || !rooms.length || socket) return;
    const ws = new WebSocket(url, options);
    socket = ws;
    let stable: NodeJS.Timeout | undefined;
    let heartbeat: NodeJS.Timeout | undefined;
    let wakeCheck: NodeJS.Timeout | undefined;
    let lastPing = 0;
    function alive() {
      if (ws !== socket || ws.readyState !== WebSocket.OPEN) return;
      lastPing = Date.now();
      clearTimeout(heartbeat);
      heartbeat = setTimeout(() => ws.terminate(), heartbeatLimit);
    }
    ws.on('ping', alive);
    ws.on('open', () => {
      if (!send(ws, { type: 'listen', rooms })) return ws.terminate();
      lostRegistration = false;
      alive();
      // On resume, wall time may have advanced while the timeout stood still.
      // Only the signaling socket is stale. Open data channels stay independent.
      wakeCheck = setInterval(() => {
        if (ws === socket && Date.now() - lastPing >= heartbeatLimit) ws.terminate();
      }, 5000);
      stable = setTimeout(() => {
        if (ws === socket && ws.readyState === WebSocket.OPEN) {
          failures = 0;
          established = true;
        }
      }, 10_000);
    });
    ws.on('message', (bytes, binary) => {
      if (ws !== socket) return;
      if (binary) return ws.terminate();
      try {
        const text = bytes.toString('utf8');
        if (pilot?.automatic && awaiting && text === '{"type":"registered"}') {
          if (!--awaiting) clearRegistration();
          return;
        }
        if (network) {
          const req = pipeRequest.safeParse(JSON.parse(text));
          if (req.success) return pipe(req.data.id, req.data.room);
        }
        const frame = parseSignal(text, !!pilot);
        if (frame.type === 'call') call(ws, frame.id, frame.room);
        else if (frame.type === 'answer') pending.get(frame.id)?.answer(frame.sdp);
        else if (frame.type === 'cancel') pending.get(frame.id)?.cancel();
        else ws.terminate();
      } catch { ws.terminate(); }
    });
    ws.on('error', () => ws.terminate());
    ws.on('close', code => {
      clearTimeout(heartbeat);
      clearInterval(wakeCheck);
      clearTimeout(stable);
      if (socket !== ws) return;
      socket = undefined;
      clearRegistration();
      lostRegistration = true;
      for (const item of pending.values()) item.cancel();
      // Give a previously working service two slower recovery attempts.
      // An explicitly enabled external desktop may be unattended for days.
      // Space out subsequent checks and let the owner retry immediately.
      if (!stopped && rooms.length && failures < fastRetries + (established ? 2 : 0)) {
        retry = setTimeout(() => { retry = undefined; connect(); }, 250 * 2 ** failures++);
      } else if (network && !stopped && rooms.length && ![1008, 4403].includes(code)) {
        slow = setTimeout(() => { slow = undefined; connect(); }, 60_000 + Math.floor(Math.random() * 10_000));
      }
    });
  }

  function disconnect() {
    clearRegistration();
    clearTimeout(slow);
    slow = undefined;
    clearTimeout(retry);
    retry = undefined;
    established = false;
    lostRegistration = false;
    const old = socket;
    socket = undefined;
    old?.terminate();
    for (const item of pending.values()) item.cancel();
  }

  function setRooms(next: string[]) {
    rooms = next.length ? roomsSchema.parse(next) : [];
    if (!rooms.length) return disconnect();
    for (const item of pending.values()) if (!rooms.includes(item.room)) item.cancel();
  }

  return {
    stage: setRooms,
    registration(): 'connecting' | 'retrying' | 'interrupted' | undefined {
      if (!lostRegistration && pilot?.automatic && rooms.length &&
          (socket?.readyState !== WebSocket.OPEN || awaiting)) return 'connecting';
      if (!lostRegistration) return;
      return socket || retry ? 'retrying' : 'interrupted';
    },
    update(next: string[]) {
      if (stopped) return;
      setRooms(next);
      if (!rooms.length) return;
      if (!socket && !retry) { clearTimeout(slow); slow = undefined; failures = 0; connect(); }
      else if (socket?.readyState === WebSocket.OPEN && !send(socket, { type: 'listen', rooms })) socket.terminate();
    },
    close() {
      stopped = true;
      disconnect();
      for (const channel of channels) channel.close();
    },
  };
}
