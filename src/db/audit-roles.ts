/**
 * Least-privilege database roles for the audit Postgres (GitHub #423, OpenSpec change least-privilege-spent-nonces, design D4).
 *
 * The owner role (the one the migrate command connects as) owns every table. The server connects as a role that can only insert and
 * read, and removes spent nonces through `public.prune_spent_nonces` (migration 005); the retention CronJob connects as a role that
 * can only delete audit rows by age. A SQL migration cannot carry the grants, because the role names are chart values and
 * CloudNativePG creates the roles after the chart is applied, so the migrate command grants them on every run, in one transaction:
 * pre-checks on the roles, the grants, checks of the privileges now in force, then COMMIT only if every check passed.
 *
 * Only this release's own four tables are reset and granted, never a catalog query and never `ALL TABLES IN SCHEMA`: the schema may
 * hold another application's tables.
 */

import { escapeIdentifier, type Pool, type PoolClient, type QueryConfig } from 'pg';
import { DATABASE_WAIT_ENV, DEFAULT_CHECK_TIMEOUT_MS, retryWithinBudget, secondsText, wasCutOff, type RetryOptions } from './wait-for-database';

/** The environment variables the chart names the two roles in. Names only, never credentials. */
export const SERVER_ROLE_ENV = 'AUDIT_DB_SERVER_ROLE';
export const RETENTION_ROLE_ENV = 'AUDIT_DB_RETENTION_ROLE';
/** `true` while the chart's mode is `provision`: the roles are made and checked, and no workload uses them yet. */
export const PROVISION_ONLY_ENV = 'AUDIT_DB_ROLES_PROVISION_ONLY';

/** The tables this release's migrations create (`_migrations` by runMigrations). The reset and the grants name these. */
export const RELEASE_TABLES = ['spent_nonces', 'resolutions', 'dispatches', '_migrations'] as const;

/**
 * Tables of a migration that no restricted role may hold anything on. Every table a migration creates is in RELEASE_TABLES or here
 * (audit-roles-postgres.test.ts), so the change that adds a table decides its privileges.
 */
export const OWNER_ONLY_TABLES: readonly string[] = [];

const PRUNE_FUNCTION = 'public.prune_spent_nonces(integer)';
const PRUNE_SEARCH_PATH = 'search_path=pg_catalog, pg_temp';
/** The transaction-level advisory lock, so two runs cannot interleave. */
const LOCK_KEY = 423_423_423;

const TABLE_PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];
const COLUMN_PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'];

export interface AuditRoleNames {
  server: string;
  /** Absent when the retention CronJob does not render. */
  retention?: string;
}

export interface RoleLogger {
  warn(message: string, data?: Record<string, unknown>): void;
  info(message: string, data?: Record<string, unknown>): void;
}

/** A privilege a role holds on a table of this release; with `column`, on that column only. */
interface Grant {
  table: (typeof RELEASE_TABLES)[number];
  privilege: string;
  column?: string;
}

/** What each role is granted (design D1). The grants, the report of removed privileges and the checks all read these. */
const SERVER_GRANTS: Grant[] = (['spent_nonces', 'resolutions', 'dispatches'] as const).flatMap((table) => [
  { table, privilege: 'INSERT' },
  { table, privilege: 'SELECT' },
]);
const RETENTION_GRANTS: Grant[] = (['resolutions', 'dispatches'] as const).flatMap((table) => [
  { table, privilege: 'DELETE' },
  { table, privilege: 'SELECT', column: 'created_at' },
]);

interface Profile {
  role: string;
  grants: Grant[];
  /** Whether the role may call the pruning function. */
  prune: boolean;
}

function profilesOf({ server, retention }: AuditRoleNames): Profile[] {
  const profiles: Profile[] = [{ role: server, grants: SERVER_GRANTS, prune: true }];
  if (retention !== undefined) profiles.push({ role: retention, grants: RETENTION_GRANTS, prune: false });
  return profiles;
}

/** `INSERT`, or `SELECT (created_at)`. */
const privilegeText = (privilege: string, column?: string | null): string => (column ? `${privilege} (${column})` : privilege);

/** Some check of a role or a privilege failed. Its message names every violated condition by role and object, never a credential. */
export class AuditRolesCheckError extends Error {
  constructor(readonly violations: string[]) {
    super(`The audit database roles failed their checks, so nothing of this run was applied: ${violations.join('; ')}`);
    this.name = 'AuditRolesCheckError';
  }
}

function assertUsableName(variable: string, name: string): void {
  if (name === '' || name.toLowerCase() === 'public' || name.startsWith('pg_')) {
    throw new Error(`Invalid ${variable}: ${JSON.stringify(name)} cannot name an audit database role (it is empty, PUBLIC or begins with pg_)`);
  }
}

/**
 * The role names of the environment, or undefined when neither variable is set, which leaves the privileges as they are. The server
 * role is always needed; the retention role only when the retention CronJob renders, which the chart says by setting its variable.
 * Throws for a name that cannot work, before the command connects.
 */
export function parseAuditRoles(env: NodeJS.ProcessEnv): AuditRoleNames | undefined {
  const server = env[SERVER_ROLE_ENV];
  const retention = env[RETENTION_ROLE_ENV];
  if (server === undefined && retention === undefined) return undefined;
  if (server === undefined) throw new Error(`${RETENTION_ROLE_ENV} is set and ${SERVER_ROLE_ENV} is not: the server role is always needed`);
  assertUsableName(SERVER_ROLE_ENV, server);
  if (retention === undefined) return { server };
  assertUsableName(RETENTION_ROLE_ENV, retention);
  if (retention === server) throw new Error(`Invalid ${RETENTION_ROLE_ENV}: it is the same role as ${SERVER_ROLE_ENV}, ${JSON.stringify(server)}`);
  return { server, retention };
}

/** A role the command connects as owns the tables, so it cannot be a restricted one. Checked before any migration runs. */
export async function assertNotConnectedRole(pool: Pool, { server, retention }: AuditRoleNames): Promise<void> {
  const connected = (await pool.query('SELECT current_user AS name')).rows[0]?.name as string | undefined;
  for (const [variable, name] of [
    [SERVER_ROLE_ENV, server],
    [RETENTION_ROLE_ENV, retention],
  ]) {
    if (name !== undefined && name === connected) {
      throw new Error(`Invalid ${variable}: ${JSON.stringify(name)} is the role this command connects as, which owns the tables`);
    }
  }
}

/** The names of `wanted` that are no role yet, or undefined when the database did not answer within `timeoutMs`. */
async function missingRoles(pool: Pool, wanted: string[], timeoutMs: number): Promise<string[] | undefined> {
  const query = { text: 'SELECT rolname FROM pg_roles WHERE rolname = ANY($1)', values: [wanted], query_timeout: timeoutMs };
  try {
    const found = (await pool.query(query as QueryConfig)).rows.map((row) => row.rolname as string);
    return wanted.filter((role) => !found.includes(role));
  } catch (error) {
    if (!wasCutOff(error)) throw error;
    return undefined;
  }
}

/**
 * Wait for the named roles to exist (CloudNativePG creates them after the chart is applied), with the budget and the sleeps of the
 * database wait. A role still missing when the budget is used up is an error that names it and the budget. Each check is cut off
 * after `checkTimeoutMs`, as the database wait's is, so a server that stops answering cannot hold the command past the budget.
 */
export async function waitForAuditRoles(
  pool: Pool,
  roles: AuditRoleNames,
  options: RetryOptions & { logger: Pick<RoleLogger, 'warn'>; checkTimeoutMs?: number }
): Promise<void> {
  const { budgetSeconds, logger, checkTimeoutMs = DEFAULT_CHECK_TIMEOUT_MS } = options;
  const wanted = profilesOf(roles).map((profile) => profile.role);
  const budget = `within ${secondsText(budgetSeconds * 1000)} (${DATABASE_WAIT_ENV})`;

  await retryWithinBudget(options, async () => {
    const missing = await missingRoles(pool, wanted, checkTimeoutMs);
    if (missing?.length === 0) return undefined;
    return {
      report: (check, waitedMs) =>
        logger.warn('Waiting for the audit database roles to exist', {
          ...(missing ? { missing } : { unanswered: wanted }),
          check,
          waitedSeconds: Math.round(waitedMs / 1000),
          budgetSeconds,
        }),
      giveUp: () =>
        new Error(
          missing
            ? `The audit database role(s) ${missing.join(', ')} did not exist ${budget}`
            : `The database did not answer the check for the audit database role(s) ${wanted.join(', ')} ${budget}`
        ),
    };
  });
}

/** The tables and the function the grants name must exist. */
async function missingObjects(client: PoolClient): Promise<string[]> {
  const missing: string[] = [];
  for (const table of RELEASE_TABLES) {
    const { rows } = await client.query('SELECT to_regclass($1) IS NOT NULL AS found', [`public.${table}`]);
    if (!rows[0].found) missing.push(`public.${table} does not exist`);
  }
  const { rows } = await client.query('SELECT to_regprocedure($1) IS NOT NULL AS found', [PRUNE_FUNCTION]);
  if (!rows[0].found) missing.push(`${PRUNE_FUNCTION} does not exist`);
  return missing;
}

/**
 * The conditions a role must meet before it is granted anything. A membership of any role fails, whether it inherits or only
 * allows SET ROLE, because the privilege checks count only what is inherited.
 */
async function roleViolations(client: PoolClient, role: string): Promise<string[]> {
  const { rows } = await client.query(
    `SELECT r.rolcanlogin, r.rolsuper, r.rolcreaterole, r.rolcreatedb, r.rolreplication, r.rolbypassrls,
            ARRAY(SELECT DISTINCT g.rolname::text FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid WHERE m.member = r.oid ORDER BY 1) AS member_of,
            ARRAY(SELECT 'database ' || datname FROM pg_database WHERE datdba = r.oid
                  UNION ALL SELECT 'schema ' || nspname FROM pg_namespace WHERE nspowner = r.oid
                  UNION ALL SELECT 'relation ' || c.oid::regclass::text FROM pg_class c WHERE c.relowner = r.oid) AS owns
       FROM pg_roles r WHERE r.rolname = $1`,
    [role]
  );
  const found = rows[0];
  if (!found) return [`role ${role} does not exist`];

  const violations: string[] = [];
  if (!found.rolcanlogin) violations.push(`role ${role} cannot log in`);
  if (found.rolsuper) violations.push(`role ${role} is a superuser`);
  for (const [column, attribute] of [
    ['rolcreaterole', 'CREATEROLE'],
    ['rolcreatedb', 'CREATEDB'],
    ['rolreplication', 'REPLICATION'],
    ['rolbypassrls', 'BYPASSRLS'],
  ]) {
    if (found[column]) violations.push(`role ${role} has the ${attribute} attribute`);
  }
  for (const group of found.member_of as string[]) violations.push(`role ${role} is a member of ${group}`);
  for (const object of found.owns as string[]) violations.push(`role ${role} owns ${object}`);
  return violations;
}

/** A default privilege of the connected role would hand a table created later to a restricted role or to PUBLIC. */
async function defaultPrivilegeViolations(client: PoolClient, roles: string[]): Promise<string[]> {
  const { rows } = await client.query(
    `SELECT coalesce('schema ' || n.nspname, 'any schema') AS place, a.privilege_type AS privilege, coalesce(g.rolname, 'PUBLIC') AS grantee
       FROM pg_default_acl d
       LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace
      CROSS JOIN LATERAL aclexplode(d.defaclacl) a
       LEFT JOIN pg_roles g ON g.oid = a.grantee
      WHERE d.defaclobjtype = 'r'
        AND d.defaclrole = (SELECT oid FROM pg_roles WHERE rolname = current_user)
        AND (a.grantee = 0 OR g.rolname = ANY($1))`,
    [roles]
  );
  return rows.map((row) => `the connected role has a default privilege that grants ${row.privilege} on new tables in ${row.place} to ${row.grantee}`);
}

/** Log each privilege the reset is about to remove that the grant list does not give: one added by hand. */
async function reportRemovals(client: PoolClient, profiles: Profile[], logger: RoleLogger): Promise<void> {
  const tables = RELEASE_TABLES.map((table) => `public.${table}`);
  const roles = profiles.map((profile) => profile.role);
  const { rows } = await client.query(
    `SELECT acl.table_name, acl.column_name, coalesce(g.rolname, 'PUBLIC') AS grantee, acl.privilege
       FROM (SELECT c.relname::text AS table_name, NULL::text AS column_name, a.grantee, a.privilege_type AS privilege
               FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
              WHERE c.oid = ANY($1::regclass[])
             UNION ALL
             SELECT c.relname::text, att.attname::text, a.grantee, a.privilege_type
               FROM pg_attribute att JOIN pg_class c ON c.oid = att.attrelid CROSS JOIN LATERAL aclexplode(att.attacl) a
              WHERE att.attrelid = ANY($1::regclass[])) acl
       LEFT JOIN pg_roles g ON g.oid = acl.grantee
      WHERE acl.grantee = 0 OR g.rolname = ANY($2)`,
    [tables, roles]
  );
  for (const row of rows) {
    const expected = profiles.some(
      (profile) =>
        profile.role === row.grantee &&
        profile.grants.some((grant) => grant.table === row.table_name && grant.privilege === row.privilege && (grant.column ?? null) === row.column_name)
    );
    if (!expected) {
      const object = `public.${row.table_name}${row.column_name ? ` (${row.column_name})` : ''}`;
      logger.warn('Removing a privilege that the audit database roles do not have', { role: row.grantee, object, privilege: row.privilege });
    }
  }
  const direct = await client.query(
    `SELECT g.rolname AS grantee FROM pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a JOIN pg_roles g ON g.oid = a.grantee
      WHERE p.oid = to_regprocedure($1) AND g.rolname = ANY($2)`,
    [PRUNE_FUNCTION, profiles.filter((profile) => !profile.prune).map((profile) => profile.role)]
  );
  for (const row of direct.rows) {
    logger.warn('Removing a privilege that the audit database roles do not have', { role: row.grantee, object: PRUNE_FUNCTION, privilege: 'EXECUTE' });
  }
}

async function grant(client: PoolClient, profiles: Profile[]): Promise<void> {
  const database = (await client.query('SELECT current_database() AS name')).rows[0].name as string;
  const restricted = profiles.map((profile) => escapeIdentifier(profile.role)).join(', ');
  const tables = RELEASE_TABLES.map((table) => `public.${table}`).join(', ');

  await client.query(`GRANT CONNECT ON DATABASE ${escapeIdentifier(database)} TO ${restricted}`);
  await client.query(`GRANT USAGE ON SCHEMA public TO ${restricted}`);
  await client.query(`REVOKE ALL ON TABLE ${tables} FROM PUBLIC, ${restricted}`);
  await client.query(`REVOKE ALL ON FUNCTION ${PRUNE_FUNCTION} FROM ${restricted}`);
  for (const profile of profiles) {
    const role = escapeIdentifier(profile.role);
    for (const { table, privilege, column } of profile.grants) {
      await client.query(`GRANT ${privilegeText(privilege, column)} ON TABLE public.${table} TO ${role}`);
    }
    if (profile.prune) await client.query(`GRANT EXECUTE ON FUNCTION ${PRUNE_FUNCTION} TO ${role}`);
  }
}

/** What `profile`'s role can do on each of `tables` now, counting PUBLIC: `INSERT`, or `SELECT (created_at)` for a column only. */
async function heldPrivileges(client: PoolClient, role: string, tables: string[]): Promise<Map<string, Set<string>>> {
  const { rows } = await client.query(
    `SELECT t.name AS table_name, p.name AS privilege, NULL::text AS column_name
       FROM unnest($2::text[]) t(name) CROSS JOIN unnest($3::text[]) p(name)
      WHERE has_table_privilege($1, t.name, p.name)
     UNION ALL
     SELECT t.name, p.name, a.attname::text
       FROM unnest($2::text[]) t(name)
       JOIN pg_attribute a ON a.attrelid = t.name::regclass AND a.attnum > 0 AND NOT a.attisdropped
      CROSS JOIN unnest($4::text[]) p(name)
      WHERE NOT has_table_privilege($1, t.name, p.name) AND has_column_privilege($1, t.name, a.attnum, p.name)`,
    [role, tables, TABLE_PRIVILEGES, COLUMN_PRIVILEGES]
  );
  const held = new Map<string, Set<string>>(tables.map((table) => [table, new Set<string>()]));
  for (const row of rows) held.get(row.table_name as string)?.add(privilegeText(row.privilege, row.column_name));
  return held;
}

/** The privileges now in force, per role: exactly what it is granted on this release's tables, nothing on an owner-only one. */
async function privilegeViolations(client: PoolClient, profile: Profile, ownerOnlyTables: readonly string[]): Promise<string[]> {
  const { role } = profile;
  const violations: string[] = [];
  const names = [...RELEASE_TABLES, ...ownerOnlyTables];
  const held = await heldPrivileges(client, role, names.map((table) => `public.${table}`));
  for (const name of names) {
    const table = `public.${name}`;
    const expected = new Set(profile.grants.filter((grant) => grant.table === name).map((grant) => privilegeText(grant.privilege, grant.column)));
    for (const privilege of expected) {
      if (!held.get(table)?.has(privilege)) violations.push(`role ${role} does not hold ${privilege} on ${table}`);
    }
    for (const privilege of held.get(table) ?? []) {
      if (!expected.has(privilege)) violations.push(`role ${role} holds ${privilege} on ${table}`);
    }
  }

  const { rows } = await client.query(
    `SELECT has_database_privilege($1, current_database(), 'CONNECT') AS connect,
            has_schema_privilege($1, 'public', 'USAGE') AS usage,
            has_function_privilege($1, $2, 'EXECUTE') AS execute`,
    [role, PRUNE_FUNCTION]
  );
  if (!rows[0].connect) violations.push(`role ${role} cannot CONNECT to the database (the connected role must own it, or grant CONNECT by hand)`);
  if (!rows[0].usage) violations.push(`role ${role} does not hold USAGE on schema public`);
  if (rows[0].execute !== profile.prune) violations.push(`role ${role} ${profile.prune ? 'cannot' : 'can'} EXECUTE ${PRUNE_FUNCTION}`);
  return violations;
}

/** The pruning function runs with the owner's rights, so how it is declared is part of the check. */
async function functionViolations(client: PoolClient): Promise<string[]> {
  const { rows } = await client.query(
    `SELECT p.prosecdef, p.proowner = (SELECT oid FROM pg_roles WHERE rolname = current_user) AS owned, coalesce(p.proconfig, '{}') AS config,
            EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                     WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS public_execute
       FROM pg_proc p WHERE p.oid = to_regprocedure($1)`,
    [PRUNE_FUNCTION]
  );
  const found = rows[0];
  const violations: string[] = [];
  if (!found.prosecdef) violations.push(`${PRUNE_FUNCTION} is not SECURITY DEFINER`);
  if (!found.owned) violations.push(`${PRUNE_FUNCTION} is not owned by the connected role`);
  if (!(found.config as string[]).includes(PRUNE_SEARCH_PATH)) violations.push(`${PRUNE_FUNCTION} does not fix ${PRUNE_SEARCH_PATH}`);
  if (found.public_execute) violations.push(`PUBLIC can EXECUTE ${PRUNE_FUNCTION}`);
  return violations;
}

export interface ReconcileOptions {
  roles: AuditRoleNames;
  logger: RoleLogger;
  /** Default OWNER_ONLY_TABLES. */
  ownerOnlyTables?: readonly string[];
}

/**
 * Grant the roles their privileges and check them, in one transaction that commits only when every check passed, so a role that
 * fails a check receives no right from the run that found it. A failed run leaves what an earlier run committed. Throws an
 * AuditRolesCheckError that names every violated condition.
 */
export async function reconcileAuditRoles(pool: Pool, options: ReconcileOptions): Promise<void> {
  const { roles, logger, ownerOnlyTables = OWNER_ONLY_TABLES } = options;
  const profiles = profilesOf(roles);
  const names = profiles.map((profile) => profile.role);
  const client = await pool.connect();
  const fail = (violations: string[]): void => {
    if (violations.length > 0) throw new AuditRolesCheckError(violations);
  };
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [LOCK_KEY]);

    fail(await missingObjects(client));
    const preViolations: string[] = [];
    for (const role of names) preViolations.push(...(await roleViolations(client, role)));
    preViolations.push(...(await defaultPrivilegeViolations(client, names)));
    fail(preViolations);

    await reportRemovals(client, profiles, logger);
    await grant(client, profiles);

    const postViolations = await functionViolations(client);
    for (const profile of profiles) postViolations.push(...(await privilegeViolations(client, profile, ownerOnlyTables)));
    fail(postViolations);

    await client.query('COMMIT');
    logger.info('Audit database roles granted and checked', { server: roles.server, retention: roles.retention });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
