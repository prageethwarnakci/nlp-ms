/**
 * Named callers (OpenSpec change add-per-caller-authentication, design D11).
 *
 * NLP_MS_CALLERS_FILE switches per-caller mode on. The file holds, for each caller, the SHA-256 of its token or tokens and its
 * roles. The file and the shared token settings are read once, when the server is built: a broken rule stops the server, which
 * never falls back to single-token mode. A later change of the file is reported, never applied.
 *
 * No message here carries a hash, a token or any other value an operator typed, except a caller id that is well formed: a
 * token put in the wrong field would otherwise reach the log.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Logger } from '../core/error-handling';
import { ANONYMOUS_CALLER, type UserIdentity } from './request-context';

export const ROLES = ['override-approver', 'knowledge-writer', 'proxy-writer'] as const;
export type Role = (typeof ROLES)[number];

/** The caller the shared token NLP_MS_AUTH_TOKEN is in per-caller mode. */
export const SHARED_TOKEN_CALLER = 'shared-token';

/** How often the callers file is compared with what was loaded. The spec asks for at least once a minute. */
export const CALLERS_FILE_CHECK_INTERVAL_MS = 30_000;

const CALLER_ID = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const TOKEN_SHA256 = /^[0-9a-fA-F]{64}$/;
const SHARED_TOKEN_SETTINGS = ['NLP_MS_SHARED_TOKEN_ENABLED', 'NLP_MS_SHARED_TOKEN_ROLES'] as const;

/** A callers file or a shared token setting the server does not start with. */
export class CallerConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CallerConfigError';
  }
}

interface Caller {
  id: string;
  digests: Buffer[];
  roles: Role[];
}

export interface CallerAuthSummary {
  callers: number;
  /** The first 12 hex characters of the SHA-256 of the file, to compare pods. It reveals no token hash. */
  fileDigest: string;
  sharedTokenEnabled: boolean;
  sharedTokenRoles: Role[];
}

export type CallersFileState = { changed: false } | { changed: true; loadedDigest: string; invalid?: string };

export interface CallerAuth {
  /** The caller this token is, or undefined: no caller, and not the shared token while it is enabled. */
  identify(token: string): UserIdentity | undefined;
  summary(): CallerAuthSummary;
  /** Compare the file on disk with what was loaded. Changes nothing. */
  checkFile(): CallersFileState;
}

const sha256 = (value: string | Buffer): Buffer => createHash('sha256').update(value).digest();
const shortDigest = (content: Buffer): string => sha256(content).toString('hex').slice(0, 12);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isRole = (value: unknown): value is Role => (ROLES as readonly unknown[]).includes(value);

function readCallersFile(path: string): Buffer {
  try {
    return readFileSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unknown error';
    throw new CallerConfigError(`The callers file named by NLP_MS_CALLERS_FILE cannot be read (${code}).`);
  }
}

/** The JSON of the file. Node's parse error quotes the text around the fault, which here can be a hash, so it is dropped. */
function parseJson(content: Buffer): unknown {
  try {
    return JSON.parse(content.toString('utf8'));
  } catch {
    throw new CallerConfigError('The callers file is not valid JSON.');
  }
}

/** The entries of the "callers" list. */
function callerList(document: unknown): unknown[] {
  if (!isObject(document)) throw new CallerConfigError('The callers file must be a JSON object with the key "callers".');
  if (Object.keys(document).some((key) => key !== 'callers')) {
    throw new CallerConfigError('The callers file has an unknown key. The only top-level key is "callers".');
  }
  if (!Array.isArray(document.callers)) throw new CallerConfigError('In the callers file, "callers" must be a list.');
  if (document.callers.length === 0) throw new CallerConfigError('The callers file needs at least one caller.');
  return document.callers;
}

/** The digests of one entry. `taken` holds the digest of every earlier caller and grows by this caller's. */
function callerDigests(value: unknown, where: string, taken: Set<string>, sharedDigest: Buffer): Buffer[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new CallerConfigError(`${where}: "tokenSha256" must be a list of at least one SHA-256 hash.`);
  }
  const own = new Map<string, Buffer>();
  value.forEach((hash, index) => {
    const at = `${where}, tokenSha256[${index}]`;
    if (typeof hash !== 'string' || !TOKEN_SHA256.test(hash)) {
      throw new CallerConfigError(`${at}: must be the SHA-256 of a token, as 64 hexadecimal characters.`);
    }
    const digest = Buffer.from(hash, 'hex');
    const key = digest.toString('hex');
    if (digest.equals(sharedDigest)) throw new CallerConfigError(`${at}: is the hash of the shared token (NLP_MS_AUTH_TOKEN).`);
    if (digest.equals(sha256(''))) throw new CallerConfigError(`${at}: is the hash of the empty string.`);
    if (taken.has(key)) throw new CallerConfigError(`${at}: belongs to another caller too. A token is one caller's.`);
    own.set(key, digest);
  });
  for (const key of own.keys()) taken.add(key);
  return [...own.values()];
}

function callerRoles(value: unknown, where: string): Role[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(isRole)) {
    throw new CallerConfigError(`${where}: "roles" must be a list of the roles ${ROLES.join(', ')}.`);
  }
  return [...new Set(value)];
}

function callerId(value: unknown, index: number, ids: Set<string>): string {
  if (typeof value !== 'string' || !CALLER_ID.test(value)) {
    throw new CallerConfigError(`callers[${index}]: "id" must be a string that matches ${CALLER_ID.source}.`);
  }
  if (value === SHARED_TOKEN_CALLER || value === ANONYMOUS_CALLER) {
    throw new CallerConfigError(`callers[${index}] (id "${value}"): the id is reserved.`);
  }
  if (ids.has(value)) throw new CallerConfigError(`callers[${index}] (id "${value}"): the id is repeated.`);
  ids.add(value);
  return value;
}

function parseCallers(content: Buffer, sharedDigest: Buffer): Caller[] {
  const ids = new Set<string>();
  const taken = new Set<string>();
  return callerList(parseJson(content)).map((entry, index) => {
    if (!isObject(entry)) throw new CallerConfigError(`callers[${index}]: must be an object.`);
    if (Object.keys(entry).some((key) => key !== 'id' && key !== 'tokenSha256' && key !== 'roles')) {
      throw new CallerConfigError(`callers[${index}]: has an unknown key. The keys are "id", "tokenSha256" and "roles".`);
    }
    const id = callerId(entry.id, index, ids);
    const where = `callers[${index}] (id "${id}")`;
    return { id, digests: callerDigests(entry.tokenSha256, where, taken, sharedDigest), roles: callerRoles(entry.roles, where) };
  });
}

function sharedTokenEnabled(value: string | undefined): boolean {
  if (value === undefined || value === 'true') return true;
  if (value === 'false') return false;
  throw new CallerConfigError('NLP_MS_SHARED_TOKEN_ENABLED must be "true" or "false".');
}

function sharedTokenRoles(value: string | undefined): Role[] {
  const names = (value ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '');
  if (!names.every(isRole)) {
    throw new CallerConfigError(`NLP_MS_SHARED_TOKEN_ROLES names a role that does not exist. The roles are ${ROLES.join(', ')}.`);
  }
  return [...new Set(names)];
}

/**
 * The callers of this server, or undefined in single-token mode (no NLP_MS_CALLERS_FILE).
 *
 * @throws CallerConfigError for a file or a setting the server must not start with
 */
export function loadCallerAuth(env: NodeJS.ProcessEnv = process.env): CallerAuth | undefined {
  const path = env.NLP_MS_CALLERS_FILE;
  if (path === undefined) {
    const stray = SHARED_TOKEN_SETTINGS.find((name) => env[name] !== undefined);
    if (stray) {
      throw new CallerConfigError(`${stray} is set, but NLP_MS_CALLERS_FILE is not: the shared token settings apply only with a callers file.`);
    }
    return undefined;
  }
  if (path === '') {
    throw new CallerConfigError('NLP_MS_CALLERS_FILE is set but empty. Give the path of the callers file, or leave the variable unset.');
  }
  const sharedToken = env.NLP_MS_AUTH_TOKEN;
  if (!sharedToken) {
    throw new CallerConfigError(
      'NLP_MS_CALLERS_FILE is set, but NLP_MS_AUTH_TOKEN is unset or empty. A callers file needs the shared token, with NLP_MS_AUTH_DISABLED=true too; NLP_MS_SHARED_TOKEN_ENABLED=false switches its use off.'
    );
  }

  const enabled = sharedTokenEnabled(env.NLP_MS_SHARED_TOKEN_ENABLED);
  const roles = sharedTokenRoles(env.NLP_MS_SHARED_TOKEN_ROLES);
  const sharedDigest = sha256(sharedToken);
  const content = readCallersFile(path);
  const callers = parseCallers(content, sharedDigest);
  const loadedDigest = shortDigest(content);

  const identity = (userId: string, held: Role[]): UserIdentity => ({ userId, groups: [], source: 'token', roles: [...held] });

  return {
    identify(token) {
      const presented = sha256(token);
      // Every stored digest is compared, so the time taken does not say which one matched or how far the search got.
      let found: Caller | undefined;
      for (const caller of callers) {
        for (const digest of caller.digests) {
          if (timingSafeEqual(presented, digest)) found = caller;
        }
      }
      if (found) return identity(found.id, found.roles);
      return timingSafeEqual(presented, sharedDigest) && enabled ? identity(SHARED_TOKEN_CALLER, roles) : undefined;
    },

    summary: () => ({ callers: callers.length, fileDigest: loadedDigest, sharedTokenEnabled: enabled, sharedTokenRoles: [...roles] }),

    checkFile() {
      try {
        const current = readCallersFile(path);
        if (current.equals(content)) return { changed: false };
        parseCallers(current, sharedDigest);
        return { changed: true, loadedDigest };
      } catch (error) {
        return { changed: true, loadedDigest, invalid: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}

/**
 * Warn, at every check, while the callers file differs from the one loaded: an edited Secret reaches the mounted volume, so a
 * pod started later would hold other callers than this one. The caller of this function clears the timer.
 */
export function startCallersFileWatch(auth: CallerAuth, logger: Logger): ReturnType<typeof setInterval> {
  const timer = setInterval(() => {
    const state = auth.checkFile();
    if (!state.changed) return;
    logger.warn('The callers file differs from the one loaded at start. The loaded callers stay in force: restart the server to apply the file.', {
      loadedDigest: state.loadedDigest,
      ...(state.invalid !== undefined && { invalid: state.invalid }),
    });
  }, CALLERS_FILE_CHECK_INTERVAL_MS);
  timer.unref();
  return timer;
}
