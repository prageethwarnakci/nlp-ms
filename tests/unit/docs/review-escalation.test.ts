/**
 * Guard for GitHub issue #395: the requester, not the luna reviewer, escalates a luna review to terra.
 *
 * The escalation rule was written for the requester but did not say so, and the review command tells the reviewer to
 * follow the same document. In PR #393's review, luna read the rule as addressed to itself, failed to start a nested
 * `codex exec` in its sandbox, ran an unrecorded sub-agent instead, titled that output "Terra Re-review Response" and
 * set `reviewer_model` to terra. These tests pin the wording that closes that gap in each place a reviewer or requester
 * reads it, and the issue-label rule that sits in AGENTS.md's "Follow-up issues" paragraph.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

const REPO_ROOT = join(__dirname, '..', '..', '..');

const read = (relativePath: string): string =>
  readFileSync(join(REPO_ROOT, relativePath), 'utf-8');

/** Collapses hard wraps, shell line continuations and runs of spaces, so a phrase matches however the file wraps it. */
function flatten(text: string): string {
  return text.replace(/\\\n/g, ' ').replace(/\s+/g, ' ');
}

/**
 * The text under a markdown heading, up to the next heading of the same or a higher level. A `#` line inside a fenced
 * code block is a shell comment, not a heading. Throws if the heading is missing.
 */
function section(markdown: string, heading: string): string {
  const lines = markdown.split('\n');
  const start = lines.indexOf(heading);
  if (start === -1) throw new Error(`heading not found: ${heading}`);
  const level = heading.match(/^#+/)?.[0].length ?? 0;
  let inFence = false;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].startsWith('```')) inFence = !inFence;
    const hashes = lines[i].match(/^(#+) /)?.[1];
    if (!inFence && hashes !== undefined && hashes.length <= level) {
      end = i;
      break;
    }
  }
  return lines.slice(start + 1, end).join('\n');
}

/** The paragraph that starts with a bold lead-in such as `**Reviewer model:**`. Throws if it is missing. */
function paragraph(markdown: string, leadIn: string): string {
  const found = markdown
    .split(/\n\s*\n/)
    .find(block => block.startsWith(leadIn));
  if (found === undefined) throw new Error(`paragraph not found: ${leadIn}`);
  return found;
}

describe('review escalation rule (#395)', () => {
  describe('AGENTS.md "Reviewer model"', () => {
    const rule = (): string =>
      flatten(paragraph(read('AGENTS.md'), '**Reviewer model:**'));

    it('says the requester escalates, not luna', () => {
      expect(rule()).toMatch(/the requester escalates, not luna/i);
    });

    it('says luna ends at its Doubts: line and never starts, imitates or labels a terra review', () => {
      expect(rule()).toMatch(/luna ends at its `Doubts:` line/i);
      expect(rule()).toMatch(
        /never starts, imitates or labels a terra review/i
      );
    });

    it('credits a section only to a model that ran it, and reviewer_model to the last verdict', () => {
      expect(rule()).toMatch(
        /credited to a model only when that model ran it/i
      );
      expect(rule()).toMatch(
        /`reviewer_model` records the model that produced the last verdict/i
      );
    });
  });

  describe('docs/cross-agent-reviews.md "Reviewer model"', () => {
    const rule = (): string =>
      flatten(
        section(read('docs/cross-agent-reviews.md'), '## Reviewer model')
      );

    it('says the requester escalates, not the reviewer', () => {
      expect(rule()).toMatch(
        /the \*\*requester\*\* escalates, not the reviewer/i
      );
    });

    it('says luna ends at its Doubts: line and does not start, imitate, label or delegate a terra review', () => {
      expect(rule()).toMatch(/luna ends its review at its `Doubts:` line/i);
      expect(rule()).toMatch(
        /does not start, imitate or label a terra review/i
      );
      expect(rule()).toMatch(
        /does not hand its review to another model or a sub-agent/i
      );
    });

    it('credits a section only to a model that ran it, and reviewer_model to the last verdict', () => {
      expect(rule()).toMatch(
        /credited to a model only when that model ran it/i
      );
      expect(rule()).toMatch(
        /`reviewer_model` records the model that produced the file's last verdict/i
      );
    });

    it('has the requester record reviewer_model from what codex exec printed, since a Codex reviewer cannot see its own model', () => {
      // A terra run in PR #398's review could not see which model it ran as and overwrote a correct
      // `reviewer_model` with "GPT-6 (reasoning effort not exposed)"; only the requester sees the banner.
      expect(rule()).toMatch(
        /the requester corrects the field to what `codex exec` printed/i
      );
      expect(rule()).toMatch(
        /a codex reviewer cannot see which model it runs as, so it leaves the field as the requester set it/i
      );
      expect(rule()).not.toMatch(
        /the reviewer must correct the field to the model it actually ran as/i
      );
    });
  });

  describe('the prompt a reviewer is invoked with', () => {
    it('CLAUDE.md "Cross-Agent Review Detection" command tells the reviewer not to escalate or delegate to another model or a sub-agent', () => {
      const detection = section(
        read('CLAUDE.md'),
        '## Cross-Agent Review Detection'
      );
      const command = detection.match(/codex exec [\s\S]*?< \/dev\/null/)?.[0];

      expect(command).toBeDefined();
      expect(flatten(command!)).toMatch(
        /do not escalate or delegate to another model or a sub-agent/i
      );
    });

    it('CLAUDE.md says the requester, not luna, escalates a luna review', () => {
      const detection = flatten(
        section(read('CLAUDE.md'), '## Cross-Agent Review Detection')
      );

      expect(detection).toMatch(/you \(the requester\) escalate, not luna/i);
    });

    it('docs/cross-agent-reviews.md fallback reviewer prompt tells the reviewer not to escalate or delegate to another model or a sub-agent', () => {
      const prompts = section(
        read('docs/cross-agent-reviews.md'),
        '## Example prompts'
      );
      const reviewerPrompt = prompts
        .split('\n')
        .find(line => line.startsWith('> Watch .agent-reviews/active'));

      expect(reviewerPrompt).toBeDefined();
      expect(reviewerPrompt).toMatch(
        /do not escalate or delegate to another model or a sub-agent/i
      );
    });
  });
});

describe('issue labels rule', () => {
  it('AGENTS.md "Follow-up issues" gives every new issue one severity and one priority label', () => {
    const rule = flatten(paragraph(read('AGENTS.md'), '**Follow-up issues:**'));

    expect(rule).toContain('`severity: critical|high|medium|low`');
    expect(rule).toContain('`priority: p1|p2|p3`');
    expect(rule).toMatch(/severity a review or audit already stated/i);
  });

  it('applies the labels to every issue an agent opens, not only follow-up issues', () => {
    const rule = flatten(paragraph(read('AGENTS.md'), '**Follow-up issues:**'));

    expect(rule).toMatch(
      /every issue you open, follow-up or not, gets exactly one/i
    );
  });
});

describe('section', () => {
  const doc = '# Title\n\n## A\n\nalpha\n\n### A.1\n\nnested\n\n## B\n\nbeta\n';

  it('returns the text under a heading, nested headings included, up to the next heading of its level', () => {
    expect(section(doc, '## A')).toBe('\nalpha\n\n### A.1\n\nnested\n');
    expect(section(doc, '## B')).toBe('\nbeta\n');
  });

  it('reads past a # comment inside a fenced code block, which is not a heading', () => {
    const withFence =
      '## A\n\n```bash\n# a shell comment\ncodex exec\n```\n\n## B\n';

    expect(section(withFence, '## A')).toBe(
      '\n```bash\n# a shell comment\ncodex exec\n```\n'
    );
  });

  it('throws for a heading that is not there, so a renamed heading fails the guard instead of passing it', () => {
    expect(() => section(doc, '## Missing')).toThrow(
      'heading not found: ## Missing'
    );
  });
});

describe('paragraph', () => {
  it('returns the paragraph that starts with a bold lead-in', () => {
    expect(paragraph('**A:** one\ntwo\n\n**B:** three', '**B:**')).toBe(
      '**B:** three'
    );
  });

  it('throws for a lead-in that starts no paragraph, so a renamed rule fails the guard instead of passing it', () => {
    expect(() => paragraph('see **A:** inline', '**A:**')).toThrow(
      'paragraph not found: **A:**'
    );
  });
});

describe('flatten', () => {
  it('joins shell line continuations and hard-wrapped lines into single spaces', () => {
    expect(flatten('a \\\n   b\nc  d')).toBe('a b c d');
  });
});
