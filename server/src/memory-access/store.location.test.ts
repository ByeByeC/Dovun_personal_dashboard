import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

/**
 * 状态目录跟着项目实际使用的 Prisma 连接打开的数据库文件走（评审修订 MEMORY-CR-b2a878f）。
 *
 * 数据库文件在哪里，只问项目自己的连接：server/test/prisma-database-file.mjs 用应用构建 PrismaClient 的方式
 * 打开一个一次性的合成库，只读查询 PRAGMA database_list。下面的预期值都从它的回答来，不把 store.ts 的路径
 * 拼接照抄一遍当预期。每个问题都在子进程里问，启动目录和环境变量由这里给。
 *
 * 一次性的库落在 Prisma 自己解析出来的位置，都在本仓库里、都被 .gitignore 忽略，用例结束时删除，状态文件
 * 被放到了哪里都一样收走：算错了位置的实现在失败时也不该在仓库里留下东西。只用合成数据，不连任何真实的数据库。
 */

const here = dirname(fileURLToPath(import.meta.url));
const serverDir = resolve(here, '..', '..');
const repoRoot = resolve(serverDir, '..');
const script = resolve(serverDir, 'test', 'prisma-database-file.mjs');
const LAUNCH_DIRS = { '从仓库根目录启动': repoRoot, '从 server 目录启动': serverDir } as const;

/** 两种相对写法。第二种是 .env.example 的默认写法。 */
const FORMS = [
  { label: 'file:./x.db', url: (file: string) => `file:./${file}` },
  { label: 'file:../data/x.db', url: (file: string) => `file:../data/${file}` },
] as const;
const CHILDREN = 120_000;

type Answer = { cwd: string; url: string; main: string | null; stateDir: string | null; written?: boolean; rows?: string[]; markers?: string[]; refused?: string };

let home = '';
/** In the name of every throwaway database, so that whatever is named after one of them is this file's to remove. */
let token = '';
/** Files this test wrote by hand. Removed by forget(), the last written first. */
const made: string[] = [];

/** 仓库里可能被放进状态文件的位置：仓库根目录、server、schema 目录、两个写法各自解析到的目录，以及此前算错一层时会用到的目录。 */
const WATCHED = [repoRoot, join(repoRoot, 'prisma'), join(repoRoot, 'data'), serverDir, resolve(serverDir, 'prisma'), join(serverDir, 'data')];
const stateFolder = (root: string) => join(root, 'memory-access');
/** 再往上算错一层会落到仓库外面。探针脚本不会往那里写（见 prisma-database-file.mjs）；这里只看这三个位置在不在，不列仓库之外的目录，也不删。 */
const OUTSIDE = [resolve(repoRoot, '..', 'memory-access'), resolve(repoRoot, '..', 'prisma'), resolve(repoRoot, '..', 'data')];
/** 开始时就在的位置：之后不会去动它们。 */
let initial = new Set<string>();
let initialOutside: string[] = [];

/** Entries of a folder; nothing for a path that is absent or is not a folder. */
const listing = (dir: string): string[] => (statSync(dir, { throwIfNoEntry: false })?.isDirectory() ? readdirSync(dir).map((entry) => join(dir, entry)) : []);
/** Everything in the watched folders right now, including what lies directly in a `memory-access` folder there and in each folder inside that. */
function footprint(): string[] {
  const found: string[] = [];
  for (const dir of WATCHED) {
    for (const entry of listing(dir)) {
      found.push(entry);
      if (basename(entry) === 'memory-access') for (const folder of listing(entry)) found.push(folder, ...listing(folder));
    }
  }
  return found.sort();
}
/** Places where an earlier version put the state of such an address: directly in `memory-access/`, and in a folder named after the address. */
const OLD_PLACES = (file: string) => WATCHED.map((root) => stateFolder(root)).concat([join(repoRoot, file), join(repoRoot, 'prisma', file), join(repoRoot, 'data', file)]);
const outsideNow = () => OUTSIDE.filter((old) => existsSync(old));

/**
 * Removes what this file made, wherever the store put it, without asking what a case had time to register:
 * everything named after one of this run's throwaway databases (a database, a sidecar of one, or a state
 * folder a faulty store named after it), the files written by hand, and the state folders that did not exist
 * when this file started. What was here before stays.
 */
function forget() {
  for (const path of made.splice(0).reverse()) rmSync(path, { recursive: true, force: true });
  for (const root of WATCHED) {
    for (const entry of [...listing(root), ...listing(stateFolder(root))]) if (basename(entry).includes(token)) rmSync(entry, { recursive: true, force: true });
    // A state folder that appeared since this file started goes, whatever a faulty store named inside it.
    if (!initial.has(stateFolder(root))) rmSync(stateFolder(root), { recursive: true, force: true });
    // So does a folder this file's runs created and left empty.
    if (!initial.has(root) && existsSync(root) && listing(root).length === 0) rmdirSync(root);
  }
}

function ask(command: 'where' | 'seed' | 'write' | 'read' | 'remove', url: string, cwd: string, argument = ''): Answer {
  const child = spawnSync(process.execPath, ['--import', 'tsx', script, command, argument], {
    cwd,
    // The child gets nothing of this process: no database of ours, no switches, no data folder.
    env: { PATH: process.env.PATH ?? '', HOME: home, DOVUN_DATA_DIR: join(home, 'data'), DATABASE_URL: url },
    encoding: 'utf8',
    timeout: 60_000,
  });
  const line = child.stdout.split('\n').find((text) => text.startsWith('PRAGMA-DATABASE-FILE '));
  if (child.status !== 0 || !line) throw new Error([`${command} 没有回答（${url}，启动目录 ${cwd}）`, `退出码 ${child.status}：${child.error ?? ''}`, child.stderr.slice(-800)].join('\n'));
  const answer = JSON.parse(line.slice('PRAGMA-DATABASE-FILE '.length)) as Answer;
  // The helper writes and removes nothing outside the repository. A store whose state folder lies out there
  // is reported as such, and the case fails saying where the store pointed.
  if (answer.refused) throw new Error(`${answer.refused}（${url}，启动目录 ${cwd}）：${answer.stateDir}`);
  return answer;
}

/** 规格说的那个位置：数据库文件旁边、`memory-access/` 下、以它的文件名命名。文件在哪，取自 Prisma 的回答。 */
const beside = (main: string) => join(dirname(main), 'memory-access', basename(main));

const name = (suffix = '') => `sml-throwaway-${token}${suffix}.db`;
const plant = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  made.push(path);
};

/** Nothing is left anywhere: the watched folders hold what they held at the start, and nothing appeared outside the repository. */
function expectNothingLeft() {
  expect(footprint().filter((entry) => !initial.has(entry))).toEqual([]);
  expect(WATCHED.filter((dir) => existsSync(dir))).toEqual(WATCHED.filter((dir) => initial.has(dir)));
  expect(outsideNow()).toEqual(initialOutside);
}

beforeAll(() => {
  initial = new Set([...footprint(), ...WATCHED.filter((dir) => existsSync(dir))]);
  initialOutside = outsideNow();
  home = mkdtempSync(join(tmpdir(), 'wwa-store-location-'));
  mkdirSync(join(home, 'data'));
  token = randomUUID().slice(0, 8);
  // The second spelling resolves into server/data, which a fresh checkout does not have yet.
  mkdirSync(join(serverDir, 'data'), { recursive: true });
});

afterEach(forget);

afterAll(() => {
  forget();
  expectNothingLeft();
  rmSync(home, { recursive: true, force: true });
});

describe.each(FORMS)('相对地址 $label', (form) => {
  it('从仓库根目录和从 server 目录启动，状态目录都是 Prisma 实际打开的那个数据库文件旁边', () => {
    const answers = Object.values(LAUNCH_DIRS).map((dir) => ask('where', form.url(name()), dir));
    for (const answer of answers) {
      // The project's connection opened our throwaway database and made its file.
      expect(answer.main, '连接没有报告主数据库文件').not.toBeNull();
      expect(basename(answer.main!)).toBe(name());
      expect(existsSync(answer.main!)).toBe(true);
    }
    // The same database, whichever folder the process was started from.
    expect(answers[1].main).toBe(answers[0].main);
    // The state folder is beside that file and named after it, from both.
    expect(answers.map((answer) => answer.stateDir)).toEqual(answers.map(() => beside(answers[0].main!)));
  }, CHILDREN);

  it('同一个数据库写成相对地址和绝对地址，用的是同一份状态；仓库里没有多出别的东西', () => {
    const before = footprint();
    const relative = ask('write', form.url(name()), repoRoot, 'run_by_relative');
    expect(relative.written).toBe(true);
    const absolute = `file:${relative.main}`;
    // Read back through the absolute address of the very same database file.
    expect(ask('read', absolute, serverDir).rows).toEqual(['run_by_relative']);
    // And the other way round: written through the absolute address, read through the relative one.
    expect(ask('write', absolute, serverDir, 'run_by_absolute').written).toBe(true);
    expect(ask('read', form.url(name()), repoRoot).rows).toEqual(['run_by_relative', 'run_by_absolute']);
    expect(relative.stateDir).toBe(beside(relative.main!));
    // What appeared in the repository is the throwaway database where Prisma's file is, the state folder beside
    // it, this database's own folder in that, and what lies in that folder: nothing anywhere else.
    const folder = join(dirname(relative.main!), 'memory-access');
    const added = footprint().filter((entry) => !before.includes(entry));
    const own = new Set([relative.main, folder, beside(relative.main!)]);
    expect(added.filter((entry) => !own.has(entry) && !/-(?:journal|wal|shm)$/.test(entry) && !entry.startsWith(`${beside(relative.main!)}/`))).toEqual([]);
    expect(listing(folder).filter((entry) => !before.includes(entry))).toEqual([beside(relative.main!)]);
  }, CHILDREN);
});

describe('相对地址 file:../data/x.db（.env.example 的默认写法）', () => {
  const form = FORMS[1];

  it('同一目录里的两个实际数据库各用各的状态', () => {
    const first = name('-a');
    const second = name('-b');
    const a = ask('seed', form.url(first), repoRoot, 'marker-a');
    const b = ask('seed', form.url(second), repoRoot, 'marker-b');
    // Two real and distinct databases, in one folder.
    expect(a.markers).toEqual(['marker-a']);
    expect(b.markers).toEqual(['marker-b']);
    expect(dirname(a.main!)).toBe(dirname(b.main!));
    expect(a.main).not.toBe(b.main);
    expect([a.stateDir, b.stateDir]).toEqual([beside(a.main!), beside(b.main!)]);
    expect(ask('write', form.url(first), repoRoot, 'run_a').written).toBe(true);
    expect(ask('write', `file:${b.main}`, serverDir, 'run_b').written).toBe(true);
    expect(ask('read', `file:${a.main}`, serverDir).rows).toEqual(['run_a']);
    expect(ask('read', form.url(second), repoRoot).rows).toEqual(['run_b']);
  }, CHILDREN);

  it('旧的未分区文件和别的库的状态不会被迁进来，也不会被删掉', (ctx) => {
    const found = ask('where', form.url(name()), repoRoot);
    // Where files from before the folders existed would lie: directly in memory-access/ beside the database.
    const flat = join(dirname(found.main!), 'memory-access');
    // This case starts from a folder that holds nothing yet. Someone who ran the server from this checkout with its
    // default address has files there; they are not this test's to move, so the case steps aside instead of failing.
    if (existsSync(flat)) return ctx.skip();
    // What an earlier version left directly in memory-access/, and another database's own folder there.
    const oldRow = (runId: string) => `${JSON.stringify({ id: `row_of_${runId}`, runId, expiresAt: '2999-01-01T00:00:00.000Z' })}\n`;
    plant(join(flat, 'traces.jsonl'), oldRow('run_old'));
    plant(join(flat, 'adjustments.json'), '{"schemaVersion":1,"adjustments":[]}');
    plant(join(flat, 'someone-else.db', 'traces.jsonl'), oldRow('run_other'));
    const keep = ['traces.jsonl', 'adjustments.json', 'someone-else.db/traces.jsonl'].map((entry) => [join(flat, entry), readFileSync(join(flat, entry), 'utf8')] as const);
    // The database's own state is written and read; the old files are neither imported nor removed.
    expect(ask('write', form.url(name()), repoRoot, 'run_new').rows).toEqual(['run_new']);
    expect(ask('read', `file:${found.main}`, serverDir).rows).toEqual(['run_new']);
    expect(ask('remove', `file:${found.main}`, serverDir).stateDir).toBe(beside(found.main!));
    expect(existsSync(beside(found.main!))).toBe(false);
    for (const [path, text] of keep) expect(readFileSync(path, 'utf8'), path).toBe(text);
    expect(listing(flat).map((entry) => entry.slice(flat.length + 1)).sort()).toEqual(['adjustments.json', 'someone-else.db', 'traces.jsonl']);
  }, CHILDREN);
});

describe('不落在磁盘上的数据库地址', () => {
  it.each(['file::memory:', 'file:', 'file:?mode=memory&cache=shared'])('%s：不写任何状态，哪个目录里都没有多出东西', (url) => {
    const before = footprint();
    const stale = new Set(OLD_PLACES(name()).filter((old) => existsSync(old)));
    for (const dir of Object.values(LAUNCH_DIRS)) {
      const answer = ask('write', url, dir, 'run_nowhere');
      expect(answer, `启动目录 ${dir}`).toMatchObject({ main: null, stateDir: null, written: false, rows: [] });
    }
    expect(footprint()).toEqual(before);
    // The places where an earlier version put the state of such an address are not created either.
    for (const old of OLD_PLACES(name())) if (!stale.has(old)) expect(existsSync(old), `不应存在：${old}`).toBe(false);
  }, CHILDREN);
});
