/**
 * What the audit REST API returns for a row whose JSON column was over 64 KiB (GitHub issue #554, cross-agent review CR-003):
 * the real RestApiRouter handlers, on a real Postgres 16 (testcontainers), reached the way the server reaches them. The
 * audit response cache is an in-memory stand-in that makes the same JSON round trip the Redis one makes, so a response served
 * from the cache can be compared with the one that filled it.
 */
import { createHash } from 'crypto';
import * as path from 'path';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/cache/audit-cache', async (importActual) => {
  const store = new Map<string, string>();
  return {
    ...(await importActual<object>()),
    getCachedResponse: vi.fn(async (key: string) => (store.has(key) ? JSON.parse(store.get(key) as string) : null)),
    setCachedResponse: vi.fn(async (key: string, value: unknown) => {
      store.set(key, JSON.stringify(value));
    }),
  };
});

import { createPostgresPool } from '../../../src/db/client';
import { runMigrations } from '../../../src/db/migrate';
import { writeDispatch, writeResolution } from '../../../src/db/audit-repository';
import { getAuditPool, resetAuditPoolForTests } from '../../../src/db/pool';
import { dispatchData, resolutionData } from '../db/helpers/audit-rows';
import { routerAnswer } from './helpers/rest-router-harness';

const MIGRATIONS_DIR = path.join(__dirname, '../../../migrations');
const POSTGRES_ENV = ['POSTGRES_HOST', 'POSTGRES_PORT', 'POSTGRES_DB', 'POSTGRES_USER', 'POSTGRES_PASSWORD'] as const;

describe('the audit REST API returns the marker of an oversized JSON column (#554)', () => {
  const savedEnv: Record<string, string | undefined> = {};
  let container: StartedPostgreSqlContainer;
  let pool: Pool;

  const body = { id: 'int-554', filler: 'x'.repeat(100_000) };
  const text = JSON.stringify(body);
  const marker = { _truncated: true, original_bytes: Buffer.byteLength(text, 'utf8'), sha256: createHash('sha256').update(text, 'utf8').digest('hex') };

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    const connection = {
      host: container.getHost(), port: container.getMappedPort(5432), database: container.getDatabase(),
      user: container.getUsername(), password: container.getPassword(),
    };
    for (const key of POSTGRES_ENV) savedEnv[key] = process.env[key];
    // The handlers build their pool from the environment, on first use.
    Object.assign(process.env, {
      POSTGRES_HOST: connection.host, POSTGRES_PORT: String(connection.port), POSTGRES_DB: connection.database,
      POSTGRES_USER: connection.user, POSTGRES_PASSWORD: connection.password,
    });
    resetAuditPoolForTests();
    pool = createPostgresPool(connection);
    await runMigrations(pool, MIGRATIONS_DIR);
  }, 60_000);

  afterAll(async () => {
    await getAuditPool().end();
    resetAuditPoolForTests();
    for (const key of POSTGRES_ENV) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    await pool?.end();
    await container?.stop();
  });

  it('GET /api/v1/nlp/audit/dispatches answers 200 with the marker in downstream_response and none of the body, and the cache serves the same answer', async () => {
    const data = { ...dispatchData('disp-554-list'), resolution_request_id: 'rr-554-list', downstream_id: 'int-554', http_status: 200, outcome: 'dispatched', downstream_response: body };
    await writeDispatch(pool, data);
    const url = '/api/v1/nlp/audit/dispatches?resolutionRequestId=rr-554-list';

    const first = await routerAnswer('GET', url);

    expect(first.status).toBe(200);
    expect(first.body.data).toMatchObject({
      total: 1,
      dispatches: [{ request_id: 'disp-554-list', downstream_id: 'int-554', http_status: 200, outcome: 'dispatched', downstream_response: marker }],
    });
    expect(JSON.stringify(first.body)).not.toContain('xxxxxxxxxx');

    // The row is gone now, so the next answer can only be the cache's.
    await pool.query('DELETE FROM dispatches WHERE id = $1', [data.id]);
    const repeat = await routerAnswer('GET', url);
    expect(repeat.body.data).toEqual(first.body.data);
  });

  it('GET /api/v1/nlp/audit/resolutions/:requestId returns the marker on the correlated dispatch, and a small body beside it whole', async () => {
    await writeResolution(pool, resolutionData('rr-554-detail'));
    const small = { id: 'int-small' };
    await writeDispatch(pool, { ...dispatchData('disp-554-big'), resolution_request_id: 'rr-554-detail', downstream_response: body });
    await writeDispatch(pool, { ...dispatchData('disp-554-small'), resolution_request_id: 'rr-554-detail', downstream_response: small });

    const answer = await routerAnswer('GET', '/api/v1/nlp/audit/resolutions/rr-554-detail');

    expect(answer.status).toBe(200);
    expect(answer.body.data).toMatchObject({
      resolution: { request_id: 'rr-554-detail' },
      dispatches: expect.arrayContaining([
        expect.objectContaining({ request_id: 'disp-554-big', downstream_response: marker }),
        expect.objectContaining({ request_id: 'disp-554-small', downstream_response: small }),
      ]),
    });
  });
});
