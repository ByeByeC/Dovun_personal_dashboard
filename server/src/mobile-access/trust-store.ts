import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { exportPublic, generateIdentity, hex, importDesktopKey, scopes, validScope, publicKey, roomId } from './handshake.js';

const deviceSchema = z.object({
  id: roomId, browser: publicKey, ...scopes, fullAccess: z.literal(true).optional(),
  // An older "fullAccess" grant only covers the original task/session protocol.
  workspaceAccess: z.literal(true).optional(),
  revision: z.number().int().positive().safe(), lastSeen: z.number().int().nonnegative(),
}).strict().refine(validScope);
export type Device = z.infer<typeof deviceSchema>;
const store = z.object({
  v: z.literal(1), workspace: roomId, installation: z.string(), enabled: z.boolean(),
  routingKey: roomId.optional(),
  desktop: publicKey, privateKey: z.string().regex(/^[a-f0-9]{100,1024}$/),
  devices: z.array(deviceSchema).max(32),
}).strict();
type State = z.infer<typeof store>;

// The trust file is not a Prisma model, a synchronized preference, or a snapshot blob.
// Moving/restoring a database to another workspace or copying the data folder invalidates it.
export class TrustStore {
  private readonly file: string;
  private readonly installation: string;
  private constructor(private readonly directory: string, private value: State, readonly key: CryptoKey) {
    this.file = TrustStore.path(directory);
    this.installation = value.installation;
  }

  static path(directory: string) { return join(directory, 'mobile-access', 'trust.json'); }
  static installation(directory: string) {
    const stat = statSync(directory, { bigint: true });
    return [stat.dev, stat.ino, stat.birthtimeNs].map(String).join('-');
  }
  static async load(directory: string, workspace: string, automatic = false) {
    const file = TrustStore.path(directory);
    const installation = this.installation(directory);
    if (existsSync(file)) {
      const value = store.parse(JSON.parse(readFileSync(file, 'utf8')));
      if (value.workspace !== workspace || value.installation !== installation ||
          !!value.routingKey !== automatic) throw Error('IDENTITY_CHANGED');
      return new TrustStore(directory, value, await importDesktopKey(value.privateKey));
    }
    const keys = await generateIdentity(true);
    const value = store.parse({
      v: 1, workspace, installation, enabled: false, devices: [],
      ...(automatic && { routingKey: randomBytes(32).toString('hex') }),
      desktop: await exportPublic(keys.publicKey),
      privateKey: hex(await crypto.subtle.exportKey('pkcs8', keys.privateKey)),
    });
    return new TrustStore(directory, value, keys.privateKey);
  }

  get workspace() { return this.value.workspace; }
  get routingKey() { return this.value.routingKey; }
  get desktop() { return this.value.desktop; }
  get enabled() { return this.value.enabled; }
  get devices(): readonly Device[] { return this.value.devices; }
  matchesDirectory() {
    try { return this.installation === TrustStore.installation(this.directory); }
    catch { return false; }
  }
  commit(changes: Partial<Pick<State, 'enabled' | 'devices'>>) {
    if (!this.matchesDirectory()) throw Error('IDENTITY_CHANGED');
    const next = store.parse({ ...this.value, ...changes });
    mkdirSync(join(this.directory, 'mobile-access'), { recursive: true, mode: 0o700 });
    const temp = this.file + '.' + randomUUID();
    try {
      writeFileSync(temp, JSON.stringify(next), { mode: 0o600, flag: 'wx' });
      renameSync(temp, this.file);
      this.value = next;
    } finally { rmSync(temp, { force: true }); }
  }
}
