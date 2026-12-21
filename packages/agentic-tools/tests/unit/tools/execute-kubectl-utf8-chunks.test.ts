/**
 * GitHub issue #355, part 2: executeKubectl's stdin path (it spawns kubectl itself, so that it can pipe a manifest
 * in) decodes kubectl's stdout and stderr once each, over all of their bytes. A multi-byte UTF-8 character whose bytes
 * two `data` chunks split between them reaches the caller whole. Before the fix each chunk was decoded on its own, and
 * such a character turned into replacement characters (U+FFFD), with no error. Large `-o json`/`-o yaml` output with
 * non-ASCII labels, annotations or data arrives in many chunks, so most of it was at risk.
 *
 * child_process.spawn is stubbed: the fake kubectl takes the manifest on stdin, then writes the stdout and stderr chunks
 * a test gives it as separate `data` events and closes with the test's exit code. The no-stdin path (execFile) decodes
 * the whole output at once and is not touched.
 *
 * The last group (GitHub issue #678) uses the same stub to pin that an `error` event of kubectl's stdin is not thrown,
 * whatever its code, and that the call is still settled by the `close` handler of the process (in that group, exit code
 * 1 and `boom` on stderr).
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';

const { mockSpawn } = vi.hoisted(() => ({ mockSpawn: vi.fn() }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: mockSpawn };
});

import { executeKubectl } from '../../../src/tools/base.js';

const MANIFEST = 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: cm-355\n';

/** `text` as UTF-8 bytes, cut at the given byte offsets into the first `character` it holds. */
function cutInside(text: string, character: string, offsets: number[]): Buffer[] {
  const bytes = Buffer.from(text, 'utf8');
  const at = bytes.indexOf(Buffer.from(character, 'utf8'));
  if (at < 0) throw new Error(`${character} is not in the text`);
  const cuts = [0, ...offsets.map((offset) => at + offset), bytes.length];
  return cuts.slice(1).map((end, i) => bytes.subarray(cuts[i], end));
}

/** `text` as UTF-8 bytes in chunks of `size` bytes. */
function inChunksOf(text: string, size: number): Buffer[] {
  const bytes = Buffer.from(text, 'utf8');
  const chunks: Buffer[] = [];
  for (let at = 0; at < bytes.length; at += size) chunks.push(bytes.subarray(at, at + size));
  return chunks;
}

interface FakeKubectl {
  stdout?: Buffer[];
  stderr?: Buffer[];
  exitCode?: number;
}

/** What the fake kubectl was handed on stdin, across every executeKubectl call in a test. */
let stdinWritten: string[] = [];

type FakeProc = EventEmitter & {
  stdout: EventEmitter;
  stderr: EventEmitter;
  stdin: EventEmitter & { write: (data: string) => void; end: () => void };
};

/**
 * A fake kubectl child process: once its stdin ends it writes the given chunks, then closes. Its stdin is an
 * EventEmitter, as the stdin of a real child process is a stream: the stdin path listens for an `error` of it (#678).
 */
function fakeKubectl({ stdout = [], stderr = [], exitCode = 0 }: FakeKubectl): FakeProc {
  const proc = new EventEmitter() as FakeProc;
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.stdin = Object.assign(new EventEmitter(), {
    write: (data: string) => {
      stdinWritten.push(data);
    },
    end: () => {
      setImmediate(() => {
        for (const chunk of stdout) proc.stdout.emit('data', chunk);
        for (const chunk of stderr) proc.stderr.emit('data', chunk);
        proc.emit('close', exitCode);
      });
    },
  });
  return proc;
}

/** executeKubectl with a manifest on stdin, against a fake kubectl that behaves as `behaviour` says. */
function runWithStdin(behaviour: FakeKubectl): Promise<string> {
  mockSpawn.mockImplementation(() => fakeKubectl(behaviour));
  return executeKubectl(['apply', '-f', '-', '-o', 'json'], { stdin: MANIFEST });
}

beforeEach(() => {
  mockSpawn.mockReset();
  stdinWritten = [];
});

describe('executeKubectl with stdin: a multi-byte character split between stdout chunks reaches the caller whole (#355)', () => {
  test.each([1, 2])('a three-byte € split with %i of its bytes in the first chunk', async (bytesInFirstChunk) => {
    const output = '{"kind":"ConfigMap","data":{"price":"€42"}}';
    const chunks = cutInside(output, '€', [bytesInFirstChunk]);
    expect(chunks).toHaveLength(2);

    await expect(runWithStdin({ stdout: chunks })).resolves.toBe(output);
    expect(mockSpawn).toHaveBeenCalledWith('kubectl', ['apply', '-f', '-', '-o', 'json'], expect.anything());
    expect(stdinWritten).toEqual([MANIFEST]);
  });

  test('a four-byte character split across three chunks', async () => {
    const output = 'metadata:\n  annotations:\n    owner: 🚀-team\n';
    const chunks = cutInside(output, '🚀', [1, 2]);
    expect(chunks).toHaveLength(3);
    expect(chunks[1]).toEqual(Buffer.from([0x9f]));

    await expect(runWithStdin({ stdout: chunks })).resolves.toBe(output.trim());
  });

  test('large output of € characters in 64 KiB chunks, most of them ending inside a €, is read back unchanged', async () => {
    const value = '€'.repeat(300_000);
    const output = JSON.stringify({ kind: 'ConfigMap', data: { text: value } });
    const chunks = inChunksOf(output, 64 * 1024);
    expect(chunks.length).toBeGreaterThan(10);

    const result = await runWithStdin({ stdout: chunks });

    expect(result).not.toContain('�');
    expect(JSON.parse(result)).toEqual({ kind: 'ConfigMap', data: { text: value } });
  });

  test('ignorable stderr (a Warning) split inside a character still lets the output through', async () => {
    const output = 'configmap/cm-€ created';
    const warning = 'Warning: resource configmaps/cm-€ is missing the kubectl.kubernetes.io/last-applied-configuration annotation\n';

    await expect(
      runWithStdin({ stdout: cutInside(output, '€', [2]), stderr: cutInside(warning, '€', [1]) })
    ).resolves.toBe(output);
  });
});

describe('executeKubectl with stdin: a failing command keeps a split character in its error (#355)', () => {
  test('stderr split inside a € reaches the error whole when kubectl exits non-zero', async () => {
    const stderr = 'Error from server (Invalid): ConfigMap "cm-€" is invalid: metadata.name: Invalid value: "cm-€"\n';

    await expect(runWithStdin({ stderr: cutInside(stderr, '€', [1]), exitCode: 1 })).rejects.toThrow(
      new Error(`kubectl command failed: ${stderr}`)
    );
  });

  test('stdout split inside a character is the error when kubectl exits non-zero with no stderr', async () => {
    const stdout = 'error: no objects passed to apply — 対象なし\n';
    const chunks = cutInside(stdout, '対', [1, 2]);

    await expect(runWithStdin({ stdout: chunks, exitCode: 1 })).rejects.toThrow(
      new Error(`kubectl command failed: ${stdout}`)
    );
  });

  test('non-ignorable stderr split inside a character fails the call even when kubectl exits 0', async () => {
    const stderr = 'error: unable to recognize "STDIN": no matches for kind "Ünknown"\n';

    await expect(
      runWithStdin({ stdout: [Buffer.from('ok')], stderr: cutInside(stderr, 'Ü', [1]), exitCode: 0 })
    ).rejects.toThrow(new Error(`kubectl command failed: ${stderr}`));
  });
});

describe('executeKubectl with stdin: what does not change (#355)', () => {
  test('a byte that is never valid UTF-8 still reads as one U+FFFD', async () => {
    const chunks = [Buffer.from('label=bad-'), Buffer.from([0xff]), Buffer.from('-byte')];

    await expect(runWithStdin({ stdout: chunks })).resolves.toBe('label=bad-�-byte');
  });

  test('a character cut short at the end of stdout is not dropped: it reads as one U+FFFD', async () => {
    const chunks = [Buffer.from('label=cut-'), Buffer.from('€', 'utf8').subarray(0, 2)];

    await expect(runWithStdin({ stdout: chunks })).resolves.toBe('label=cut-�');
  });

  test('a character cut short at the end of stderr is not dropped either', async () => {
    const chunks = [Buffer.from('error: cut-'), Buffer.from('€', 'utf8').subarray(0, 1)];

    await expect(runWithStdin({ stderr: chunks, exitCode: 1 })).rejects.toThrow(
      new Error('kubectl command failed: error: cut-�')
    );
  });

  test('a spawn error still rejects with that error', async () => {
    const failure = new Error('spawn sh ENOENT');
    mockSpawn.mockImplementation(() => {
      const proc = fakeKubectl({});
      proc.stdin.end = () => setImmediate(() => proc.emit('error', failure));
      return proc;
    });

    await expect(executeKubectl(['apply', '-f', '-'], { stdin: MANIFEST })).rejects.toBe(failure);
  });
});

describe('executeKubectl with stdin: an error of the stdin stream is not thrown (#678)', () => {
  // A stream with no listener for its `error` event throws that error from `emit`; in a running process the throw is an
  // uncaught exception. The error comes while kubectl has not yet exited, and the stub then closes with exit code 1 and
  // `boom` on stderr: the call is settled by the `close` handler, from that exit code and that stderr.
  test.each(['EPIPE', 'ECONNRESET'])('a %s error leaves the call to the exit code and the stderr of kubectl', async (code) => {
    const proc = fakeKubectl({ stderr: [Buffer.from('boom\n')], exitCode: 1 });
    mockSpawn.mockImplementation(() => proc);

    const rejected = expect(executeKubectl(['apply', '-f', '-'], { stdin: MANIFEST })).rejects.toThrow(
      new Error('kubectl command failed: boom\n')
    );
    expect(() => proc.stdin.emit('error', Object.assign(new Error(`write ${code}`), { code }))).not.toThrow();

    await rejected;
  });
});
