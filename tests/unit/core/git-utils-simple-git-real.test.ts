/**
 * Unit Tests: git-utils against the REAL simple-git library (no module mock)
 *
 * Characterization tests for the clone / pull / push operations in
 * `src/core/git-utils.ts`, driven against throwaway local repositories created
 * under `./tmp` and addressed through `file://` URLs (no network, no
 * credentials, no real forge).
 *
 * Why this file exists: `git-utils-override-auth.test.ts` mocks the whole
 * `simple-git` module, so it cannot notice when the library changes behavior
 * underneath us (e.g. the v3 -> v4 major: abbreviated long options now throw,
 * ambient environment variables are filtered before reaching the git child
 * process). These tests execute the real `git` binary through the real
 * library, so such a change shows up as a failure here. They were written
 * green against simple-git 3.x and must stay green on 4.x.
 *
 * Auth note: a `file://` URL cannot carry credentials (the WHATWG URL setters
 * ignore username/password for `file:`), so a configured PAT is a no-op on the
 * URL but still drives the authenticated branches of `cloneRepo`, `pullRepo`
 * and `pushRepo`. The per-call-token clone (`cloneWithOverrideToken`) spawns
 * `git` directly; `file://` never prompts for credentials, so the host-bound
 * GIT_ASKPASS helper is not exercised here (the mocked sibling test pins it).
 */

import {
  describe,
  test,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
} from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import {
  cloneRepo,
  pullRepo,
  pushRepo,
  ASKPASS_TOKEN_ENV,
} from '../../../src/core/git-utils';

const TOKEN = 'real-test-secret-tok';

let root: string;
let counter = 0;

/** Run the real `git` binary with a fixed identity and no ambient GIT_* vars. */
function git(cwd: string, ...args: string[]): string {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_')) delete env[key];
  }
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.com',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  ).trim();
}

function nextDir(name: string): string {
  counter += 1;
  return path.join(root, `${name}-${counter}`);
}

/** Create a seed repo: `main` (README.md) and `feature` (feature.txt). */
function createSeed(): string {
  const seed = nextDir('seed');
  fs.mkdirSync(seed, { recursive: true });
  git(seed, 'init', '--initial-branch=main');
  fs.writeFileSync(path.join(seed, 'README.md'), 'seed\n');
  git(seed, 'add', 'README.md');
  git(seed, 'commit', '-m', 'seed commit');
  git(seed, 'checkout', '-b', 'feature');
  fs.writeFileSync(path.join(seed, 'feature.txt'), 'feature\n');
  git(seed, 'add', 'feature.txt');
  git(seed, 'commit', '-m', 'feature commit');
  git(seed, 'checkout', 'main');
  return seed;
}

let seedDir: string;

/** A fresh bare "remote" cloned from the seed, addressed by a file:// URL. */
function createRemote(): { bare: string; url: string } {
  const bare = nextDir('remote') + '.git';
  git(root, 'clone', '--bare', seedDir, bare);
  return { bare, url: pathToFileURL(bare).href };
}

/** Plain `git clone` of `url` into a fresh working directory. */
function plainClone(url: string): string {
  const work = nextDir('work');
  git(root, 'clone', url, work);
  return work;
}

/** Commit `file` with `content` in `repo` and push it to origin's `branch`. */
function commitAndPush(
  repo: string,
  file: string,
  content: string,
  message: string,
  branch = 'main'
): void {
  fs.writeFileSync(path.join(repo, file), content);
  git(repo, 'add', file);
  git(repo, 'commit', '-m', message);
  git(repo, 'push', 'origin', branch);
}

const savedToken = process.env.NLP_MS_GIT_TOKEN;
const savedAppEnabled = process.env.GITHUB_APP_ENABLED;

beforeAll(() => {
  const base = path.join(process.cwd(), 'tmp');
  fs.mkdirSync(base, { recursive: true });
  root = fs.mkdtempSync(path.join(base, 'git-utils-real-'));
  seedDir = createSeed();
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  delete process.env.NLP_MS_GIT_TOKEN;
  delete process.env.GITHUB_APP_ENABLED;
});

afterEach(() => {
  if (savedToken !== undefined) process.env.NLP_MS_GIT_TOKEN = savedToken;
  else delete process.env.NLP_MS_GIT_TOKEN;
  if (savedAppEnabled !== undefined)
    process.env.GITHUB_APP_ENABLED = savedAppEnabled;
  else delete process.env.GITHUB_APP_ENABLED;
});

describe('cloneRepo env-auth path (real simple-git)', () => {
  test('clones a file:// remote and reports the checked-out branch', async () => {
    const { url } = createRemote();
    const target = nextDir('clone');

    const result = await cloneRepo(url, target);

    expect(result).toEqual({ localPath: target, branch: 'main' });
    expect(fs.readFileSync(path.join(target, 'README.md'), 'utf8')).toBe(
      'seed\n'
    );
    expect(fs.existsSync(path.join(target, '.git'))).toBe(true);
  });

  test('honours the full-form --branch and --depth options', async () => {
    const { url } = createRemote();
    const target = nextDir('clone');

    const result = await cloneRepo(url, target, { branch: 'feature', depth: 1 });

    expect(result.branch).toBe('feature');
    expect(fs.existsSync(path.join(target, 'feature.txt'))).toBe(true);
    expect(git(target, 'rev-parse', '--is-shallow-repository')).toBe('true');
  });

  test('takes the authenticated branch when a PAT is configured', async () => {
    process.env.NLP_MS_GIT_TOKEN = TOKEN;
    const { url } = createRemote();
    const target = nextDir('clone');

    const result = await cloneRepo(url, target);

    expect(result.branch).toBe('main');
    expect(fs.existsSync(path.join(target, 'README.md'))).toBe(true);
    // The PAT must never be persisted into the cloned repo's config.
    expect(git(target, 'config', '--get', 'remote.origin.url')).not.toContain(
      TOKEN
    );
  });

  test('rejects (and creates no checkout) when the remote does not exist', async () => {
    const missing = pathToFileURL(path.join(root, 'no-such-remote.git')).href;
    const target = nextDir('clone');

    await expect(cloneRepo(missing, target)).rejects.toThrow(
      /does not exist|not appear to be a git repository|No such file/i
    );
    expect(fs.existsSync(path.join(target, '.git'))).toBe(false);
  });

  test('rejects an unknown branch', async () => {
    const { url } = createRemote();
    const target = nextDir('clone');

    await expect(
      cloneRepo(url, target, { branch: 'no-such-branch' })
    ).rejects.toThrow(/no-such-branch/);
  });
});

describe('cloneRepo per-call token path (real git spawn, not simple-git)', () => {
  test('clones via the direct git spawn without leaking the token', async () => {
    const { url } = createRemote();
    const target = nextDir('clone');
    const envBefore = process.env[ASKPASS_TOKEN_ENV];

    const result = await cloneRepo(url, target, {
      token: TOKEN,
      branch: 'feature',
      depth: 1,
    });

    expect(result).toEqual({ localPath: target, branch: 'feature' });
    expect(fs.existsSync(path.join(target, 'feature.txt'))).toBe(true);
    expect(git(target, 'rev-parse', '--is-shallow-repository')).toBe('true');
    expect(git(target, 'config', '--get', 'remote.origin.url')).not.toContain(
      TOKEN
    );
    // The token rides the child's env only; it is never set on this process.
    expect(process.env[ASKPASS_TOKEN_ENV]).toBe(envBefore);
  });

  test('rejects with a controlled, token-free error when the remote does not exist', async () => {
    const missing = pathToFileURL(path.join(root, 'no-such-remote.git')).href;
    const target = nextDir('clone');

    const failure = await cloneRepo(missing, target, { token: TOKEN }).then(
      () => undefined,
      (err: Error) => err
    );

    expect(failure).toBeInstanceOf(Error);
    expect(failure?.message).toMatch(/git clone exited with code \d+/);
    expect(failure?.message).not.toContain(TOKEN);
    expect(fs.existsSync(path.join(target, '.git'))).toBe(false);
  });
});

describe('pullRepo (real simple-git)', () => {
  test('fast-forwards onto new upstream commits', async () => {
    const { url } = createRemote();
    const work = plainClone(url);
    const other = plainClone(url);
    commitAndPush(other, 'upstream.txt', 'from upstream\n', 'upstream commit');

    const result = await pullRepo(work);

    expect(result).toEqual({ branch: 'main' });
    expect(fs.readFileSync(path.join(work, 'upstream.txt'), 'utf8')).toBe(
      'from upstream\n'
    );
  });

  test('restores the original origin URL after an authenticated pull', async () => {
    process.env.NLP_MS_GIT_TOKEN = TOKEN;
    const { url } = createRemote();
    const work = plainClone(url);
    const other = plainClone(url);
    commitAndPush(other, 'upstream.txt', 'from upstream\n', 'upstream commit');

    await pullRepo(work);

    expect(fs.existsSync(path.join(work, 'upstream.txt'))).toBe(true);
    expect(git(work, 'remote', 'get-url', 'origin')).toBe(url);
  });

  test('rejects a non-fast-forward pull (--ff-only) and leaves local history alone', async () => {
    const { url } = createRemote();
    const work = plainClone(url);
    const other = plainClone(url);
    commitAndPush(other, 'upstream.txt', 'from upstream\n', 'upstream commit');
    fs.writeFileSync(path.join(work, 'local.txt'), 'local only\n');
    git(work, 'add', 'local.txt');
    git(work, 'commit', '-m', 'local commit');
    const headBefore = git(work, 'rev-parse', 'HEAD');

    await expect(pullRepo(work)).rejects.toThrow(/fast-forward/i);

    expect(git(work, 'rev-parse', 'HEAD')).toBe(headBefore);
    expect(fs.existsSync(path.join(work, 'upstream.txt'))).toBe(false);
  });
});

describe('pushRepo (real simple-git)', () => {
  test('commits the files and pushes them with upstream tracking', async () => {
    process.env.NLP_MS_GIT_TOKEN = TOKEN;
    const { bare, url } = createRemote();
    const work = plainClone(url);

    const result = await pushRepo(
      work,
      [{ path: 'docs/new.md', content: 'pushed\n' }],
      'add new doc',
      { author: { name: 'Pusher', email: 'pusher@example.com' } }
    );

    expect(result.branch).toBe('main');
    expect(result.filesAdded).toEqual(['docs/new.md']);
    expect(result.commitSha).toBeTruthy();
    // The remote received exactly that commit and file.
    expect(git(bare, 'rev-parse', 'main').startsWith(result.commitSha!)).toBe(
      true
    );
    expect(git(bare, 'show', 'main:docs/new.md')).toBe('pushed');
    expect(git(bare, 'log', '-1', '--format=%an <%ae>', 'main')).toBe(
      'Pusher <pusher@example.com>'
    );
    expect(git(bare, 'log', '-1', '--format=%s', 'main')).toContain(
      'add new doc'
    );
    expect(git(work, 'rev-parse', '--abbrev-ref', 'main@{upstream}')).toBe(
      'origin/main'
    );
    expect(git(work, 'remote', 'get-url', 'origin')).toBe(url);
  });

  test('creates and pushes a new branch when opts.branch is given', async () => {
    process.env.NLP_MS_GIT_TOKEN = TOKEN;
    const { bare, url } = createRemote();
    const work = plainClone(url);

    const result = await pushRepo(
      work,
      [{ path: 'topic.txt', content: 'topic\n' }],
      'topic work',
      { branch: 'topic-1' }
    );

    expect(result.branch).toBe('topic-1');
    expect(git(bare, 'show', 'topic-1:topic.txt')).toBe('topic');
    // main on the remote is untouched.
    expect(git(bare, 'ls-tree', '--name-only', 'main').split('\n')).not.toContain(
      'topic.txt'
    );
  });

  test('rejects a path that escapes the repository and writes nothing', async () => {
    process.env.NLP_MS_GIT_TOKEN = TOKEN;
    const { url } = createRemote();
    const work = plainClone(url);

    await expect(
      pushRepo(work, [{ path: '../escape.txt', content: 'x' }], 'escape')
    ).rejects.toThrow(/Path traversal detected/);
    expect(fs.existsSync(path.join(path.dirname(work), 'escape.txt'))).toBe(
      false
    );
  });

  test('rejects when no auth is configured and the remote gets no commit', async () => {
    const { bare, url } = createRemote();
    const work = plainClone(url);
    const remoteHead = git(bare, 'rev-parse', 'main');

    await expect(
      pushRepo(work, [{ path: 'a.txt', content: 'a\n' }], 'no auth')
    ).rejects.toThrow(/No authentication method configured/);

    expect(git(bare, 'rev-parse', 'main')).toBe(remoteHead);
  });

  test('restores the original origin URL when the push itself fails', async () => {
    process.env.NLP_MS_GIT_TOKEN = TOKEN;
    const { url } = createRemote();
    const work = plainClone(url);
    const missing = pathToFileURL(path.join(root, 'gone.git')).href;
    git(work, 'remote', 'set-url', 'origin', missing);

    await expect(
      pushRepo(work, [{ path: 'b.txt', content: 'b\n' }], 'unreachable')
    ).rejects.toThrow();

    expect(git(work, 'remote', 'get-url', 'origin')).toBe(missing);
  });
});

/**
 * Ambient-environment pass-through to the git child process.
 *
 * simple-git 4 removes every ambient `GIT_*` variable (plus EDITOR / PAGER /
 * VISUAL / SSH_ASKPASS) from the git child unless it is named in the
 * `allowEnvironment` option; 3.x passed them through. The KB sync CronJob
 * sets GIT_SSL_CAINFO (charts/templates/kb-sync-cronjob.yaml) so its simple-git
 * clone trusts the corporate TLS-intercepting proxy CA, so `gitOptions()` must
 * allow-list exactly that variable. A `git` shim first on PATH records the
 * environment each invocation received, then delegates to the real binary.
 * The shim dir lives under the per-run `root` (inside ./tmp) and is removed in
 * afterAll; PATH and every variable touched are restored in afterEach.
 */
describe('cloneRepo child environment (real simple-git, PATH shim)', () => {
  const DUMP_ENV = 'NLP_MS_TEST_ENV_DUMP'; // deliberately not GIT_*: it must survive the filter
  const CA_BUNDLE = '/etc/ssl/certs/corporate-ca.pem';
  const touched = ['PATH', 'GIT_SSL_CAINFO', 'GIT_SSL_NO_VERIFY', DUMP_ENV];
  const saved: Record<string, string | undefined> = {};
  let shimDir: string;
  let dumpFile: string;

  beforeAll(() => {
    const realGit = execFileSync('sh', ['-c', 'command -v git'], {
      encoding: 'utf8',
    }).trim();
    shimDir = path.join(root, 'shim-bin');
    fs.mkdirSync(shimDir, { recursive: true });
    const shim = path.join(shimDir, 'git');
    fs.writeFileSync(
      shim,
      [
        '#!/bin/sh',
        '{',
        '  echo "@@ARGS $*"',
        '  env',
        `} >> "$${DUMP_ENV}"`,
        `exec "${realGit}" "$@"`,
        '',
      ].join('\n')
    );
    fs.chmodSync(shim, 0o755);
  });

  afterAll(() => {
    fs.rmSync(shimDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    for (const key of touched) saved[key] = process.env[key];
    dumpFile = nextDir('env-dump') + '.txt';
  });

  afterEach(() => {
    for (const key of touched) {
      if (saved[key] !== undefined) process.env[key] = saved[key];
      else delete process.env[key];
    }
  });

  /** Environment (KEY=VALUE lines) the `git clone` invocation received. */
  function cloneChildEnv(): string[] {
    const sections = fs.readFileSync(dumpFile, 'utf8').split('@@ARGS ').slice(1);
    const clone = sections.find(s => /^(\S+ )*clone\b/.test(s.split('\n')[0]));
    expect(clone, 'no `git clone` invocation was recorded by the shim').toBeDefined();
    return clone!.split('\n').slice(1);
  }

  async function cloneThroughShim(): Promise<void> {
    const { url } = createRemote();
    const target = nextDir('clone');
    process.env.PATH = `${shimDir}${path.delimiter}${process.env.PATH ?? ''}`;
    process.env[DUMP_ENV] = dumpFile;
    const result = await cloneRepo(url, target);
    expect(result.branch).toBe('main');
  }

  test('GIT_SSL_CAINFO set on the process reaches the git clone child', async () => {
    process.env.GIT_SSL_CAINFO = CA_BUNDLE;

    await cloneThroughShim();

    expect(cloneChildEnv()).toContain(`GIT_SSL_CAINFO=${CA_BUNDLE}`);
  });

  test('other ambient GIT_* variables stay filtered (allow-list is exactly one variable)', async () => {
    process.env.GIT_SSL_CAINFO = CA_BUNDLE;
    process.env.GIT_SSL_NO_VERIFY = 'true';

    await cloneThroughShim();

    const childEnv = cloneChildEnv();
    expect(childEnv).toContain(`GIT_SSL_CAINFO=${CA_BUNDLE}`);
    expect(childEnv.some(l => l.startsWith('GIT_SSL_NO_VERIFY='))).toBe(false);
  });
});
