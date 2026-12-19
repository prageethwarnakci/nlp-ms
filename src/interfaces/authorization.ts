/**
 * Who may do what in per-caller mode (OpenSpec change add-per-caller-authentication, design D5).
 *
 * One table for every REST route and every MCP tool and operation. What it does not list is refused, so a new route or tool
 * needs an entry here (tests/unit/interfaces/per-caller-server.test.ts fails until it has one). Single-token mode does not
 * read this table.
 */

import type { Role } from './callers';
import type { UserIdentity } from './request-context';

/** `public`: served with no identity. `any`: any authenticated caller. A role: only a caller who holds it. */
export type Access = 'public' | 'any' | Role;

/** By the router's route key, `<method>:<path>`. OPTIONS and /healthz are answered before the router is reached. */
export const REST_ROUTE_ACCESS: Record<string, Access> = {
  'GET:/api/v1/openapi': 'public',
  'GET:/api/v1/tools': 'any',
  'GET:/api/v1/version': 'any',
  'POST:/api/v1/nlp/resolutions': 'any',
  'POST:/api/v1/nlp/queries': 'any',
  'POST:/api/v1/nlp/dispatches': 'any',
  'GET:/api/v1/nlp/audit/resolutions': 'any',
  'GET:/api/v1/nlp/audit/resolutions/:requestId': 'any',
  'GET:/api/v1/nlp/audit/dispatches': 'any',
  'POST:/api/v1/knowledge': 'knowledge-writer',
  'PUT:/api/v1/knowledge': 'knowledge-writer',
  'GET:/api/v1/knowledge': 'any',
  'DELETE:/api/v1/knowledge': 'knowledge-writer',
  'DELETE:/api/v1/knowledge/source/:sourceIdentifier': 'knowledge-writer',
  'GET:/api/v1/knowledge/documents': 'any',
  'GET:/api/v1/knowledge/versions': 'any',
  'POST:/api/v1/knowledge/rollback': 'knowledge-writer',
  'POST:/api/v1/knowledge/source/:sourceIdentifier/reingest': 'knowledge-writer',
  'GET:/intentManagement/v5/intent/:id': 'any',
  'PUT:/intentManagement/v5/intent/:id': 'proxy-writer',
  'POST:/intentManagement/v5/intent/:id': 'proxy-writer',
  'DELETE:/intentManagement/v5/intent/:id': 'proxy-writer',
  'POST:/intentManagement/v5/intentSpecification': 'proxy-writer',
  'GET:/intentManagement/v5/intentSpecification/draft/:id': 'any',
  'PUT:/intentManagement/v5/intentSpecification/draft/:id': 'proxy-writer',
  'POST:/intentManagement/v5/intentSpecification/draft/:id': 'proxy-writer',
  'DELETE:/intentManagement/v5/intentSpecification/draft/:id': 'proxy-writer',
  'GET:/intentManagement/v5/intentSpecification/:id': 'any',
  'DELETE:/intentManagement/v5/intentSpecification/:id': 'proxy-writer',
};

/** A tool with an `operation` argument has one entry per operation. */
export const MCP_TOOL_ACCESS: { [tool: string]: Access | { [operation: string]: Access }; manageKnowledge: { [operation: string]: Access } } = {
  version: 'any',
  resolveIntent: 'any',
  askQueries: 'any',
  dispatchIntent: 'any',
  manageKnowledge: {
    ingest: 'knowledge-writer',
    search: 'any',
    deleteByUri: 'knowledge-writer',
    deleteAll: 'knowledge-writer',
    listVersions: 'any',
    rollback: 'knowledge-writer',
  },
};

export interface Refusal {
  /** The role that would be needed; absent when nothing would do (no entry, no identity). */
  role?: Role;
  message: string;
}

/** The entry under `key`, never a property the table inherits (`toString`, `__proto__`). */
function entryOf<T>(table: Record<string, T>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
}

function decide(access: Access | undefined, identity: UserIdentity | undefined): Refusal | undefined {
  if (access === 'public') return undefined;
  if (access === undefined) return { message: 'This request is not permitted: the authorisation table has no entry for it.' };
  if (!identity) return { message: 'This request is not permitted: it has no caller identity.' };
  if (access === 'any' || identity.roles?.includes(access)) return undefined;
  return { role: access, message: `This request needs the role ${access}, which the caller does not have.` };
}

/**
 * Why a request for this route is refused, or undefined when it may go on. `upstreamMethod` is the method a proxy route sends
 * to IC-MS or ID-MS: anything but GET is a write, so a read route asked to send another method needs `proxy-writer` (#405).
 */
export function refuseRoute(routeKey: string, identity: UserIdentity | undefined, upstreamMethod?: string): Refusal | undefined {
  const access = entryOf(REST_ROUTE_ACCESS, routeKey);
  const writesUpstream = upstreamMethod !== undefined && upstreamMethod !== 'GET';
  return decide(writesUpstream && access === 'any' ? 'proxy-writer' : access, identity);
}

/**
 * Why the sender of `override: true` is refused for its role, or undefined when the role does not stand in the way (#405). It
 * depends on the body, so dispatchIntent asks, not the table. Only a per-caller identity has roles: in single-token mode and
 * with authentication switched off no role is asked for, and in per-caller mode the route or tool check has already refused a
 * request with no identity.
 */
export function refuseOverride(identity: UserIdentity | undefined): Refusal | undefined {
  return identity?.roles === undefined ? undefined : decide('override-approver', identity);
}

/** Why a call of this MCP tool is refused, or undefined when it may go on. */
export function refuseTool(tool: string, args: unknown, identity: UserIdentity | undefined): Refusal | undefined {
  const entry = entryOf<Access | { [operation: string]: Access }>(MCP_TOOL_ACCESS, tool);
  if (typeof entry !== 'object') return decide(entry, identity);
  const operation = (args as { operation?: unknown } | undefined)?.operation;
  return decide(typeof operation === 'string' ? entryOf(entry, operation) : undefined, identity);
}
