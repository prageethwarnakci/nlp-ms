/**
 * Unit Test: postgres.external.port fails at render time unless it is a whole number from 1 to 65535 (GitHub #497)
 *
 * The chart rendered POSTGRES_PORT with `quote` and no check, so `abc`, `0`, `70000` and `2.7` reached the pod as text. The server
 * starts with all of them and reads the port only when it first uses Postgres (`getPostgresConfigFromEnv`, `src/db/client.ts`): it then
 * refuses `abc`, `0`, `2.7` and a negative number, and accepts `70000`, `1e3`, `" 8080"` and `"0x1F"` (as the ports 70000, 1000, 8080
 * and 31). The chart now runs the value through the shared `nlp-ms.wholeNumber` helper (min 1, max 65535, the plugin port's rule) and
 * renders the decimal text, still a string (an env value must be one), so the default `"5432"` is unchanged.
 *
 * The value is only read where the chart renders it: an external Postgres (postgres.enabled=false and postgres.external.host set).
 *
 * A refusal is read from helm's own stderr (`runHelmTemplate`), not from the error `helmTemplateText` throws: that message starts with the
 * command line, which holds `--set postgres.external.port=<value>`, so a pattern for the key matches it whatever helm wrote (GitHub #589).
 *
 * Validates Helm template rendering only (no live cluster).
 */

import { describe, test, expect } from 'vitest';
import { helmTemplateDocs, runHelmTemplate } from './_helpers/helm-template';
import type { HelmTemplateOptions } from './_helpers/helm-template';
import type { V1Deployment } from '@kubernetes/client-node';

const RELEASE = 'test-external-port';
// One credential (#423): these cases are about the port, not about database roles (audit-database-roles.test.ts).
const externalArgs = ['--set', 'postgres.enabled=false', '--set', 'postgres.external.host=db.example.com', '--set', 'postgres.credentials.mode=single'];
const filePrefix = 'postgres:\n  enabled: false\n  credentials:\n    mode: single\n  external:\n    host: db.example.com\n';

/** The POSTGRES_PORT value of the server container (a string), or undefined when the variable is not rendered. */
function serverPort(options: HelmTemplateOptions): string | undefined {
  const server = helmTemplateDocs<V1Deployment>({ release: RELEASE, ...options }).find(doc => doc.kind === 'Deployment');
  return server?.spec?.template.spec?.containers[0]?.env?.find(entry => entry.name === 'POSTGRES_PORT')?.value;
}

/** What helm wrote for a render the chart refuses: its own stderr, once helm is known to have failed. It has no command line in it. */
function refusal(options: HelmTemplateOptions): string {
  const run = runHelmTemplate({ release: RELEASE, ...options });
  expect(run.status).not.toBe(0);
  return run.stderr;
}

const portFile = (value: string): HelmTemplateOptions => ({ values: `${filePrefix}    port: ${value}\n` });
const portArgs = (flag: string, value: string): HelmTemplateOptions => ({ args: [...externalArgs, flag, `postgres.external.port=${value}`] });

/**
 * The refusal as the chart writes it, on one line: the key and ` is `, then the rule. The key must not be the tail of a longer name, and
 * ` is ` is what the command line (`postgres.external.port=70000`) lacks.
 */
const REFUSED = /(?<![\w.-])postgres\.external\.port is [^\n]*must be a whole number from 1 to 65535/;

describe('postgres.external.port (#497)', () => {
  test('the default port stays "5432", as a string, with an external host', () => {
    expect(serverPort({ args: externalArgs })).toBe('5432');
  });

  test('the in-cluster Postgres keeps its fixed "5432"', () => {
    expect(serverPort({})).toBe('5432');
  });

  test.each([
    ['1, the lowest port, with --set', portArgs('--set', '1'), '1'],
    ['5432 with --set', portArgs('--set', '5432'), '5432'],
    ['65535, the highest port, with --set', portArgs('--set', '65535'), '65535'],
    ['6543 in a values file', portFile('6543'), '6543'],
    ['"5432" with --set-string', portArgs('--set-string', '5432'), '5432'],
    ['"5432" quoted in a values file', portFile('"5432"'), '5432'],
    ['"05432" with --set-string, read as decimal', portArgs('--set-string', '05432'), '5432'],
    ['5432.0 in a values file, a whole float', portFile('5432.0'), '5432'],
  ])('accepts %s and renders the decimal text', (_label, options, expected) => {
    expect(serverPort(options)).toBe(expected);
  });

  // Known limitation (review CR-003): YAML converts an unquoted number in a values file before the chart sees it, so the chart cannot
  // tell what was written and cannot refuse it. Only a string keeps the digits as written (`--set-string`, or quotes in the file).
  // The values.yaml comment, docs/troubleshooting.md and the changelog name these renders: if helm ever reads these differently, update them.
  test.each([
    ['05432', '2842'],
    ['017', '15'],
    ['0o17', '15'],
    ['0x1F', '31'],
    ['1_000', '1000'],
  ])('an unquoted %s in a values file is converted by YAML before the chart sees it, and renders %s', (written, rendered) => {
    expect(serverPort(portFile(written))).toBe(rendered);
  });

  // The refused values, by how they are given, and the cases built from them: not one literal row per case. SonarCloud's copy-paste
  // detection reads every string as one token, so rows of `[label, portArgs(..)]` and `[label, portFile(..)]` look alike whatever the values
  // are, and the 22-row table that alternated between the two repeated itself (rows 1-10 and 6-15: 15 duplicated lines on PR #567).
  const refusedWithSet = ['abc', '0', '65536', '70000', '2.7', '0x1F', '1e3', '-1'];
  const refusedWithSetString = ['2.7', ' 8080', '0000'];
  const refusedInFile = ['abc', '0', '70000', '2.7', '" 8080"', '"0x1F"', '"1e3"', '-5432', '""', 'true', 'null'];
  const refused: [string, HelmTemplateOptions][] = [
    ...refusedWithSet.map((value): [string, HelmTemplateOptions] => [`${value} with --set`, portArgs('--set', value)]),
    ...refusedWithSetString.map((value): [string, HelmTemplateOptions] => [`${JSON.stringify(value)} with --set-string`, portArgs('--set-string', value)]),
    ...refusedInFile.map((value): [string, HelmTemplateOptions] => [`${value} in a values file`, portFile(value)]),
  ];

  test.each(refused)('refuses %s and names postgres.external.port', (_label, options) => {
    expect(refusal(options)).toMatch(REFUSED);
  });

  test('the message shows the refused value', () => {
    expect(refusal(portArgs('--set', '70000'))).toMatch(/(?<![\w.-])postgres\.external\.port is 70000, but it must be a whole number from 1 to 65535/);
    expect(refusal(portArgs('--set', 'abc'))).toMatch(/(?<![\w.-])postgres\.external\.port is "abc", but it must be a whole number from 1 to 65535/);
  });

  test('the port is only read where it is rendered: the in-cluster Postgres ignores it', () => {
    expect(serverPort({ args: ['--set', 'postgres.external.port=abc'] })).toBe('5432');
  });
});
