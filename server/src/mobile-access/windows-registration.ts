// The only Windows credential used here belongs to Dovun's mobile entry on
// this installation. Never search for entries or accept an arbitrary target.
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import type { LibraryHandle } from 'koffi';

const generic = 1; // CRED_TYPE_GENERIC
const local = 2; // CRED_PERSIST_LOCAL_MACHINE, current user's logons on this computer
export const registrationLimit = 2048;

function target(installation: string) {
  if (!/^[0-9]{1,24}-[0-9]{1,40}-[0-9]{1,24}$/.test(installation)) throw Error('INVALID_INSTALLATION');
  return 'app.dovun.desktop/phone/v1/' + installation;
}

// https://learn.microsoft.com/windows/win32/api/wincred/ns-wincred-credentialw
// Anonymous structure so reloading the module doesn't redefine a global FFI type.
export function bindRegistrationStore(ffi: typeof import('koffi'), api: LibraryHandle) {
  const credential = ffi.struct({
    flags: 'uint32_t', type: 'uint32_t', name: 'str16', comment: 'void *',
    writtenLow: 'uint32_t', writtenHigh: 'uint32_t', size: 'uint32_t', blob: 'void *',
    persist: 'uint32_t', attributeCount: 'uint32_t', attributes: 'void *',
    alias: 'void *', user: 'str16',
  });
  if (ffi.sizeof(credential) !== 80 || ffi.offsetof(credential, 'blob') !== 40) throw Error('UNSUPPORTED_ABI');
  const read = api.func('CredReadW', 'int', ['str16', 'uint32_t', 'uint32_t', ffi.out(ffi.pointer('void *'))]);
  const write = api.func('CredWriteW', 'int', [ffi.pointer(credential), 'uint32_t']);
  const remove = api.func('CredDeleteW', 'int', ['str16', 'uint32_t', 'uint32_t']);
  const free = api.func('CredFree', 'void', ['void *']);
  return {
    read(installation: string): Buffer | undefined {
      const key = target(installation);
      const out: [bigint | null] = [null];
      if (!read(key, generic, 0, out) || !out[0]) return;
      try {
        const entry = ffi.decode(out[0], credential);
        if (entry.type !== generic || entry.name !== key || entry.persist !== local ||
            !entry.blob || !entry.size || entry.size > registrationLimit) throw Error('INVALID_REGISTRATION');
        // Copy before CredFree. The caller clears its copy after parsing.
        return Buffer.from(new Uint8Array(ffi.view(entry.blob, entry.size)));
      } finally { free(out[0]); }
    },
    set(installation: string, bytes: Buffer) {
      if (!bytes.length || bytes.length > registrationLimit) throw Error('INVALID_REGISTRATION');
      const ok = write({
        flags: 0, type: generic, name: target(installation), comment: null, writtenLow: 0, writtenHigh: 0,
        size: bytes.length, blob: bytes, persist: local, attributeCount: 0, attributes: null,
        alias: null, user: 'Dovun',
      }, 0);
      if (!ok) throw Error('REGISTRATION_WRITE_FAILED');
    },
    remove(installation: string) {
      if (!remove(target(installation), generic, 0)) throw Error('REGISTRATION_REMOVE_FAILED');
    },
  };
}

// Cache function bindings only. A removed or changed entry must take effect on
// the very next authorization check, including checks on an open data channel.
let native: ReturnType<typeof bindRegistrationStore> | undefined;
export function windowsRegistration() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('UNSUPPORTED_PLATFORM');
  if (!native) {
    // A damaged installation must not resolve an adapter from a parent
    // directory, a developer checkout or NODE_PATH.
    const modules = resolve(import.meta.dirname, '../../node_modules');
    const loader = createRequire(resolve(modules, 'koffi/src/koffi/src/static.cjs'));
    const adapter = '@koromix/koffi-win32-x64';
    if (loader.resolve(adapter) !== resolve(modules, adapter, 'index.js')) throw Error('MISSING_ADAPTER');
    const ffi: typeof import('koffi') = loader(resolve(modules, 'koffi/index.cjs'));
    native = bindRegistrationStore(ffi, ffi.load('Advapi32.dll'));
  }
  return native;
}
