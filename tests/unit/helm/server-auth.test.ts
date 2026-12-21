/**
 * Unit Test: the chart value `auth.enabled` (GitHub issue #806, OpenSpec change require-server-authentication).
 *
 * The server refuses every request when it has no token, unless NLP_MS_AUTH_DISABLED is "true". By default the chart gives
 * it NLP_MS_AUTH_TOKEN from the Secret and not the switch; `auth.enabled: false` gives it the switch and no token.
 *
 * Validates Helm template rendering only (no live cluster; a release with each value runs in
 * tests/integration/infrastructure/server-auth-default.test.ts).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import { describe, test, expect } from 'vitest';
import { helmTemplateDocs, runHelmTemplate, type HelmTemplateOptions } from './_helpers/helm-template';

const CHART_DIR = path.resolve(__dirname, '../../../charts');

interface EnvVar {
  name: string;
  value?: string;
  valueFrom?: { secretKeyRef?: { name: string; key: string; optional?: boolean } };
}

interface Resource {
  kind?: string;
  spec?: { template?: { spec?: { containers?: { name: string; env?: EnvVar[] }[] } } };
}

const AUTH_NAMES = ['NLP_MS_AUTH_TOKEN', 'NLP_MS_AUTH_DISABLED'];
const TOKEN_ENTRY: EnvVar = {
  name: 'NLP_MS_AUTH_TOKEN',
  valueFrom: { secretKeyRef: { name: 'nlp-ms-secrets', key: 'auth-token', optional: true } },
};
const DISABLED_ENTRY: EnvVar = { name: 'NLP_MS_AUTH_DISABLED', value: 'true' };

/** The authentication entries of every container of every workload, by "container". */
function authEntries(options: HelmTemplateOptions = {}): Record<string, EnvVar[]> {
  const containers = helmTemplateDocs<Resource>(options).flatMap((doc) => doc.spec?.template?.spec?.containers ?? []);
  return Object.fromEntries(
    containers
      .map((container) => [container.name, (container.env ?? []).filter((entry) => AUTH_NAMES.includes(entry.name))] as const)
      .filter(([, entries]) => entries.length > 0)
  );
}

describe('auth.enabled: authentication on', () => {
  test.each<[string, HelmTemplateOptions]>([
    ['the default values', {}],
    ['true', { set: ['auth.enabled=true'] }],
    ['null, as after a --reuse-values upgrade from a chart without the value', { setJson: ['auth.enabled=null'] }],
    ['no auth block at all', { setJson: ['auth=null'] }],
  ])('%s gives the server the token from the Secret and no switch', (_name, options) => {
    expect(authEntries(options)).toEqual({ server: [TOKEN_ENTRY] });
  });
});

describe('auth.enabled: false', () => {
  test('gives the server the switch and no token, and no other workload either', () => {
    expect(authEntries({ set: ['auth.enabled=false'] })).toEqual({ server: [DISABLED_ENTRY] });
  });

  test('gives no token entry even when the chart writes one into the Secret', () => {
    const options = {
      set: [
        'auth.enabled=false',
        'secrets.auth.token=made-up-token',
        'plugins.agentic-tools.auth.enabled=false',
      ],
    };

    expect(authEntries(options)).toEqual({ server: [DISABLED_ENTRY] });
  });

  test('a token that extraEnv supplies stays, and the server then requires it', () => {
    const options = { set: ['auth.enabled=false'], setJson: ['extraEnv=[{"name":"NLP_MS_AUTH_TOKEN","value":"made-up-token"}]'] };

    expect(authEntries(options).server).toEqual(expect.arrayContaining([DISABLED_ENTRY, { name: 'NLP_MS_AUTH_TOKEN', value: 'made-up-token' }]));
  });

  test('extraEnv can set the switch itself', () => {
    const options = { setJson: ['extraEnv=[{"name":"NLP_MS_AUTH_DISABLED","value":"true"}]'] };

    expect(authEntries(options).server).toEqual([TOKEN_ENTRY, DISABLED_ENTRY]);
  });
});

describe('auth.enabled: anything but a boolean is refused', () => {
  test.each<[string, HelmTemplateOptions, string]>([
    ['the string "false"', { setString: ['auth.enabled=false'] }, 'auth.enabled is "false"'],
    ['the string "true"', { setString: ['auth.enabled=true'] }, 'auth.enabled is "true"'],
    ['a number', { set: ['auth.enabled=0'] }, 'auth.enabled is 0'],
    ['auth as a boolean', { set: ['auth=false'] }, 'auth is a bool'],
    ['auth as a string', { setString: ['auth=off'] }, 'auth is a string'],
  ])('%s fails the render and names the value', (_name, options, message) => {
    const run = runHelmTemplate(options);

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain(message);
  });
});

describe('what the chart says about it', () => {
  const values = fs.readFileSync(path.join(CHART_DIR, 'values.yaml'), 'utf-8');
  const notes = fs.readFileSync(path.join(CHART_DIR, 'templates/NOTES.txt'), 'utf-8').replace(/\s+/g, ' ');

  test('the default is on', () => {
    expect((yaml.load(values) as { auth?: { enabled?: unknown } }).auth).toEqual({ enabled: true });
  });

  test('values.yaml says what a missing token does and what false risks', () => {
    const block = values.slice(values.indexOf('\n# Authentication of the server'), values.indexOf('\nauth:\n')).replace(/\s*#\s*/g, ' ');
    expect(block).toContain('refuses every request that needs authentication');
    expect(block).toContain('NLP_MS_AUTH_DISABLED=true');
    expect(block).toContain('anyone who can reach the server');
  });

  test('NOTES.txt says what a missing token does, and warns when authentication is off', () => {
    expect(notes).toContain('refuses every request that needs authentication');
    expect(notes).toContain('THE SERVER RUNS WITHOUT AUTHENTICATION (auth.enabled is false)');
  });
});
