import assert from 'node:assert/strict';
import { assertNodeProcessConfig, installProcessTransport } from './harness-process-transport.mjs';

const request = await installProcessTransport();
assert.deepEqual(process.argv.slice(2), ['--data', process.env.DOVUN_NODE_DATA], 'Harness NodeAgent refuses command-line config overrides');
assertNodeProcessConfig();
process.stdin.once('end', () => process.exit(1));
process.stdin.resume();
globalThis.fetch = request;
