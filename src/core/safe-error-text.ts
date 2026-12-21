/**
 * Safe Error Text
 *
 * Turns whatever was thrown into a bounded, single-line, best-effort-redacted
 * excerpt that is safe to put in a log line. An error raised while talking to a
 * plugin can carry the whole HTTP response body of the plugin (see
 * PluginClient), so its text can be long, multi-line and credential-shaped.
 *
 * The redaction is a best-effort control, not a guarantee: it covers common
 * credential shapes (`key=value`, `Authorization` / `Bearer`, URL user-info and
 * query), and a secret in a shape the patterns below do not recognise (a bare
 * value with no key, a cookie, a PEM key, an unusual encoding) is not redacted.
 * The bound on the length limits the exposure. Text longer than
 * MAX_TEXT_BEFORE_REDACTION characters is cut to that size before anything else
 * runs, so the redaction never sees more than 1 MiB (see that constant).
 */

const MARKER = '...(truncated)';

/**
 * How much of the raw text `safeErrorText` looks at: 1 MiB (1_048_576 characters). The text is cut to this size
 * BEFORE whitespace is collapsed and credential-shaped content is redacted (OpenSpec change
 * bound-ai-text-in-resolve-intent, D1 "Pre-cut"). The patterns below are linear, but V8's regexp backtrack stack
 * overflows (`RangeError: Maximum call stack size exceeded`) on a quoted credential value of about 4 MiB (node 26,
 * measured: 4.2 MiB for a value of words or of `a-` runs, 8.2 MiB for one made of escapes; the rule that ends a quoted
 * value in front of the next credential halved the 8 MiB of before), and the helper has to keep its promise never to
 * throw. 1 MiB is a factor of four below that overflow and about a thousand times the longest output (500
 * characters). Raising this constant, or adding per-character state to the quoted-value rule, needs the overflow
 * measured again; a test at exactly this size fails before production could throw (it fails only when the overflow
 * falls below this bound, not when the factor of four shrinks). Redaction still runs before truncation to the output
 * bound, so a secret cut in half by that bound leaves no readable prefix. A result whose input was cut here still ends
 * with the marker, even when what is left is short.
 */
export const MAX_TEXT_BEFORE_REDACTION = 1_048_576;

/** Returned when the value cannot be converted to a string (never throws). */
export const UNPRINTABLE = '[unprintable error]';

/** A key whose value is treated as a credential (design D1). */
const CREDENTIAL_KEY =
  'token|secret|passw(?:or)?d|api[-_]?key|authorization|credential';

/** Authorization schemes that can precede the credential in a header value. */
const AUTH_SCHEME = 'Bearer|Basic|Digest|NTLM|Negotiate';

/**
 * `Bearer <token>`. Runs first, so `Authorization: Bearer <token>` never
 * leaves the token behind for the key:value rule to mistake for a value.
 */
const BEARER_TOKEN = /\b(Bearer)\s+[^\s"']+/gi;

/**
 * A URL whose authority carries user info before the host (credentials
 * between the `://` and the `@`): everything up to the last `@` before the
 * first `/`, `?` or `#` of the authority. The look-behind starts a scheme match
 * only at the beginning of a run of scheme characters, which keeps the scan
 * linear.
 */
const URL_USER_INFO = /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)[^\s/?#"']*@/gi;

/** `?a=b` up to whitespace or a quote. */
const URL_QUERY = /\?[^\s"']+/g;

/**
 * Where another credential begins: whitespace, then a credential key (optionally quoted) and its `=` or `:`. A quoted
 * value ENDS in front of it, as it would at its own closing quote (GitHub issue #452). Without this a quote is paired with
 * the NEXT quote in the text, so a quote left open by a value written over more than one line (its closing quote is on a
 * line that is not in the text, or never came) was paired with the opening quote of the credential that follows
 * (`token="zzz password="S"`), and that credential's value was left outside the match and logged as written
 * (`token="***"S"`). A quoted value that itself holds a `key=` of a credential is cut where that starts, and the rest of
 * it would be left outside every match (`password="my token=ABC done" end`: `done"` stays); redact() therefore also runs the
 * pairing of before this rule (KEY_VALUE_PAIR_PAIRED) and redacts the UNION of both, see redactKeyValuePairs. Linear: it is
 * tested at whitespace only, and reads one run of key characters.
 */
const NEXT_CREDENTIAL = String.raw`\s["']?(?=[\w-]*?(?:${CREDENTIAL_KEY}))[\w-]+["']?\s*[=:]`;

/**
 * `key=value`, `key: value` and JSON `"key":"value"` for a credential key.
 * Group 1 is the key and its separator. The value is a quoted string (an
 * unterminated quote runs to the end of the text, so a secret cut short by an
 * upstream truncation is still removed, or to the next credential, see
 * NEXT_CREDENTIAL) or a run of characters up to
 * whitespace, a quote or a closing delimiter, optionally preceded by an
 * authorization scheme. The look-behind starts a key at the beginning of a run
 * of key characters and the look-ahead checks once that the run contains a
 * credential word, which keeps the scan linear even on a long run of word
 * characters (a nested quantifier around the credential word would not).
 */
const KEY_VALUE_PAIR = new RegExp(
  String.raw`(?<![\w-])(?=[\w-]*?(?:${CREDENTIAL_KEY}))([\w-]+["']?\s*[=:]\s*)` +
    String.raw`(?:"(?:(?!${NEXT_CREDENTIAL})(?:[^"\\]|\\.?))*(?:"|$|(?=${NEXT_CREDENTIAL}))` +
    String.raw`|'(?:(?!${NEXT_CREDENTIAL})(?:[^'\\]|\\.?))*(?:'|$|(?=${NEXT_CREDENTIAL}))` +
    String.raw`|(?:(?:${AUTH_SCHEME})\s+)?[^\s"',;&}\])]+)`,
  'gi'
);

/**
 * The pairing of before GitHub issue #452 was fixed: a quoted value ends at the NEXT quote of the same kind, or at the end
 * of the text. It is kept so that nothing the redaction hid before is shown now (see redactKeyValuePairs).
 */
const KEY_VALUE_PAIR_PAIRED = new RegExp(
  String.raw`(?<![\w-])(?=[\w-]*?(?:${CREDENTIAL_KEY}))([\w-]+["']?\s*[=:]\s*)` +
    String.raw`(?:"(?:[^"\\]|\\.?)*(?:"|$)|'(?:[^'\\]|\\.?)*(?:'|$)|(?:(?:${AUTH_SCHEME})\s+)?[^\s"',;&}\])]+)`,
  'gi'
);

/** A credential match: where it is, where its value starts, and how its value is written back. */
interface Span {
  start: number;
  end: number;
  /** Index where the value starts, after the key and its separator. */
  valueStart: number;
  /** Set once spans were merged, so a later neighbour is merged into the group too. */
  merged: boolean;
}

function collectSpans(pattern: RegExp, text: string): Span[] {
  const spans: Span[] = [];
  for (const match of text.matchAll(pattern)) {
    const start = match.index ?? 0;
    spans.push({ start, end: start + match[0].length, valueStart: start + match[1].length, merged: false });
  }
  return spans;
}

/**
 * True when `text` has a character other than whitespace and a quote in [from, to). A bare quote is the delimiter of a
 * value (the one at which the pairing of before ended), not a word of it, and a quote inside a value is escaped with a
 * backslash, which counts.
 */
function hasVisibleText(text: string, from: number, to: number): boolean {
  for (let i = from; i < to; i++) {
    if (!/[\s"']/.test(text.charAt(i))) {
      return true;
    }
  }
  return false;
}

/**
 * Whether the pairing of before covered a character that no span of the current rule covers (the tail of
 * `password="my token=ABC done"` after `token=ABC`). Both lists are sorted and do not overlap, so the caller moves
 * `from` (the first current span that can still overlap) forward only, which keeps the whole pass linear.
 */
function leavesVisibleText(text: string, current: Span[], from: { index: number }, paired: Span): boolean {
  while (from.index < current.length && current[from.index].end <= paired.start) {
    from.index++;
  }
  let position = paired.start;
  for (let i = from.index; i < current.length && current[i].start < paired.end; i++) {
    if (hasVisibleText(text, position, current[i].start)) {
      return true;
    }
    position = Math.max(position, current[i].end);
  }
  return hasVisibleText(text, position, paired.end);
}

/**
 * Redacts the value of every credential `key=value`. The result redacts the UNION of two readings of the text, so it is
 * stricter than either and never shows a character that the pairing of before the #452 fix hid (design D1 of OpenSpec
 * change redact-credential-after-open-quote):
 *
 * - the current rule (KEY_VALUE_PAIR), where a quoted value ends in front of the next credential, which is what
 *   redacts a later credential after a quote left open (`token="zzz password="S"`);
 * - the pairing of before (KEY_VALUE_PAIR_PAIRED), which redacts a quoted value that holds a credential-shaped `key=` of
 *   its own whole (`password="my token=ABC done" end`).
 *
 * Where the pairing of before covers text that the current rule leaves out, the two are merged into one span (and so is
 * every current match it overlaps); otherwise the current spans stand, so `token="***" password="***"` stays two parts.
 * Known exception (review CR-006 of PR #518, accepted so that `token="***" password="***"` stays two parts): when the
 * current spans cover every character of the pairing of before, the KEY of a credential that starts after whitespace
 * inside a quoted value stays readable (`token="zzz password="S"`: `password=` was inside the first value before). The
 * key is the whole run of word characters and `-` that holds the credential word, so text stuck to that word is shown
 * too: `password="abc hunter2_token: xyz"` gives `password="***" hunter2_token: ***"` where main gave `password="***"`.
 * Only that key position can show text main hid (a run of word characters holding a credential word, followed by `=`
 * or `:`); the value after it is redacted. The property test leaves this class out: its markers hold no credential word.
 */
function redactKeyValuePairs(text: string): string {
  const current = collectSpans(KEY_VALUE_PAIR, text);
  const paired = collectSpans(KEY_VALUE_PAIR_PAIRED, text);
  const candidates: Span[] = [...current];
  const from = { index: 0 };
  for (const span of paired) {
    if (leavesVisibleText(text, current, from, span)) {
      candidates.push({ ...span, merged: true });
    }
  }
  candidates.sort((a, b) => a.start - b.start || Number(a.merged) - Number(b.merged));

  const spans: Span[] = [];
  for (const candidate of candidates) {
    const last = spans[spans.length - 1];
    if (last !== undefined && candidate.start < last.end && (last.merged || candidate.merged)) {
      last.end = Math.max(last.end, candidate.end);
      last.merged = true;
    } else {
      spans.push({ ...candidate });
    }
  }

  let result = '';
  let position = 0;
  for (const span of spans) {
    const quote = text.charAt(span.valueStart);
    result += text.slice(position, span.valueStart);
    result += quote === '"' || quote === "'" ? `${quote}***${quote}` : '***';
    position = span.end;
  }
  return result + text.slice(position);
}

function readText(error: unknown): string | undefined {
  try {
    return String(error instanceof Error ? error.message : error);
  } catch {
    // Object.create(null), a throwing toString or a throwing message getter.
    return undefined;
  }
}

function redact(text: string): string {
  return redactKeyValuePairs(
    text.replace(BEARER_TOKEN, '$1 ***').replace(URL_USER_INFO, '$1***@').replace(URL_QUERY, '?***')
  );
}

/**
 * Bounded, single-line, redacted excerpt of an error's text.
 *
 * Steps, in this order: take `error.message` for an `Error` and `String(error)`
 * otherwise (a value that cannot be converted gives `[unprintable error]`),
 * cut it to MAX_TEXT_BEFORE_REDACTION (1 MiB) characters, collapse every run of
 * whitespace to one space and trim, redact (best-effort, see the file header),
 * then truncate. Redaction runs before truncation so a secret cut in half by
 * the bound cannot leave a readable prefix behind.
 *
 * The result is at most `maxLength` characters in total, marker included:
 * longer text is cut to `maxLength` minus the marker's length (14) characters
 * plus the marker `...(truncated)`, text that fits is returned whole. Text
 * whose raw form was longer than 1 MiB always ends with the marker, also when
 * the whitespace collapse and the redaction leave very little of it.
 */
export function safeErrorText(error: unknown, maxLength = 200): string {
  const raw = readText(error);
  if (raw === undefined) {
    return UNPRINTABLE;
  }

  const cut = raw.length > MAX_TEXT_BEFORE_REDACTION;
  const text = redact(raw.slice(0, MAX_TEXT_BEFORE_REDACTION).replace(/\s+/g, ' ').trim());
  if (!cut && text.length <= maxLength) {
    return text;
  }
  if (maxLength <= MARKER.length) {
    // No room for the marker: a plain cut still honours the bound.
    return text.slice(0, Math.max(0, maxLength));
  }
  const room = maxLength - MARKER.length;
  return (text.length <= room ? text : text.slice(0, room)) + MARKER;
}

/**
 * The longest AI-written or provider-written message (a warning or error `message`, the provider's text in an
 * AI_PATH_FAILED message) a caller or a log may carry (OpenSpec change bound-ai-text-in-resolve-intent, D1). The
 * AI prompt has the model write one `'<input term>' to '<resolved term>'` pair per reasoned term in one message;
 * a realistic eight-pair message is about 267 characters, so 500 cuts only an implausible one.
 */
export const MAX_AI_TEXT_LENGTH = 500;

/**
 * The longest AI-written `reason`, `code` or service-type name. Every reason the service writes itself is
 * shorter: the longest service-owned warning reason is 27 characters (DOMAIN_AMBIGUITY_DIVERGENCE) and the longest
 * `reason` literal anywhere in `src/` is 36 (CONDITIONAL_DRY_RUN_NEEDS_ETAG_FETCH, operation-dispatcher.ts); so is
 * every real service type. A value cut to this bound can therefore never equal one of the service's own reasons.
 * A test scans `src/` for reason literals, so a longer one added later fails it.
 */
export const MAX_AI_IDENTIFIER_LENGTH = 64;

/**
 * Bound text written by the AI model or the AI provider before it reaches a caller or a log, with one rule
 * for every site (OpenSpec change bound-ai-text-in-resolve-intent, D1). Accepts a value of any type and never
 * throws.
 *
 * Default (`normalize: true`): the text of a message. This is `safeErrorText(value, max)`: one line, trimmed,
 * credential-shaped content redacted (best-effort), and a longer value cut so that the whole result, marker
 * included, is at most `max` characters. Text longer than MAX_TEXT_BEFORE_REDACTION (1 MiB) is cut to that size
 * first, which is what keeps this function from throwing on a huge credential-shaped value.
 *
 * `normalize: false`: an identifier, such as a `reason`, a `code` or a service-type name. It only cuts: a
 * string of at most `max` characters is returned unchanged, a longer one is cut to exactly `max` characters
 * (no marker), and a value that is not a string is converted the way `safeErrorText` converts it (with the
 * same placeholder when it cannot be converted). It does NOT trim, collapse whitespace or redact, and that is
 * the point. The service recognises its own reasons by exact string equality in several places, so a rewrite
 * of an AI-written reason could forge one: trimming `" AI_ONLY_UNCORROBORATED"` yields exactly the service's
 * own reason, which the gate and the merge would then take for the service's own warning. A cut can never
 * forge one, because `max` is greater than the length of every reason the service writes
 * (MAX_AI_IDENTIFIER_LENGTH).
 */
export function boundAiText(value: unknown, max: number, options: { normalize?: boolean } = {}): string {
  if (options.normalize !== false) {
    return safeErrorText(value, max);
  }
  const raw = readText(value);
  if (raw === undefined) {
    return UNPRINTABLE;
  }
  return raw.length <= max ? raw : raw.slice(0, Math.max(0, max));
}
