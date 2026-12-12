/**
 * Environment Variable Parse Helpers
 *
 * One implementation of the env-var vocabulary shared by every consumer that
 * reads operator-supplied configuration (the REST router's knowledge-content
 * and deduplication toggles, tracing configuration, …). Kept in `core/` rather
 * than beside any one consumer so a second caller reuses these instead of
 * growing a private copy that drifts — a boolean toggle that means one thing
 * to tracing and another to the REST router is exactly the class of bug these
 * exist to prevent.
 *
 * Common contract: an unset, empty or unrecognized value keeps `defaultValue`
 * rather than guessing. A typo must never flip a setting to the opposite of
 * its documented default.
 */

/**
 * Parse a positive-integer env var (byte sizes, lengths, counts).
 *
 * Strict: a partial value like `10m` (a realistic mix-up with Helm's
 * proxy-body-size syntax) falls back rather than silently truncating to 10 the
 * way `parseInt` would.
 */
export function parsePositiveIntEnv(value: string | undefined, defaultValue: number): number {
  if (!value) return defaultValue;
  if (!/^\d+$/.test(value)) return defaultValue;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : defaultValue;
}

/**
 * Parse a float env var constrained to the inclusive [0, 1] interval
 * (probabilities, similarity thresholds).
 *
 * Strict: `abc` would yield `NaN` and `0,90` would yield `0` under bare
 * `parseFloat` — the first silently disables a threshold comparison, the
 * second makes it match everything. Both fall back instead.
 */
export function parseUnitIntervalEnv(value: string | undefined, defaultValue: number): number {
  if (!value) return defaultValue;
  if (!/^-?\d+(\.\d+)?$/.test(value)) return defaultValue;
  const parsed = parseFloat(value);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : defaultValue;
}

/**
 * Parse a boolean toggle env var, tolerating the spellings an operator
 * realistically types. A comparison against one exact literal (e.g. a bare
 * `!== 'false'`) silently ignores `FALSE`, `False` and `0`, leaving the toggle
 * at its default while the operator believes they changed it.
 *
 * Accepted vocabulary: true/1/yes and false/0/no, case- and
 * whitespace-insensitive.
 */
export function parseBooleanEnv(value: string | undefined, defaultValue: boolean): boolean {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return defaultValue;
  if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
  if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  return defaultValue;
}
