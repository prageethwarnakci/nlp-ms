/**
 * What `serviceAccount.wildcardClusterRole=true` brings back (GitHub issue #715).
 *
 * The wide role gives the plugin's ServiceAccount back its old RBAC. It does not give the plugin's tools back what they
 * refuse themselves: `kubectl_exec_command` runs only `get` and `delete` since GitHub issue #670
 * (packages/agentic-tools/src/tools/kubectl-guard.ts), so `scale` and `rollout` are answered by the tool whatever the role
 * grants. Three texts say what the value is for, and each has to name what the role still opens and say that `scale` and
 * `rollout` stay refused. These are checks of the text only: what the tools refuse is pinned by the plugin's own tests, and
 * the chart's rendered rules by tests/unit/helm/service-account-rbac.test.ts.
 */

import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '../../..');
const read = (file: string): string => readFileSync(path.join(ROOT, file), 'utf-8');

/**
 * The "Keeping the wide role" section of the deployment guide: the lines from its heading to the line before the next `### `
 * heading, or to the end.
 */
function keepingTheWideRole(guide: string): string {
  const found = /^### Keeping the wide role$[\s\S]*?(?=\n^### |(?![\s\S]))/m.exec(guide);
  expect(found, 'the deployment guide has no "### Keeping the wide role" heading').not.toBeNull();
  return found![0];
}

/** The comment block directly above the line `  <key>:` of charts/values.yaml, as running text. */
function commentAbove(valuesYaml: string, key: string): string {
  const lines = valuesYaml.split('\n');
  const at = lines.findIndex((line) => line.startsWith(`  ${key}:`));
  expect(at, `charts/values.yaml has no line for ${key}`).toBeGreaterThanOrEqual(0);
  const block: string[] = [];
  for (let index = at - 1; index >= 0 && /^\s+#/.test(lines[index]); index--) {
    block.unshift(lines[index].replace(/^\s*#\s?/, ''));
  }
  expect(block.length, `the comment above ${key} is empty`).toBeGreaterThan(0);
  return block.join('\n');
}

/** The sentences of a text: lines joined, split after a full stop that a capital letter, a backtick or a bracket follows. */
const sentences = (text: string): string[] =>
  text
    .replace(/\s+/g, ' ')
    .split(/(?<=[.!?])\s+(?=[A-Z`(*])/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);

/** The commands that kubectl_exec_command refuses under every role, and the promise this test looks for is about either of them. */
const COMMANDS = ['scale', 'rollout'] as const;
type Command = (typeof COMMANDS)[number];
const names = (sentence: string, command: Command): boolean => new RegExp(`\\b${command}\\b`, 'i').test(sentence);

/**
 * A word that turns a refusal into its opposite ("no longer refuses", "refuses neither", "refuses scale but not rollout"), or an
 * n't ending. "not only" and "not just" are not one: "not only restores `scale` but also ..." adds to a restoration.
 */
const NEGATION = String.raw`(?:no longer|not(?!\s+(?:only|just|merely)\b)|never|cannot|stops?|stopped|without|neither|nor|none|no)\b|n't`;
/**
 * Words that start a clause that lets a command run, or contrasts with the refusal: a refusal covers the commands next to its
 * verb, and not one after "but", "also" or "while it allows" ("not only refuses `scale` but also runs `rollout`").
 */
const ALLOWS = String.raw`(?:but|also|while|whereas|yet|although|though|however|runs?|allows?|lets?|permits?|opens?|accepts?|works?|executes?|brings?|keeps?|gives?|grants?)`;

/**
 * Whether a sentence says that the tool refuses `command`, or answers it and not the API server. Either the command comes
 * first ("`scale` and `rollout` stay refused", "are answered by the tool") or the tool does ("`kubectl_exec_command` refuses
 * `scale` and `rollout`", "blocks both", "returns a refusal for"). What refuses has to be the tool: "keep a use that the narrow
 * RBAC refuses (scale, rollout, ...)" is the promise this test exists to catch, and it holds the word "refuses" too. A negation
 * between the tool and its verb ("no longer refuses"), or between the verb and the command ("refuses neither", "refuses scale
 * but not rollout"), is not a refusal. The refusal is asked of each command on its own, so that a refusal of `rollout` does not
 * cover a promise about `scale` in the same sentence.
 *
 * It is a check of wording against the old promise, not a parser, and it has these limits. It knows the verbs listed here, so a
 * correct sentence that says it in other words fails with the sentence named: reword it, or add the verb and a helper case. It
 * cannot tell a clause that refuses one command from a later clause, joined with ", and", that allows another. And it reads
 * words: a promise that needs a pronoun, a figure of speech or another sentence to be understood ("it works as before") passes,
 * except where `comesBack` sees one of its words. The three passages are also held to the positive statements below, which is
 * what pins their meaning.
 */
function saysRefused(sentence: string, command: Command): boolean {
  const commandFirst = new RegExp(
    `\\b${command}\\b[^.]{0,200}?\\b(?:stay|stays|remain|remains|are|is)\\s+(?:still\\s+)?(?:refused|blocked|denied|rejected|answered by the tool)\\b`,
    'i'
  );
  const toolFirst = new RegExp(
    `\\b(?:kubectl_exec_command|the tool|the guard)\\b(?:(?!\\b${NEGATION})[^.]){0,80}?\\b(?:refuses|rejects|blocks|denies|answers|returns a refusal (?:for|of))\\b(?:(?!\\b${NEGATION}|\\b${ALLOWS}\\b)[^.;]){0,200}?\\b${command}\\b`,
    'i'
  );
  return commandFirst.test(sentence) || toolFirst.test(sentence);
}

/** What the failure of a check says to do about the sentences it lists. */
const REWORD =
  'Each sentence names scale or rollout without saying that the tool refuses it. If it does say so, word it the way ' +
  'the checks read ("`scale` and `rollout` stay refused", "`kubectl_exec_command` refuses `scale` and `rollout`") ' +
  'or add the verb to saysRefused with a helper case.';

/** A sentence that names the wide role itself: the value, the role it renders or what an operator calls it. */
const WIDE_ROLE = /wildcardClusterRole|wildcard ClusterRole|wide role|old reach/i;
/** Words that say a command comes back ("runs again", "brings it back", "restores them"). */
const COMES_BACK = String.raw`\b(?:again|back|restores?|restored|restoring|resumes?)\b`;
/**
 * Whether a sentence about the wide role says that something comes back. Each such word is read on its own: a negation
 * within 30 characters before it, and after the previous such word, cancels that word only ("does not bring them back"),
 * so "does not restore `rollout` but restores `scale`" still says that `scale` comes back. The sentence has to name the wide
 * role: "applying the same manifest again" in a long sentence of the changelog is about `kubectl apply`.
 */
function comesBack(sentence: string): boolean {
  if (!WIDE_ROLE.test(sentence)) return false;
  const negation = new RegExp(`(?:\\b${NEGATION})`, 'i');
  let from = 0;
  for (const word of sentence.matchAll(new RegExp(COMES_BACK, 'gi'))) {
    if (!negation.test(sentence.slice(Math.max(from, word.index - 30), word.index))) return true;
    from = word.index + word[0].length;
  }
  return false;
}

/**
 * A sentence that names scale or rollout without saying that the tool refuses it, or that says one of them comes back: a
 * refusal in one clause ("`scale` stays refused for the narrow role; with the wide role it runs again") does not cover that.
 */
const promises = (sentence: string): boolean =>
  COMMANDS.some((command) => names(sentence, command) && (!saysRefused(sentence, command) || comesBack(sentence)));
/** A sentence that names both commands and says that the tool refuses each. */
const refusesBoth = (sentence: string): boolean =>
  COMMANDS.every((command) => names(sentence, command) && saysRefused(sentence, command)) && !comesBack(sentence);

const passages: Record<string, string> = {
  'the comment above serviceAccount.wildcardClusterRole in charts/values.yaml': commentAbove(
    read('charts/values.yaml'),
    'wildcardClusterRole'
  ),
  'the #642 changelog fragment': read('changelog.d/642-narrow-plugin-clusterrole.breaking.md'),
  'the "Keeping the wide role" section of the deployment guide': keepingTheWideRole(read('docs/ai-engine/setup/deployment.md')),
};

describe.each(Object.entries(passages))('%s', (_name, text) => {
  it('says that scale and rollout stay refused', () => {
    expect(sentences(text).filter(refusesBoth)).not.toEqual([]);
  });

  it('names what the wide role still opens: get and delete of any kind (cluster-scoped included) in any namespace, apply of other manifests, logs outside the release namespace', () => {
    const flat = text.replace(/\s+/g, ' ');

    // Any kind in any namespace, cluster-scoped kinds included, and not "other kinds": the narrow Role has no `delete` of a pod,
    // no `get` outside its namespace and no `get` of a node.
    expect(flat).toMatch(/`?get`? or `?delete`? of any kind in any namespace, cluster-scoped kinds included/);
    expect(flat).toMatch(/`?apply`? of other manifests|`kubectl_apply` of other manifests/);
    expect(flat).toMatch(/logs outside the release namespace/);
  });

  it('has no sentence that names scale or rollout without saying the tool refuses it', () => {
    expect(sentences(text).filter(promises), REWORD).toEqual([]);
  });
});

/**
 * What the CI mirror does not receive (scripts/mirror-rules/exclude.txt). CI runs only in the mirror, so a test that names one of
 * these has to cope with its absence: the file is read where it exists, as in a run on the source repository, and skipped where it
 * does not. Any other file that is missing is an error.
 */
const ABSENT_FROM_THE_MIRROR: readonly string[] = ['SECURITY.md'];

/** The files of `entry` (a file, or a directory with everything under it), as paths relative to `base`. */
function listFiles(entry: string, base: string = ROOT): string[] {
  const full = path.join(base, entry);
  if (ABSENT_FROM_THE_MIRROR.includes(entry) && !existsSync(full)) return [];
  if (!statSync(full).isDirectory()) return [entry];
  return readdirSync(full).flatMap((name) => listFiles(path.join(entry, name), base));
}

/**
 * The sentences of a file that name the wide role and also scale or rollout without saying the tool refuses them. A YAML or
 * template comment loses its `#`, and a blank line, a list item, a table row, a heading or a line that starts a template
 * directive ends a sentence, so that a line with no full stop does not run into the next one. Only a sentence that names the
 * wide role counts: `kubectl rollout restart` and "until the rollout ends" are about Deployments and appear all over the guides.
 */
function wideRolePromises(file: string, text: string): string[] {
  const body = /\.(yaml|tpl|txt)$/.test(file) ? text.replace(/^\s*#\s?/gm, '') : text;
  return body
    .split(/\n\s*\n|\n(?=\s*(?:[-*|#]|\d+\.)\s)|\n(?=\s*\{\{)/)
    .flatMap(sentences)
    .filter((sentence) => WIDE_ROLE.test(sentence) && promises(sentence))
    .map((sentence) => `${file}: ${sentence.slice(0, 160)}`);
}

describe('the texts that name the wide role', () => {
  /** The files that tell an operator what a value does: the chart, its notes, the guides, the README and the release notes. */
  const roots = ['README.md', 'SECURITY.md', 'charts/values.yaml', 'charts/templates', 'docs', 'changelog.d'];

  it('say nowhere that the wide role brings scale or rollout back', () => {
    const texts = roots.flatMap((root) => listFiles(root)).filter((name) => /\.(md|yaml|txt|tpl)$/.test(name));
    expect(texts.length, 'the files to read were not found').toBeGreaterThan(20);

    expect(texts.flatMap((file) => wideRolePromises(file, read(file))), REWORD).toEqual([]);
  });

  // The CI mirror does not receive SECURITY.md (scripts/mirror-rules/exclude.txt), and CI runs only there.
  it('reads the files of the mirror, and none that the mirror lacks, but fails for any other file that is missing', () => {
    const withoutSecurityPage = path.join(ROOT, 'tests/unit/docs/fixtures');

    expect(listFiles('SECURITY.md', withoutSecurityPage)).toEqual([]);
    expect(listFiles('SECURITY.md')).toEqual(['SECURITY.md'].filter((file) => existsSync(path.join(ROOT, file))));
    expect(() => listFiles('README.md', withoutSecurityPage)).toThrow(/ENOENT/);
    expect(listFiles('wide-role-sentences.txt', withoutSecurityPage)).toEqual(['wide-role-sentences.txt']);
  });

  it('catches a sentence that promises them, in a Markdown paragraph and in a YAML comment', () => {
    expect(wideRolePromises('a.md', 'Set `wildcardClusterRole=true` and `scale` and `rollout` work again.\n')).toHaveLength(1);
    expect(wideRolePromises('b.yaml', '  # With the wide role on, kubectl scale\n  # works as it did.\n  key: false\n')).toHaveLength(1);
  });

  it('leaves alone a sentence about restarting a Deployment, and one that says the tool refuses', () => {
    expect(wideRolePromises('a.md', 'Run `kubectl rollout restart deployment/nlp-ms` after the upgrade.\n')).toEqual([]);
    expect(wideRolePromises('a.md', 'With `wildcardClusterRole=true`, `scale` and `rollout` stay refused.\n')).toEqual([]);
    expect(wideRolePromises('a.md', '- The wide role: `get` of other kinds\n- `scale` and `rollout` stay refused\n')).toEqual([]);
    expect(wideRolePromises('n.txt', 'Restart: kubectl rollout restart deployment/x\n{{- else }}\n  see serviceAccount.wildcardClusterRole.\n')).toEqual([]);
  });
});

/**
 * How the sentence checks have to read a sentence: as a promise that scale or rollout runs under the wide role, as saying that
 * the tool refuses both, or as neither (it names at most one of them, or none, and promises nothing). The sentences are in
 * fixtures/wide-role-sentences.txt, one a line as "<reading>: <sentence>".
 */
type Reading = 'promise' | 'refuses both' | 'neither';
const READINGS_FILE = 'tests/unit/docs/fixtures/wide-role-sentences.txt';

function readings(text: string): Array<[Reading, string]> {
  return text
    .split('\n')
    .filter((line) => line.trim() !== '' && !line.startsWith('#'))
    .map((line): [Reading, string] => {
      const [, reading, sentence] = /^(promise|refuses both|neither): (.+)$/.exec(line) ?? [];
      expect(sentence, `${READINGS_FILE}: not "<reading>: <sentence>": ${line.slice(0, 60)}`).toBeDefined();
      return [reading as Reading, sentence];
    });
}

describe('the sentence checks', () => {
  it.each(readings(read(READINGS_FILE)))('read as %s: %j', (reading, sentence) => {
    expect(promises(sentence)).toBe(reading === 'promise');
    expect(refusesBoth(sentence)).toBe(reading === 'refuses both');
  });

  it('take a sentence of each reading from the fixture, so that an emptied file cannot pass', () => {
    const all = readings(read(READINGS_FILE));

    expect(all.filter(([reading]) => reading === 'promise').length).toBeGreaterThan(20);
    expect(all.filter(([reading]) => reading === 'refuses both').length).toBeGreaterThan(10);
    expect(all.filter(([reading]) => reading === 'neither').length).toBeGreaterThan(0);
  });

  it('refuse a line of the fixture that has no known reading', () => {
    expect(() => readings('# a comment\n\nmaybe: a sentence\n')).toThrow(/not "<reading>: <sentence>"/);
    expect(readings('# a comment\n\npromise: a sentence\n')).toEqual([['promise', 'a sentence']]);
  });

  it('fail for a key or a heading that is not there, so a renamed one cannot pass as empty', () => {
    expect(() => commentAbove('serviceAccount:\n  create: true\n', 'wildcardClusterRole')).toThrow(/no line for wildcardClusterRole/);
    expect(() => keepingTheWideRole('# a\n### Another heading\n')).toThrow(/no "### Keeping the wide role" heading/);
  });

  // The boundary is that of the helper this one replaced: the lines from the heading up to the line before the next heading, so a blank
  // line before that heading is the last line, and the text ends in one newline.
  it.each([
    ['a blank line before the next heading', '### A\nx\n### Keeping the wide role\ny\nz\n\n### B\nw\n', '### Keeping the wide role\ny\nz\n'],
    ['no blank line before the next heading', '### A\nx\n### Keeping the wide role\ny\nz\n### B\nw\n', '### Keeping the wide role\ny\nz'],
    ['no next heading', '### Keeping the wide role\ny\n', '### Keeping the wide role\ny\n'],
  ])('read the section of the guide with %s', (_case, guide, expected) => {
    expect(keepingTheWideRole(guide)).toBe(expected);
  });

  it('read the real guide as the helper it replaced did: from the heading to one newline at the end', () => {
    const section = passages['the "Keeping the wide role" section of the deployment guide'];

    expect(section.endsWith('\n')).toBe(true);
    expect(section.endsWith('\n\n')).toBe(false);
    expect(section.startsWith('### Keeping the wide role\n')).toBe(true);
  });
});
