import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';

const SCRIPT_PATH = resolve(__dirname, '../../../scripts/check-codex-reviews.sh');

describe('scripts/check-codex-reviews.sh', () => {
  let root: string;

  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  function setup(...files: Array<[string, string]>): void {
    root = mkdtempSync(join(tmpdir(), 'check-codex-reviews-'));
    execFileSync('git', ['init', '-q'], { cwd: root });
    const active = join(root, '.agent-reviews', 'active');
    mkdirSync(active, { recursive: true });
    for (const [name, content] of files) writeFileSync(join(active, name), content);
  }

  it('reports active requests assigned to codex with their metadata', () => {
    setup([
      'prd-73.md',
      `---\nbranch: prd-73\nbase: main\nreviewer: codex\ncreated: 2026-07-30\n---\n\n## Review Request\n`,
    ], [
      'other.md',
      `---\nbranch: other\nreviewer: claude\ncreated: 2026-07-29\n---\n`,
    ]);

    const output = execFileSync('bash', [SCRIPT_PATH], { cwd: root, encoding: 'utf8' });
    expect(output).toContain('prd-73.md');
    expect(output).toContain('branch=prd-73');
    expect(output).toContain('created=2026-07-30');
    expect(output).not.toContain('other.md');
  });

  it('reports a clean queue when no codex request exists', () => {
    setup(['claude.md', '---\nreviewer: claude\n---\n']);

    const output = execFileSync('bash', [SCRIPT_PATH], { cwd: root, encoding: 'utf8' });
    expect(output).toContain('No active review requests assigned to codex.');
  });

  it('does not report a completed request left in the active directory', () => {
    setup(['resolved.md', `---\nreviewer: codex\n---\n\n## Review Response\n\nNo actionable findings.\n`]);

    const output = execFileSync('bash', [SCRIPT_PATH], { cwd: root, encoding: 'utf8' });
    expect(output).toContain('No active review requests assigned to codex.');
    expect(output).not.toContain('resolved.md');
  });

  it('reports active requests assigned to a different reviewer when given as an argument', () => {
    setup([
      'incoming.md',
      `---\nbranch: incoming\nreviewer: claude\ncreated: 2026-07-30\n---\n\n## Review Request\n`,
    ], [
      'outgoing.md',
      `---\nbranch: outgoing\nreviewer: codex\ncreated: 2026-07-30\n---\n\n## Review Request\n`,
    ]);

    const output = execFileSync('bash', [SCRIPT_PATH, 'claude'], { cwd: root, encoding: 'utf8' });
    expect(output).toContain('incoming.md');
    expect(output).not.toContain('outgoing.md');
  });

  it('reports a clean queue for a custom reviewer filter using its name in the message', () => {
    setup(['codex.md', '---\nreviewer: codex\n---\n\n## Review Request\n']);

    const output = execFileSync('bash', [SCRIPT_PATH, 'claude'], { cwd: root, encoding: 'utf8' });
    expect(output).toContain('No active review requests assigned to claude.');
  });

  it('fails cleanly outside a git worktree', () => {
    root = mkdtempSync(join(tmpdir(), 'check-codex-reviews-'));
    expect(() => execFileSync('bash', [SCRIPT_PATH], { cwd: root, encoding: 'utf8' })).toThrow(/Command failed/);
  });
});
