import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import type { AgentNode } from '@prisma/client';
import type { Request } from 'express';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import { ZodError, z } from 'zod';
import { DomainError } from '../domain/task.js';
import { prisma } from '../infrastructure/prisma.js';
import { HARNESS_RELAY_FEATURE } from '../node-agent/harness-protocol.js';
import { supportsHarnessLibrary } from './harness-library.js';
import {
  leaseHarness, leaseHarnessLibrary, queueHarnessCommand, readHarnessReceipt, readHarnessSession, subscribeHarness, syncHarness,
} from './harness-sessions.js';
import { onHarnessWake } from './harness-wake.js';
import { authenticateNode } from './orchestration/nodes.js';
import { requireOwner } from './security.js';
import { syncDevice } from '../routes/sync.js';
import { bridgeReplicaHarnessRelay, harnessRelaySessionId } from './workspace-relay.js';

const PING_MS = 15_000;
const IDLE_MS = 45_000;
const BACKPRESSURE = 2_000_000;
const MAX_FRAME = 12_000_000;

const kinds = ['resume', 'command', 'receipt-query', 'lease', 'sync', 'stream', 'ping'] as const;
const envelope = z.object({
  v: z.literal(1),
  sessionId: z.string().max(200),
  kind: z.enum(kinds),
  body: z.unknown(),
}).strict();
const resumeSchema = z.union([
  z.object({}).strict(),
  z.object({ epoch: z.number().int().min(0), seq: z.number().int().min(0) }).strict(),
]);
const receiptQuerySchema = z.object({ commandId: z.string().min(1).max(200) }).strict();

type Flags = {
  timeline: boolean; settings: boolean; workspace: boolean;
  permissions: boolean; advanced: boolean; modelSelection: boolean;
};
type Timed = { socket: WebSocket; ping: ReturnType<typeof setTimeout>; idle: ReturnType<typeof setTimeout> };
type NodeLink = Timed & { nodeId: string; tokenHash: string; library: boolean; chain: Promise<void> };
type ClientLink = Timed & { sessionId: string; flags: Flags; stop: () => void; chain: Promise<void> };

const attached = new WeakSet<Server>();
const nodes = new Map<string, NodeLink>();
const clients = new Set<ClientLink>();

export function harnessRelayOpen(nodeId: string) {
  const link = nodes.get(nodeId);
  return Boolean(link && link.socket.readyState === WebSocket.OPEN);
}

/** Remember the negotiated capability after lease() has replaced the stored JSON. */
export async function rememberHarnessRelay(nodeId: string) {
  const row = await prisma.agentNode.findUnique({ where: { id: nodeId }, select: { capabilitiesJson: true } });
  if (!row) return;
  let parsed: Record<string, unknown>;
  try { parsed = JSON.parse(row.capabilitiesJson) as Record<string, unknown>; }
  catch { parsed = {}; }
  if (parsed.harnessRelay === HARNESS_RELAY_FEATURE) return;
  parsed.harnessRelay = HARNESS_RELAY_FEATURE;
  await prisma.agentNode.update({ where: { id: nodeId }, data: { capabilitiesJson: JSON.stringify(parsed) } });
}

/**
 * While the socket is open, /lease no longer carries sessions. Each poll still redelivers them:
 * a kind or a queued command can appear after the previous push, and a lease that arrived
 * during native work has to be seen again. The command file stops a second native execution.
 */
export async function noteHarnessLease(nodeId: string) {
  const link = nodes.get(nodeId);
  if (!link || link.socket.readyState !== WebSocket.OPEN) return;
  const row = await prisma.agentNode.findUnique({
    where: { id: nodeId }, select: { tokenHash: true, status: true, deletedAt: true },
  });
  if (!row || row.tokenHash !== link.tokenHash || row.status !== 'active' || row.deletedAt) {
    link.socket.close();
    return;
  }
  await pushLeases(nodeId);
}

function later(ms: number, run: () => void) {
  const timer = setTimeout(run, ms);
  timer.unref?.();
  return timer;
}
function schedulePing(link: Timed) {
  clearTimeout(link.ping);
  link.ping = later(PING_MS, () => writeFrame(link, 'ping', 'ping', {}));
}
function scheduleIdle(link: Timed) {
  clearTimeout(link.idle);
  link.idle = later(IDLE_MS, () => link.socket.close());
}
function clearTimers(link: Timed) {
  clearTimeout(link.ping);
  clearTimeout(link.idle);
}
function writeFrame(link: Timed, sessionId: string, kind: string, body: unknown) {
  const socket = link.socket;
  if (socket.readyState !== WebSocket.OPEN) return;
  if (socket.bufferedAmount > BACKPRESSURE) { socket.close(); return; }
  socket.send(JSON.stringify({ v: 1, sessionId, kind, body }));
  schedulePing(link);
}
function errorBody(error: unknown) {
  if (error instanceof DomainError) return { error: { code: error.code, message: error.message, status: error.status } };
  if (error instanceof ZodError) return { error: { code: 'VALIDATION_ERROR', message: '请求格式不正确', status: 400 } };
  return { error: { code: 'RELAY_FAILED', message: '会话连接失败', status: 500 } };
}
function textFrame(data: RawData) {
  const buffer = Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
  return buffer.length > MAX_FRAME ? null : buffer.toString('utf8');
}

async function pushLeases(nodeId: string) {
  const link = nodes.get(nodeId);
  if (!link) return;
  link.chain = link.chain.then(() => deliverLeases(link)).catch(() => undefined);
  await link.chain;
}
async function deliverLeases(link: NodeLink) {
  if (nodes.get(link.nodeId) !== link || link.socket.readyState !== WebSocket.OPEN) return;
  const row = await prisma.agentNode.findFirst({
    where: { id: link.nodeId, tokenHash: link.tokenHash, status: 'active', deletedAt: null },
    select: { capabilitiesJson: true },
  });
  if (!row) { link.socket.close(); return; }
  if (nodes.get(link.nodeId) !== link || link.socket.readyState !== WebSocket.OPEN) return;
  link.library = supportsHarnessLibrary(row);
  if (link.library) {
    for (const lease of await leaseHarnessLibrary(link.nodeId, link.tokenHash)) writeFrame(link, lease.sessionId, 'lease', lease);
    return;
  }
  const lease = await leaseHarness(link.nodeId, link.tokenHash);
  if (lease) writeFrame(link, lease.sessionId, 'lease', lease);
}

function attachNode(socket: WebSocket, node: AgentNode) {
  const link: NodeLink = {
    socket, nodeId: node.id, tokenHash: node.tokenHash, library: false, chain: Promise.resolve(),
    ping: later(PING_MS, () => undefined), idle: later(IDLE_MS, () => undefined),
  };
  const previous = nodes.get(node.id);
  nodes.set(node.id, link);
  if (previous && previous !== link) previous.socket.close();
  schedulePing(link);
  scheduleIdle(link);
  socket.on('close', () => {
    clearTimers(link);
    if (nodes.get(node.id) === link) nodes.delete(node.id);
  });
  socket.on('message', (data, isBinary) => {
    scheduleIdle(link);
    if (isBinary) { socket.close(); return; }
    link.chain = link.chain.then(async () => {
      const text = textFrame(data);
      if (text === null) { socket.close(); return; }
      let frame: z.infer<typeof envelope>;
      try { frame = envelope.parse(JSON.parse(text)); }
      catch { socket.close(); return; }
      if (frame.kind === 'ping') return;
      if (frame.kind !== 'sync' || !frame.sessionId) {
        writeFrame(link, frame.sessionId || node.id, frame.kind, errorBody(new DomainError('VALIDATION_ERROR', '执行端不能发送这个帧', 400)));
        return;
      }
      try {
        const current = await prisma.agentNode.findFirst({ where: { id: link.nodeId, tokenHash: link.tokenHash, status: 'active', deletedAt: null } });
        if (!current || nodes.get(node.id) !== link) { socket.close(); return; }
        writeFrame(link, frame.sessionId, 'sync', await syncHarness(current, frame.sessionId, frame.body));
      } catch (error) {
        writeFrame(link, frame.sessionId, 'sync', errorBody(error));
      }
    }).catch(() => undefined);
  });
  void pushLeases(node.id);
}

function attachClient(socket: WebSocket, sessionId: string, flags: Flags) {
  const link: ClientLink = {
    socket, sessionId, flags, stop: () => undefined, chain: Promise.resolve(),
    ping: later(PING_MS, () => undefined), idle: later(IDLE_MS, () => undefined),
  };
  clients.add(link);
  schedulePing(link);
  scheduleIdle(link);
  socket.on('close', () => { clearTimers(link); link.stop(); clients.delete(link); });
  socket.on('message', (data, isBinary) => {
    scheduleIdle(link);
    if (isBinary) { socket.close(); return; }
    link.chain = link.chain.then(() => onClientFrame(link, data)).catch(() => undefined);
  });
}

async function onClientFrame(link: ClientLink, data: RawData) {
  const text = textFrame(data);
  if (text === null) { link.socket.close(); return; }
  let frame: z.infer<typeof envelope>;
  try { frame = envelope.parse(JSON.parse(text)); }
  catch { link.socket.close(); return; }
  if (frame.kind === 'ping') return;
  if (frame.sessionId !== link.sessionId) {
    writeFrame(link, link.sessionId, frame.kind, errorBody(new DomainError('HARNESS_NOT_FOUND', '会话不存在', 404)));
    return;
  }
  if (frame.kind === 'resume') {
    const parsed = resumeSchema.safeParse(frame.body ?? {});
    if (!parsed.success) {
      writeFrame(link, link.sessionId, 'resume', errorBody(parsed.error));
      return;
    }
    try {
      const session = await readHarnessSession(link.sessionId);
      link.stop();
      const after = 'epoch' in parsed.data ? { epoch: parsed.data.epoch, seq: parsed.data.seq } : null;
      link.stop = subscribeHarness(link.sessionId, after, (event) => {
        writeFrame(link, link.sessionId, 'stream', event);
      }, link.flags.timeline, session.historyAvailable, link.flags.settings, link.flags.workspace, link.flags.permissions, link.flags.advanced, link.flags.modelSelection);
    } catch (error) {
      writeFrame(link, link.sessionId, 'resume', errorBody(error));
    }
    return;
  }
  if (frame.kind === 'command') {
    try { writeFrame(link, link.sessionId, 'command', { receipt: await queueHarnessCommand(link.sessionId, frame.body, link.flags.advanced) }); }
    catch (error) { writeFrame(link, link.sessionId, 'command', errorBody(error)); }
    return;
  }
  if (frame.kind === 'receipt-query') {
    const parsed = receiptQuerySchema.safeParse(frame.body);
    if (!parsed.success) {
      writeFrame(link, link.sessionId, 'receipt-query', errorBody(parsed.error));
      return;
    }
    try { writeFrame(link, link.sessionId, 'receipt-query', { receipt: await readHarnessReceipt(link.sessionId, parsed.data.commandId) }); }
    catch (error) { writeFrame(link, link.sessionId, 'receipt-query', errorBody(error)); }
    return;
  }
  writeFrame(link, link.sessionId, frame.kind, errorBody(new DomainError('VALIDATION_ERROR', '页面不能发送这个帧', 400)));
}

function hostnameOf(req: IncomingMessage) {
  const host = req.headers.host ?? '127.0.0.1';
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    return end > 1 ? host.slice(1, end) : host;
  }
  return host.split(':')[0] || '127.0.0.1';
}
function asRequest(req: IncomingMessage): Request {
  const hostname = hostnameOf(req);
  return {
    headers: req.headers, method: 'GET', url: req.url ?? '/', hostname,
    get(name: string) {
      const value = req.headers[name.toLowerCase()];
      return Array.isArray(value) ? value[0] : value;
    },
  } as Request;
}
function flagsOf(params: URLSearchParams): Flags {
  const on = (name: string) => params.get(name) === '1';
  return {
    timeline: on('timeline'), settings: on('settings'), workspace: on('workspace'),
    permissions: on('permissions'), advanced: on('advancedPermissions'), modelSelection: on('modelSelection'),
  };
}
function rejectUpgrade(socket: Duplex, error: unknown) {
  if (socket.destroyed) return;
  const status = error instanceof DomainError ? error.status : 404;
  const message = error instanceof DomainError ? error.message : '没有这个会话连接';
  const reason = status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : status === 400 ? 'Bad Request' : 'Not Found';
  const body = JSON.stringify({ error: { message } });
  socket.write(`HTTP/1.1 ${status} ${reason}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
  socket.destroy();
}

/** Idempotent: every app.listen, including tests, accepts the session and node sockets. */
export function attachHarnessRelay(server: Server) {
  if (attached.has(server)) return;
  attached.add(server);
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME });
  const stopWake = onHarnessWake((nodeId) => { void pushLeases(nodeId); });
  server.on('upgrade', (req, socket, head) => {
    void acceptUpgrade(wss, req, socket, head).catch((error) => rejectUpgrade(socket, error));
  });
  // server.close() waits for open sockets before it emits close. Drop them first or the callback never runs.
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    stopWake();
    for (const link of nodes.values()) { clearTimers(link); link.socket.terminate(); }
    for (const link of clients) { clearTimers(link); link.socket.terminate(); }
    wss.close();
  };
  server.on('close', release);
  const closeServer = server.close.bind(server);
  server.close = function (this: Server, callback?: (error?: Error) => void) {
    release();
    return closeServer.call(this, callback);
  } as Server['close'];
}

async function acceptUpgrade(wss: WebSocketServer, req: IncomingMessage, socket: Duplex, head: Buffer) {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  const request = asRequest(req);
  const bearer = (req.headers.authorization ?? '').startsWith('Bearer ');
  const replicaId = harnessRelaySessionId(pathname, true);
  const clientId = harnessRelaySessionId(pathname, false);
  let node: AgentNode | null = null;
  let sessionId = '';
  let hub = false;
  if (replicaId) {
    if (!bearer) throw new DomainError('AUTH_REQUIRED', '同步设备凭据无效', 401);
    await syncDevice(request);
    sessionId = replicaId;
    hub = true;
  } else if (bearer) {
    throw new DomainError('SCOPE_DENIED', '同步凭据不能访问这个入口', 403);
  } else if (pathname === '/api/v1/node/harness-relay') {
    node = await authenticateNode(request);
  } else if (clientId) {
    await requireOwner(request);
    sessionId = clientId;
  } else {
    throw new DomainError('NOT_FOUND', '没有这个会话连接', 404);
  }
  const flags = flagsOf(url.searchParams);
  wss.handleUpgrade(req, socket, head, (ws) => {
    if (node) { attachNode(ws, node); return; }
    if (!hub && bridgeReplicaHarnessRelay(sessionId, url.search, ws)) return;
    attachClient(ws, sessionId, flags);
  });
}
