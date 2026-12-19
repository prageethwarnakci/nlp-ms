/**
 * Shared helper for the unit tests that ask which paths the CI mirror leaves out (GitHub issues #570 and #713).
 *
 * The one list is scripts/mirror-rules/exclude.txt. scripts/mirror-to-ci-repo.sh applies it (strip_rules, then
 * filter_excluded): a line that ends in "/" is a directory and everything under it, any other line is exactly that
 * file, and comments, blank lines and surrounding blanks are ignored. This is the same reading in TypeScript, so a test
 * does not write a second one. tests/unit/ci/mirror-rules-real-tree.test.ts checks it against the files the real script
 * leaves out of the real tree, so the two cannot drift apart unseen.
 *
 * The rules are not published to the mirror, so only call readExcludeRules where the test is skipped in the mirror.
 */
import { readFileSync } from 'fs';
import { join } from 'path';

/** The lines of a rules file that hold a rule: no comments, no blank lines, no surrounding blanks or carriage return. */
export function ruleLines(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
}

/** The rules of scripts/mirror-rules/exclude.txt in the checkout at `repoRoot`. */
export function readExcludeRules(repoRoot: string): string[] {
  return ruleLines(readFileSync(join(repoRoot, 'scripts', 'mirror-rules', 'exclude.txt'), 'utf8'));
}

/**
 * The rule that leaves `path` (from the repository root, `/` separators) out of the mirror, or undefined when the mirror
 * receives it. A file rule names that exact path; a directory rule (a trailing `/`) names every path that starts with it.
 */
export function excludeRuleFor(path: string, rules: readonly string[]): string | undefined {
  return rules.find((rule) => (rule.endsWith('/') ? path.startsWith(rule) : path === rule));
}
