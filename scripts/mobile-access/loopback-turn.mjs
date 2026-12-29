// 只在受控测试 Worker 中运行。由父进程终止整个 Worker，连同 TURN 的分配、计时器和凭据。
import { parentPort, workerData } from 'node:worker_threads';
import { randomBytes } from 'node:crypto';
import Turn from 'node-turn';

if (!parentPort) throw Error('仅供本机隔离试验调用');
const loopback = '127.0.0.1';
const username = randomBytes(12).toString('hex');
const credential = randomBytes(32).toString('base64url');
const turn = new Turn({
  listeningIps: [loopback], relayIps: [loopback], realm: 'loopback.invalid',
  authMech: 'long-term', credentials: { [username]: credential },
  maxAllocateLifetime: 30, defaultAllocatetLifetime: 30, debug() {}, log() {},
});
if (workerData.failure) {
  turn.removeAllListeners('allocate');
  const quota = workerData.failure === 'quota';
  turn.on('allocate', (_, reply) => {
    parentPort.postMessage({ rejected: quota ? 486 : 403 });
    reply.reject(quota ? 486 : 403, quota ? 'Allocation Quota Reached' : 'Forbidden');
  });
}
let peerIngress = 0;
const observed = new Set();
// node-turn 在分派前捕获异常，并丢弃不属于本次桌面试验的目的地址。
turn.prependListener('message', msg => {
  const peer = msg.getAttribute('xor-peer-address');
  if (peer && (peer.address !== loopback || !workerData.ports.includes(peer.port))) throw Error('拒绝其他目的地');
  for (const allocation of Object.values(turn.allocations)) {
    for (const socket of allocation.sockets) {
      if (observed.has(socket)) continue;
      observed.add(socket);
      socket.on('message', data => { peerIngress += data.length; });
    }
  }
});
turn.network.listeningPort = 0;
turn.start();
const [socket] = turn.network.sockets;
let clientIngress = 0;
socket.on('message', data => { clientIngress += data.length; });
parentPort.on('message', () => parentPort.postMessage({ clientIngress, peerIngress }));
socket.once('listening', () => {
  const port = socket.address().port;
  parentPort.postMessage({ urls: 'turn:127.0.0.1:' + port + '?transport=udp', username, credential });
});
setTimeout(() => process.exit(1), 30_000);
