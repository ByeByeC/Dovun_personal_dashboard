// packaging.mjs copies this into a disposable server root, next to its isolated node_modules.
import assert from 'node:assert/strict';
import { join, sep } from 'node:path';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = realpathSync(import.meta.dirname);
assert.equal(realpathSync(process.cwd()), root);
assert.ok(realpathSync(fileURLToPath(import.meta.resolve('werift'))).startsWith(
  join(root, 'node_modules', 'werift') + sep
));
const { RTCPeerConnection } = await import('werift');
const create = () => new RTCPeerConnection({
  iceServers: [], iceUseDefaultStunServer: false, iceUseIpv6: false,
  iceInterfaceAddresses: { udp4: '127.0.0.1' },
});

async function exchange(sender, receiver, description) {
  await sender.setLocalDescription(description);
  const { type, sdp } = sender.localDescription;
  const candidates = sdp.split(/\r?\n/).filter(line => line.startsWith('a=candidate:'));
  assert.ok(candidates.length > 0 && candidates.every(line => line.split(' ')[4] === '127.0.0.1'),
    'Only loopback candidates are allowed');
  await receiver.setRemoteDescription({ type, sdp });
}

const left = create();
const right = create();
const channel = left.createDataChannel('package-check');
let timeout;
try {
  const received = new Promise((resolve, reject) => {
    timeout = setTimeout(() => reject(new Error('Loopback data channel timed out')), 10000);
    right.ondatachannel = ({ channel: incoming }) => {
      incoming.onmessage = ({ data }) => resolve(data);
    };
    channel.onopen = () => channel.send('probe');
  });
  await exchange(left, right, await left.createOffer());
  await exchange(right, left, await right.createAnswer());
  assert.equal(await received, 'probe');
} finally {
  clearTimeout(timeout);
  await Promise.all([left.close(), right.close()]);
}
assert.equal(left.connectionState, 'closed');
assert.equal(right.connectionState, 'closed');
console.log(JSON.stringify({ node: process.version, loopback: 'received', peers: 'closed' }));
