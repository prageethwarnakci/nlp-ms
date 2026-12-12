/**
 * Guard for GitHub issue #387: AGENTS.md fits Codex's project-instruction budget.
 *
 * Codex loads at most `project_doc_max_bytes` (32,768 bytes by default) of a repository's AGENTS.md and drops the rest
 * with a "Loaded only ... bytes" warning. Codex is this project's reviewer for every PR, and `.codex/config.toml` is
 * gitignored, so nothing shared raises that limit: a reviewer that runs `codex exec` here sees the first 32,768 bytes
 * only. At 46,602 bytes the cut fell inside the Cross-Agent Review Protocol, and a reviewer never saw the MCP vs Plugin
 * boundary it is asked to check. Reference material lives in docs/ and AGENTS.md links to it; these tests keep the
 * file under the budget, keep the sections a reviewer applies in the file itself, and keep every linked doc present.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

const REPO_ROOT = join(__dirname, '..', '..', '..');
const AGENTS_MD = join(REPO_ROOT, 'AGENTS.md');

/** Codex's default `project_doc_max_bytes`: the most of AGENTS.md a Codex session loads. */
const CODEX_PROJECT_DOC_MAX_BYTES = 32 * 1024;

/** Sections whose rules a reviewer applies to a PR, so they stay in AGENTS.md rather than in a linked doc. */
const REVIEWER_SECTIONS = [
  '## ⚠️ MANDATORY TASK COMPLETION CHECKLIST ⚠️',
  '## PERMANENT INSTRUCTIONS',
  '## ⚠️ TESTING WORKFLOW — MANDATORY TDD APPROACH ⚠️',
  '## Test Execution Rules — NO EXCEPTIONS',
  '## Test Structure Requirements',
  '## Project Conventions',
  '## Git Worktrees for Feature Work',
  '## Cross-Agent Review Protocol',
  '## In-Session Subagent Delegation (when dot-agent-deck isn\'t running)',
  '## MCP vs Plugin Architecture',
];

const agentsMd = (): Buffer => readFileSync(AGENTS_MD);

/**
 * Every `docs/....md` path AGENTS.md names, written from the repository root with or without a leading `./`, each once.
 * A `docs/` inside a longer path (`openspec/docs/`, `./tmp/docs/`, `../docs/`) is not the repository's docs folder.
 */
function linkedDocs(markdown: string): string[] {
  const docsPath = /(?<![\w./-])(?:\.\/)?(docs\/[\w./-]*[\w-]\.md)\b/g;
  return [...new Set([...markdown.matchAll(docsPath)].map((match) => match[1]))];
}

describe('AGENTS.md', () => {
  it(`is at most ${CODEX_PROJECT_DOC_MAX_BYTES} bytes, so Codex loads all of it`, () => {
    expect(agentsMd().byteLength).toBeLessThanOrEqual(CODEX_PROJECT_DOC_MAX_BYTES);
  });

  it('keeps each section a reviewer applies, as a heading of its own', () => {
    const headings = agentsMd().toString('utf-8').split('\n');

    for (const section of REVIEWER_SECTIONS) expect(headings).toContain(section);
  });

  it('names only docs that exist, so a section moved out of it stays reachable', () => {
    const docs = linkedDocs(agentsMd().toString('utf-8'));

    expect(docs.length).toBeGreaterThan(0);
    expect(docs.filter((doc) => !existsSync(join(REPO_ROOT, doc)))).toEqual([]);
  });
});

describe('linkedDocs', () => {
  it('finds a docs path in backticks, in prose and in a markdown link, once each', () => {
    const text = 'See `docs/cross-agent-reviews.md`, docs/dev/a-b.md and [guide](docs/dev/a-b.md).';

    expect(linkedDocs(text)).toEqual(['docs/cross-agent-reviews.md', 'docs/dev/a-b.md']);
  });

  it('finds a docs path written from the repository root with a leading ./', () => {
    const text = 'See `./docs/dev/c.md` and [d](./docs/d.md).';

    expect(linkedDocs(text)).toEqual(['docs/dev/c.md', 'docs/d.md']);
  });

  it('ignores a docs path inside a longer path and a path that is not markdown', () => {
    const text =
      'Not `openspec/docs/x.md`, not `./tmp/docs/y.md`, not `../docs/z.md`, not `docs/review-templates/`, not docs/a.json.';

    expect(linkedDocs(text)).toEqual([]);
  });
});
