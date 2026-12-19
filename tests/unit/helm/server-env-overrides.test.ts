/**
 * Unit Test: how `extraEnv` overrides a variable the chart sets on the server (GitHub #733; OpenSpec change
 * unique-server-env-names, spec server-env-overrides).
 *
 * The server Deployment holds each env name once: `helm upgrade` merges `env` by name and cannot patch a list that holds a
 * name twice. What the kubelet did with the two entries is kept:
 *  - an `extraEnv` entry replaces the chart's;
 *  - a literal under an `optional` entry goes to the Secret <fullname>-env-defaults (a Secret: an earlier `extraEnv` literal can be
 *    a credential), loaded with envFrom, which an `env` entry wins over and which a missing reference leaves in place;
 *  - a Secret reference under an `optional` entry cannot be said with envFrom, so it is set under NLP_MS_FALLBACK_<NAME> and a
 *    shell line at container start copies it when the override gave no value. What that cannot say is refused.
 *
 * Renders the chart with `helm template` (no cluster: what the API server makes of the upgrades and what the server process
 * gets are tests/integration/infrastructure/chart-server-env.test.ts). Every credential here is made up.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { describe, test, expect } from 'vitest';
import { helmTemplateDocs, runHelmTemplate, type HelmTemplateOptions } from './_helpers/helm-template';

const RELEASE = 'se';
const FULLNAME = 'se-nlp-ms';
const DEFAULTS = `${FULLNAME}-env-defaults`;

interface EnvVar {
  name: string;
  value?: string;
  valueFrom?: Record<string, { name?: string; key?: string; optional?: boolean; fieldPath?: string }>;
}

interface Container {
  name: string;
  command?: string[];
  args?: string[];
  env: EnvVar[];
  envFrom?: { configMapRef?: { name: string }; secretRef?: { name: string } }[];
}

interface Doc {
  kind?: string;
  metadata: { name: string };
  spec?: { template: { metadata: { annotations?: Record<string, string> }; spec: { containers: Container[] } } };
  data?: Record<string, string>;
}

const decoded = (data?: Record<string, string>) =>
  data && Object.fromEntries(Object.entries(data).map(([key, value]) => [key, Buffer.from(value, 'base64').toString('utf-8')]));

/** The values of every render here: what `extraEnv` holds, and anything a case adds. */
function options(extraEnv: object[], more: Record<string, unknown> = {}): HelmTemplateOptions {
  return { release: RELEASE, values: JSON.stringify({ extraEnv, ...more }) };
}

function render(extraEnv: object[] = [], more: Record<string, unknown> = {}) {
  const docs = helmTemplateDocs<Doc>(options(extraEnv, more));
  const deployment = docs.find(doc => doc.kind === 'Deployment' && doc.metadata.name === FULLNAME)!;
  const pod = deployment.spec!.template;
  const container = pod.spec.containers[0];
  return {
    docs,
    container,
    annotations: pod.metadata.annotations ?? {},
    /** The data of the defaults Secret, decoded. */
    defaults: decoded(docs.find(doc => doc.kind === 'Secret' && doc.metadata.name === DEFAULTS)?.data),
    /** Everything the chart puts in ConfigMaps, which more principals may read than Secrets. */
    configMaps: JSON.stringify(docs.filter(doc => doc.kind === 'ConfigMap')),
    /** Every entry of a name, in order: a test that expects one entry says so by expecting a list of one. */
    entries: (name: string) => container.env.filter(entry => entry.name === name),
    loadsDefaults: (container.envFrom ?? []).some(source => source.secretRef?.name === DEFAULTS),
  };
}

/** The error of a render that must fail. */
const refusal = (extraEnv: object[], more: Record<string, unknown> = {}) => {
  const run = runHelmTemplate(options(extraEnv, more));
  expect(run.status).not.toBe(0);
  return run.stderr;
};

const names = (env: EnvVar[]) => env.map(entry => entry.name);
const repeated = (env: EnvVar[]) => [...new Set(names(env).filter((name, index, all) => all.indexOf(name) !== index))];

const literal = (name: string, value: string): EnvVar => ({ name, value });
const secret = (name: string, secretName: string, key: string, optional?: boolean): EnvVar => ({
  name,
  valueFrom: { secretKeyRef: { name: secretName, key, ...(optional === undefined ? {} : { optional }) } },
});
const fromConfigMap = (name: string, optional: boolean): EnvVar => ({
  name,
  valueFrom: { configMapKeyRef: { name: 'their-config', key: 'k', optional } },
});

/** What the chart itself gives these two, read from a render without extraEnv. */
const THRESHOLD = 'KNOWLEDGE_SIMILARITY_THRESHOLD';
const AUTH = 'NLP_MS_AUTH_TOKEN';
const CHART_AUTH = secret(AUTH, 'nlp-ms-secrets', 'auth-token', true);
const POLICY_OFF = { serviceAccount: { jobAdmissionPolicy: { enabled: false } } };

/** Run the container's start script with `env`, with a stand-in for the server that prints what it was given. */
function start(container: Container, env: Record<string, string>): Record<string, string> {
  const script = container.args![0].replace(/^exec nlp-ms-mcp$/m, 'exec /usr/bin/env -0');
  const out = execFileSync('/bin/sh', ['-c', script], { encoding: 'utf-8', env });
  return Object.fromEntries(
    out.split('\0').filter(Boolean).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])
  );
}

describe('a render without an override', () => {
  test('names the server container "server", with no defaults Secret, envFrom entry or start command', () => {
    const plain = render();

    expect(plain.container.name).toBe('server');
    expect(plain.defaults).toBeUndefined();
    expect(plain.loadsDefaults).toBe(false);
    expect(plain.annotations).not.toHaveProperty('checksum/env-defaults');
    expect(plain.container.command).toBeUndefined();
    expect(plain.container.args).toBeUndefined();
    expect(repeated(plain.container.env)).toEqual([]);
  });

  test('appends an extraEnv name the chart does not set, after the chart entries, which stay as they were', () => {
    const plain = render();
    const added = render([literal('LOG_LEVEL', 'debug')]);

    expect(added.container.env).toEqual([...plain.container.env, literal('LOG_LEVEL', 'debug')]);
    expect(added.defaults).toBeUndefined();
  });
});

describe('an override of a variable the chart gives as a literal', () => {
  test.each([
    ['literal', literal(THRESHOLD, '0.77')],
    ['required reference', secret(THRESHOLD, 'theirs', 'k')],
  ])('a %s override is the only entry: nothing can read the chart value, so it is not kept', (_kind, entry) => {
    const overridden = render([entry]);

    expect(overridden.entries(THRESHOLD)).toEqual([entry]);
    expect(overridden.defaults).toBeUndefined();
    expect(overridden.loadsDefaults).toBe(false);
    expect(overridden.container.command).toBeUndefined();
  });

  test.each([
    ['a Secret', secret(THRESHOLD, 'theirs', 'k', true)],
    ['a ConfigMap', fromConfigMap(THRESHOLD, true)],
  ])('an optional reference to %s is the only env entry, over the chart value in envFrom', (_source, entry) => {
    const overridden = render([entry]);

    expect(overridden.entries(THRESHOLD)).toEqual([entry]);
    expect(overridden.defaults).toEqual({ [THRESHOLD]: '0.9' });
    expect(overridden.container.command).toBeUndefined();
  });

  test('a changed chart value changes the pod annotation, so the pods roll', () => {
    const entry = secret(THRESHOLD, 'theirs', 'k', true);
    const before = render([entry]).annotations['checksum/env-defaults'];
    const after = render([entry], { knowledge: { deduplication: { similarityThreshold: 0.5 } } });

    expect(before).toMatch(/^[0-9a-f]{64}$/);
    expect(after.annotations['checksum/env-defaults']).not.toBe(before);
    expect(after.defaults).toEqual({ [THRESHOLD]: '0.5' });
  });

  test('a $$ in the chart value is written as the single $ the kubelet would have made of it', () => {
    const overridden = render([secret('KNOWLEDGE_URI_PATTERN', 'theirs', 'k', true)], {
      knowledge: { uri: { namespacePattern: '^a$$' } },
    });

    expect(overridden.defaults).toEqual({ KNOWLEDGE_URI_PATTERN: '^a$' });
  });

  test('an override that extends the chart value with $(NAME) finds it in envFrom', () => {
    const overridden = render([literal(THRESHOLD, `$(${THRESHOLD})5`)]);

    expect(overridden.entries(THRESHOLD)).toEqual([literal(THRESHOLD, `$(${THRESHOLD})5`)]);
    expect(overridden.defaults).toEqual({ [THRESHOLD]: '0.9' });
  });
});

describe('an override of a variable the chart reads from a Secret', () => {
  test.each([
    ['a literal', literal(AUTH, 'made-up-token')],
    ['a required reference', secret(AUTH, 'theirs', 'k')],
    ['a reference with optional: false', secret(AUTH, 'theirs', 'k', false)],
    ['a fieldRef', { name: AUTH, valueFrom: { fieldRef: { fieldPath: 'metadata.name' } } }],
  ])('%s replaces the chart reference, with nothing else added', (_kind, entry) => {
    const overridden = render([entry]);

    expect(overridden.entries(AUTH)).toEqual([entry]);
    expect(overridden.entries(`NLP_MS_FALLBACK_${AUTH}`)).toEqual([]);
    expect(overridden.defaults).toBeUndefined();
    expect(overridden.container.command).toBeUndefined();
  });

  test('an optional reference keeps the chart reference under NLP_MS_FALLBACK_, and the container starts through a shell', () => {
    const entry = secret(AUTH, 'theirs', 'k', true);
    const overridden = render([entry]);

    expect(overridden.entries(AUTH)).toEqual([entry]);
    expect(overridden.entries(`NLP_MS_FALLBACK_${AUTH}`)).toEqual([{ ...CHART_AUTH, name: `NLP_MS_FALLBACK_${AUTH}` }]);
    expect(overridden.defaults).toBeUndefined();
    expect(overridden.container.command).toEqual(['/bin/sh', '-c']);
    expect(overridden.container.args).toHaveLength(1);
    expect(overridden.container.args![0]).toMatch(/^exec nlp-ms-mcp$/m);
    // Kubernetes expands $(NAME) in args: the script must hold none.
    expect(overridden.container.args![0]).not.toContain('$(');
  });

  test.each([
    ['the override when it gave a value', { [AUTH]: 'theirs', [`NLP_MS_FALLBACK_${AUTH}`]: 'chart' }, 'theirs'],
    ['the chart value when the override gave none', { [`NLP_MS_FALLBACK_${AUTH}`]: 'chart' }, 'chart'],
    ['an empty override, which is a value', { [AUTH]: '', [`NLP_MS_FALLBACK_${AUTH}`]: 'chart' }, ''],
    ['nothing when neither is there', {}, undefined],
  ])('the start script gives the server %s, and never the fallback name', (_case, env, expected) => {
    const given = start(render([secret(AUTH, 'theirs', 'k', true)]).container, env as Record<string, string>);

    expect(given[AUTH]).toBe(expected);
    expect(given).not.toHaveProperty(`NLP_MS_FALLBACK_${AUTH}`);
  });

  test('two such overrides each get their own fallback, applied by one script', () => {
    const overridden = render([secret(AUTH, 'theirs', 'a', true), secret('ANTHROPIC_API_KEY', 'theirs', 'b', true)]);
    const given = start(overridden.container, {
      [`NLP_MS_FALLBACK_${AUTH}`]: 'chart-auth',
      NLP_MS_FALLBACK_ANTHROPIC_API_KEY: 'chart-anthropic',
      ANTHROPIC_API_KEY: 'theirs',
    });

    expect(given).toMatchObject({ [AUTH]: 'chart-auth', ANTHROPIC_API_KEY: 'theirs' });
    expect(repeated(overridden.container.env)).toEqual([]);
  });
});

describe('a name extraEnv itself lists twice', () => {
  test('only the last literal is rendered', () => {
    const overridden = render([literal('LOG_LEVEL', 'a'), literal('OTHER', 'x'), literal('LOG_LEVEL', 'b')]);

    expect(overridden.entries('LOG_LEVEL')).toEqual([literal('LOG_LEVEL', 'b')]);
    expect(names(overridden.container.env).slice(-2)).toEqual(['OTHER', 'LOG_LEVEL']);
    expect(overridden.defaults).toBeUndefined();
  });

  test('an optional reference after a literal of extraEnv keeps that literal in envFrom', () => {
    const entry = secret('LOG_LEVEL', 'theirs', 'k', true);
    const overridden = render([literal('LOG_LEVEL', 'info'), entry]);

    expect(overridden.entries('LOG_LEVEL')).toEqual([entry]);
    expect(overridden.defaults).toEqual({ LOG_LEVEL: 'info' });
  });

  test('an optional reference after a required one of extraEnv keeps that one as the fallback', () => {
    const [base, over] = [secret('MY_TOKEN', 'theirs', 'a'), secret('MY_TOKEN', 'theirs', 'b', true)];
    const overridden = render([base, over]);

    expect(overridden.entries('NLP_MS_FALLBACK_MY_TOKEN')).toEqual([{ ...base, name: 'NLP_MS_FALLBACK_MY_TOKEN' }]);
    expect(overridden.entries('MY_TOKEN')).toEqual([over]);
    expect(overridden.container.command).toEqual(['/bin/sh', '-c']);
  });

  test('what comes before the last entry that always has a value is left out, the chart entry included', () => {
    const overridden = render([secret(AUTH, 'theirs', 'a', true), literal(AUTH, 'made-up-token')]);

    expect(overridden.entries(AUTH)).toEqual([literal(AUTH, 'made-up-token')]);
    expect(overridden.entries(`NLP_MS_FALLBACK_${AUTH}`)).toEqual([]);
    expect(overridden.container.command).toBeUndefined();
  });
});

describe('a literal kept as the fallback is not readable as a ConfigMap (review CR-003)', () => {
  test('a credential literal of extraEnv under an optional reference goes to a Secret, and no ConfigMap holds it', () => {
    const overridden = render([literal('AI_PROVIDER_KEY', 'made-up-literal-key'), secret('AI_PROVIDER_KEY', 'theirs', 'k', true)]);

    expect(overridden.defaults).toEqual({ AI_PROVIDER_KEY: 'made-up-literal-key' });
    expect(overridden.configMaps).not.toContain('made-up-literal-key');
    expect(JSON.stringify(overridden.container)).not.toContain('made-up-literal-key');
  });

  test('the pod annotation is not a plain hash of the values, which anyone who can get pods could try guesses against', () => {
    const overridden = render([literal('MY_TOKEN', 'weak'), secret('MY_TOKEN', 'theirs', 'k', true)]);
    const plain = createHash('sha256').update(JSON.stringify({ MY_TOKEN: 'weak' })).digest('hex');

    expect(overridden.annotations['checksum/env-defaults']).toMatch(/^[0-9a-f]{64}$/);
    expect(overridden.annotations['checksum/env-defaults']).not.toBe(plain);
  });
});

describe('$(NAME) of a name extraEnv replaces', () => {
  test('an earlier entry that expands a replaced chart literal still finds the chart value', () => {
    const overridden = render([literal('COPY', `$(${THRESHOLD})`), literal(THRESHOLD, '0.77')]);

    expect(overridden.defaults).toEqual({ [THRESHOLD]: '0.9' });
    expect(overridden.entries(THRESHOLD)).toEqual([literal(THRESHOLD, '0.77')]);
  });

  // Review CR-002: the value a Secret-backed override extends is under the fallback name while the kubelet expands.
  test.each([
    ['$(NAME)-suffix', '$(NLP_MS_FALLBACK_NLP_MS_AUTH_TOKEN)-suffix'],
    ['$(NAME)$(NAME)', '$(NLP_MS_FALLBACK_NLP_MS_AUTH_TOKEN)$(NLP_MS_FALLBACK_NLP_MS_AUTH_TOKEN)'],
    ['$$$(NAME) $(OTHER)', '$$$(NLP_MS_FALLBACK_NLP_MS_AUTH_TOKEN) $(OTHER)'],
  ])('an override that extends a Secret-backed value, "%s", expands the fallback that holds it', (given, rendered) => {
    const overridden = render([literal(AUTH, given.replaceAll('NAME', AUTH))]);

    expect(overridden.entries(AUTH)).toEqual([literal(AUTH, rendered)]);
    expect(overridden.entries(`NLP_MS_FALLBACK_${AUTH}`)).toEqual([{ ...CHART_AUTH, name: `NLP_MS_FALLBACK_${AUTH}` }]);
    // The fallback is defined before the entry that expands it, and the start script removes it.
    expect(names(overridden.container.env).indexOf(`NLP_MS_FALLBACK_${AUTH}`)).toBeLessThan(names(overridden.container.env).indexOf(AUTH));
    expect(start(overridden.container, { [AUTH]: 'x', [`NLP_MS_FALLBACK_${AUTH}`]: 'chart' })).not.toHaveProperty(`NLP_MS_FALLBACK_${AUTH}`);
  });

  test('an escaped $$(NAME) is text, and keeps nothing', () => {
    const overridden = render([literal(AUTH, `$$(${AUTH})`)]);

    expect(overridden.entries(AUTH)).toEqual([literal(AUTH, `$$(${AUTH})`)]);
    expect(overridden.entries(`NLP_MS_FALLBACK_${AUTH}`)).toEqual([]);
  });

  test('a later entry finds the override itself, so nothing is kept, a Secret-backed variable included', () => {
    const overridden = render([secret(AUTH, 'theirs', 'k'), literal('HEADER', `Bearer $(${AUTH})`)]);

    expect(overridden.entries(AUTH)).toEqual([secret(AUTH, 'theirs', 'k')]);
    expect(overridden.defaults).toBeUndefined();
    expect(overridden.container.command).toBeUndefined();
  });
});

// Review CR-004: an entry that expands $(NAME) must see what it saw before: moving an earlier literal into envFrom shows it
// to entries listed before that literal.
describe('an entry that expands $(NAME) sees the value it saw before the change', () => {
  const optional = fromConfigMap('SETTING', true);

  test.each([
    ['a name the chart does not set, expanded before its first entry', [literal('COPY', '$(SETTING)'), literal('SETTING', 'first'), optional], 'COPY'],
    ['a name the chart sets, expanded before the first entry of extraEnv', [literal('COPY', `$(${THRESHOLD})`), literal(THRESHOLD, '0.7'), fromConfigMap(THRESHOLD, true)], 'COPY'],
    ['entries that saw two different values', [literal('A', `$(${THRESHOLD})`), literal(THRESHOLD, '0.7'), literal('B', `$(${THRESHOLD})`), literal(THRESHOLD, '0.6')], 'A'],
  ])('is refused for %s', (_case, extraEnv, who) => {
    expect(refusal(extraEnv)).toMatch(new RegExp(`${who}.*\\$\\(`));
  });

  test.each([
    ['listed between the literal and the optional reference', [literal(THRESHOLD, '0.7'), literal('COPY', `$(${THRESHOLD})`), fromConfigMap(THRESHOLD, true)], { [THRESHOLD]: '0.7' }],
    ['listed after the optional reference, over a literal', [literal(THRESHOLD, '0.7'), fromConfigMap(THRESHOLD, true), literal('COPY', `$(${THRESHOLD})`)], { [THRESHOLD]: '0.7' }],
    ['before two non-optional entries of a name that nothing set before it, which it saw as unset and still does', [literal('COPY', '$(SETTING)'), literal('SETTING', 'a'), literal('SETTING', 'b')], undefined],
    ['of a name nothing else lists, so nothing is kept', [literal('COPY', `$(${THRESHOLD})`), literal('OTHER', 'x')], undefined],
    ['before the one override of a chart literal, which then has to keep the chart value', [literal('COPY', `$(${THRESHOLD})`), literal(THRESHOLD, '0.7')], { [THRESHOLD]: '0.9' }],
  ])('is accepted when it is %s', (_case, extraEnv, defaults) => {
    expect(render(extraEnv).defaults).toEqual(defaults);
  });

  // Review CR-008: an entry that a later entry of its name overwrites is dropped, so what it expands affects nothing.
  test('is accepted in an entry that a later entry of its name overwrites', () => {
    const overridden = render([literal('COPY', '$(SETTING)'), literal('COPY', 'final'), literal('SETTING', 'first'), fromConfigMap('SETTING', true)]);

    expect(overridden.entries('COPY')).toEqual([literal('COPY', 'final')]);
    expect(overridden.defaults).toEqual({ SETTING: 'first' });
  });

  test('an overwritten entry that expands a replaced chart value does not make the chart keep that value', () => {
    const overridden = render([literal('COPY', `$(${THRESHOLD})`), literal('COPY', 'final'), literal(THRESHOLD, '0.7')]);

    expect(overridden.entries('COPY')).toEqual([literal('COPY', 'final')]);
    expect(overridden.defaults).toBeUndefined();
  });

  test('is still refused when the entry that expands it is the last for its name, with the same other entries', () => {
    expect(refusal([literal('COPY', 'first'), literal('COPY', '$(SETTING)'), literal('SETTING', 'first'), fromConfigMap('SETTING', true)])).toMatch(/COPY/);
  });

  test('is refused when an optional reference sits between the value it saw and its own place', () => {
    expect(refusal([literal(THRESHOLD, '0.7'), fromConfigMap(THRESHOLD, true), literal('COPY', `$(${THRESHOLD})`), literal(THRESHOLD, '0.6')])).toMatch(/COPY/);
  });

  // Review CR-004 and CR-006: a value of the chart's own that expands a name extraEnv replaces. `ai.model` carries one here; in
  // the chart's list the threshold comes before AI_MODEL, and the loop limit after it, so AI_MODEL saw the first and not the second.
  const LOOP = 'INTENT_TOOL_LOOP_MAX_ITERATIONS';
  const modelOf = (name: string) => ({ ai: { model: `$(${name})` } });

  test('is refused when the chart value saw the replaced chart value and would not now', () => {
    expect(refusal([literal(THRESHOLD, '0.7')], modelOf(THRESHOLD))).toMatch(/AI_MODEL.*\$\(KNOWLEDGE_SIMILARITY_THRESHOLD\)/s);
  });

  test('is accepted when the chart value still sees it, kept for the optional reference over it', () => {
    const overridden = render([fromConfigMap(THRESHOLD, true)], modelOf(THRESHOLD));

    expect(overridden.defaults).toEqual({ [THRESHOLD]: '0.9' });
    expect(overridden.entries('AI_MODEL')).toEqual([literal('AI_MODEL', `$(${THRESHOLD})`)]);
  });

  test('is accepted when the chart value saw nothing, the name coming after it in the chart', () => {
    const overridden = render([literal(LOOP, '9')], modelOf(LOOP));

    expect(overridden.entries('AI_MODEL')).toEqual([literal('AI_MODEL', `$(${LOOP})`)]);
    expect(overridden.defaults).toBeUndefined();
  });

  test('is accepted when extraEnv replaces the chart value that expands it, which then affects nothing', () => {
    const overridden = render([literal('AI_MODEL', 'made-up-model'), literal(THRESHOLD, '0.7')], modelOf(THRESHOLD));

    expect(overridden.entries('AI_MODEL')).toEqual([literal('AI_MODEL', 'made-up-model')]);
    expect(overridden.entries(THRESHOLD)).toEqual([literal(THRESHOLD, '0.7')]);
  });

  // Review CR-007: a value kept as the fallback is expanded where the chart puts it, just before the last entry for its name.
  // What it expands could then be another value than where it was listed, so it is refused, in either order.
  test.each([
    ['a chart value, with the name it expands overridden before the optional reference', [literal(LOOP, '9'), fromConfigMap('AI_MODEL', true)]],
    ['a chart value, with the name it expands overridden after the optional reference', [fromConfigMap('AI_MODEL', true), literal(LOOP, '9')]],
    ['a chart value, with nothing else of extraEnv for the name it expands', [fromConfigMap('AI_MODEL', true)]],
    ['an extraEnv literal, listed before the entry that sets the name it expands', [literal('SETTING', '$(OTHER)'), literal('OTHER', 'x'), fromConfigMap('SETTING', true)]],
    ['an extraEnv literal, with an expansion of a name nothing else lists', [literal('SETTING', '$(OTHER)'), fromConfigMap('SETTING', true)]],
  ])('a kept fallback that expands $(NAME) is refused: %s', (_case, extraEnv) => {
    expect(refusal(extraEnv, modelOf(LOOP))).toMatch(/(AI_MODEL|SETTING).*\$\(/s);
  });

  test('a kept fallback with no $(NAME) in it is not refused, whatever else extraEnv lists', () => {
    expect(render([literal(LOOP, '9'), fromConfigMap('AI_MODEL', true)]).defaults).toEqual({ AI_MODEL: 'claude-haiku-4-5-20251001' });
  });

  test('is accepted for a name extraEnv does not replace', () => {
    expect(render([literal('OTHER', 'x')], modelOf(THRESHOLD)).entries('AI_MODEL')).toEqual([literal('AI_MODEL', `$(${THRESHOLD})`)]);
  });
});

describe('every variable the chart sets', () => {
  const chartNames = () => names(render([], POLICY_OFF).container.env);

  test.each([
    ['a literal', (name: string) => literal(name, '1')],
    ['an optional reference', (name: string) => secret(name, 'theirs', 'k', true)],
  ])('overridden by %s, is still listed once', (_kind, entry) => {
    const overridden = render(chartNames().map(entry), POLICY_OFF);

    expect(repeated(overridden.container.env)).toEqual([]);
    for (const name of chartNames()) expect(overridden.entries(name)).toEqual([entry(name)]);
  });
});

describe('what the chart refuses', () => {
  test('two optional references over one chart variable: one env entry and one fallback cannot say it', () => {
    expect(refusal([secret(AUTH, 'theirs', 'a', true), secret(AUTH, 'theirs', 'b', true)])).toMatch(/extraEnv[^\n]*NLP_MS_AUTH_TOKEN/);
  });

  // Review CR-001: the chart's fallback name would be listed twice, or an entry of the operator's would be read as the fallback.
  const theirs = literal(`NLP_MS_FALLBACK_${AUTH}`, 'made-up-theirs');
  const optionalAuth = secret(AUTH, 'theirs', 'a', true);

  test.each([
    ['before the override', [theirs, optionalAuth]],
    ['after the override', [optionalAuth, theirs]],
    ['as another optional entry', [optionalAuth, secret(`NLP_MS_FALLBACK_${AUTH}`, 'theirs', 'b', true)]],
  ])('an extraEnv name that the chart needs for a fallback, listed %s', (_order, extraEnv) => {
    expect(refusal(extraEnv)).toMatch(/NLP_MS_FALLBACK_/);
  });

  test('such a name with no fallback to keep is the operator\'s own, and renders', () => {
    expect(render([theirs]).entries(theirs.name)).toEqual([theirs]);
  });

  // Review CR-002: the kubelet expands $(NAME) before the start script runs, when the value is not under NAME.
  test.each([
    ['an earlier entry, over a required override', [literal('HEADER', `$(${AUTH})`), secret(AUTH, 'theirs', 'k')]],
    ['a later entry, over an optional override', [optionalAuth, literal('HEADER', `$(${AUTH})`)]],
    ['an entry that itself extends an earlier one, under an optional override', [literal(AUTH, `$(${AUTH})a`), optionalAuth]],
  ])('$(NAME) of a Secret-backed variable that one fallback cannot give, in %s', (_case, extraEnv) => {
    expect(refusal(extraEnv)).toMatch(/\$\(NLP_MS_AUTH_TOKEN\)/);
  });

  test('an optional reference over a Secret for a name a shell cannot assign', () => {
    expect(refusal([secret('my.token', 'theirs', 'a'), secret('my.token', 'theirs', 'b', true)])).toMatch(/extraEnv[^\n]*my\.token/);
  });
});
