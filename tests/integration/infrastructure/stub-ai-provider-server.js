/**
 * Deterministic AI provider stub for integration tests
 * (OpenSpec change add-ai-provider-stub-for-integration-tests; GitHub issue #241).
 *
 * An OpenAI-compatible chat-completions server. The integration runner selects it with AI_STUB=true
 * (AI_PROVIDER=custom, AI_PROVIDER_BASE_URL=http://stub-ai-provider.stub-services.svc.cluster.local:3002/v1),
 * so the service's real provider code and the real AI SDK talk to it. A test registers, through the admin
 * API below, the exact answer the "model" returns for an intent; the service then parses, validates and
 * merges that answer exactly as it would a live provider's.
 *
 * Plain Node.js (built-ins only) so it runs with `node` directly in a node:20-alpine pod. State lives in
 * memory, in a closure per createServer() call.
 *
 * Routes
 *   GET  /health                                   200
 *   POST /v1/chat/completions, /chat/completions   the completion (query string ignored, no Authorization needed)
 *   PUT    /__admin/scripts/:id                    register or replace a script
 *   DELETE /__admin/scripts/:id                    remove a script and its calls (idempotent)
 *   GET    /__admin/calls?scriptId=<id>            the recorded calls of a script (`unmatched` for the rest)
 *   Every admin answer is {"ok":true,...} or {"ok":false,"error":"..."}.
 *
 * Script: {match, json | text | status (+ body?), delayMs?}. It answers a request when `match` is a substring
 * of the LAST USER MESSAGE; the longest match wins. A request no script matches is answered with HTTP 400
 * (never retried by the service) and recorded as `unmatched`, so a forgotten script can never pass silently.
 *
 * Resource bounds (design D11). The control API is unauthenticated and every pod in the test cluster can
 * reach it, so one request or one client must not be able to make the stub hold unbounded memory or time:
 *   - a request body is read at most up to 256 KiB on /__admin and 1 MiB on the completion route; the
 *     Content-Length is checked up front and the bytes are counted as they arrive (a chunked body too), so
 *     nothing beyond the limit is ever buffered. Over the limit: HTTP 413, the rest of the body is read and
 *     discarded (never kept), nothing is stored, and the stub keeps serving others
 *   - a request that does not finish arriving within 30 s is closed (Node's requestTimeout), and one whose headers
 *     have not arrived within 10 s is closed (headersTimeout), which also ends a sender that never stops after its 413
 *   - a request does not hold its body while it waits for a delayed answer: the body text, the parsed request and
 *     the full message belong to a function that has finished before the wait starts (audit A-006)
 *   - at most 100 scripts: a new id beyond that is HTTP 429, replacing an existing id always works
 *   - ids match ^[A-Za-z0-9._-]{1,120}$ and are not "." or ".." (URL dot-segments, which an HTTP client
 *     resolves away), a delayMs is at most 30000
 *   - a recorded call keeps at most 8192 characters of the user message, 200 of the model, and 50 tool
 *     names of 200 characters, each stored as an independent copy (a String.prototype.slice would keep the
 *     whole request string alive), so the 50 calls per script really bound the memory
 *   - at most 64 connections are served at once (Node closes the ones beyond; 64 x 2 MiB of body in flight is
 *     128 MiB, inside the pod's 512Mi limit), and a delayed answer is cancelled as soon as its client
 *     disconnects, so a gone client holds neither a connection nor a timer
 * Every limit is an option of createServer(options) and must be a positive integer (maxDelayMs: 0 or more:
 * Node reads a timeout of 0 as "disabled"); the defaults are the numbers above.
 *
 * Not for production: the control API is unauthenticated and the stub is only ever deployed by the
 * integration runner, as a ClusterIP service in the stub-services namespace.
 */

'use strict';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const http = require('node:http');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { randomUUID } = require('node:crypto');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { setTimeout: sleepUnlessAborted } = require('node:timers/promises');

/** The calls kept per script: the newest ones, oldest first. */
const MAX_CALLS_PER_SCRIPT = 50;

/** What a recorded call keeps of a request, so that MAX_CALLS_PER_SCRIPT calls really bound the memory. */
const MAX_RECORDED_MESSAGE_CHARS = 8192;
const MAX_RECORDED_MODEL_CHARS = 200;
const MAX_RECORDED_TOOLS = 50;
const MAX_RECORDED_TOOL_NAME_CHARS = 200;

/**
 * The ids a script can be registered (and removed) under. "." and ".." match the pattern but are URL dot-segments: an
 * HTTP client resolves them away, so a request for them never reaches /__admin/scripts/<id>; they are refused here too
 * so that the stub and the test helper agree. Ids such as "..x", "x.." and "..." are not dot-segments and stay valid.
 */
const SCRIPT_ID_PATTERN = /^[A-Za-z0-9._-]{1,120}$/;
const DOT_SEGMENT_IDS = new Set(['.', '..']);

function isValidScriptId(id) {
  return SCRIPT_ID_PATTERN.test(id) && !DOT_SEGMENT_IDS.has(id);
}

/** The resource bounds the spec fixes (design D11). Each is an option of createServer(). */
const DEFAULT_LIMITS = Object.freeze({
  /** Bytes of request body on /__admin. */
  maxAdminBodyBytes: 256 * 1024,
  /** Bytes of request body on the completion route. */
  maxChatBodyBytes: 1024 * 1024,
  /** Scripts registered at one time. */
  maxScripts: 100,
  /** Milliseconds a script may delay its answer. */
  maxDelayMs: 30_000,
  /** Milliseconds a request may take to finish arriving (headers and body). Its headers get at most HEADERS_TIMEOUT_MS of that. */
  requestTimeoutMs: 30_000,
  /**
   * Connections served at the same time; Node closes the ones beyond. 64, not more: the memory in flight is at most
   * maxConnections x (a 1 MiB body in chunks + its concatenation copy) = 64 x 2 MiB = 128 MiB, which with the recorded
   * state (about 184 MB at most) and the scripts (25 MiB) fits the pod's 512Mi limit; a cap four times higher did not (design D11).
   */
  maxConnections: 64,
});

/** The most time the headers of a request may take to arrive; a smaller requestTimeoutMs lowers it (Node needs headersTimeout <= requestTimeout). */
const HEADERS_TIMEOUT_MS = 10_000;

/** The id under which requests that no script answered are recorded. It cannot be registered as a script. */
const UNMATCHED_ID = 'unmatched';

const CHAT_PATHS = new Set(['/v1/chat/completions', '/chat/completions']);
const ADMIN_SCRIPTS_PREFIX = '/__admin/scripts/';
const ADMIN_CALLS_PATH = '/__admin/calls';

const NO_SCRIPT_MESSAGE = 'stub-ai-provider: no script matches this request';

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sendJson(response, status, body) {
  const payload = JSON.stringify(body);
  response.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  response.end(payload);
}

/** An OpenAI-style error body, the shape the AI SDK parses. */
function sendOpenAiError(response, status, message, type) {
  sendJson(response, status, { error: { message, type } });
}

function sendAck(response, status, fields) {
  sendJson(response, status, { ok: true, ...fields });
}

function sendAckFailure(response, status, error) {
  sendJson(response, status, { ok: false, error });
}

/**
 * Read a request body of at most `limit` bytes. Resolves with
 *   {text}          the whole body;
 *   {tooLarge}      as soon as the limit is exceeded: the Content-Length is checked before reading and the bytes are
 *                   counted as they arrive, so a chunked body is cut off too and never more than `limit` bytes are held;
 *   {aborted}       the client went away, or the request timed out, before the body was complete.
 */
function readBody(request, limit) {
  return new Promise((resolve) => {
    const chunks = [];
    let received = 0;
    let settled = false;
    // Every listener is removed once the read is settled: a listener left on the request keeps this whole closure (the
    // chunks, and through `resolve` the promise and its {text}) alive for as long as the request lives, which for a
    // delayed answer is the whole delay (audit A-006). The chunks are dropped too. A request destroyed later, while its
    // answer is delayed, then has no 'error' listener, and Node emits an error on a request only when one is attached.
    function settle(result) {
      if (settled) return;
      settled = true;
      request.off('data', onData);
      request.off('end', onEnd);
      request.off('error', onAborted);
      request.off('close', onAborted);
      chunks.length = 0;
      resolve(result);
    }
    function onData(chunk) {
      received += chunk.length;
      if (received > limit) {
        settle({ tooLarge: true });
        return;
      }
      chunks.push(chunk);
    }
    function onEnd() {
      settle({ text: Buffer.concat(chunks, received).toString('utf8') });
    }
    function onAborted() {
      settle({ aborted: true });
    }
    request.on('data', onData);
    request.once('end', onEnd);
    request.once('error', onAborted);
    request.once('close', onAborted);

    // After the listeners, so that the request counts as consumed and is read on (and discarded) by rejectTooLarge().
    const declared = request.headers['content-length'];
    if (declared !== undefined && Number(declared) > limit) settle({ tooLarge: true });
  });
}

/**
 * Answer 413 for an oversized request and discard the rest of it: what the client still sends is read and thrown
 * away, never kept, so memory stays bounded. It is not cut off at once because closing a connection that still
 * holds unread data resets it, and a reset can destroy the answer before a client that is still writing has read
 * it (and a client that reuses the connection would meet a dead one). The request timeout ends a sender that
 * never stops.
 */
function rejectTooLarge(request, sendAnswer) {
  request.resume();
  sendAnswer();
}

/**
 * Wait `ms`, or until the client of `response` goes away, whichever comes first. Resolves true when the wait ran its
 * course, false when the client disconnected first: the timer is then cancelled at once (so a gone client holds no timer
 * and cannot keep a delayed answer pending) and the caller must not write anything. The cancellation is the expected
 * outcome, not an error: it never rejects.
 */
async function waitUnlessClientGone(response, ms) {
  if (response.destroyed) return false;
  const controller = new AbortController();
  const onClose = () => controller.abort();
  // While the answer is pending, any 'close' of the response is the connection going away (a finished response is not
  // pending); the listener is removed afterwards, so the normal end of a response never aborts anything.
  response.once('close', onClose);
  try {
    await sleepUnlessAborted(ms, undefined, { signal: controller.signal });
    return !response.destroyed;
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') return false;
    throw error;
  } finally {
    response.off('close', onClose);
  }
}

function parseJson(text) {
  try {
    return { value: JSON.parse(text) };
  } catch {
    return { error: 'the body is not valid JSON' };
  }
}

/** The text of one part of an array content: the part itself when it is a string, its `text` when it is an object that has one, else ''. */
function partText(part) {
  if (typeof part === 'string') return part;
  if (isPlainObject(part) && typeof part.text === 'string') return part.text;
  return '';
}

/** The text of a message's content: a string, or the text parts of an array joined together. */
function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => partText(part)).join('');
}

/** The text of the last message whose role is `user`, or undefined when there is none. */
function lastUserMessage(messages) {
  if (!Array.isArray(messages)) return undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (isPlainObject(message) && message.role === 'user') return textOf(message.content);
  }
  return undefined;
}

/**
 * The first `maxChars` characters of `text` as a string of its own. A bare String.prototype.slice of a large string is
 * usually a V8 "sliced string" that keeps the WHOLE parent alive (a 1 MiB request field recorded as 8192 characters
 * would still pin 1 MiB: measured 123 MiB of heap kept by 128 such slices, 2.9 MiB by copies), so the 50 calls kept per
 * script would not bound the memory at all. Going through a Buffer materialises a fresh, flat copy on every Node
 * version, whatever V8 does with slices. A lone surrogate (a cut in the middle of an astral character, or one the
 * client sent) comes back as U+FFFD: acceptable for a diagnostic record, and matching never uses the record.
 */
function truncatedCopy(text, maxChars) {
  return Buffer.from(text.slice(0, maxChars), 'utf8').toString('utf8');
}

/** The names of the offered tools: at most MAX_RECORDED_TOOLS of them, each a copy cut to MAX_RECORDED_TOOL_NAME_CHARS. */
function toolNames(tools) {
  if (!Array.isArray(tools)) return [];
  const names = [];
  for (const tool of tools) {
    const name = isPlainObject(tool) && isPlainObject(tool.function) && typeof tool.function.name === 'string' ? tool.function.name : '';
    if (name === '') continue;
    names.push(truncatedCopy(name, MAX_RECORDED_TOOL_NAME_CHARS));
    if (names.length === MAX_RECORDED_TOOLS) break;
  }
  return names;
}

/** What is recorded of a request: every field bounded and held as a copy, never as a view of the request. Matching still uses the whole message. */
function recordedCall(message, model, tools) {
  return { lastUserMessage: truncatedCopy(message, MAX_RECORDED_MESSAGE_CHARS), model: truncatedCopy(model, MAX_RECORDED_MODEL_CHARS), tools };
}

/** The first problem with the field a script's kind needs (and with `body`, which only a status script may carry), or undefined when there is none. */
function kindFieldError(body, kind) {
  if (kind === 'json' && !isPlainObject(body.json)) return 'json must be a JSON object (use text for a non-JSON answer)';
  if (kind === 'text' && typeof body.text !== 'string') return 'text must be a string';
  if (kind === 'status' && !(Number.isInteger(body.status) && body.status >= 400 && body.status <= 599)) return 'status must be an integer from 400 to 599';
  if (body.body !== undefined && kind !== 'status') return 'body is only valid together with status';
  return undefined;
}

/** The problem with a script's delayMs (at most maxDelayMs), or undefined when it is absent or valid. */
function delayError(body, maxDelayMs) {
  if (body.delayMs !== undefined && !(typeof body.delayMs === 'number' && Number.isFinite(body.delayMs) && body.delayMs >= 0 && body.delayMs <= maxDelayMs)) {
    return `delayMs must be a number of milliseconds from 0 to ${maxDelayMs}`;
  }
  return undefined;
}

/**
 * Check a script body and return the script to store, or an error. Exactly one of json (an object), text
 * (a string) or status (an integer 400-599, with an optional body) must be set, and delayMs is at most maxDelayMs.
 */
function validateScript(body, maxDelayMs) {
  if (!isPlainObject(body)) return { error: 'the body must be a JSON object' };
  if (typeof body.match !== 'string' || body.match.length === 0) return { error: 'match must be a non-empty string' };

  const kinds = ['json', 'text', 'status'].filter((kind) => body[kind] !== undefined);
  if (kinds.length === 0) return { error: 'set one of json, text or status' };
  if (kinds.length > 1) return { error: `set only one of json, text or status (got ${kinds.join(' and ')})` };
  const [kind] = kinds;

  const error = kindFieldError(body, kind) ?? delayError(body, maxDelayMs);
  if (error !== undefined) return { error };

  return {
    script: {
      match: body.match,
      kind,
      json: body.json,
      text: body.text,
      status: body.status,
      body: body.body,
      delayMs: body.delayMs ?? 0,
    },
  };
}

/** The completion body @ai-sdk/openai accepts: choices[0].index and choices[0].message are required by its schema. */
function completionBody(model, content) {
  const promptTokens = 1;
  const completionTokens = Math.max(1, Math.ceil(content.length / 4));
  return {
    id: `chatcmpl-${randomUUID()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens },
  };
}

/** Wait the script's delay (a gone client cancels it and nothing is written), then write its answer. Given only what it needs. */
async function sendScripted(response, script, model) {
  if (script.delayMs > 0 && !(await waitUnlessClientGone(response, script.delayMs))) return;

  if (script.kind === 'status') {
    if (script.body !== undefined) sendJson(response, script.status, script.body);
    else sendOpenAiError(response, script.status, `stub-ai-provider: scripted provider error ${script.status}`, 'stub_scripted_error');
    return;
  }
  sendJson(response, 200, completionBody(model, script.kind === 'json' ? JSON.stringify(script.json) : script.text));
}

/** The options that may be 0: a delay of 0 is "no delay allowed". Every other one must be positive (Node reads a timeout of 0 as disabled). */
const ZERO_ALLOWED_OPTIONS = new Set(['maxDelayMs']);

/**
 * The defaults with the caller's options on top. An unknown or invalid option is an error, so a typo cannot silently
 * leave a limit at its default, and a 0 cannot silently turn Node's request and headers timeouts off. An option set to
 * undefined keeps its default.
 */
function resolveLimits(options) {
  const limits = { ...DEFAULT_LIMITS };
  for (const [key, value] of Object.entries(options)) {
    if (!(key in DEFAULT_LIMITS)) throw new TypeError(`stub-ai-provider: unknown option ${key} (known: ${Object.keys(DEFAULT_LIMITS).join(', ')})`);
    if (value === undefined) continue;
    const minimum = ZERO_ALLOWED_OPTIONS.has(key) ? 0 : 1;
    if (!Number.isInteger(value) || value < minimum) {
      throw new RangeError(`stub-ai-provider: option ${key} must be ${minimum === 0 ? 'an integer of 0 or more' : 'a positive integer'}, got ${String(value)}`);
    }
    limits[key] = value;
  }
  return limits;
}

/**
 * The request path of a script route exactly as the client sent it (no query), or undefined for any other route.
 * `new URL()` resolves "." and ".." segments away, which turned /__admin/scripts/.. into /__admin/ (404) and
 * /__admin/scripts/. into an empty id; the id is read from the path as sent, so isValidScriptId() sees it.
 */
function scriptRoutePath(request, pathname) {
  const sent = (request.url ?? '').split(/[?#]/, 1)[0];
  if (sent.startsWith(ADMIN_SCRIPTS_PREFIX)) return sent;
  return pathname.startsWith(ADMIN_SCRIPTS_PREFIX) ? pathname : undefined;
}

/**
 * @param {{maxAdminBodyBytes?: number, maxChatBodyBytes?: number, maxScripts?: number, maxDelayMs?: number, requestTimeoutMs?: number, maxConnections?: number}} [options]
 *   The resource bounds (see DEFAULT_LIMITS for the defaults, which are the spec's numbers). Each must be a positive
 *   integer, maxDelayMs a non-negative one.
 */
function createServer(options = {}) {
  const limits = resolveLimits(options);
  /** @type {Map<string, ReturnType<typeof validateScript>['script']>} */
  const scripts = new Map();
  /** @type {Map<string, Array<{lastUserMessage: string, model: string, tools: string[]}>>} */
  const calls = new Map();

  function record(scriptId, call) {
    const list = calls.get(scriptId) ?? [];
    list.push(call);
    if (list.length > MAX_CALLS_PER_SCRIPT) list.splice(0, list.length - MAX_CALLS_PER_SCRIPT);
    calls.set(scriptId, list);
  }

  /** The script whose match text occurs in the message; the longest match wins. */
  function findScript(message) {
    let best;
    for (const [id, script] of scripts) {
      if (message.includes(script.match) && (best === undefined || script.match.length > best.script.match.length)) best = { id, script };
    }
    return best;
  }

  /**
   * Read, parse, match and record a completion request. Resolves with `{script, model}`, what the scripted answer still
   * needs, or with undefined when nothing is left to do: the request was answered here (too large, not JSON, no script) or
   * its client has gone.
   *
   * This is a function of its own, apart from the one that waits for the script's delay, on purpose (audit A-006). The
   * request body text, the parsed request and the full message are referenced only by this activation, which has FINISHED
   * when the delay starts, so a delayed request holds none of them while it waits. Keeping them in the activation that
   * awaits the delay does not work, whatever the variables are set to afterwards: in V8 the registers of a suspended async
   * function stay alive for the whole await (six delayed requests of 0.9 MiB pinned 16 MiB). What it returns is the
   * stored script (shared, bounded) and the model string; the model is echoed in the answer, so it is kept, and it is as
   * large as the request carried it (at most the body limit).
   */
  async function matchChat(request, response) {
    const body = await readBody(request, limits.maxChatBodyBytes);
    if (body.aborted) return undefined;
    if (body.tooLarge) {
      rejectTooLarge(request, () => sendOpenAiError(response, 413, `stub-ai-provider: the request body is larger than ${limits.maxChatBodyBytes} bytes`, 'invalid_request_error'));
      return undefined;
    }
    const parsed = parseJson(body.text);
    if (parsed.error || !isPlainObject(parsed.value)) {
      sendOpenAiError(response, 400, `stub-ai-provider: invalid request body: ${parsed.error ?? 'the body must be a JSON object'}`, 'invalid_request_error');
      return undefined;
    }
    const chat = parsed.value;
    const model = typeof chat.model === 'string' ? chat.model : '';
    const message = lastUserMessage(chat.messages);
    const tools = toolNames(chat.tools);

    const match = message === undefined ? undefined : findScript(message);
    if (!match) {
      record(UNMATCHED_ID, recordedCall(message ?? '', model, tools));
      sendOpenAiError(response, 400, NO_SCRIPT_MESSAGE, 'invalid_request_error');
      return undefined;
    }
    record(match.id, recordedCall(message, model, tools));
    return { script: match.script, model };
  }

  async function handleChat(request, response) {
    const matched = await matchChat(request, response);
    if (matched === undefined) return;
    await sendScripted(response, matched.script, matched.model);
  }

  async function handleAdminScript(request, response, id) {
    if (id.length === 0) {
      sendAckFailure(response, 400, 'a script id is required in the path: /__admin/scripts/<id>');
      return;
    }
    if (request.method !== 'PUT' && request.method !== 'DELETE') {
      sendAckFailure(response, 405, `method ${request.method} is not allowed on /__admin/scripts/<id> (use PUT or DELETE)`);
      return;
    }
    if (!isValidScriptId(id)) {
      sendAckFailure(response, 400, 'the script id must be 1 to 120 characters from A-Z, a-z, 0-9, dot, underscore and dash, and not "." or ".."');
      return;
    }
    if (request.method === 'DELETE') {
      scripts.delete(id);
      calls.delete(id);
      sendAck(response, 200, { id });
      return;
    }
    if (id === UNMATCHED_ID) {
      sendAckFailure(response, 400, `the id "${UNMATCHED_ID}" is reserved for the requests no script answered`);
      return;
    }

    const body = await readBody(request, limits.maxAdminBodyBytes);
    if (body.aborted) return;
    if (body.tooLarge) {
      rejectTooLarge(request, () => sendAckFailure(response, 413, `the request body is larger than ${limits.maxAdminBodyBytes} bytes, the limit on the control interface`));
      return;
    }
    const parsed = parseJson(body.text);
    if (parsed.error) {
      sendAckFailure(response, 400, parsed.error);
      return;
    }
    const checked = validateScript(parsed.value, limits.maxDelayMs);
    if (checked.error) {
      sendAckFailure(response, 400, checked.error);
      return;
    }
    if (!scripts.has(id) && scripts.size >= limits.maxScripts) {
      sendAckFailure(response, 429, `${limits.maxScripts} scripts are registered, the most there can be: remove one first (replacing an existing id is always allowed)`);
      return;
    }
    scripts.set(id, checked.script);
    sendAck(response, 200, { id });
  }

  function handleAdminCalls(request, response, url) {
    if (request.method !== 'GET') {
      sendAckFailure(response, 405, `method ${request.method} is not allowed on ${ADMIN_CALLS_PATH} (use GET)`);
      return;
    }
    const scriptId = url.searchParams.get('scriptId');
    if (!scriptId) {
      sendAckFailure(response, 400, 'the scriptId query parameter is required: /__admin/calls?scriptId=<id>');
      return;
    }
    sendAck(response, 200, { calls: [...(calls.get(scriptId) ?? [])] });
  }

  async function route(request, response) {
    // The base only lets URL parse a path-only request target. Nothing connects to it and the
    // scheme is never read (only pathname and searchParams are), so it is https to keep the
    // cleartext-protocol rule (S5332) quiet without changing behaviour.
    const url = new URL(request.url ?? '/', 'https://stub-ai-provider.local');
    const { pathname } = url;
    const scriptPath = scriptRoutePath(request, pathname);

    if (pathname === '/health') {
      sendJson(response, 200, { ok: true });
    } else if (CHAT_PATHS.has(pathname)) {
      if (request.method === 'POST') await handleChat(request, response);
      else sendOpenAiError(response, 405, `stub-ai-provider: method ${request.method} is not allowed on ${pathname} (use POST)`, 'invalid_request_error');
    } else if (scriptPath !== undefined) {
      let id;
      try {
        id = decodeURIComponent(scriptPath.slice(ADMIN_SCRIPTS_PREFIX.length));
      } catch {
        sendAckFailure(response, 400, 'the script id in the path is not valid percent-encoding');
        return;
      }
      await handleAdminScript(request, response, id);
    } else if (pathname === ADMIN_CALLS_PATH) {
      handleAdminCalls(request, response, url);
    } else if (pathname.startsWith('/__admin/')) {
      sendAckFailure(response, 404, `unknown admin route ${pathname}`);
    } else {
      sendOpenAiError(response, 404, `stub-ai-provider: unknown route ${request.method} ${pathname}`, 'invalid_request_error');
    }
  }

  // A request that does not finish arriving within requestTimeoutMs is answered 408 and closed by Node, and one whose
  // headers have not arrived within 10 s (headersTimeout, never above requestTimeout, which Node requires) is closed
  // sooner. Node enforces the timeouts only when its periodic check runs, so the check interval is set
  // explicitly, to a fraction of the timeout: measured on Node 20.20.2 (node:20-alpine, this pod's runtime), a stalled
  // request was still open after 100 s with only requestTimeout set (default interval), and was closed after about
  // requestTimeout once the interval was set. The unit tests for stalled bodies and headers pin it. The timeout ends
  // when the request has arrived: a scripted delay or a slow answer is not cut off by it.
  const server = http.createServer(
    {
      requestTimeout: limits.requestTimeoutMs,
      headersTimeout: Math.min(limits.requestTimeoutMs, HEADERS_TIMEOUT_MS),
      connectionsCheckingInterval: Math.max(10, Math.min(1000, Math.floor(limits.requestTimeoutMs / 4))),
    },
    (request, response) => {
      route(request, response).catch((error) => {
        console.error('stub-ai-provider: request failed:', error);
        if (!response.headersSent) sendOpenAiError(response, 500, `stub-ai-provider: internal error: ${error instanceof Error ? error.message : String(error)}`, 'server_error');
        else response.destroy();
      });
    },
  );
  // Connections beyond the cap are accepted by the kernel and closed by Node at once, without an answer; the ones
  // already open keep being served. Idle keep-alive connections count, and Node closes them after its keep-alive
  // timeout (5 s), so a client that went quiet gives its slot back.
  server.maxConnections = limits.maxConnections;
  return server;
}

module.exports = { createServer };

if (require.main === module) {
  const port = Number(process.env.AI_STUB_PORT) || 3002;
  createServer().listen(port, '0.0.0.0', () => {
    console.log(`stub-ai-provider listening on 0.0.0.0:${port}`);
  });
}
