/**
 * Read-only queries over the audit trail (PRD #40), backing
 * GET /api/v1/nlp/audit/resolutions|dispatches. Pure query builders taking a
 * Pool explicitly (DI, matches audit-repository.ts) — no caching here, that's
 * a separate concern layered on top at the REST handler level.
 */

import type { Pool } from 'pg';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

function clampLimit(limit?: number): number {
  if (!limit || !Number.isFinite(limit) || limit <= 0) return DEFAULT_LIMIT;
  return Math.min(limit, MAX_LIMIT);
}

export interface ResolutionsQueryFilters {
  sessionId?: string;
  specId?: string;
  domainKey?: string;
  operationName?: string;
  resolved?: boolean;
  from?: string; // ISO date
  to?: string; // ISO date
  limit?: number;
  offset?: number;
}

export interface QueryPage<T> {
  rows: T[];
  total: number;
}

export async function queryResolutions(pool: Pool, filters: ResolutionsQueryFilters): Promise<QueryPage<Record<string, unknown>>> {
  const where: string[] = [];
  const params: unknown[] = [];
  let i = 1;

  if (filters.sessionId) { where.push(`session_id = $${i++}`); params.push(filters.sessionId); }
  if (filters.specId) { where.push(`spec_id = $${i++}`); params.push(filters.specId); }
  if (filters.domainKey) { where.push(`domain_key = $${i++}`); params.push(filters.domainKey); }
  if (filters.operationName) { where.push(`operation_name = $${i++}`); params.push(filters.operationName); }
  if (filters.resolved !== undefined) { where.push(`resolved = $${i++}`); params.push(filters.resolved); }
  if (filters.from) { where.push(`created_at >= $${i++}`); params.push(filters.from); }
  if (filters.to) { where.push(`created_at <= $${i++}`); params.push(filters.to); }

  const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const limit = clampLimit(filters.limit);
  const offset = filters.offset && filters.offset > 0 ? filters.offset : 0;

  const countResult = await pool.query(`SELECT COUNT(*) AS count FROM resolutions ${whereClause}`, params);
  const rowsResult = await pool.query(
    `SELECT * FROM resolutions ${whereClause} ORDER BY created_at DESC LIMIT $${i} OFFSET $${i + 1}`,
    [...params, limit, offset]
  );

  return { rows: rowsResult.rows, total: Number(countResult.rows[0].count) };
}

export interface DispatchesQueryFilters {
  resolutionRequestId?: string;
  downstreamId?: string;
  targetService?: string;
  outcome?: string;
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
}

export async function queryDispatches(pool: Pool, filters: DispatchesQueryFilters): Promise<QueryPage<Record<string, unknown>>> {
  const where: string[] = [];
  const params: unknown[] = [];
  let i = 1;

  if (filters.resolutionRequestId) { where.push(`resolution_request_id = $${i++}`); params.push(filters.resolutionRequestId); }
  if (filters.downstreamId) { where.push(`downstream_id = $${i++}`); params.push(filters.downstreamId); }
  if (filters.targetService) { where.push(`target_service = $${i++}`); params.push(filters.targetService); }
  if (filters.outcome) { where.push(`outcome = $${i++}`); params.push(filters.outcome); }
  if (filters.from) { where.push(`created_at >= $${i++}`); params.push(filters.from); }
  if (filters.to) { where.push(`created_at <= $${i++}`); params.push(filters.to); }

  const whereClause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const limit = clampLimit(filters.limit);
  const offset = filters.offset && filters.offset > 0 ? filters.offset : 0;

  const countResult = await pool.query(`SELECT COUNT(*) AS count FROM dispatches ${whereClause}`, params);
  const rowsResult = await pool.query(
    `SELECT * FROM dispatches ${whereClause} ORDER BY created_at DESC LIMIT $${i} OFFSET $${i + 1}`,
    [...params, limit, offset]
  );

  return { rows: rowsResult.rows, total: Number(countResult.rows[0].count) };
}

/** Single resolution joined with every dispatch correlated to it. Returns
 *  null when the requestId doesn't exist — the caller maps that to 404. */
export async function getResolutionWithDispatches(
  pool: Pool,
  requestId: string
): Promise<{ resolution: Record<string, unknown>; dispatches: Record<string, unknown>[] } | null> {
  const resolutionResult = await pool.query('SELECT * FROM resolutions WHERE request_id = $1', [requestId]);
  if (resolutionResult.rows.length === 0) return null;

  const dispatchesResult = await pool.query(
    'SELECT * FROM dispatches WHERE resolution_request_id = $1 ORDER BY created_at ASC',
    [requestId]
  );

  return { resolution: resolutionResult.rows[0], dispatches: dispatchesResult.rows };
}
