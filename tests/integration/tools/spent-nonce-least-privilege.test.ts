/**
 * Integration Test: the audit database's least-privilege roles, on the real chart and CloudNativePG (GitHub #423, OpenSpec change
 * least-privilege-spent-nonces, capability audit-database-roles)
 *
 * The chart makes the roles (`DatabaseRole`), CloudNativePG generates their passwords, and the migrate hook Job grants them. This file
 * shows that the server pod connects as the restricted server role, that this role cannot delete a spent nonce except through the
 * function that keeps the retention bound, and that the retention CronJob does its work as a role that sees no spent nonce at all.
 * On a chart without the roles the server pod's POSTGRES_USER is the owner of the tables, and the first assertion fails.
 */

import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'child_process';
import { randomUUID } from 'crypto';
import { Pool } from 'pg';
import { readServerEnvVar } from './helpers/spent-nonce-store-mode.js';

const KUBECONFIG = process.env.KUBECONFIG || './kubeconfig-test.yaml';
const NAMESPACE = 'nlp-ms';
const SERVER_SELECTOR = 'app.kubernetes.io/name=nlp-ms,app.kubernetes.io/instance=nlp-ms';
const RETENTION_CRONJOB = 'nlp-ms-audit-retention';
const PREFIX = 'itest-423-';
const run = `${PREFIX}${Date.now()}`;

function kubectl(args: string[], timeoutMs = 60_000): string {
  return execFileSync('kubectl', [`--kubeconfig=${KUBECONFIG}`, '--namespace', NAMESPACE, ...args], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: timeoutMs,
  });
}

/** One key of a Secret, decoded. Never logged. */
const secretKey = (secret: string, key: string): string =>
  Buffer.from(kubectl(['get', 'secret', secret, '-o', `jsonpath={.data.${key}}`]), 'base64').toString('utf-8');

/** `ok`, or the SQLSTATE the statement was refused with. */
const outcome = (pool: Pool, text: string): Promise<string> =>
  pool.query(text).then(
    () => 'ok',
    (error: { code?: string }) => error.code ?? 'error'
  );

describe.concurrent('least-privilege audit database roles (#423)', () => {
  let forward: ChildProcess;
  let port: number;
  let serverPod: string;
  let database: string;
  const pools: Pool[] = [];

  /** A pool for the role whose credential `secret` holds. */
  function connectAs(secret: string): Pool {
    const pool = new Pool({ host: '127.0.0.1', port, database, user: secretKey(secret, 'username'), password: secretKey(secret, 'password'), max: 1 });
    pools.push(pool);
    return pool;
  }

  async function removeOwnRows(): Promise<void> {
    const owner = connectAs('nlp-ms-audit-postgres-app');
    await owner.query('DELETE FROM spent_nonces WHERE nonce_key LIKE $1', [`${PREFIX}%`]);
    await owner.query('DELETE FROM dispatches WHERE request_id LIKE $1', [`${PREFIX}%`]);
  }

  beforeAll(async () => {
    serverPod = kubectl(['get', 'pods', '-l', SERVER_SELECTOR, '--field-selector=status.phase=Running', '-o', 'jsonpath={.items[0].metadata.name}']);
    database = readServerEnvVar(kubectl, serverPod, 'POSTGRES_DB') as string;
    forward = spawn('kubectl', [`--kubeconfig=${KUBECONFIG}`, '--namespace', NAMESPACE, 'port-forward', '--address', '127.0.0.1', 'svc/nlp-ms-audit-postgres-rw', ':5432'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    port = await new Promise<number>((resolve, reject) => {
      forward.stdout?.on('data', (chunk: Buffer) => {
        const found = /127\.0\.0\.1:(\d+)/.exec(chunk.toString());
        if (found) resolve(Number(found[1]));
      });
      forward.once('exit', (code) => reject(new Error(`port-forward to the audit Postgres exited with ${code}`)));
    });
    await removeOwnRows();
  }, 120_000);

  afterAll(async () => {
    await removeOwnRows().catch(() => undefined);
    await Promise.all(pools.map((pool) => pool.end()));
    forward?.kill('SIGTERM');
  });

  test('the server and the retention job can do their work and nothing that would make a spent token spendable again', async () => {
    expect({ user: readServerEnvVar(kubectl, serverPod, 'POSTGRES_USER') }).toMatchObject({ user: 'nlp_ms_server' });

    const server = connectAs('nlp-ms-audit-postgres-server-password');
    const retention = connectAs('nlp-ms-audit-postgres-retention-password');
    const [past, inside, live, dispatch] = ['a-past', 'b-inside', 'c-live', 'dispatch'].map((name) => `${run}-${name}`);

    // One transaction, so the rows' ages and the function's cutoff are read from the same now().
    const client = await server.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO spent_nonces (nonce_key, expires_at)
         VALUES ($1, now() - interval '86461 seconds'), ($2, now() - interval '86459 seconds'), ($3, now() + interval '15 minutes')`,
        [past, inside, live]
      );
      await client.query('SELECT public.prune_spent_nonces(10000)');
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    const kept = await server.query('SELECT nonce_key FROM spent_nonces WHERE nonce_key LIKE $1 ORDER BY nonce_key', [`${run}%`]);
    expect(kept.rows).toMatchObject([{ nonce_key: inside }, { nonce_key: live }]);

    await server.query("INSERT INTO dispatches (id, request_id, created_at) VALUES ($1, $2, '2000-01-01')", [randomUUID(), dispatch]);
    expect({
      serverDeletesNonces: await outcome(server, `DELETE FROM spent_nonces WHERE nonce_key = '${live}'`),
      serverTruncatesNonces: await outcome(server, 'TRUNCATE spent_nonces'),
      serverRewritesNonces: await outcome(server, 'UPDATE spent_nonces SET expires_at = now()'),
      serverDeletesAudit: await outcome(server, 'DELETE FROM dispatches'),
      retentionReadsNonces: await outcome(retention, 'SELECT nonce_key FROM spent_nonces'),
      retentionDeletesNonces: await outcome(retention, 'DELETE FROM spent_nonces'),
      retentionPrunes: await outcome(retention, 'SELECT public.prune_spent_nonces(1)'),
      retentionReadsAudit: await outcome(retention, 'SELECT request_id FROM dispatches'),
    }).toMatchObject({
      serverDeletesNonces: '42501',
      serverTruncatesNonces: '42501',
      serverRewritesNonces: '42501',
      serverDeletesAudit: '42501',
      retentionReadsNonces: '42501',
      retentionDeletesNonces: '42501',
      retentionPrunes: '42501',
      retentionReadsAudit: '42501',
    });

    // The real CronJob, with the chart's own wiring: the old row goes, under the retention role and with no migration step.
    const job = `${RETENTION_CRONJOB}-itest-423`;
    kubectl(['delete', 'job', job, '--ignore-not-found']);
    try {
      kubectl(['create', 'job', job, `--from=cronjob/${RETENTION_CRONJOB}`]);
      kubectl(['wait', '--for=condition=complete', `job/${job}`, '--timeout=180s'], 190_000);
      expect({ log: kubectl(['logs', `job/${job}`]) }).toMatchObject({ log: expect.stringMatching(/"dispatchesDeleted":[1-9]/) });
    } finally {
      kubectl(['delete', 'job', job, '--ignore-not-found']);
    }
    const left = await server.query('SELECT request_id FROM dispatches WHERE request_id = $1', [dispatch]);
    expect({ rows: left.rows }).toMatchObject({ rows: [] });
  }, 300_000);
});
