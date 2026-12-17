/**
 * Guard for the sdd-agent-flow orchestrator's permission mode in `.dot-agent-deck.toml`.
 *
 * `claude-sonnet-devbox` starts Claude Code with `--permission-mode auto`, and a second `--permission-mode` argument
 * after it overrides that. The orchestrator role carried `--permission-mode plan` unconditionally, so every
 * orchestration started its orchestrator in plan mode, where it cannot run commands, merge or clean up. That broke a
 * dispatched orchestration, which runs unattended and has to merge on its own (AGENTS.md "Git Worktrees for Feature
 * Work"). A human who starts an orchestration by hand from the deck still wants plan mode, so the role's `command` picks
 * the mode from `DOT_AGENT_DECK_WORKTREE_OWNER`: the deck sets it in every pane of an orchestration that created a
 * worktree, to the creator string it writes into the worktree marker, which is `dispatch:<name>` for `dispatch` and
 * `orchestration:<...>` for a worktree made from the TUI. A pane started in an existing checkout has no such variable.
 *
 * The deck runs a multi-word `command` as `$SHELL -c "<command>"` (`command_needs_shell_wrap`, `src/platform/shell.rs`
 * in dot-agent-deck), so these tests run the real `command` string from the file the same way, through `sh` and through
 * `bash`, against a stub `devbox` that prints the arguments it was given instead of starting Claude Code.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const REPO_ROOT = join(__dirname, '..', '..', '..');
const DECK_CONFIG = join(REPO_ROOT, '.dot-agent-deck.toml');

/** What the deck starts for the orchestrator when it is not a dispatched launch: plan mode, the human's choice. */
const PLAN_MODE = 'run claude-sonnet-devbox --permission-mode plan';
/** What it starts for a dispatched launch: the launcher alone, so its own `--permission-mode auto` stands. */
const AUTO_MODE = 'run claude-sonnet-devbox';

/**
 * The `command` of the role marked `start = true` in the `sdd-agent-flow` orchestration, as the TOML basic string
 * reads. The file is read as text rather than parsed because the repository has no TOML parser and a test is not a
 * reason to add a dependency; the value is asserted to hold no escape so the raw text is the value.
 */
const orchestratorCommand = (): string => {
  const config = readFileSync(DECK_CONFIG, 'utf8');
  const orchestration = config
    .split(/^\[\[orchestrations\]\]$/m)
    .find((block) => /^name = "sdd-agent-flow"$/m.test(block));
  if (!orchestration) throw new Error('sdd-agent-flow orchestration not found in .dot-agent-deck.toml');
  const roles = orchestration.split(/^\[\[orchestrations\.roles\]\]$/m).slice(1);
  const starter = roles.filter((role) => /^start = true$/m.test(role));
  expect(starter, 'exactly one role marks the orchestrator with start = true').toHaveLength(1);
  const match = /^command = "([^\n]*)"$/m.exec(starter[0]);
  if (!match) throw new Error('the orchestrator role has no single-line basic-string command');
  expect(match[1], 'the command is read verbatim, so it holds no TOML escape').not.toMatch(/[\\"]/);
  return match[1];
};

let stubDir: string;

beforeAll(() => {
  stubDir = mkdtempSync(join(tmpdir(), 'deck-orchestrator-mode-'));
  const devbox = join(stubDir, 'devbox');
  // Stands in for devbox, the launcher and Claude Code: it reports what it was asked to run and starts nothing.
  writeFileSync(devbox, '#!/bin/sh\nprintf "%s\\n" "$*"\n');
  chmodSync(devbox, 0o755);
});

afterAll(() => {
  rmSync(stubDir, { recursive: true, force: true });
});

/**
 * Runs the command the way the deck does. The environment is built from scratch, never copied from `process.env`:
 * the suite may itself run inside a deck pane that carries its own `DOT_AGENT_DECK_WORKTREE_OWNER`.
 */
const launch = (shell: string, owner: string | undefined): string => {
  // HOME is the empty fixture directory, so nothing of the user's is found even if a startup file were read.
  const env: Record<string, string> = { PATH: `${stubDir}:/usr/bin:/bin`, HOME: stubDir };
  if (owner !== undefined) env.DOT_AGENT_DECK_WORKTREE_OWNER = owner;
  // Bash takes a socket or pipe on stdin for a remote-shell launch and then sources the user's startup files even for
  // `-c`, whose output (a brew or nix profile, say) is noise in a test about one command line. The deck starts the
  // command on a PTY, where that never happens, so the test keeps it from happening too: stdin is /dev/null, and bash
  // is told to read no startup file at all (`--norc` also covers the remote-shell case) however stdin turns out.
  const shellArgs = shell === 'bash' ? ['--norc', '--noprofile', '-c'] : ['-c'];
  const result = spawnSync(shell, [...shellArgs, orchestratorCommand()], {
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  expect(result.error, `${shell} started`).toBeUndefined();
  expect(result.status, `${shell} exit status, stderr: ${result.stderr}`).toBe(0);
  expect(result.stderr).toBe('');
  return result.stdout.trim();
};

describe.each(['sh', 'bash'])('the sdd-agent-flow orchestrator command under %s', (shell) => {
  describe('a dispatched launch starts the orchestrator in auto mode', () => {
    it.each([
      ['a plain unit name', 'dispatch:orchestrator-auto-mode'],
      ['a name with digits and underscores', 'dispatch:issue_406-lift-replica-guard'],
    ])('%s', (_label, owner) => {
      expect(launch(shell, owner)).toBe(AUTO_MODE);
    });

    it('does not pass a permission-mode argument, so the launcher\'s own --permission-mode auto is not overridden', () => {
      expect(launch(shell, 'dispatch:orchestrator-auto-mode')).not.toContain('--permission-mode');
    });
  });

  describe('any other launch keeps plan mode', () => {
    it.each([
      ['a worktree made from the deck TUI', 'orchestration:/home/prageeth/workspaces/nlp-ms-nlp-ms'],
      ['a worktree made from the deck TUI, with an orchestration id', 'orchestration:37777d5e5c717e55:/work/nlp-ms'],
      ['a scheduled issue dispatch, which is not the dispatcher', 'issue-dispatch:triage#12'],
      ['an owner that only contains dispatch:', 'not-dispatch:orchestrator-auto-mode'],
      ['an owner that is dispatch without the colon', 'dispatch'],
      ['an owner that is empty', ''],
    ])('%s', (_label, owner) => {
      expect(launch(shell, owner)).toBe(PLAN_MODE);
    });

    it('an orchestration started in an existing checkout, where the deck sets no owner variable', () => {
      expect(launch(shell, undefined)).toBe(PLAN_MODE);
    });
  });
});

describe('the sdd-agent-flow orchestrator command as written', () => {
  it('starts the sonnet launcher in both modes and no other agent', () => {
    const command = orchestratorCommand();
    const launches = command.match(/devbox run [\w-]+/g) ?? [];
    expect(launches).toHaveLength(2);
    expect(new Set(launches)).toEqual(new Set(['devbox run claude-sonnet-devbox']));
  });

  it('names plan as the only permission mode it ever passes', () => {
    const modes = orchestratorCommand().match(/--permission-mode\s+\S+/g) ?? [];
    expect(modes).toEqual(['--permission-mode plan']);
  });
});
