/**
 * Unit Test: the chart values `callerAuth.*` (OpenSpec change add-per-caller-authentication, design D12).
 *
 * `callerAuth.existingSecret` empty renders the server as before. Set, the chart mounts the key of that Secret read-only,
 * points NLP_MS_CALLERS_FILE at it, requires the shared token, and refuses the combinations that could not start or would
 * replace what it sets.
 *
 * Validates Helm template rendering only (no live cluster).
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

interface Container {
  name: string;
  env?: EnvVar[];
  volumeMounts?: { name: string; mountPath: string; readOnly?: boolean; subPath?: string }[];
}

interface Resource {
  kind?: string;
  spec?: {
    template?: {
      spec?: {
        containers?: Container[];
        volumes?: { name: string; secret?: { secretName: string; optional?: boolean; items?: { key: string; path: string }[] } }[];
      };
    };
  };
}

const CALLER_NAMES = ['NLP_MS_CALLERS_FILE', 'NLP_MS_SHARED_TOKEN_ENABLED', 'NLP_MS_SHARED_TOKEN_ROLES'];

/** What the server pod gets for named callers: its variables (the shared token's too), its mount and its volume. */
function serverParts(options: HelmTemplateOptions = {}) {
  const pod = helmTemplateDocs<Resource>(options)
    .map((doc) => doc.spec?.template?.spec)
    .find((spec) => spec?.containers?.some((container) => container.name === 'server'));
  const server = pod?.containers?.find((container) => container.name === 'server');
  const env = Object.fromEntries((server?.env ?? []).map((entry) => [entry.name, entry]));
  return {
    callerEnv: CALLER_NAMES.filter((name) => env[name]).map((name) => env[name]),
    token: env.NLP_MS_AUTH_TOKEN,
    mount: server?.volumeMounts?.find((mount) => mount.name === 'callers'),
    volume: pod?.volumes?.find((volume) => volume.name === 'callers'),
  };
}

const tokenRef = (optional: boolean, name = 'nlp-ms-secrets', key = 'auth-token'): EnvVar => ({
  name: 'NLP_MS_AUTH_TOKEN',
  valueFrom: { secretKeyRef: { name, key, optional } },
});

const ON = 'callerAuth.existingSecret=my-callers';

interface RenderRow {
  name: string;
  options: HelmTemplateOptions;
}

describe('without callerAuth.existingSecret the server is rendered as before', () => {
  test.each<RenderRow>([
    { name: 'the default values', options: {} },
    { name: 'an empty string', options: { setString: ['callerAuth.existingSecret='] } },
    { name: 'no callerAuth block, as after a --reuse-values upgrade from a chart without it', options: { setJson: ['callerAuth=null'] } },
    { name: 'no sharedToken block', options: { setJson: ['callerAuth.sharedToken=null'] } },
    { name: 'the shared token settings at their defaults', options: { setJson: ['callerAuth.sharedToken={"enabled":true,"roles":[]}'] } },
  ])('$name', ({ options }) => {
    expect(serverParts(options)).toEqual({ callerEnv: [], token: tokenRef(true), mount: undefined, volume: undefined });
  });
});

describe('with callerAuth.existingSecret', () => {
  test('mounts the key read-only, points the server at it and requires the shared token', () => {
    const parts = serverParts({ set: [ON] });

    expect(parts.callerEnv).toEqual([
      { name: 'NLP_MS_CALLERS_FILE', value: '/etc/nlp-ms-callers/callers.json' },
      { name: 'NLP_MS_SHARED_TOKEN_ENABLED', value: 'true' },
      { name: 'NLP_MS_SHARED_TOKEN_ROLES', value: '' },
    ]);
    expect(parts.token).toEqual(tokenRef(false));
    // A directory mount, not subPath: the file then follows the Secret, which is what the change warning reads.
    expect(parts.mount).toEqual({ name: 'callers', mountPath: '/etc/nlp-ms-callers', readOnly: true });
    expect(parts.volume).toEqual({
      name: 'callers',
      secret: { secretName: 'my-callers', optional: false, items: [{ key: 'callers.json', path: 'callers.json' }] },
    });
  });

  test('takes the key, the shared token Secret and the shared token settings from the values', () => {
    const parts = serverParts({
      set: [ON, 'callerAuth.key=team.json', 'callerAuth.sharedToken.enabled=false', 'secrets.name=other', 'secrets.auth.keyName=bearer'],
      setJson: ['callerAuth.sharedToken.roles=["override-approver","proxy-writer"]'],
    });

    expect(parts.volume?.secret?.items).toEqual([{ key: 'team.json', path: 'callers.json' }]);
    expect(parts.token).toEqual(tokenRef(false, 'other', 'bearer'));
    expect(parts.callerEnv.slice(1)).toEqual([
      { name: 'NLP_MS_SHARED_TOKEN_ENABLED', value: 'false' },
      { name: 'NLP_MS_SHARED_TOKEN_ROLES', value: 'override-approver,proxy-writer' },
    ]);
  });

  test('keeps the other entries of extraEnv', () => {
    const parts = serverParts({ set: [ON], setJson: ['extraEnv=[{"name":"SOMETHING_ELSE","value":"1"}]'] });
    expect(parts.callerEnv).toHaveLength(3);
    expect(parts.token).toEqual(tokenRef(false));
  });

  test('renders no token or caller secret of its own', () => {
    const kinds = helmTemplateDocs<Resource & { metadata?: { name?: string } }>({ set: [ON] }).filter((doc) => doc.kind === 'Secret');
    expect(kinds.map((doc) => doc.metadata?.name)).not.toContain('my-callers');
  });
});

interface RefusalRow {
  name: string;
  options: HelmTemplateOptions;
  says: string;
}

const extraEnv = (name: string): HelmTemplateOptions => ({ set: [ON], setJson: [`extraEnv=[{"name":"${name}","value":"x"}]`] });

describe('the render refuses', () => {
  test.each<RefusalRow>([
    { name: 'auth.enabled: false with named callers', options: { set: [ON, 'auth.enabled=false'] }, says: 'auth.enabled is false' },
    { name: 'extraEnv with the shared token', options: extraEnv('NLP_MS_AUTH_TOKEN'), says: 'NLP_MS_AUTH_TOKEN' },
    { name: 'extraEnv with the callers file', options: extraEnv('NLP_MS_CALLERS_FILE'), says: 'NLP_MS_CALLERS_FILE' },
    { name: 'extraEnv with the switch', options: extraEnv('NLP_MS_SHARED_TOKEN_ENABLED'), says: 'NLP_MS_SHARED_TOKEN_ENABLED' },
    { name: 'extraEnv with the roles', options: extraEnv('NLP_MS_SHARED_TOKEN_ROLES'), says: 'NLP_MS_SHARED_TOKEN_ROLES' },
    { name: 'the shared token off without a callers Secret', options: { set: ['callerAuth.sharedToken.enabled=false'] }, says: 'callerAuth.existingSecret' },
    { name: 'shared token roles without a callers Secret', options: { setJson: ['callerAuth.sharedToken.roles=["proxy-writer"]'] }, says: 'callerAuth.existingSecret' },
    { name: 'a role that does not exist', options: { set: [ON], setJson: ['callerAuth.sharedToken.roles=["admin"]'] }, says: 'override-approver, knowledge-writer, proxy-writer' },
    { name: 'roles that is not a list', options: { set: [ON, 'callerAuth.sharedToken.roles=proxy-writer'] }, says: 'callerAuth.sharedToken.roles' },
    { name: 'the string "false"', options: { set: [ON], setString: ['callerAuth.sharedToken.enabled=false'] }, says: 'callerAuth.sharedToken.enabled' },
    { name: 'sharedToken that is not a map', options: { set: [ON, 'callerAuth.sharedToken=off'] }, says: 'callerAuth.sharedToken' },
    { name: 'callerAuth that is not a map', options: { set: ['callerAuth=on'] }, says: 'callerAuth is' },
    { name: 'existingSecret that is not a string', options: { set: ['callerAuth.existingSecret=7'] }, says: 'callerAuth.existingSecret' },
    { name: 'an empty key', options: { set: [ON], setString: ['callerAuth.key='] }, says: 'callerAuth.key' },
  ])('$name', ({ options, says }) => {
    const run = runHelmTemplate(options);

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain(says);
  });

  test('none of the extraEnv names when named callers are off', () => {
    const names = ['NLP_MS_AUTH_TOKEN', ...CALLER_NAMES];
    const options = { setJson: [`extraEnv=${JSON.stringify(names.map((name) => ({ name, value: 'x' })))}`] };
    expect(runHelmTemplate(options).status).toBe(0);
  });
});

// Above one replica every pod checks MCP session ids another pod signed, with a key derived from this secret (design D8).
describe('the dispatch secret key', () => {
  const dispatchSecretOptional = (options: HelmTemplateOptions) => {
    const server = helmTemplateDocs<Resource>(options)
      .flatMap((doc) => doc.spec?.template?.spec?.containers ?? [])
      .find((container) => container.name === 'server');
    return server?.env?.find((entry) => entry.name === 'DISPATCH_TOKEN_SECRET')?.valueFrom?.secretKeyRef?.optional;
  };

  test.each([
    { name: 'the default values', options: {}, optional: true },
    { name: 'named callers on one replica', options: { set: [ON] }, optional: true },
    { name: 'two replicas without named callers', options: { set: ['replicaCount=2'] }, optional: true },
    { name: 'named callers on two replicas', options: { set: [ON, 'replicaCount=2'] }, optional: false },
    { name: 'named callers and the replica count as a string', options: { set: [ON], setString: ['replicaCount=2'] }, optional: false },
  ])('is optional=$optional with $name', ({ options, optional }) => {
    expect(dispatchSecretOptional(options)).toBe(optional);
  });
});

describe('what values.yaml says', () => {
  test('named callers are off and the shared token is as it was', () => {
    const values = yaml.load(fs.readFileSync(path.join(CHART_DIR, 'values.yaml'), 'utf-8')) as { callerAuth?: unknown };
    expect(values.callerAuth).toEqual({ existingSecret: '', key: 'callers.json', sharedToken: { enabled: true, roles: [] } });
  });
});

describe('what the chart says about roles and the shared token', () => {
  const read = (file: string) => fs.readFileSync(path.join(CHART_DIR, file), 'utf-8').replace(/\s*#\s*|\s+/g, ' ');

  test.each(['values.yaml', 'templates/NOTES.txt'])('%s says which actions need a role', (file) => {
    const text = read(file);
    expect(text).toContain('override: true needs the role override-approver');
    expect(text).toContain('proxy-writer');
    expect(text).toContain('changing the knowledge base needs the role knowledge-writer');
    expect(text).not.toContain('knowledge-writer restricts nothing');
  });

  test('NOTES.txt says that with named callers a missing shared token stops the pods', () => {
    expect(read('templates/NOTES.txt')).toContain('the pods do not start without it');
  });
});
