import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync, readlinkSync, lstatSync, writeFileSync, readFileSync, existsSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';

const SCRIPT_PATH = resolve(__dirname, '../../../scripts/link-agent-reviews.sh');

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function runLinkScript(cwd: string): string {
  return execFileSync('bash', [SCRIPT_PATH], { cwd, encoding: 'utf8' });
}

describe('scripts/link-agent-reviews.sh', () => {
  let root: string;
  let primary: string;
  let secondary: string;

  beforeEach(() => {
    // Build a real two-worktree git repo so the script's `git worktree
    // list --porcelain` parsing runs against actual git output, not a mock.
    root = mkdtempSync(join(tmpdir(), 'link-agent-reviews-'));
    primary = join(root, 'primary');
    mkdirSync(primary);
    git(primary, 'init', '-q');
    git(primary, 'config', 'user.email', 'test@example.com');
    git(primary, 'config', 'user.name', 'Test');
    writeFileSync(join(primary, 'README.md'), 'x');
    git(primary, 'add', 'README.md');
    git(primary, 'commit', '-q', '-m', 'init');

    secondary = join(root, 'secondary');
    git(primary, 'worktree', 'add', '-q', '-b', 'secondary-branch', secondary);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  describe('Positive Cases', () => {
    it('creates .agent-reviews as a self-referential symlink in the primary worktree', () => {
      runLinkScript(primary);

      const linkPath = join(primary, '.agent-reviews');
      expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
      expect(readlinkSync(linkPath)).toBe('.agent-exchange/reviews');
      expect(existsSync(join(primary, '.agent-exchange', 'reviews', 'active'))).toBe(true);
      expect(existsSync(join(primary, '.agent-exchange', 'reviews', 'archive'))).toBe(true);
    });

    it('links a secondary worktree to the primary worktree\'s .agent-exchange/reviews', () => {
      runLinkScript(secondary);

      const linkPath = join(secondary, '.agent-reviews');
      expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
      expect(readlinkSync(linkPath)).toBe('../primary/.agent-exchange/reviews');
    });

    it('round-trips a file written from the secondary worktree through the primary\'s real directory', () => {
      runLinkScript(primary);
      runLinkScript(secondary);

      const written = join(secondary, '.agent-reviews', 'active', 'round-trip.md');
      writeFileSync(written, 'hello from secondary');

      const readViaPrimary = readFileSync(
        join(primary, '.agent-exchange', 'reviews', 'active', 'round-trip.md'),
        'utf8'
      );
      expect(readViaPrimary).toBe('hello from secondary');
    });

    it('is safe to re-run (refreshes the existing symlink instead of failing)', () => {
      runLinkScript(secondary);
      const output = runLinkScript(secondary);

      expect(output).toContain('Linked');
      const linkPath = join(secondary, '.agent-reviews');
      expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
    });
  });

  describe('Negative Cases', () => {
    it('refuses to overwrite a pre-existing non-symlink .agent-reviews', () => {
      mkdirSync(join(secondary, '.agent-reviews'));

      expect(() => runLinkScript(secondary)).toThrow(/Command failed/);
    });

    it('fails cleanly outside a git worktree', () => {
      const notARepo = join(root, 'not-a-repo');
      mkdirSync(notARepo);

      expect(() => runLinkScript(notARepo)).toThrow(/Command failed/);
    });
  });

  describe('Edge Cases', () => {
    it('handles a primary worktree path containing a space', () => {
      const spacedRoot = mkdtempSync(join(tmpdir(), 'link-agent-reviews spaced '));
      const spacedPrimary = join(spacedRoot, 'primary with space');
      mkdirSync(spacedPrimary);
      git(spacedPrimary, 'init', '-q');
      git(spacedPrimary, 'config', 'user.email', 'test@example.com');
      git(spacedPrimary, 'config', 'user.name', 'Test');
      writeFileSync(join(spacedPrimary, 'README.md'), 'x');
      git(spacedPrimary, 'add', 'README.md');
      git(spacedPrimary, 'commit', '-q', '-m', 'init');

      try {
        runLinkScript(spacedPrimary);
        const linkPath = join(spacedPrimary, '.agent-reviews');
        expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
        expect(existsSync(join(spacedPrimary, '.agent-exchange', 'reviews', 'active'))).toBe(true);
      } finally {
        rmSync(spacedRoot, { recursive: true, force: true });
      }
    });
  });
});
