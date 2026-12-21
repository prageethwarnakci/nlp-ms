/**
 * Safe Log JSON
 *
 * The serializer of a ConsoleLogger line (GitHub issue #565). `JSON.stringify` throws on a cyclic value, on a BigInt, on
 * a `toJSON` or a getter that throws, and overflows the stack on a value nested a few thousand levels deep. The callers
 * at rest-api.ts follow `logger.error` with the HTTP answer, so a throw out of the log call skipped the answer.
 *
 * `safeLogJson` copies the value into plain data first, one pass, then lets `JSON.stringify` write that copy, which
 * cannot throw. A replacer cannot do this: `JSON.stringify` reads a getter and calls `toJSON` before it calls the
 * replacer, so a throw there never reaches it. The copy follows the rules of `JSON.stringify` (enumerable own string keys
 * in the same order, `toJSON(key)` before anything else, boxed primitives unwrapped, `undefined`, functions and symbols
 * left out of an object and `null` in an array), so ordinary data is written byte for byte as `JSON.stringify` writes it.
 * Two exotic values are the known exceptions: a function that has a `toJSON` is left out (`JSON.stringify` calls `toJSON` on any
 * object, a function included), and a `JSON.rawJSON(...)` value is written as an object with one key, not as its raw text. Nothing
 * in this repository creates either.
 *
 * What `JSON.stringify` would reject is replaced by a string, in place:
 * - `"[Circular]"`: an object that is already being written higher up. A reference that is merely shared is written twice
 *   as `JSON.stringify` writes it.
 * - `"10n"`: a BigInt, as its decimal text and an `n`. The suffix keeps `10n` apart from the string `"10"`.
 * - `"[unprintable]"`: a value that cannot be read (a `toJSON`, a getter or a proxy trap that throws, a revoked proxy).
 *   Its siblings are still written.
 * - `"[Max depth]"`: an object or array at depth MAX_LOG_DEPTH or more (the top-level value is depth 0), so at most
 *   MAX_LOG_DEPTH levels are written. No real log line is nested that deep, and the cap keeps the walk's own recursion
 *   far from the stack limit.
 * - `"[Truncated]"`: what is left of the value once the budget is spent (see below).
 * - `"[Too large]"`: the whole line, when the final `JSON.stringify` of the copy still throws (a backstop; the budget
 *   keeps the copy far below V8's maximum string length, so it is not expected to be reached).
 *
 * Budget. The copy is a tree, so a value that shares one object many times over (a diamond chain, or one object
 * repeated a million times in an array) costs memory per visit, several times its output, and `JSON.stringify` alone can
 * make a 352 MB line of it. The walk therefore counts every value it visits (MAX_LOG_NODES) and every character of the
 * strings and keys it writes (MAX_LOG_CHARS). Once either is spent, the value being visited and everything after it in
 * the walk become the string `"[Truncated]"` (a list or an object stops there, and one `"[Truncated]"` stands for its
 * remaining elements or keys), so the line is still valid JSON and the walk, the copy and the line are bounded whatever
 * the value shares. A string that does not fit is not written, and neither is a key: an object that is cut at a key (one
 * that does not fit, or the one after a value that was cut further down) ends with `"[Truncated]"` under that key when it
 * is at most MAX_LOG_MARKER_KEY characters long, so the line says where, and under the key `"[Truncated]"` otherwise. So
 * no key is written that the budget did not count, apart from these markers, one for each level of depth. Ordinary data
 * never reaches the budget: a log line of one million values or 64 MB of text is not a log line, and a value inside the
 * budget is written byte for byte as before.
 *
 * Known limits: the budget is a bound on work and size, not a promise that a line is short: up to MAX_LOG_CHARS
 * characters of text (and up to six times that when the text is all control characters, which JSON writes as `\u00XX`)
 * can be written in one line, and up to MAX_LOG_MARKER_KEY more for each level of depth. `context.input` and
 * `context.parameters` of an `AppError` are not bounded below it.
 */

import { types } from 'node:util';

/**
 * An object or array at this depth or deeper is written as "[Max depth]"; the top-level value is depth 0. So 64 levels
 * are written (depths 0 to 63) and the 65th becomes "[Max depth]".
 */
export const MAX_LOG_DEPTH = 64;

/** Values visited in one serialization (the top-level value, every property and every element); after that, "[Truncated]". */
export const MAX_LOG_NODES = 1_000_000;

/** Characters of strings and keys in one serialization (2^26); after that, "[Truncated]". Control characters grow six-fold in JSON. */
export const MAX_LOG_CHARS = 64 * 1024 * 1024;

/**
 * The longest key an object cut by the budget may end with, as the key of its "[Truncated]" marker; a longer one is
 * replaced by the key "[Truncated]". The budget does not count a marker key, so this bounds what the markers add to a
 * line: at most MAX_LOG_MARKER_KEY characters for each level of depth.
 */
export const MAX_LOG_MARKER_KEY = 256;

const CIRCULAR = '[Circular]';
const UNPRINTABLE = '[unprintable]';
const MAX_DEPTH_TEXT = '[Max depth]';
const TRUNCATED = '[Truncated]';
const TOO_LARGE = '[Too large]';

/** `undefined` stands for "leave out" (an object) or "null" (an array), as in `JSON.stringify`. */
type Plain = unknown;

/**
 * The primitive inside a Number, String, Boolean or BigInt object, the way `JSON.stringify` unwraps it; `NOT_BOXED` for
 * anything else. `util.types` decides, by the internal slot, as `JSON.stringify` does. It reads no property of the value,
 * so a `Symbol.toStringTag` (own or inherited, a getter that throws included) cannot change the answer, and it throws
 * nothing, so an object that is not boxed (a Map, a typed array, any plain object) costs one native call. (A brand check
 * by `valueOf` is a thrown TypeError for every object that is not boxed: about 4 microseconds for a Map.) The conversion
 * itself (`Number(value)` honours an overridden `valueOf`) can throw, and `plain` then writes "[unprintable]", where
 * `JSON.stringify` throws.
 */
const NOT_BOXED = Symbol('not boxed');

function unbox(value: object): unknown {
  if (!types.isBoxedPrimitive(value)) return NOT_BOXED;
  if (types.isNumberObject(value)) return Number(value);
  if (types.isStringObject(value)) return String(value);
  if (types.isBooleanObject(value)) return Boolean.prototype.valueOf.call(value);
  if (types.isBigIntObject(value)) return BigInt.prototype.valueOf.call(value);
  return NOT_BOXED; // a Symbol object, which JSON.stringify writes as an object with no keys
}

/** What one serialization has spent of its budget; once `spent`, every value left is "[Truncated]". */
interface Budget {
  nodes: number;
  chars: number;
  spent: boolean;
}

function spend(budget: Budget, chars: number): boolean {
  budget.chars += chars;
  if (budget.chars > MAX_LOG_CHARS) budget.spent = true;
  return budget.spent;
}

function plain(key: string | number, value: unknown, depth: number, ancestors: Set<object>, budget: Budget): Plain {
  if (budget.spent || ++budget.nodes > MAX_LOG_NODES) {
    budget.spent = true;
    return TRUNCATED;
  }
  try {
    if ((typeof value === 'object' && value !== null) || typeof value === 'bigint') {
      const toJSON = (value as { toJSON?: unknown }).toJSON;
      if (typeof toJSON === 'function') value = toJSON.call(value, String(key));
    }
    if (typeof value === 'string') return spend(budget, value.length) ? TRUNCATED : value;
    if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
    if (typeof value === 'bigint') return textOf(`${value}n`, budget);
    if (typeof value !== 'object') return undefined; // undefined, function, symbol

    const unboxed = unbox(value);
    if (unboxed !== NOT_BOXED) {
      if (typeof unboxed === 'bigint') return textOf(`${unboxed}n`, budget);
      return typeof unboxed === 'string' ? textOf(unboxed, budget) : unboxed;
    }

    if (ancestors.has(value)) return CIRCULAR;
    if (depth >= MAX_LOG_DEPTH) return MAX_DEPTH_TEXT;

    ancestors.add(value);
    try {
      return Array.isArray(value) ? plainArray(value, depth, ancestors, budget) : plainObject(value, depth, ancestors, budget);
    } finally {
      ancestors.delete(value);
    }
  } catch {
    return UNPRINTABLE;
  }
}

function textOf(text: string, budget: Budget): string {
  return spend(budget, text.length) ? TRUNCATED : text;
}

function plainArray(array: unknown[], depth: number, ancestors: Set<object>, budget: Budget): unknown[] {
  const copy: unknown[] = [];
  const length = array.length;
  for (let index = 0; index < length; index++) {
    const element = plain(index, readOrUnprintable(array, index), depth + 1, ancestors, budget) ?? null;
    copy.push(element);
    if (budget.spent) {
      // The rest of the list is not visited: one "[Truncated]" stands for it, unless the element just written already is it.
      if (element !== TRUNCATED && index + 1 < length) copy.push(TRUNCATED);
      break;
    }
  }
  return copy;
}

/**
 * The key an object that the budget cut ends with, under which "[Truncated]" stands for the keys that were not visited:
 * the key the cut was at, so the line says where, unless it is longer than MAX_LOG_MARKER_KEY. Then it is "[Truncated]"
 * itself, because a marker is not counted by the budget and a key is as long as its owner made it. (A real key of that
 * name that was written before is replaced: the object is cut anyway.)
 */
function markerKey(key: string): string {
  return key.length > MAX_LOG_MARKER_KEY ? TRUNCATED : key;
}

function plainObject(object: object, depth: number, ancestors: Set<object>, budget: Budget): Record<string, unknown> {
  // No prototype: a key named `__proto__` is then an own property of the copy, as it is of the original.
  const copy: Record<string, unknown> = Object.create(null);
  const keys = Object.keys(object);
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index];
    if (spend(budget, key.length)) {
      // The key does not fit, so it is not written (as a string that does not fit is not): the marker stands for it and the keys after it.
      copy[markerKey(key)] = TRUNCATED;
      break;
    }
    const value = plain(key, readOrUnprintable(object, key), depth + 1, ancestors, budget);
    if (value !== undefined) copy[key] = value;
    if (budget.spent) {
      // The other keys are not visited: the next one stands for them, with "[Truncated]" as its value.
      if (value !== TRUNCATED && index + 1 < keys.length) copy[markerKey(keys[index + 1])] = TRUNCATED;
      break;
    }
  }
  return copy;
}

/** A property that cannot be read is the text, so the value shows up in the line as unreadable rather than missing. */
function readOrUnprintable(holder: object, key: string | number): unknown {
  try {
    return (holder as Record<string | number, unknown>)[key];
  } catch {
    return UNPRINTABLE;
  }
}

/**
 * `JSON.stringify(value)` for what it can write, and a bounded text in place of what it cannot. Never throws. Like
 * `JSON.stringify`, gives `undefined` when the value has no JSON form (a top-level `toJSON` that returns `undefined`).
 */
export function safeLogJson(value: unknown): string | undefined {
  try {
    return JSON.stringify(plain('', value, 0, new Set(), { nodes: 0, chars: 0, spent: false }));
  } catch {
    // The copy is bounded by the budget, so this is a backstop (V8's string limit, or memory pressure on a RangeError).
    return JSON.stringify(TOO_LARGE);
  }
}
