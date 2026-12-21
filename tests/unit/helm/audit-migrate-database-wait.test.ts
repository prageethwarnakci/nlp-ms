/**
 * Unit Test: the chart sets MIGRATE_DATABASE_WAIT_SECONDS on the audit migrate hook Job only (GitHub #662, OpenSpec change
 * migrate-cli-wait-for-database, capability audit-migration-database-wait)
 *
 * The migrate CLI waits for the database for at most MIGRATE_DATABASE_WAIT_SECONDS (src/db/wait-for-database.ts). The chart sets it from
 * `auditRetention.migrate.databaseWaitSeconds` (default 240, a whole number from 0 to 3600, checked by `nlp-ms.wholeNumber`) on the
 * Job's pod and nowhere else: the audit-retention CronJob calls `runMigrations` too and must not wait, and no other pod reads it.
 *
 * The value may be absent. `helm upgrade --reuse-values` of a release of this chart installed directly keeps the stored values of the release it
 * upgrades from (the umbrella chart `nlp-ms-stack`, which `npm run dev:deploy` upgrades, gets the subchart's new defaults instead), so a release
 * installed before this change has no `auditRetention.migrate`: the template reads the key with `dig` and falls back to 240,
 * and the render never refuses an upgrade for lack of it. Helm removes a key set to null, so a null is absent too and gives 240. The render
 * still refuses a value that is present and is not a whole number from 0 to 3600.
 *
 * A refusal is read from helm's own stderr (`runHelmTemplate`), not from the error `helmTemplateText` throws: that message starts with
 * the command line, which holds `--set auditRetention.migrate.databaseWaitSeconds=<value>` (GitHub #589).
 *
 * Validates Helm template rendering only (no live cluster).
 */

import { describe, test, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import { helmTemplateDocs, runHelmTemplate } from './_helpers/helm-template';
import type { HelmTemplateOptions } from './_helpers/helm-template';

const RELEASE = 'test-migrate-wait';
const MIGRATE_JOB = `${RELEASE}-nlp-ms-audit-retention-migrate`;
const VARIABLE = 'MIGRATE_DATABASE_WAIT_SECONDS';
const KEY = 'auditRetention.migrate.databaseWaitSeconds';

interface EnvVar {
  name: string;
  value?: string;
}
interface Container {
  name: string;
  env?: EnvVar[];
}
interface PodTemplate {
  spec?: { containers?: Container[] };
}
interface Workload {
  kind: string;
  metadata: { name: string };
  spec?: { template?: PodTemplate; jobTemplate?: { spec?: { template?: PodTemplate } } };
}

// One credential (#423): these cases are about the wait, not about database roles (audit-database-roles.test.ts).
const externalArgs = ['--set', 'postgres.enabled=false', '--set', 'postgres.external.host=db.example.com', '--set', 'postgres.credentials.mode=single'];
const noPostgresArgs = ['--set', 'postgres.enabled=false', '--set', 'postgres.external.host='];

const render = (options: HelmTemplateOptions = {}): Workload[] => helmTemplateDocs<Workload>({ release: RELEASE, ...options });

/** The containers of a Deployment, a Job or a CronJob. */
const containersOf = (doc: Workload): Container[] =>
  (doc.spec?.template ?? doc.spec?.jobTemplate?.spec?.template)?.spec?.containers ?? [];

/** The env entries named `name` in every container of `doc`. */
const entriesOf = (doc: Workload, name: string): EnvVar[] => containersOf(doc).flatMap((container) => (container.env ?? []).filter((entry) => entry.name === name));

function find(docs: Workload[], kind: string, name: string): Workload {
  const doc = docs.find((candidate) => candidate.kind === kind && candidate.metadata.name === name);
  if (!doc) throw new Error(`no ${kind} named ${name} rendered`);
  return doc;
}

/** What the migrate Job's container sets as MIGRATE_DATABASE_WAIT_SECONDS: the whole entry list, so a duplicate shows. */
const migrateWait = (options: HelmTemplateOptions = {}): EnvVar[] => entriesOf(find(render(options), 'Job', MIGRATE_JOB), VARIABLE);

/** What helm wrote for a render the chart refuses: its own stderr, once helm is known to have failed. It has no command line in it. */
function refusal(options: HelmTemplateOptions): string {
  const run = runHelmTemplate({ release: RELEASE, ...options });
  expect(run.status).not.toBe(0);
  return run.stderr;
}

const waitFile = (value: string): HelmTemplateOptions => ({ values: `auditRetention:\n  migrate:\n    databaseWaitSeconds: ${value}\n` });
const waitArgs = (flag: string, value: string, extra: string[] = []): HelmTemplateOptions => ({ args: [...extra, flag, `${KEY}=${value}`] });

describe('the default (#662)', () => {
  test('the migrate Job sets MIGRATE_DATABASE_WAIT_SECONDS to "240", as a string, exactly once', () => {
    expect(migrateWait()).toEqual([{ name: VARIABLE, value: '240' }]);
  });

  test('it still sets the POSTGRES_* variables of the shared block', () => {
    const names = containersOf(find(render(), 'Job', MIGRATE_JOB)).flatMap((container) => (container.env ?? []).map((entry) => entry.name));

    expect(names).toEqual(expect.arrayContaining(['POSTGRES_HOST', 'POSTGRES_PORT', 'POSTGRES_DB', 'POSTGRES_USER', 'POSTGRES_PASSWORD', VARIABLE]));
  });

  test('an external Postgres gets the same variable', () => {
    expect(migrateWait({ args: externalArgs })).toEqual([{ name: VARIABLE, value: '240' }]);
  });

  test('the Job renders with retention off, and carries the variable: it is not tied to the CronJob', () => {
    expect(migrateWait({ args: ['--set', 'auditRetention.enabled=false'] })).toEqual([{ name: VARIABLE, value: '240' }]);
  });

  test('the Job does not render, as before, when no Postgres is configured', () => {
    const docs = render({ args: noPostgresArgs });

    expect(docs.filter((doc) => doc.kind === 'Job' && doc.metadata.name === MIGRATE_JOB)).toEqual([]);
  });
});

describe('a longer budget for a longer Helm timeout (#662)', () => {
  test.each([
    ['600 with --set', waitArgs('--set', '600'), '600'],
    ['600 in a values file', waitFile('600'), '600'],
    ['"600" with --set-string', waitArgs('--set-string', '600'), '600'],
    ['"0600" with --set-string, read as decimal', waitArgs('--set-string', '0600'), '600'],
    ['0, which turns the wait off', waitArgs('--set', '0'), '0'],
    ['1, the lowest wait', waitArgs('--set', '1'), '1'],
    ['3600, the highest', waitArgs('--set', '3600'), '3600'],
    ['600.0 in a values file, a whole float', waitFile('600.0'), '600'],
  ])('accepts %s and renders the decimal text', (_label, options, expected) => {
    expect(migrateWait(options)).toEqual([{ name: VARIABLE, value: expected }]);
  });
});

/** The values.yaml default of auditRetention.migrate.databaseWaitSeconds, as the decimal text the Job gets. */
function chartDefault(): string {
  const values = yaml.load(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'charts', 'values.yaml'), 'utf-8')) as {
    auditRetention: { migrate: { databaseWaitSeconds: number } };
  };
  return String(values.auditRetention.migrate.databaseWaitSeconds);
}

// `helm upgrade --reuse-values` keeps the stored values of the release it upgrades from and replaces the new chart's defaults with them, so a
// release installed before this change has no auditRetention.migrate. Helm removes a key set to null from the merged values, so
// `--set auditRetention.migrate=null` renders with the key absent, the way such an upgrade does. The render must succeed, as the other new keys of the chart do.
describe('a release upgraded from a chart without the value still renders (#662)', () => {
  test.each([
    ['no auditRetention.migrate at all, as the stored values of an older release', { args: ['--set', 'auditRetention.migrate=null'] }],
    ['auditRetention.migrate set to null in a values file', { values: 'auditRetention:\n  migrate: null\n' }],
    ['databaseWaitSeconds set to null with --set, which removes the key', waitArgs('--set', 'null')],
    ['databaseWaitSeconds set to null in a values file', waitFile('null')],
    ['no auditRetention.migrate and an external Postgres', { args: [...externalArgs, '--set', 'auditRetention.migrate=null'] }],
    ['no auditRetention.migrate and retention off, where the Job still renders', { args: ['--set', 'auditRetention.migrate=null', '--set', 'auditRetention.enabled=false'] }],
  ])('renders with %s, and the migrate Job gets "240"', (_label, options: HelmTemplateOptions) => {
    expect(migrateWait(options)).toEqual([{ name: VARIABLE, value: '240' }]);
  });

  test('the 240 the template falls back to is the default in values.yaml', () => {
    const absent = migrateWait({ args: ['--set', 'auditRetention.migrate=null'] });

    expect(absent).toEqual([{ name: VARIABLE, value: chartDefault() }]);
    expect(migrateWait()).toEqual(absent);
  });

  test('a value that is present is still checked: a raised budget and a bad one are not replaced by the fallback', () => {
    expect(migrateWait(waitArgs('--set', '600'))).toEqual([{ name: VARIABLE, value: '600' }]);
    expect(refusal(waitArgs('--set', '4000'))).toMatch(/auditRetention\.migrate\.databaseWaitSeconds is 4000, but it must be a whole number from 0 to 3600/);
  });
});

describe('a value that is not a whole number from 0 to 3600 stops the render (#662)', () => {
  /** The refusal as the chart writes it, on one line: the key, ` is `, the value as JSON, then the rule. */
  const refused = (shown: string) =>
    new RegExp(`(?<![\\w.-])auditRetention\\.migrate\\.databaseWaitSeconds is ${shown}, but it must be a whole number from 0 to 3600`);

  test.each([
    ['abc with --set', waitArgs('--set', 'abc'), '"abc"'],
    ['abc in a values file', waitFile('abc'), '"abc"'],
    ['-5 with --set', waitArgs('--set', '-5'), '-5'],
    ['-5 in a values file', waitFile('-5'), '-5'],
    ['4000 with --set', waitArgs('--set', '4000'), '4000'],
    ['3601 in a values file', waitFile('3601'), '3601'],
    ['2.5 with --set, which helm reads as a string', waitArgs('--set', '2.5'), '"2.5"'],
    ['2.5 in a values file', waitFile('2.5'), '2.5'],
    ['"2.5" with --set-string', waitArgs('--set-string', '2.5'), '"2.5"'],
    ['an empty string in a values file', waitFile('""'), '""'],
    ['true in a values file', waitFile('true'), 'true'],
  ])('refuses %s, naming the key and the value', (_label, options, shown) => {
    expect(refusal(options)).toMatch(refused(shown));
  });

  test('refuses a bad value with retention off, because the Job renders then too', () => {
    expect(refusal(waitArgs('--set', 'abc', ['--set', 'auditRetention.enabled=false']))).toMatch(refused('"abc"'));
  });

  test('refuses a bad value with an external Postgres too', () => {
    expect(refusal(waitArgs('--set', '4000', externalArgs))).toMatch(refused('4000'));
  });
});

describe('the variable is set on the migrate Job only (#662)', () => {
  test('the audit-retention CronJob has no MIGRATE_DATABASE_WAIT_SECONDS, though it shares the POSTGRES_* block and the CronJob renders', () => {
    const cronJob = find(render(), 'CronJob', `${RELEASE}-nlp-ms-audit-retention`);

    expect(containersOf(cronJob)).not.toEqual([]);
    expect(entriesOf(cronJob, 'POSTGRES_HOST')).toHaveLength(1);
    expect(entriesOf(cronJob, VARIABLE)).toEqual([]);
  });

  test('the CronJob has none with a raised budget either', () => {
    const cronJob = find(render(waitArgs('--set', '600')), 'CronJob', `${RELEASE}-nlp-ms-audit-retention`);

    expect(entriesOf(cronJob, VARIABLE)).toEqual([]);
  });

  test.each([
    ['the default values', {}],
    ['a raised budget', waitArgs('--set', '600')],
    ['an external Postgres', { args: externalArgs }],
  ])('with %s, the migrate Job is the only workload of the chart that sets it', (_label, options: HelmTemplateOptions) => {
    const docs = render(options);

    const setters = docs.filter((doc) => entriesOf(doc, VARIABLE).length > 0).map((doc) => `${doc.kind}/${doc.metadata.name}`);
    expect(setters).toEqual([`Job/${MIGRATE_JOB}`]);
    // Not vacuous: there are other workloads with containers.
    expect(docs.filter((doc) => containersOf(doc).length > 0).length).toBeGreaterThan(1);
  });
});
