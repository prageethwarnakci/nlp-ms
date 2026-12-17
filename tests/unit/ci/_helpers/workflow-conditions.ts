/**
 * Shared helper for the tests/unit/ci tests that pin a workflow job's `if:` guard by evaluating it
 * rather than matching its text (GitHub issue #570).
 *
 * Only the small expression subset the guards use is supported: `||` and `&&` of `always()` and
 * `github.<key> ==|!= '<literal>'`. Anything outside that grammar throws, so a guard cannot drift
 * into something these tests do not understand.
 */

export interface GithubContext {
  repository: string;
  event_name: string;
  ref: string;
}

/** The repository CI runs in, since it is switched off for good in the source repository (issue #570). */
export const MIRROR_REPO = 'prageethwarnakci/nlp-ms';
/** This repository, the source the mirror copies. */
export const SOURCE_REPO = 'prageethwarnak/nlp-ms';

const COMPARISON = /^github\.(repository|event_name|ref)\s*(==|!=)\s*'([^']*)'$/;

/** Whether a job with this `if:` (or none) runs for the given github context. */
export function jobRuns(condition: string | boolean | undefined, github: GithubContext): boolean {
  if (condition === undefined) return true;
  return evaluateCondition(condition, github);
}

export function evaluateCondition(raw: string | boolean | undefined, github: GithubContext): boolean {
  if (typeof raw !== 'string') throw new Error(`condition is not a string: ${String(raw)}`);
  const expression = raw.replace(/^\s*\$\{\{\s*/, '').replace(/\s*\}\}\s*$/, '');
  return expression.split('||').some((alternative) =>
    alternative.split('&&').every((termRaw) => {
      const term = termRaw.trim();
      if (term === 'always()') return true;
      const match = COMPARISON.exec(term);
      if (match === null) throw new Error(`unsupported term "${term}" in condition: ${raw}`);
      const [, key, operator, literal] = match;
      const actual = github[key as keyof GithubContext];
      return operator === '==' ? actual === literal : actual !== literal;
    }),
  );
}
