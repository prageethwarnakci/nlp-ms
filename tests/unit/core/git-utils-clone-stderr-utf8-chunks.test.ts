/**
 * GitHub issue #355, part 1: the override-token `git clone` (cloneRepo with `token`, which spawns git directly)
 * decodes git's stderr once, over all of its bytes. A multi-byte UTF-8 character whose bytes two `data` chunks split
 * between them reaches the clone's error message whole. Before the fix each chunk was decoded on its own, and such a
 * character turned into replacement characters (U+FFFD), with no error. The same flaw #344 fixed in parseRequestBody.
 *
 * child_process.spawn is stubbed: the fake git emits its stderr in the chunks a test gives it, then closes with the
 * test's exit code. The stderr text is read back from the error cloneRepo rejects with.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';

const { mockSpawn } = vi.hoisted(() => ({ mockSpawn: vi.fn() }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: mockSpawn };
});

import { cloneRepo } from '../../../src/core/git-utils';

const REPO = 'https://github.com/example-org/private.git';
const TOKEN = 'per-call-secret-tok';

/** `text` as UTF-8 bytes, cut at the given byte offsets into the first `character` it holds. */
function cutInside(text: string, character: string, offsets: number[]): Buffer[] {
  const bytes = Buffer.from(text, 'utf8');
  const at = bytes.indexOf(Buffer.from(character, 'utf8'));
  if (at < 0) throw new Error(`${character} is not in the text`);
  const cuts = [0, ...offsets.map((offset) => at + offset), bytes.length];
  return cuts.slice(1).map((end, i) => bytes.subarray(cuts[i], end));
}

/** A fake git child that writes `stderrChunks` as separate `data` events, then closes with `exitCode`. */
function fakeGit(stderrChunks: Buffer[], exitCode: number): EventEmitter {
  const child = new EventEmitter() as EventEmitter & { stderr: EventEmitter; kill: () => void };
  child.stderr = new EventEmitter();
  child.kill = vi.fn();
  setImmediate(() => {
    for (const chunk of stderrChunks) child.stderr.emit('data', chunk);
    child.emit('close', exitCode);
  });
  return child;
}

/** The error message cloneRepo's override-token path rejects with, for git's stderr in these chunks. */
async function cloneFailureMessage(stderrChunks: Buffer[]): Promise<string> {
  mockSpawn.mockImplementation(() => fakeGit(stderrChunks, 128));
  const error = await cloneRepo(REPO, 'tmp/clone-target-355', { token: TOKEN }).then(
    () => {
      throw new Error('cloneRepo resolved, but git exited with 128');
    },
    (rejected: unknown) => rejected
  );
  expect(error).toBeInstanceOf(Error);
  return (error as Error).message;
}

const PREFIX = 'git clone exited with code 128: ';

beforeEach(() => {
  mockSpawn.mockReset();
});

describe('git clone stderr: a multi-byte character split between chunks reaches the error whole (#355)', () => {
  test.each([1, 2])("a three-byte € split with %i of its bytes in the first chunk", async (bytesInFirstChunk) => {
    const stderr = "fatal: repository 'https://github.com/org/dépôt-€.git/' not found\n";
    const chunks = cutInside(stderr, '€', [bytesInFirstChunk]);
    expect(chunks).toHaveLength(2);

    expect(await cloneFailureMessage(chunks)).toBe(`${PREFIX}${stderr.trim()}`);
  });

  test('a four-byte character split across three chunks', async () => {
    const stderr = "fatal: unable to access 'https://github.com/org/🚀.git/': The requested URL returned error: 403\n";
    const chunks = cutInside(stderr, '🚀', [1, 2]);
    expect(chunks).toHaveLength(3);
    expect(chunks[1]).toEqual(Buffer.from([0x9f]));

    expect(await cloneFailureMessage(chunks)).toBe(`${PREFIX}${stderr.trim()}`);
  });

  test('stderr written one byte per chunk is read back unchanged', async () => {
    const stderr = 'remote: Dépôt introuvable — 存储库不存在 🚫\nfatal: repository not found\n';
    const chunks = [...Buffer.from(stderr, 'utf8')].map((byte) => Buffer.from([byte]));

    expect(await cloneFailureMessage(chunks)).toBe(`${PREFIX}${stderr.trim()}`);
  });
});

describe('git clone stderr: what does not change (#355)', () => {
  test('a byte that is never valid UTF-8 still reads as one U+FFFD', async () => {
    const chunks = [Buffer.from('fatal: bad-'), Buffer.from([0xff]), Buffer.from('-byte\n')];

    expect(await cloneFailureMessage(chunks)).toBe(`${PREFIX}fatal: bad-�-byte`);
  });

  test('a character cut short at the end of stderr is not dropped: it reads as one U+FFFD', async () => {
    const chunks = [Buffer.from('fatal: cut-'), Buffer.from('€', 'utf8').subarray(0, 2)];

    expect(await cloneFailureMessage(chunks)).toBe(`${PREFIX}fatal: cut-�`);
  });

  test('a clone that exits 0 resolves, whatever its stderr held', async () => {
    mockSpawn.mockImplementation(() => fakeGit(cutInside("Cloning into 'dépôt-€'...\n", '€', [1]), 0));

    await expect(cloneRepo(REPO, 'tmp/clone-target-355', { token: TOKEN, branch: 'main' })).resolves.toEqual({
      localPath: 'tmp/clone-target-355',
      branch: 'main',
    });
  });
});
