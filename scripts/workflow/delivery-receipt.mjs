import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);
export const deliveryReceiptSchema = 'dovun.delivery-receipt/v1';
const sha256 = value => createHash('sha256').update(value).digest('hex');
const revisionPattern = /^[0-9a-f]{40}$/;
const digestPattern = /^[0-9a-f]{64}$/;

async function git(cwd, args, options = {}) {
  const { stdout } = await execute('git', args, { cwd, maxBuffer: 128 * 1024 * 1024, ...options });
  return stdout;
}

export async function sourceRevision(cwd) {
  const commit = (await git(cwd, ['rev-parse', 'HEAD'])).trim();
  const tree = (await git(cwd, ['rev-parse', 'HEAD^{tree}'])).trim();
  const diff = await git(cwd, ['diff', '--binary', 'HEAD']);
  const digest = createHash('sha256').update(diff);
  const untracked = (await git(cwd, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean).sort();
  for (const name of untracked) {
    const path = resolve(cwd, name);
    if (!(await lstat(path)).isFile()) throw new Error(`Unsupported untracked source entry: ${name}`);
    digest.update(`\0untracked:${name}\0`).update(await readFile(path));
  }
  return { commit, tree, diffSha256: digest.digest('hex') };
}

export function deliveryReceipt({ kind, revision, checks, artifacts = {} }) {
  return {
    schema: deliveryReceiptSchema,
    kind,
    revision,
    status: 'verified',
    conclusion: 'pass',
    checks,
    artifacts,
  };
}

export async function writeDeliveryReceipt(path, receipt) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });
  return receipt;
}

function assertRevision(actual, expected) {
  if (!actual || !revisionPattern.test(actual.commit) || !revisionPattern.test(actual.tree) || !digestPattern.test(actual.diffSha256)) {
    throw new Error('Receipt revision is invalid');
  }
  if (expected && (actual.commit !== expected.commit || actual.tree !== expected.tree || actual.diffSha256 !== expected.diffSha256)) {
    throw new Error('Receipt revision does not match the tested source tree');
  }
}

export function validateDeliveryReceipt(receipt, { kind, revision, checks }) {
  if (!receipt || receipt.schema !== deliveryReceiptSchema || receipt.kind !== kind) throw new Error('Receipt schema or kind is invalid');
  if (receipt.status !== 'verified' || receipt.conclusion !== 'pass') throw new Error('Receipt is not a passing verification');
  assertRevision(receipt.revision, revision);
  if (!Array.isArray(receipt.checks)) throw new Error('Receipt checks are missing');
  const byId = new Map();
  for (const check of receipt.checks) {
    if (!check || typeof check.id !== 'string' || byId.has(check.id)) throw new Error('Receipt check IDs are invalid');
    if (check.status !== 'passed') throw new Error(`Receipt contains a non-passing check: ${check.id}`);
    byId.set(check.id, check);
  }
  for (const id of checks) {
    const check = byId.get(id);
    if (!check) throw new Error(`Required receipt check did not run: ${id}`);
    if (check.status !== 'passed') throw new Error(`Required receipt check did not pass: ${id}`);
    if (!check.evidence || typeof check.evidence !== 'object' || Array.isArray(check.evidence)) throw new Error(`Receipt evidence is missing: ${id}`);
  }
  return receipt;
}

export async function verifyDeliveryReceipt(path, options) {
  let receipt;
  try { receipt = JSON.parse(await readFile(path, 'utf8')); }
  catch (error) { throw new Error(`Delivery receipt is unavailable or invalid: ${error.message}`); }
  return validateDeliveryReceipt(receipt, options);
}

export { sha256 };
