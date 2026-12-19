/**
 * Unit Test: which database credential each workload of the chart gets (GitHub #423, OpenSpec change
 * least-privilege-spent-nonces, capability audit-database-roles, design D5 and D6).
 *
 * `postgres.credentials.mode` is `separate` (default: the server and the retention CronJob have roles of their own, the migrate
 * Job the owner), `provision` (the roles are made and checked, every workload still on the owner) or `single` (one credential, as
 * before). The bundled cluster gets two CloudNativePG `DatabaseRole`s; an external database needs the operator's users and Secrets.
 * The chart generates no password.
 *
 * Validates Helm template rendering only (no live cluster).
 */

import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as yaml from 'js-yaml';
import { helmTemplateDocs, runHelmTemplate } from './_helpers/helm-template';

const RELEASE = 'test-db-roles';
const FULLNAME = `${RELEASE}-nlp-ms`;
const OWNER_SECRET = `${FULLNAME}-audit-postgres-app`;

interface EnvVar {
  name: string;
  value?: string;
  valueFrom?: { secretKeyRef: { name: string; key: string } };
}
interface Doc {
  kind: string;
  metadata: { name: string };
  spec?: Record<string, unknown> & {
    template?: { spec?: { containers?: Array<{ name: string; env?: EnvVar[] }> } };
    jobTemplate?: { spec?: { template?: { spec?: { containers?: Array<{ name: string; env?: EnvVar[] }> } } } };
  };
}

const EXTERNAL = [
  '--set', 'postgres.enabled=false',
  '--set', 'postgres.external.host=db.example.com',
  '--set', 'postgres.external.user=owner_user',
  '--set', 'postgres.external.database=audit',
  '--set', 'postgres.external.existingSecretName=owner-secret',
];
const EXTERNAL_ROLES = [
  '--set', 'postgres.credentials.server.existingSecretName=server-secret',
  '--set', 'postgres.credentials.retention.existingSecretName=retention-secret',
];
const RETENTION_OFF = ['--set', 'auditRetention.enabled=false'];
const mode = (value: string) => ['--set', `postgres.credentials.mode=${value}`];

const render = (args: string[] = []): Doc[] => helmTemplateDocs<Doc>({ release: RELEASE, args });

/** The env of the one container of the server Deployment, the retention CronJob or the migrate Job, or undefined when it does not render. */
function envOf(docs: Doc[], workload: 'server' | 'retention' | 'migrate'): EnvVar[] | undefined {
  const name = workload === 'server' ? FULLNAME : workload === 'retention' ? `${FULLNAME}-audit-retention` : `${FULLNAME}-audit-retention-migrate`;
  const kind = workload === 'server' ? 'Deployment' : workload === 'retention' ? 'CronJob' : 'Job';
  const doc = docs.find((candidate) => candidate.kind === kind && candidate.metadata.name === name);
  const spec = doc?.spec?.template?.spec ?? doc?.spec?.jobTemplate?.spec?.template?.spec;
  return spec?.containers?.[0]?.env;
}

/** The credential a container connects with: its user (a literal, or the Secret key it reads) and the Secret of its password. */
function credentialOf(env: EnvVar[] | undefined): { user?: string; passwordSecret?: string } | undefined {
  if (!env) return undefined;
  const user = env.find((entry) => entry.name === 'POSTGRES_USER');
  const password = env.find((entry) => entry.name === 'POSTGRES_PASSWORD');
  return {
    user: user?.value ?? (user?.valueFrom ? `secret:${user.valueFrom.secretKeyRef.name}/${user.valueFrom.secretKeyRef.key}` : undefined),
    passwordSecret: password?.valueFrom?.secretKeyRef.name,
  };
}

const roleVars = (docs: Doc[]) =>
  Object.fromEntries((envOf(docs, 'migrate') ?? []).filter((entry) => entry.name.startsWith('AUDIT_DB_')).map((entry) => [entry.name, entry.value]));

const databaseRoles = (docs: Doc[]) => docs.filter((doc) => doc.kind === 'DatabaseRole');

const BUNDLED_OWNER = { user: `secret:${OWNER_SECRET}/username`, passwordSecret: OWNER_SECRET };
const BUNDLED_SERVER = { user: 'nlp_ms_server', passwordSecret: `${FULLNAME}-audit-postgres-server-password` };
const BUNDLED_RETENTION = { user: 'nlp_ms_retention', passwordSecret: `${FULLNAME}-audit-postgres-retention-password` };
const EXTERNAL_OWNER = { user: 'owner_user', passwordSecret: 'owner-secret' };
const EXTERNAL_SERVER = { user: 'nlp_ms_server', passwordSecret: 'server-secret' };
const EXTERNAL_RETENTION = { user: 'nlp_ms_retention', passwordSecret: 'retention-secret' };

const BOTH_ROLES = { AUDIT_DB_SERVER_ROLE: 'nlp_ms_server', AUDIT_DB_RETENTION_ROLE: 'nlp_ms_retention' };
const SERVER_ROLE_ONLY = { AUDIT_DB_SERVER_ROLE: 'nlp_ms_server' };
// In provision the Job is also told that nothing is enforced yet, so its log can say so.
const PROVISION = { AUDIT_DB_ROLES_PROVISION_ONLY: 'true' };

describe('the credential of each workload, per mode', () => {
  // [label, args, server, retention CronJob, migrate Job, DatabaseRoles, role variables of the Job]
  test.each([
    ['bundled, default', [], BUNDLED_SERVER, BUNDLED_RETENTION, BUNDLED_OWNER, 2, BOTH_ROLES],
    ['bundled, separate, retention off', [...mode('separate'), ...RETENTION_OFF], BUNDLED_SERVER, undefined, BUNDLED_OWNER, 1, SERVER_ROLE_ONLY],
    ['bundled, provision', mode('provision'), BUNDLED_OWNER, BUNDLED_OWNER, BUNDLED_OWNER, 2, { ...BOTH_ROLES, ...PROVISION }],
    ['bundled, provision, retention off', [...mode('provision'), ...RETENTION_OFF], BUNDLED_OWNER, undefined, BUNDLED_OWNER, 1, { ...SERVER_ROLE_ONLY, ...PROVISION }],
    ['bundled, single', mode('single'), BUNDLED_OWNER, BUNDLED_OWNER, BUNDLED_OWNER, 0, {}],
    ['bundled, single, retention off', [...mode('single'), ...RETENTION_OFF], BUNDLED_OWNER, undefined, BUNDLED_OWNER, 0, {}],
    ['external, separate', [...EXTERNAL, ...EXTERNAL_ROLES], EXTERNAL_SERVER, EXTERNAL_RETENTION, EXTERNAL_OWNER, 0, BOTH_ROLES],
    ['external, separate, retention off', [...EXTERNAL, ...EXTERNAL_ROLES, ...RETENTION_OFF], EXTERNAL_SERVER, undefined, EXTERNAL_OWNER, 0, SERVER_ROLE_ONLY],
    ['external, provision', [...EXTERNAL, ...EXTERNAL_ROLES, ...mode('provision')], EXTERNAL_OWNER, EXTERNAL_OWNER, EXTERNAL_OWNER, 0, { ...BOTH_ROLES, ...PROVISION }],
    ['external, single, no role values', [...EXTERNAL, ...mode('single')], EXTERNAL_OWNER, EXTERNAL_OWNER, EXTERNAL_OWNER, 0, {}],
    ['a --reuse-values upgrade with no postgres.credentials', ['--set', 'postgres.credentials=null'], BUNDLED_SERVER, BUNDLED_RETENTION, BUNDLED_OWNER, 2, BOTH_ROLES],
  ])('%s', (_label, args, server, retention, migrate, roles, variables) => {
    const docs = render(args);

    expect(credentialOf(envOf(docs, 'server'))).toEqual(server);
    expect(credentialOf(envOf(docs, 'retention'))).toEqual(retention);
    expect(credentialOf(envOf(docs, 'migrate'))).toEqual(migrate);
    expect(databaseRoles(docs)).toHaveLength(roles);
    expect(roleVars(docs)).toEqual(variables);
  });

  // After a failed upgrade the live object holds the failed release's entry, while Helm diffs against the last deployed one, so the
  // owner's entry names `value: null` to clear a literal; without it the way back to one credential is refused (seen on a real
  // release, task 1.2). A literal entry names no `valueFrom: null`: server-side apply refuses that as an empty source.
  const userFromOwnerSecret = { name: 'POSTGRES_USER', value: null, valueFrom: { secretKeyRef: { name: OWNER_SECRET, key: 'username' } } };
  test.each([
    ['separate', [], 'server', { name: 'POSTGRES_USER', value: 'nlp_ms_server' }],
    ['separate', [], 'retention', { name: 'POSTGRES_USER', value: 'nlp_ms_retention' }],
    ['separate', [], 'migrate', userFromOwnerSecret],
    ['single', mode('single'), 'server', userFromOwnerSecret],
    ['single', mode('single'), 'retention', userFromOwnerSecret],
  ] as const)('%s: the fields of POSTGRES_USER on the %s', (_label, args, workload, entry) => {
    expect(envOf(render([...args]), workload)?.find((variable) => variable.name === 'POSTGRES_USER')).toStrictEqual(entry);
  });

  test('the DatabaseRoles: names, the cluster, a login with no other attribute, a generated password and no duration', () => {
    const specs = Object.fromEntries(databaseRoles(render()).map((doc) => [doc.metadata.name, doc.spec]));
    const spec = (name: string) => ({
      cluster: { name: `${FULLNAME}-audit-postgres` },
      name,
      login: true,
      superuser: false,
      createdb: false,
      createrole: false,
      replication: false,
      bypassrls: false,
      password: { mode: 'generate' },
    });

    expect(specs).toEqual({
      [`${FULLNAME}-audit-postgres-server`]: spec('nlp_ms_server'),
      [`${FULLNAME}-audit-postgres-retention`]: spec('nlp_ms_retention'),
    });
  });

  test('other role names reach the DatabaseRoles, the workloads and the migrate Job', () => {
    const docs = render(['--set', 'postgres.credentials.server.user=app_server', '--set', 'postgres.credentials.retention.user=app_purge']);

    expect(databaseRoles(docs).map((doc) => doc.spec?.name)).toEqual(expect.arrayContaining(['app_server', 'app_purge']));
    expect(credentialOf(envOf(docs, 'server'))?.user).toBe('app_server');
    expect(credentialOf(envOf(docs, 'retention'))?.user).toBe('app_purge');
    expect(roleVars(docs)).toEqual({ AUDIT_DB_SERVER_ROLE: 'app_server', AUDIT_DB_RETENTION_ROLE: 'app_purge' });
  });

  test('the template defaults are those of values.yaml', () => {
    const values = yaml.load(fs.readFileSync('charts/values.yaml', 'utf-8')) as { postgres: { credentials: unknown } };

    expect(values.postgres.credentials).toEqual({
      mode: 'separate',
      server: { user: 'nlp_ms_server', existingSecretName: '' },
      retention: { user: 'nlp_ms_retention', existingSecretName: '' },
    });
  });

  test('with no Postgres at all nothing renders and nothing is demanded, whatever the values say', () => {
    const docs = render(['--set', 'postgres.enabled=false', '--set', 'postgres.external.host=', ...mode('nonsense'), '--set', 'postgres.credentials.server.user=postgres']);

    expect(databaseRoles(docs)).toEqual([]);
    expect(envOf(docs, 'server')?.filter((entry) => entry.name.startsWith('POSTGRES_'))).toEqual([]);
    expect(envOf(docs, 'migrate')).toBeUndefined();
    expect(envOf(docs, 'retention')).toBeUndefined();
  });
});

describe('a render the chart refuses', () => {
  const setting = (key: string, value: string, extra: string[] = []) => [...extra, '--set', `${key}=${value}`];
  const SERVER_USER = 'postgres.credentials.server.user';

  test.each([
    ['an unknown mode', mode('two'), /postgres\.credentials\.mode is "two".*separate, provision or single/],
    ['an external database with no server Secret', EXTERNAL, /postgres\.credentials\.server\.existingSecretName[^\n]*postgres\.credentials\.mode=single/],
    [
      'an external database with no retention Secret',
      [...EXTERNAL, '--set', 'postgres.credentials.server.existingSecretName=s'],
      /postgres\.credentials\.retention\.existingSecretName[^\n]*mode=single/,
    ],
    ['an external database in provision with no Secrets', [...EXTERNAL, ...mode('provision')], /postgres\.credentials\.server\.existingSecretName/],
    ['an external database with an empty server user', [...EXTERNAL, ...EXTERNAL_ROLES, '--set', `${SERVER_USER}=`], /postgres\.credentials\.server\.user/],
    ['a server Secret with the bundled cluster', setting('postgres.credentials.server.existingSecretName', 'x'), /server\.existingSecretName[^\n]*external database/],
    ['a retention Secret with the bundled cluster', setting('postgres.credentials.retention.existingSecretName', 'x'), /retention\.existingSecretName[^\n]*external database/],
    ['an upper-case name', setting(SERVER_USER, 'Server'), /server\.user is "Server"/],
    ['a name with a hyphen', setting('postgres.credentials.retention.user', 'a-b'), /retention\.user is "a-b"/],
    ['postgres', setting(SERVER_USER, 'postgres'), /server\.user is "postgres"/],
    ['streaming_replica', setting(SERVER_USER, 'streaming_replica'), /server\.user is "streaming_replica"/],
    ['a pg_ name', setting(SERVER_USER, 'pg_server'), /server\.user is "pg_server"/],
    ['a cnpg_ name', setting(SERVER_USER, 'cnpg_server'), /server\.user is "cnpg_server"/],
    ['the two names equal', setting(SERVER_USER, 'nlp_ms_retention'), /server\.user and postgres\.credentials\.retention\.user are both "nlp_ms_retention"/],
    ['the server name equal to the owner', setting(SERVER_USER, 'nlp_audit'), /server\.user is "nlp_audit"[^\n]*owner/],
    ['the retention name equal to the external owner', [...EXTERNAL, ...EXTERNAL_ROLES, '--set', 'postgres.credentials.retention.user=owner_user'], /retention\.user is "owner_user"[^\n]*owner/],
  ])('%s', (_label, args, message) => {
    const run = runHelmTemplate({ release: RELEASE, args });

    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(message);
  });

  test('a role name is not checked in single mode, where no role is used', () => {
    expect(() => render([...mode('single'), '--set', `${SERVER_USER}=postgres`])).not.toThrow();
  });

  test('the retention role is not checked when retention is off', () => {
    expect(() => render([...RETENTION_OFF, '--set', 'postgres.credentials.retention.user=postgres'])).not.toThrow();
  });
});

describe('what NOTES.txt says about the database roles', () => {
  // helm template does not render NOTES.txt, and helm install --dry-run wants a cluster: a copy of the chart renders it through
  // a ConfigMap template, under ./tmp.
  let chart: string;

  beforeAll(() => {
    fs.mkdirSync('tmp', { recursive: true });
    chart = fs.mkdtempSync(path.join('tmp', 'notes-chart-'));
    fs.cpSync('charts', chart, { recursive: true });
    fs.writeFileSync(
      path.join(chart, 'templates/zz-notes-probe.yaml'),
      'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: notes-probe\ndata:\n  notes: {{ include (print .Template.BasePath "/NOTES.txt") . | quote }}\n'
    );
  });

  afterAll(() => {
    fs.rmSync(chart, { recursive: true, force: true });
  });

  function notes(args: string[]): string {
    const run = spawnSync('helm', ['template', RELEASE, chart, '--show-only', 'templates/zz-notes-probe.yaml', ...args], { encoding: 'utf-8' }); // NOSONAR S4036: helm is found through PATH by contract (devbox provides it); no shell, no untrusted input
    expect(run.status, run.stderr).toBe(0);
    return (yaml.load(run.stdout) as { data: { notes: string } }).data.notes.replace(/\s+/g, ' ');
  }

  test.each([
    ['single', mode('single'), 'share one database credential that can delete spent nonces'],
    ['provision', mode('provision'), 'nothing is enforced yet'],
    ['separate', [], 'wait for the migrate Job'],
  ])('%s', (_label, args, sentence) => {
    expect(notes(args)).toContain(sentence);
  });

  test('says nothing about it with no Postgres', () => {
    expect(notes(['--set', 'postgres.enabled=false', '--set', 'postgres.external.host='])).not.toContain('database credential');
  });
});
