/**
 * Unit test: the matcher that tells which paths the CI mirror leaves out (GitHub issues #570 and #713)
 *
 * scripts/mirror-to-ci-repo.sh leaves out the paths in scripts/mirror-rules/exclude.txt. Tests that need to ask
 * "does the mirror get this path?" use the matcher in _helpers/mirror-exclude-rules.ts instead of writing a second
 * one. This file pins its rules on fixtures; mirror-rules-real-tree.test.ts checks it against what the real script
 * leaves out of the real tree, so the matcher and the script cannot drift apart unseen.
 */
import { describe, expect, it } from 'vitest';
import { excludeRuleFor, ruleLines } from './_helpers/mirror-exclude-rules';

describe('ruleLines', () => {
  it('drops comments and blank lines, trims each line and ignores a carriage return, as the script does', () => {
    const text = ['# a comment', '', '  .claude/  ', 'SECURITY.md\r', '   ', '#', 'gitlab/'].join('\n');

    expect(ruleLines(text)).toEqual(['.claude/', 'SECURITY.md', 'gitlab/']);
  });

  it('drops a comment line that is indented, as the script does', () => {
    expect(ruleLines('   # indented comment\nassets/')).toEqual(['assets/']);
  });

  it('returns nothing for an empty file', () => {
    expect(ruleLines('')).toEqual([]);
  });
});

describe('excludeRuleFor', () => {
  const rules = ['.claude/', 'SECURITY.md', 'docs/dev/gitlab-export.md', 'scripts/mirror-rules/'];

  describe('Positive Cases', () => {
    it('answers the rule that leaves a file out, for a file rule', () => {
      expect(excludeRuleFor('SECURITY.md', rules)).toBe('SECURITY.md');
      expect(excludeRuleFor('docs/dev/gitlab-export.md', rules)).toBe('docs/dev/gitlab-export.md');
    });

    it('answers the rule that leaves a file out, for anything under a directory rule, at any depth', () => {
      expect(excludeRuleFor('.claude/settings.json', rules)).toBe('.claude/');
      expect(excludeRuleFor('scripts/mirror-rules/nested/deep/exclude.txt', rules)).toBe('scripts/mirror-rules/');
    });

    it('answers a directory itself written with its trailing slash', () => {
      expect(excludeRuleFor('.claude/', rules)).toBe('.claude/');
    });
  });

  describe('Negative Cases', () => {
    it('answers nothing for a path no rule names', () => {
      expect(excludeRuleFor('README.md', rules)).toBeUndefined();
      expect(excludeRuleFor('docs/dev/ci-mirror.md', rules)).toBeUndefined();
      expect(excludeRuleFor('scripts/mirror-to-ci-repo.sh', rules)).toBeUndefined();
    });

    it('does not read a file rule as a prefix: a longer name that starts with it stays', () => {
      expect(excludeRuleFor('SECURITY.md.bak', rules)).toBeUndefined();
      expect(excludeRuleFor('SECURITY.md/notes.md', rules)).toBeUndefined();
    });

    it('does not read a directory rule as a name prefix: a sibling that starts with the same letters stays', () => {
      expect(excludeRuleFor('scripts/mirror-rules-extra/x.md', rules)).toBeUndefined();
      expect(excludeRuleFor('.claude-notes/x.md', rules)).toBeUndefined();
    });

    it('does not treat the bare name of a directory as inside it (a rule matches paths, not intent)', () => {
      expect(excludeRuleFor('.claude', rules)).toBeUndefined();
    });

    it('is case sensitive, as the script and git are', () => {
      expect(excludeRuleFor('security.md', rules)).toBeUndefined();
      expect(excludeRuleFor('.Claude/x', rules)).toBeUndefined();
    });

    it('answers nothing when there are no rules', () => {
      expect(excludeRuleFor('SECURITY.md', [])).toBeUndefined();
    });
  });
});
