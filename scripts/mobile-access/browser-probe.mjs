// 同一个静态脚本用于直连与中继试验，不发起任何工作区 HTTP 请求。
import { MOBILE_PROTOCOL_VERSION, mobileResponseSchema } from '../../server/src/mobile-access/protocol.ts';

let peer;
let ready;
let iceError;

export async function connect(ticket) {
  async function signal(path, body) {
    const response = await fetch(path, {
      method: 'POST', cache: 'no-store', headers: { 'X-Probe-Ticket': ticket }, body,
    });
    if (!response.ok) throw Error('SIGNAL_REJECTED');
    return response;
  }
  // 仅网络中断时退避。拒绝、过期或配额耗尽不自动重放请求。
  let response;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      response = await signal('/offer');
      break;
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      if (attempt === 3) return { connected: false, reason: 'SIGNAL_UNAVAILABLE', attempts: attempt };
      await new Promise(resolve => setTimeout(resolve, 100 * attempt));
    }
  }
  const { offer, iceServers } = await response.json();
  peer = new RTCPeerConnection({ iceServers, iceTransportPolicy: iceServers.length ? 'relay' : 'all' });
  peer.onicecandidateerror = event => { iceError = event.errorCode; };
  ready = new Promise(resolve => {
    peer.ondatachannel = ({ channel }) => {
      if (channel.readyState === 'open') resolve(channel);
      else channel.onopen = () => resolve(channel);
    };
  });
  await peer.setRemoteDescription(offer);
  await peer.setLocalDescription(await peer.createAnswer());
  if (peer.iceGatheringState !== 'complete') await new Promise(resolve => {
    peer.onicegatheringstatechange = () => { if (peer.iceGatheringState === 'complete') resolve(); };
  });
  const lines = peer.localDescription.sdp.split('\r\n').filter(line =>
    !line.startsWith('a=candidate:') || line.split(' ')[4] === '127.0.0.1');
  if (iceServers.length && !lines.some(line => line.startsWith('a=candidate:') && line.includes(' typ relay'))) {
    return { connected: false, iceError };
  }
  await signal('/answer', lines.join('\r\n'));
  await ready;
  return { connected: true };
}

export async function read(taskId) {
  const channel = await ready;
  if (channel.readyState !== 'open') throw Error('CLOSED');
  const requestId = crypto.randomUUID();
  const message = new Promise(resolve => { channel.onmessage = event => resolve(event.data); });
  channel.send(JSON.stringify({ v: MOBILE_PROTOCOL_VERSION, op: 'task.read', requestId, taskId }));
  const reply = mobileResponseSchema.parse(JSON.parse(await message));
  if (reply.requestId !== requestId || reply.op !== 'task.result' || reply.task.id !== taskId) {
    throw Error('INVALID_REPLY');
  }
  const stats = await peer.getStats();
  const transport = [...stats.values()].find(item => item.type === 'transport');
  const pair = stats.get(transport.selectedCandidatePairId);
  const local = stats.get(pair.localCandidateId);
  const remote = stats.get(pair.remoteCandidateId);
  return { task: reply.task, local: local.candidateType, remote: remote.candidateType,
    state: pair.state, sent: pair.bytesSent, received: pair.bytesReceived };
}

export async function closed() {
  const channel = await ready;
  if (channel.readyState !== 'closed') await new Promise(resolve => { channel.onclose = resolve; });
  return channel.readyState === 'closed';
}
