/**
 * Unit Test: the dev deploy scripts keep the nlp-ms-secrets Secret operator-owned (GitHub #619, OpenSpec change
 * authenticate-plugin-execute-calls, tasks 2.7 and 3.6; review finding CR-010).
 *
 * The chart renders the Secret `secrets.name` when at least one credential value is supplied (the `nlp-ms.secretOwner` helper
 * of charts/templates/_helpers.tpl, which lists ten values now: the eight credentials and the two plugin token values) and
 * renders nothing when none is. The dev scripts create the Secret with kubectl and must keep Helm out of it, so each blanks
 * every one of those values on its `helm upgrade --install nlp-ms-stack`, through the umbrella chart's prefix `nlp-ms.`:
 *  - scripts/deploy-dev-complete.sh (`--set nlp-ms.secrets.<value>= \`)
 *  - scripts/nlp-ms.nu (`--set "nlp-ms.secrets.<value>="`)
 * A release that keeps a value from an earlier revision (`--reuse-values`, which the bash script passes) would otherwise flip
 * to chart-owned, and the render guard (design D7) would then ask for the two plugin tokens or delete the dev Secret.
 *
 * The credential values are PARSED from the helper, not listed here, so a credential added to the chart later fails this test
 * until both scripts blank it. An entry of the helper in a form the parser does not know fails the test too (it is never
 * skipped), and so does a script whose `helm upgrade` command cannot be found. Reads files; the last describe renders the chart
 * with `helm template` (no cluster).
 */

import { describe, expect, test } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { parseYamlDocs, runHelmTemplate } from './_helpers/helm-template';

const REPO_ROOT = path.join(__dirname, '../../..');
const read = (relative: string): string => fs.readFileSync(path.join(REPO_ROOT, relative), 'utf-8');

const HELPERS = read('charts/templates/_helpers.tpl');
const SCRIPTS = ['scripts/deploy-dev-complete.sh', 'scripts/nlp-ms.nu'] as const;
/** The umbrella chart's dependency name: the prefix of every value the dev scripts give the chart. */
const UMBRELLA_PREFIX = 'nlp-ms.';

/** The text of the `{{- define "<name>" -}} ... {{- end -}}` block of a template file; throws when there is none. */
function defineBlock(templates: string, name: string): string {
  const start = templates.indexOf(`{{- define "${name}" -}}`);
  if (start === -1) throw new Error(`no define "${name}" in the template text`);
  const end = templates.indexOf('{{- end -}}', start);
  if (end === -1) throw new Error(`define "${name}" has no end`);
  return templates.slice(start, end);
}

/** The parenthesised groups at the top level of `text` (each without its outer parentheses); throws on unbalanced text. */
function topLevelGroups(text: string): string[] {
  const groups: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '(') {
      if (depth === 0) from = i + 1;
      depth++;
    } else if (text[i] === ')') {
      depth--;
      if (depth < 0) throw new Error('unbalanced parentheses');
      if (depth === 0) groups.push(text.slice(from, i));
    }
  }
  if (depth !== 0) throw new Error('unbalanced parentheses');
  return groups;
}

/**
 * The credential values the `nlp-ms.secretOwner` helper lists, as paths under `secrets.` (`auth.token`, `aiProviderKey`,
 * `pluginServerToken.token`). Knows the two forms the helper uses: `(dig "a" "b" "" $secrets)` and
 * `(include "nlp-ms.pluginTokenValue" (dict "root" . "block" "<name>") | include "nlp-ms.pluginTokenTrim")`, with or without the trim
 * (`| trim` before Cross-Agent Review CR-002, the plugin's own trim now) that keeps a whitespace-only token from making the chart the
 * owner (audit finding A-003). Any other entry throws.
 */
function parseOwnerValues(templates: string): string[] {
  const block = defineBlock(templates, 'nlp-ms.secretOwner');
  const listAt = block.indexOf('compact (list');
  if (listAt === -1) throw new Error('nlp-ms.secretOwner has no `compact (list ...)`');
  // the first group from `(list` on is the whole list (`list (a) (b) ...`): its entries are the groups inside it
  const [list] = topLevelGroups(block.slice(listAt + 'compact '.length));
  const entries = topLevelGroups(list.replace(/^\s*list\b/, ''));
  if (entries.length === 0) throw new Error('nlp-ms.secretOwner lists no credential value');
  return entries.map(entry => {
    const text = entry.trim();
    const dig = /^dig\s+((?:"[^"]*"\s+)+)\$secrets$/.exec(text);
    if (dig) {
      const strings = [...dig[1].matchAll(/"([^"]*)"/g)].map(match => match[1]);
      // the last string is dig's default, the empty string
      if (strings.length < 2 || strings[strings.length - 1] !== '') throw new Error(`unrecognised dig entry in nlp-ms.secretOwner: (${text})`);
      return strings.slice(0, -1).join('.');
    }
    const plugin = /^include\s+"nlp-ms\.pluginTokenValue"\s+\(dict\s+"root"\s+\.\s+"block"\s+"([A-Za-z0-9]+)"\)(?:\s*\|\s*(?:trim|include\s+"nlp-ms\.pluginTokenTrim"))?$/.exec(text);
    if (plugin) return `${plugin[1]}.token`;
    throw new Error(`unrecognised entry in nlp-ms.secretOwner: (${text})`);
  });
}

/**
 * The text of the `helm upgrade --install nlp-ms-stack` command in a dev script, comment lines removed: the shell script's
 * backslash-continued lines, or the nushell script's parenthesised call up to the line that is just `)`. Throws when the
 * script has none, or more than one (a second call would need its own check).
 */
function stackUpgradeCommand(script: string, file: string): string {
  const lines = script.split('\n');
  const starts = lines.flatMap((line, index) => (/helm upgrade --install nlp-ms-stack\b/.test(line) && !line.trimStart().startsWith('#') ? [index] : []));
  if (starts.length !== 1) throw new Error(`${file} has ${starts.length} \`helm upgrade --install nlp-ms-stack\` commands, expected exactly one`);
  const command: string[] = [];
  for (let i = starts[0]; i < lines.length; i++) {
    const line = lines[i];
    if (i > starts[0] && line.trim() === ')') break;
    if (!line.trimStart().startsWith('#')) command.push(line);
    if (file.endsWith('.sh') && !line.trimEnd().endsWith('\\')) break;
  }
  return command.join('\n');
}

/** Every `--set` or `--set-string` of a value under `nlp-ms.secrets.` in `command`: its path under `secrets.` and the value it is given. */
function secretsSets(command: string): { path: string; value: string }[] {
  return [...command.matchAll(/--set(?:-string)?\s+(["']?)nlp-ms\.secrets\.([A-Za-z0-9_.]+)=([^\s"']*)\1(?=\s|$)/g)].map(match => ({ path: match[2], value: match[3] }));
}

/** The credential values of `values` the command blanks (sets to the empty string). */
function blankedValues(command: string): string[] {
  return secretsSets(command).filter(set => set.value === '').map(set => set.path);
}

/** The Secrets a render holds, as name and key names (never a value, so a failing assertion cannot print one). */
function renderedSecrets(stdout: string): { name: string; keys: string[] }[] {
  return (parseYamlDocs(stdout) as { kind?: string; metadata?: { name?: string }; stringData?: Record<string, string>; data?: Record<string, string> }[])
    .filter(doc => doc.kind === 'Secret')
    .map(doc => ({ name: doc.metadata?.name ?? '', keys: Object.keys({ ...doc.data, ...doc.stringData }).sort() }));
}

const OWNER_VALUES = parseOwnerValues(HELPERS);

describe('the nlp-ms.secretOwner helper, as the drift test reads it', () => {
  test('lists the eight credentials and the two plugin token values (a floor, so a parser that returns nothing cannot pass)', () => {
    expect(OWNER_VALUES).toEqual(
      expect.arrayContaining([
        'auth.token',
        'anthropic.apiKey',
        'openai.apiKey',
        'customEmbeddings.apiKey',
        'aiProviderKey',
        'dispatchToken.token',
        'icMsBearerToken.token',
        'idMsBearerToken.token',
        'pluginServerToken.token',
        'pluginWorkerToken.token',
      ])
    );
    expect(new Set(OWNER_VALUES).size).toBe(OWNER_VALUES.length);
  });

  test('the prefix the scripts use is the umbrella chart dependency name', () => {
    const chart = yaml.load(read('charts/nlp-ms-stack/Chart.yaml')) as { dependencies: { name: string; alias?: string }[] };
    expect(chart.dependencies.map(dependency => dependency.alias ?? dependency.name)).toEqual([UMBRELLA_PREFIX.slice(0, -1)]);
  });
});

describe('the dev scripts blank every credential value of the Secret owner condition, so the Secret stays operator-owned (#619, CR-010)', () => {
  describe.each(SCRIPTS)('%s', file => {
    const command = stackUpgradeCommand(read(file), file);

    test('blanks every value the chart lists (a missing one names the value)', () => {
      const blanked = blankedValues(command);
      expect(OWNER_VALUES.filter(value => !blanked.includes(value))).toEqual([]);
    });

    test('sets no listed credential value to anything but the empty string', () => {
      const set = secretsSets(command)
        .filter(entry => OWNER_VALUES.includes(entry.path) && entry.value !== '')
        .map(entry => entry.path);
      expect(set).toEqual([]);
    });

    test('is not told the plugin token key names or values some other way (the tokens are Secret entries, not chart values)', () => {
      expect(command).not.toMatch(/pluginServerToken\.token=[^\s"']/);
      expect(command).not.toMatch(/pluginWorkerToken\.token=[^\s"']/);
    });
  });
});

describe('the drift test itself: what it catches', () => {
  const NINTH = HELPERS.replace('(dig "idMsBearerToken" "token" "" $secrets)', '(dig "idMsBearerToken" "token" "" $secrets)\n  (dig "ninthCredential" "token" "" $secrets)');

  test('a credential added to the helper is parsed, and a script that does not blank it is reported', () => {
    expect(NINTH).not.toBe(HELPERS);
    const values = parseOwnerValues(NINTH);
    expect(values).toContain('ninthCredential.token');
    for (const file of SCRIPTS) {
      const blanked = blankedValues(stackUpgradeCommand(read(file), file));
      const missing = (listed: string[]) => listed.filter(value => !blanked.includes(value));
      // only what the added credential adds, so this case does not depend on how complete the scripts are today
      expect(missing(values).filter(value => !missing(OWNER_VALUES).includes(value))).toEqual(['ninthCredential.token']);
    }
  });

  test('a helper entry in a form the parser does not know throws, and is not skipped', () => {
    const odd = HELPERS.replace('(dig "idMsBearerToken" "token" "" $secrets)', '(index $secrets "idMsBearerToken")');
    expect(odd).not.toBe(HELPERS);
    expect(() => parseOwnerValues(odd)).toThrow(/unrecognised entry in nlp-ms\.secretOwner/);
  });

  test('a missing define, an empty list and unbalanced parentheses throw', () => {
    expect(() => parseOwnerValues('{{- define "other" -}}{{- end -}}')).toThrow(/no define "nlp-ms\.secretOwner"/);
    expect(() => parseOwnerValues('{{- define "nlp-ms.secretOwner" -}}{{- $x := compact (list) -}}{{- end -}}')).toThrow(/lists no credential value/);
    expect(() => parseOwnerValues('{{- define "nlp-ms.secretOwner" -}}{{- $x := compact (list (dig "a" "" $secrets) -}}{{- end -}}')).toThrow(/unbalanced/);
  });

  test('a blank in a comment, a blank with a value, and a value under another prefix are not blanks', () => {
    const bash = [
      'helm upgrade --install nlp-ms-stack chart \\',
      '  --set nlp-ms.secrets.auth.token= \\',
      '  --set nlp-ms.secrets.anthropic.apiKey=real-value \\',
      '  --set secrets.openai.apiKey= \\',
      '  --set other.secrets.aiProviderKey= \\',
      '  --timeout 8m',
      '# --set nlp-ms.secrets.customEmbeddings.apiKey=',
    ].join('\n');
    expect(blankedValues(stackUpgradeCommand(bash, 'x.sh'))).toEqual(['auth.token']);
    const nu = [
      '    (',
      '        helm upgrade --install nlp-ms-stack',
      '            "./charts/nlp-ms-stack"',
      '            --set "nlp-ms.secrets.auth.token="',
      '            # --set "nlp-ms.secrets.openai.apiKey="',
      '            --set "nlp-ms.secrets.anthropic.apiKey=value"',
      '            --set-string "nlp-ms.secrets.aiProviderKey="',
      '    )',
      '    --set "nlp-ms.secrets.customEmbeddings.apiKey="',
    ].join('\n');
    expect(blankedValues(stackUpgradeCommand(nu, 'x.nu'))).toEqual(['auth.token', 'aiProviderKey']);
  });

  test('a script with no helm upgrade of the stack, or with two, throws', () => {
    expect(() => stackUpgradeCommand('echo nothing', 'x.sh')).toThrow(/has 0/);
    expect(() => stackUpgradeCommand('helm upgrade --install nlp-ms-stack a\nhelm upgrade --install nlp-ms-stack b', 'x.sh')).toThrow(/has 2/);
  });
});

describe('rendering the chart with each script\'s blanks over a release that supplied every credential leaves the Secret to the operator', () => {
  // Padded to 40 characters: the two plugin token values must be tokens the plugin accepts (32 or more visible-ASCII characters), or the
  // render guard refuses them (audit finding A-003). Every value stays distinct through its index and path.
  const supplied = OWNER_VALUES.map((value, index) => `secrets.${value}=${`value-${index}-${value}`.padEnd(40, 'x')}`);

  test('control: every credential value supplied makes the chart render the Secret', () => {
    const run = runHelmTemplate({ set: supplied });

    expect(run.status, run.stderr).toBe(0);
    expect(renderedSecrets(run.stdout).map(secret => secret.name)).toEqual(['nlp-ms-secrets']);
  });

  test.each(SCRIPTS)('%s: with its own blanks applied after them, no Secret is rendered and the render succeeds', file => {
    const blanks = secretsSets(stackUpgradeCommand(read(file), file))
      .filter(entry => entry.value === '')
      .map(entry => `secrets.${entry.path}=`);
    const run = runHelmTemplate({ set: [...supplied, ...blanks] });

    expect(run.status, run.stderr).toBe(0);
    expect(renderedSecrets(run.stdout)).toEqual([]);
  });
});
