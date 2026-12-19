/**
 * Confirmation Token Manager
 *
 * Signs and verifies HMAC tokens over dispatch bodies to ensure that the body
 * executed is the exact one shown to the caller for confirmation.
 * Caller (e.g., GUI) holds the token, passes it back with dispatch request.
 *
 * Since OpenSpec change sign-dispatch-verdict-and-single-use-tokens (issue #237 Phase 2, design D4 and D5) a token
 * expires and is used once:
 *   - format `v3.<issued-at ms>.<nonce>.<mac>`, where the MAC is HMAC-SHA256(secret) over a versioned text that carries
 *     the issue time, the nonce and the null-dropping JSON of the confirmation body. A token in the old bare-HMAC
 *     format (64 hex characters) does not verify, and neither does a `v2.` token: OpenSpec change
 *     share-dispatch-spent-nonce-store (GitHub issue #350, design D10) moved the version and the MAC domain on, because a
 *     version that kept spent nonces in process memory issued those, and their spends are lost with that memory;
 *   - it is valid for confirmationLifetimeMs() after its issue time (DISPATCH_TOKEN_TTL_SECONDS, default 900);
 *   - dispatchIntent spends its nonce before the request is sent, and a spent nonce is refused. A real write also spends
 *     the nonce of the dispatch verdict it was confirmed under (spendConfirmationAndVerdict), so one resolve result sends
 *     at most one write however many tokens are issued for it (cross-agent review CR-001).
 *
 * Where the spent nonces live (share-dispatch-spent-nonce-store, design D3; make-spent-nonce-store-mode-explicit, issue #421): a
 * SpentNonceStore chosen on first use and kept for the life of the process, by SPENT_NONCE_STORE (`postgres` or `memory`, the
 * chart sets it) or, when that is unset or empty, by the POSTGRES_* variables (resolveSpentNonceStoreChoice).
 *   - `postgres`, or any POSTGRES_* variable set (not empty, not whitespace-only): the audit Postgres (src/db/spent-nonce-store.ts), shared by
 *     every server process and kept across restarts. Its spend is one transaction, atomic across processes. Any store error
 *     rejects, and dispatchIntent fails closed on it (design D5). An incomplete POSTGRES_* configuration, and a value of
 *     SPENT_NONCE_STORE that is neither `postgres` nor `memory`, are store errors too: they never fall back to memory.
 *   - `memory`, or no POSTGRES_* variable at all: this process's memory, with one warning that single use then holds per
 *     process only. Each replica has its own set and a restart empties it, so the chart refuses more than one replica.
 * Either store keeps a spent nonce until its expiry plus SPENT_NONCE_RETENTION_MS (design D4), so raising the lifetime or a
 * replica's clock running ahead cannot make it spendable again.
 */

import { createHmac, randomBytes } from 'crypto';
import { ConsoleLogger } from '../core/error-handling';
import { getPostgresConfigFromEnv, isPostgresEnvValueSet, POSTGRES_ENV_KEYS, PostgresConfigError } from '../db/client';
import { createPostgresSpentNonceStore, createSpentNoncePool } from '../db/spent-nonce-store';

/** The lifetime of a token (and of a dispatch verdict) when DISPATCH_TOKEN_TTL_SECONDS is unset or invalid: 15 minutes. */
export const DEFAULT_CONFIRMATION_TTL_SECONDS = 900;
/** The longest lifetime DISPATCH_TOKEN_TTL_SECONDS may set: one day. A larger value falls back to the default. */
const MAX_CONFIRMATION_TTL_SECONDS = 86_400;

/**
 * How long a confirmation token, and a dispatch verdict, stays valid after it is issued, in milliseconds.
 * DISPATCH_TOKEN_TTL_SECONDS must be a whole number of seconds from 1 to 86400, written with digits only; any other
 * value (unset, empty, zero, negative, fractional, with a unit or spaces, too large) gives the 15-minute default.
 * Read on every call, so a change of the variable needs no restart hook.
 */
export function confirmationLifetimeMs(): number {
  const raw = process.env.DISPATCH_TOKEN_TTL_SECONDS;
  const seconds = raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : NaN;
  const valid = Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= MAX_CONFIRMATION_TTL_SECONDS;
  return (valid ? seconds : DEFAULT_CONFIRMATION_TTL_SECONDS) * 1000;
}

/**
 * How far ahead of `now` an issue time may be, for another replica whose clock runs ahead: one minute. A token or verdict
 * issued further ahead reads as expired, so a clock stepped back lengthens a lifetime by one minute at most (cross-agent
 * review CR-002; it used to allow a whole lifetime, doubling it).
 */
export const MAX_CLOCK_SKEW_MS = 60_000;

/** The version a token's first part names, and the prefix of the text its MAC covers. */
const TOKEN_VERSION = 'v3';
const TOKEN_MAC_DOMAIN = 'nlp-ms.confirmation-token.v3';
const TOKEN_SHAPE = /^v3\.(\d{1,16})\.([0-9a-f]{32})\.([0-9a-f]{64})$/;

/**
 * The JSON text of a body as the signature covers it. Uses the same null-stripping replacer as wrapMcpResponse so
 * that the signed body is always consistent with what's transmitted to the caller. Without this, null values in the
 * body would be signed as "null" but transmitted as missing keys, causing verification to fail.
 */
function signedBodyText(body: unknown): string {
  const replacer = (_key: string, value: unknown) => value === null ? undefined : value;
  return String(JSON.stringify(body, replacer));
}

function tokenMac(body: unknown, issuedAt: string, nonce: string, secret: string): string {
  return createHmac('sha256', secret)
    .update(`${TOKEN_MAC_DOMAIN}\n${issuedAt}\n${nonce}\n${signedBodyText(body)}`)
    .digest('hex');
}

/**
 * Sign a dispatch body: a new token with its issue time (`now`, default the current time) and a fresh random nonce,
 * so the same body signed twice gives two different tokens.
 */
export function signConfirmation(body: unknown, secret: string, now: number = Date.now()): string {
  const issuedAt = String(Math.trunc(now));
  const nonce = randomBytes(16).toString('hex');
  return `${TOKEN_VERSION}.${issuedAt}.${nonce}.${tokenMac(body, issuedAt, nonce, secret)}`;
}

/** What checking a token says: valid (with what spending it needs), invalid (format or MAC), or expired. */
export type ConfirmationCheck =
  | { status: 'valid'; nonce: string; expiresAt: number }
  | { status: 'invalid' }
  | { status: 'expired' };

/**
 * Check a token against a body. `invalid` when it is not a v3 token (every token issued before design D10 of
 * share-dispatch-spent-nonce-store) or its MAC
 * does not match the body, the secret, its issue time and its nonce (compared in constant time); `expired` when it
 * verifies but `now` is at or past its issue time plus the lifetime, or its issue time is more than MAX_CLOCK_SKEW_MS
 * after `now`; `valid` otherwise. Never throws for a token of any type.
 */
export function checkConfirmation(token: unknown, body: unknown, secret: string, now: number = Date.now()): ConfirmationCheck {
  const parts = typeof token === 'string' ? TOKEN_SHAPE.exec(token) : null;
  if (!parts) return { status: 'invalid' };
  const [, issuedAt, nonce, mac] = parts;
  if (!timingSafeEqual(mac, tokenMac(body, issuedAt, nonce, secret))) return { status: 'invalid' };
  const lifetime = confirmationLifetimeMs();
  const expiresAt = Number(issuedAt) + lifetime;
  if (now >= expiresAt || Number(issuedAt) > now + MAX_CLOCK_SKEW_MS) return { status: 'expired' };
  return { status: 'valid', nonce, expiresAt };
}

/**
 * Verify a token: true only if it matches the body and the secret and has not expired. Whether it was already spent
 * is not part of this answer (spendConfirmationAndVerdict decides that).
 */
export function verifyConfirmation(token: string, body: unknown, secret: string, now: number = Date.now()): boolean {
  return checkConfirmation(token, body, secret, now).status === 'valid';
}

// ── Single use (design D5 of #237; design D3 and D4 of share-dispatch-spent-nonce-store) ──────────────────────

/** A spendable nonce: a token's or a dispatch verdict's, with the time it expires. */
export interface Spendable {
  nonce: string;
  expiresAt: number;
}

/**
 * What a spend answers: `spent` when neither the token nor the verdict was spent (both are now), `token-used` when the token
 * was (named first when both were), `verdict-used` when only the verdict was.
 */
export type SpendOutcome = 'spent' | 'token-used' | 'verdict-used';

/**
 * Where spent nonces are recorded. `spend` is atomic: of any number of concurrent spends of one nonce exactly one is
 * `spent`, and a refusal marks nothing. Either method rejects when the store cannot answer, and the caller then fails closed.
 */
export interface SpentNonceStore {
  readonly kind: 'memory' | 'postgres';
  spend(token: Spendable, verdict?: Spendable): Promise<SpendOutcome>;
  isVerdictSpent(verdict: Pick<Spendable, 'nonce'>): Promise<boolean>;
  /** Release what the store holds (a timer, a pool). Optional. */
  close?(): Promise<void>;
}

/** The in-memory store, with the number of spent nonces it holds. */
export interface InMemorySpentNonceStore extends SpentNonceStore {
  readonly kind: 'memory';
  size(): number;
}

/**
 * How long after its token's or verdict's expiry a spent nonce is kept (design D4): the longest configurable lifetime plus
 * the clock skew allowance. A nonce spent under a 900 s lifetime therefore stays spent when the lifetime is later raised to
 * 86400 s, and a replica whose clock runs ahead cannot prune what another still needs.
 */
export const SPENT_NONCE_RETENTION_MS = MAX_CONFIRMATION_TTL_SECONDS * 1000 + MAX_CLOCK_SKEW_MS;

/**
 * A fresh in-memory store: the spent nonces of this process only, keyed `token:<nonce>` or `verdict:<nonce>`, each with the
 * time its token or verdict expires. A key is pruned once that expiry plus SPENT_NONCE_RETENTION_MS is past, on `now`.
 * The check and the set have no `await` between them, so a spend stays atomic within the process.
 */
export function createInMemorySpentNonceStore(now: () => number = Date.now): InMemorySpentNonceStore {
  const spent = new Map<string, number>();
  const prune = (): void => {
    const at = now();
    for (const [key, expiresAt] of spent) {
      if (expiresAt + SPENT_NONCE_RETENTION_MS < at) spent.delete(key);
    }
  };
  return {
    kind: 'memory',
    async spend(token, verdict) {
      prune();
      if (spent.has(`token:${token.nonce}`)) return 'token-used';
      if (verdict && spent.has(`verdict:${verdict.nonce}`)) return 'verdict-used';
      spent.set(`token:${token.nonce}`, token.expiresAt);
      if (verdict) spent.set(`verdict:${verdict.nonce}`, verdict.expiresAt);
      return 'spent';
    },
    async isVerdictSpent(verdict) {
      prune();
      return spent.has(`verdict:${verdict.nonce}`);
    },
    size: () => spent.size,
  };
}

const storeLogger = new ConsoleLogger('spent-nonce-store');

/** The store a test installed (setSpentNonceStoreForTests), which wins over the selection. */
let installedStore: SpentNonceStore | undefined;
/** The store selected on first use, kept for the life of the process. */
let selectedStore: SpentNonceStore | undefined;

/** Which store the environment asks for, and how it said so (OpenSpec change make-spent-nonce-store-mode-explicit, issue #421). */
export type SpentNonceStoreChoice =
  | { mode: 'postgres' | 'memory'; source: 'SPENT_NONCE_STORE' | 'derived' }
  | { mode: 'invalid'; source: 'SPENT_NONCE_STORE' };

/**
 * The store mode (issue #421). SPENT_NONCE_STORE, trimmed, names it: exactly `postgres` or `memory`, and anything else is
 * `invalid`, which fails closed and never guesses. Unset, empty or blank, the mode is derived: `postgres` when any POSTGRES_*
 * variable is set and not empty or whitespace-only (a partial configuration is then an error to fail closed on, not a reason to fall back to
 * memory), `memory` when none is. The chart sets the variable, so a deployment that lost POSTGRES_HOST still says `postgres`.
 */
export function resolveSpentNonceStoreChoice(env: NodeJS.ProcessEnv = process.env): SpentNonceStoreChoice {
  const named = env.SPENT_NONCE_STORE?.trim();
  if (named) {
    return named === 'postgres' || named === 'memory'
      ? { mode: named, source: 'SPENT_NONCE_STORE' }
      : { mode: 'invalid', source: 'SPENT_NONCE_STORE' };
  }
  return { mode: POSTGRES_ENV_KEYS.some((key) => isPostgresEnvValueSet(env[key])) ? 'postgres' : 'memory', source: 'derived' };
}

/** Choose the store (design D3, issue #421). Connects to nothing: the Postgres pool is built on the first operation. */
function selectSpentNonceStore(): SpentNonceStore {
  const choice = resolveSpentNonceStoreChoice();
  if (choice.mode === 'invalid') {
    // Fail closed: a store whose every operation rejects with a config error. Never memory, and the value is not logged.
    storeLogger.error(
      'SPENT_NONCE_STORE has a value the server does not know (it must be "postgres" or "memory"): every dispatch write is ' +
        'refused with SPENT_NONCE_STORE_UNAVAILABLE until it is corrected.',
      undefined,
      { mode: 'invalid', source: choice.source }
    );
    return createPostgresSpentNonceStore({
      pool: () => {
        throw new PostgresConfigError('SPENT_NONCE_STORE must be "postgres" or "memory"');
      },
      retentionMs: SPENT_NONCE_RETENTION_MS,
    });
  }
  if (choice.mode === 'postgres') {
    const missing = POSTGRES_ENV_KEYS.filter((key) => !isPostgresEnvValueSet(process.env[key]));
    if (missing.length > 0) {
      // A partial configuration: the pool getter below throws a config error on every operation, so the store fails closed.
      storeLogger.error(
        'The Postgres spent-nonce store is selected but the POSTGRES_* settings are incomplete: every dispatch write is ' +
          'refused with SPENT_NONCE_STORE_UNAVAILABLE until they are complete, or SPENT_NONCE_STORE is set to "memory".',
        undefined,
        { store: 'postgres', source: choice.source, missing }
      );
    }
    return createPostgresSpentNonceStore({
      // A missing or invalid POSTGRES_* throws here, on every operation: the store fails closed, never falls back to memory.
      pool: () => createSpentNoncePool(getPostgresConfigFromEnv()),
      retentionMs: SPENT_NONCE_RETENTION_MS,
      pruneTimer: missing.length === 0,
      checkRolePrivileges: true,
    });
  }
  storeLogger.warn(
    choice.source === 'SPENT_NONCE_STORE'
      ? 'SPENT_NONCE_STORE is "memory": spent dispatch tokens and verdicts are kept in this process\'s memory, so single ' +
          'use holds per process only, and a restart forgets them. Run a single replica.'
      : 'No Postgres is configured (no POSTGRES_* variable is set): spent dispatch tokens and verdicts are kept in this ' +
          'process\'s memory, so single use holds per process only, and a restart forgets them. Run a single replica.',
    { store: 'memory', source: choice.source }
  );
  return createInMemorySpentNonceStore();
}

function activeStore(): SpentNonceStore {
  if (installedStore) return installedStore;
  selectedStore ??= selectSpentNonceStore();
  return selectedStore;
}

/**
 * Spend a valid token: true when its nonce had not been spent (it is now), false when it already was. Rejects when the store
 * cannot answer.
 */
export async function spendConfirmation(check: Spendable): Promise<boolean> {
  return (await spendConfirmationAndVerdict(check, undefined)) === 'spent';
}

/**
 * Spend a valid token together with the dispatch verdict it was confirmed under (cross-agent review CR-001), in the active
 * store: `spent` when neither was spent (both are now), `token-used` when the token was, `verdict-used` when only the
 * verdict was (another token for the same resolve result already sent its write). A refusal marks nothing. Without a
 * verdict only the token is spent. Atomic in the store: within the process for memory, across every process for Postgres
 * (one transaction). Rejects when the store cannot answer; the caller must then send nothing.
 */
export function spendConfirmationAndVerdict(token: Spendable, verdict: Spendable | undefined): Promise<SpendOutcome> {
  return activeStore().spend(token, verdict);
}

/**
 * Whether a real write was already sent under this dispatch verdict, in the active store (cross-agent review CR-001).
 * Rejects when the store cannot answer; the caller must then issue no token.
 */
export function isVerdictSpent(verdict: Pick<Spendable, 'nonce'>): Promise<boolean> {
  return activeStore().isVerdictSpent(verdict);
}

/**
 * Tests only (design D3, cross-agent review CR-003): install `store`, which every spend and check then uses whatever
 * SPENT_NONCE_STORE and POSTGRES_* say; or, with undefined, clear both the installed store and the cached selection (closing a selected
 * store), so the next use selects again.
 */
export function setSpentNonceStoreForTests(store: SpentNonceStore | undefined): void {
  installedStore = store;
  if (!store) {
    const selected = selectedStore;
    selectedStore = undefined;
    void selected?.close?.();
  }
}

/** Tests only: the store spends and checks go to now (the installed one, or the selection, made now if not yet). */
export function activeSpentNonceStoreForTests(): SpentNonceStore {
  return activeStore();
}

/**
 * Timing-safe string comparison (resist timing attacks on token verification).
 */
function timingSafeEqual(a: string, b: string): boolean {
  // Node.js crypto.timingSafeEqual expects Buffers; convert strings
  try {
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length) return false;
    return createHmac('sha256', 'dummy')
      .update(bufA)
      .digest()
      .equals(createHmac('sha256', 'dummy').update(bufB).digest());
  } catch {
    // Fallback: lengths must match AND simple comparison
    if (a.length !== b.length) return false;
    let match = true;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) match = false;
    }
    return match;
  }
}

/** The constant-time comparison above, for the dispatch verdict's MAC (src/tools/dispatch-verdict.ts). */
export function macEquals(a: string, b: string): boolean {
  return timingSafeEqual(a, b);
}

/**
 * Get the confirmation secret from environment or throw.
 */
export function getConfirmationSecret(): string {
  const secret = process.env.DISPATCH_TOKEN_SECRET;
  if (!secret) {
    throw new Error('DISPATCH_TOKEN_SECRET environment variable not set — required for confirmation tokens');
  }
  return secret;
}
