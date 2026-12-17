/**
 * Guard for the agent instructions about claiming a PRD's sub-issues (GitHub issue #470, follow-up to #445).
 *
 * The owner's decision of 2026-12-17: each task's sub-issue is claimed when its task is started, and a claim on the PRD issue
 * does not cover its sub-issues. AGENTS.md "Claiming an issue", `/nlp-prd-start` and `/nlp-prd-next` all say so, and the
 * dispatcher exception stays: a unit whose dispatcher claimed the issue for it neither skips nor labels it again.
 *
 * `.claude/` is not published to the CI mirror (scripts/mirror-rules/exclude.txt), so the cases that read the two skills are
 * skipped there and run in the source repository; the AGENTS.md cases run everywhere.
 */

import { describe, expect, test } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { MIRROR_REPO } from '../ci/_helpers/workflow-conditions';

const REPO_ROOT = join(__dirname, '../../..');
const AGENTS = 'AGENTS.md';
const START = '.claude/skills/nlp-prd-start/SKILL.md';
const NEXT = '.claude/skills/nlp-prd-next/SKILL.md';
const IN_THE_MIRROR = process.env.GITHUB_REPOSITORY === MIRROR_REPO;

const read = (file: string): string => readFileSync(join(REPO_ROOT, file), 'utf8').replace(/\s+/g, ' ');

/** The "Claiming an issue" paragraph and its bullets, up to the next paragraph of the section. */
const claimingSection = (): string => {
  const text = read(AGENTS);
  return text.slice(text.indexOf('**Claiming an issue:**'), text.indexOf('**Starting feature work:**'));
};

/** The files that carry the rule, as [file, text]: the skills only where `.claude/` exists. */
const RULE_FILES: Array<[string, () => string]> = [
  [AGENTS, claimingSection],
  [START, () => read(START)],
  [NEXT, () => read(NEXT)],
].filter(([file]) => file === AGENTS || !IN_THE_MIRROR) as Array<[string, () => string]>;

const RULE = [
  ['a PRD claim does not cover its sub-issues', 'does not cover its sub-issues'],
  ['each sub-issue is claimed when its task is started', 'is claimed when its task is started'],
];

describe('the sub-issue claiming rule (#470)', () => {
  describe('Positive Cases', () => {
    describe.each(RULE_FILES)('%s', (_file, text) => {
      test.each(RULE)('says %s', (_label, phrase) => {
        expect(text()).toContain(phrase);
      });
    });

    test('AGENTS.md keeps the dispatcher exception for a unit and names it in the sub-issue rule', () => {
      expect(claimingSection()).toContain('does not skip the issue its dispatcher claimed for it');
      expect(claimingSection()).toContain('unless its dispatcher already claimed it');
    });

    describe.skipIf(IN_THE_MIRROR)('/nlp-prd-next (the skills are not in the CI mirror)', () => {
      test('says the sub-issue is not claimed when the task is recommended', () => {
        expect(read(NEXT)).toContain('not when it is recommended');
      });

      test('still skips a task whose sub-issue is labelled', () => {
        expect(read(NEXT)).toContain('skip the issue** if it carries `status: in progress`');
      });

      test('Step 7 leaves a claim a dispatcher made for the unit alone', () => {
        expect(read(NEXT)).toContain('neither label it again nor comment again');
      });
    });
  });

  describe('Negative Cases', () => {
    test.each(RULE_FILES.map(([file]) => file))('%s does not say a PRD claim covers its sub-issues', (file) => {
      expect(/(?<!not )covers? its sub-issues/i.exec(read(file))?.[0]).toBeUndefined();
    });
  });
});
