/**
 * Helper for the deterministic AI provider stub (OpenSpec change add-ai-provider-stub-for-integration-tests,
 * design D5; GitHub issue #241).
 *
 * The stub is an OpenAI-compatible server that the integration cluster selects with `AI_STUB=true`
 * (the runner then sets AI_PROVIDER=custom and points AI_PROVIDER_BASE_URL at it). A test registers the
 * exact answer the "model" should return for an intent, resolves the intent through the REST API, and the
 * service parses, validates and merges that answer exactly as it would a live provider's.
 *
 * Transport. Tests run on the host and the stub's Service is ClusterIP-only, so every admin call runs inside
 * the stub pod: `kubectl exec -n stub-services deploy/stub-ai-provider -- node -e "<script>"`, where the
 * script calls the stub's own admin API on 127.0.0.1:3002 and prints the stub's acknowledgement JSON. The
 * script is base64-encoded so scripted JSON travels as plain text (same precedent as
 * scrollKnowledgeBasePayloadsByUri in tools/manage-knowledge.test.ts).
 *
 * Cost. The cases of a file run concurrently and every scripted request makes three admin calls, so a call must not
 * block and must be cheap. It runs through IntegrationTest#kubectlNonBlocking(): through execSync, as it did once, each
 * case waited for every other case's calls and spent its own timeout on them, and on a slow runner three cases passed
 * 300 s. The in-pod program uses node:http and not `fetch`, whose first use costs most of a call's CPU in a pod limited to
 * half a core. At most MAX_CONCURRENT_ADMIN_CALLS run at once; the rest wait their turn.
 *
 * Failure handling. IntegrationTest#kubectlNonBlocking() returns whatever stdout kubectl wrote on ANY error and has no
 * timeout, so a failed exec looks exactly like an empty answer. Every function here therefore throws, naming the
 * script id and the action, when the output is empty, is not JSON, or its acknowledgement is not
 * `ok: true`. A failed registration can never let a test pass against the wrong answer.
 *
 * Bounded wait. The in-pod program calls the stub with a request that carries `AbortSignal.timeout(10000)`
 * (ADMIN_CALL_TIMEOUT_MS) and turns ANY failure of it (timeout, connection refused, reset) into a
 * `{"ok":false,"error":"..."}` acknowledgement, so a stalled or unreachable stub fails the test with a clear
 * "the stub reported failure: admin call timed out after 10000 ms" instead of hanging it. Only that in-pod
 * call is bounded: `kubectl exec` itself is NOT bounded by this helper (kubectlNonBlocking has no
 * timeout), so a hung Kubernetes API server can still stall a test
 * until the vitest test timeout. A timed-out call may still be applied when the stub resumes (the request was
 * already sent), so a test that saw a timeout has failed and must not rely on what the stub holds afterwards;
 * withAiScript still tries to clear after a failed registration, which on a stalled stub takes a second
 * timeout (about 20 s in all) and is best effort only: a late registration can land after that clear.
 *
 * Admin API (stub-ai-provider-server.js, all answers are `{"ok":true,...}` or `{"ok":false,"error":"..."}`):
 *   PUT    /__admin/scripts/:id          body {match, json | text | status (+ body?), delayMs?}
 *   DELETE /__admin/scripts/:id
 *   GET    /__admin/calls?scriptId=<id>  -> {"ok":true,"calls":[{lastUserMessage, model, tools}]}
 *
 * A script is chosen by `match`, a substring of the LAST USER MESSAGE of the request (the longest match
 * wins). Give each test its own id and its own intent text so concurrent tests never share a script.
 * A 5xx or 429 status is retried by the service up to 9 times; prefer 400 and assert call counts with >= 1.
 */

import type { IntegrationTest } from './test-base.js';

/** The answer a script returns: exactly one of `json`, `text` or `status` (with an optional `body`). */
export type AiScript = { id: string; match: string } & (
  | { json: unknown }
  | { text: string }
  | { status: number; body?: unknown }
) & { delayMs?: number };

/** What the stub recorded for one request it answered with a script. */
export interface AiCall {
  lastUserMessage: string;
  model: string;
  tools: string[];
}

const STUB_EXEC_TARGET = ['-n', 'stub-services', 'deploy/stub-ai-provider'];
const STUB_ADMIN_URL = 'http://127.0.0.1:3002';

// How long the in-pod program waits for the stub's answer (design D11). A real admin call answers in
// milliseconds; this only matters when the stub is stalled or unreachable.
const ADMIN_CALL_TIMEOUT_MS = 10_000;

// How many admin calls may run at once. Each is a node process of tens of MiB inside the stub pod, which has 512 MiB
// and half a core for all of them: unbounded, they could run it out of memory, and every script is lost with the pod.
const MAX_CONCURRENT_ADMIN_CALLS = 4;

// The base64 program is ONE argument of `kubectl exec`, and Linux caps a single argument at 128 KiB
// (MAX_ARG_STRLEN). Stay well under it and fail with a clear message instead of
// an empty kubectl answer.
const MAX_ENCODED_SCRIPT_LENGTH = 100_000;

// The id travels in a URL path and in log messages: keep it to a plain, unambiguous alphabet.
const SCRIPT_ID_PATTERN = /^[A-Za-z0-9._-]{1,120}$/;

// "." and ".." match the pattern but are URL dot-segments: the in-pod `fetch` resolves them away, so the request
// would reach /__admin/scripts/ (no id) or /__admin/ instead of the script, and the stub would refuse it.
const DOT_SEGMENT_IDS: ReadonlySet<string> = new Set(['.', '..']);

// IntegrationTest#kubectlNonBlocking() keeps execFile's default 1 MiB buffer and, on overflow, returns the truncated
// stdout. An answer this long was almost certainly cut off, which would otherwise read as "not JSON".
const LIKELY_CUT_OFF_OUTPUT_LENGTH = 900_000;

interface AdminRequest {
  method: 'PUT' | 'DELETE' | 'GET';
  path: string;
  body?: unknown;
}

type AdminAck = Record<string, unknown> & { ok: true };

function assertScriptId(id: string, action: string): void {
  if (typeof id !== 'string' || !SCRIPT_ID_PATTERN.test(id) || DOT_SEGMENT_IDS.has(id)) {
    throw new Error(
      `ai-stub: cannot ${action} script ${JSON.stringify(id)}: the id must match ${SCRIPT_ID_PATTERN} ` +
        '(letters, digits, dot, underscore, hyphen) and must not be "." or ".."'
    );
  }
}

/** The request body for PUT /__admin/scripts/:id, after checking that exactly one kind of answer is set. */
function adminBodyFor(spec: AiScript): Record<string, unknown> {
  const answers = spec as { json?: unknown; text?: unknown; status?: unknown; body?: unknown };
  const kinds = (['json', 'text', 'status'] as const).filter((kind) => answers[kind] !== undefined);
  if (kinds.length !== 1) {
    throw new Error(
      `ai-stub: cannot register script "${spec.id}": set exactly one of json, text or status ` +
        `(got ${kinds.length === 0 ? 'none' : kinds.join(' and ')})`
    );
  }
  if (typeof spec.match !== 'string' || spec.match.length === 0) {
    throw new Error(`ai-stub: cannot register script "${spec.id}": match must be a non-empty string`);
  }
  const body: Record<string, unknown> = { match: spec.match };
  body[kinds[0]] = answers[kinds[0]];
  if (answers.body !== undefined) {
    if (kinds[0] !== 'status') {
      throw new Error(`ai-stub: cannot register script "${spec.id}": body is only valid together with status`);
    }
    body.body = answers.body;
  }
  if (spec.delayMs !== undefined) body.delayMs = spec.delayMs;
  return body;
}

/**
 * The Node program that runs inside the stub pod: one admin request, the stub's answer printed verbatim.
 * The call is bounded by ADMIN_CALL_TIMEOUT_MS and ANY failure of it (timeout, refused, reset, ...) is
 * printed as a `{"ok":false,"error":"<short reason>"}` acknowledgement; the reason is only a fixed phrase or
 * the runtime's own error text, never the request body. Only the first outcome is printed. node:http, not
 * `fetch`: see the cost note at the top of this file.
 */
function adminScript(request: AdminRequest): string {
  return `
    const request = ${JSON.stringify(request)};
    const timeoutMs = ${ADMIN_CALL_TIMEOUT_MS};
    let printed = false;
    const print = (text) => {
      if (!printed) process.stdout.write(text);
      printed = true;
    };
    const reportFailure = (error) => {
      const timedOut = error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      const reason = timedOut
        ? 'admin call timed out after ' + timeoutMs + ' ms'
        : 'admin request failed: ' + String((error && error.code) || (error && error.message) || error).slice(0, 200);
      print(JSON.stringify({ ok: false, error: reason }));
    };
    try {
      const call = require('http').request(${JSON.stringify(STUB_ADMIN_URL)} + request.path, {
        method: request.method,
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      }, (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => { text += chunk; });
        response.on('end', () => print(text));
        response.on('error', reportFailure);
      });
      call.on('error', reportFailure);
      call.end(request.body === undefined ? undefined : JSON.stringify(request.body));
    } catch (error) {
      reportFailure(error);
    }
  `;
}

let adminCallsRunning = 0;
const adminCallsWaiting: Array<() => void> = [];

/** Run `call` when fewer than MAX_CONCURRENT_ADMIN_CALLS others are running; waiting calls go in the order they came. */
async function inAdminCallSlot<T>(call: () => Promise<T>): Promise<T> {
  if (adminCallsRunning < MAX_CONCURRENT_ADMIN_CALLS) adminCallsRunning++;
  else await new Promise<void>((resolve) => adminCallsWaiting.push(resolve));
  try {
    return await call();
  } finally {
    // A call that ends hands its slot to the first one waiting.
    const next = adminCallsWaiting.shift();
    if (next) next();
    else adminCallsRunning--;
  }
}

async function callAdmin(
  integrationTest: IntegrationTest,
  action: string,
  scriptId: string,
  request: AdminRequest
): Promise<AdminAck> {
  const encoded = Buffer.from(adminScript(request), 'utf8').toString('base64');
  if (encoded.length > MAX_ENCODED_SCRIPT_LENGTH) {
    throw new Error(
      `ai-stub: cannot ${action} script "${scriptId}": the request is ${encoded.length} base64 characters, ` +
        `over the ${MAX_ENCODED_SCRIPT_LENGTH} the kubectl exec command line can carry; shorten the scripted answer`
    );
  }

  const program = `eval(Buffer.from('${encoded}','base64').toString('utf8'))`;
  const output = await inAdminCallSlot(() =>
    integrationTest.kubectlNonBlocking(['exec', ...STUB_EXEC_TARGET, '--', 'node', '-e', program])
  );
  const trimmed = output.trim();
  if (!trimmed) {
    throw new Error(
      `ai-stub: cannot ${action} script "${scriptId}": kubectl exec produced no output ` +
        '(is deploy/stub-ai-provider running in stub-services? the run needs AI_STUB=true) -- see test-base.ts#kubectlNonBlocking()'
    );
  }

  let ack: unknown;
  try {
    ack = JSON.parse(trimmed);
  } catch {
    const cutOff =
      trimmed.length >= LIKELY_CUT_OFF_OUTPUT_LENGTH
        ? ` (the answer is ${trimmed.length} characters: kubectlNonBlocking() keeps at most 1 MiB of output, ` +
          'so it was probably cut off; read fewer calls or clear the script sooner)'
        : '';
    throw new Error(
      `ai-stub: cannot ${action} script "${scriptId}": the stub did not answer with JSON${cutOff}: ${trimmed.slice(0, 200)}`
    );
  }
  if (typeof ack !== 'object' || ack === null || (ack as { ok?: unknown }).ok !== true) {
    const reason = (ack as { error?: unknown } | null)?.error;
    throw new Error(
      `ai-stub: cannot ${action} script "${scriptId}": the stub reported failure: ` +
        `${typeof reason === 'string' ? reason : trimmed.slice(0, 200)}`
    );
  }
  return ack as AdminAck;
}

/** Register (or replace) the script `spec.id`. Throws when the stub does not acknowledge it. */
export async function scriptAi(integrationTest: IntegrationTest, spec: AiScript): Promise<void> {
  assertScriptId(spec.id, 'register');
  await callAdmin(integrationTest, 'register', spec.id, {
    method: 'PUT',
    path: `/__admin/scripts/${encodeURIComponent(spec.id)}`,
    body: adminBodyFor(spec),
  });
}

/** Remove the script `id` and its recorded calls. Throws when the stub does not acknowledge it. */
export async function clearAiScript(integrationTest: IntegrationTest, id: string): Promise<void> {
  assertScriptId(id, 'clear');
  await callAdmin(integrationTest, 'clear', id, {
    method: 'DELETE',
    path: `/__admin/scripts/${encodeURIComponent(id)}`,
  });
}

/**
 * The requests the stub answered with script `id`, oldest first (bounded per script by the stub). Read them
 * BEFORE clearing the script: clearing drops the records.
 */
export async function getAiCalls(integrationTest: IntegrationTest, id: string): Promise<AiCall[]> {
  assertScriptId(id, 'read calls of');
  const ack = await callAdmin(integrationTest, 'read calls of', id, {
    method: 'GET',
    path: `/__admin/calls?scriptId=${encodeURIComponent(id)}`,
  });
  if (!Array.isArray(ack.calls)) {
    throw new TypeError(`ai-stub: cannot read calls of script "${id}": the acknowledgement has no calls array`);
  }
  return ack.calls as AiCall[];
}

/**
 * Register `spec`, run `fn`, and ALWAYS remove the script afterwards, whether `fn` passed, threw, or the
 * registration itself failed (an unacknowledged registration may still have been stored). If `fn` (or the
 * registration) threw, that error is the one reported and a failure to clear is only logged; if `fn`
 * succeeded and the clear fails, the clear error is thrown, because a leftover script could answer a later
 * request.
 */
export async function withAiScript<T>(
  integrationTest: IntegrationTest,
  spec: AiScript,
  fn: () => Promise<T>
): Promise<T> {
  let outcome: { failed: false; value: T } | { failed: true; error: unknown };
  try {
    await scriptAi(integrationTest, spec);
    outcome = { failed: false, value: await fn() };
  } catch (error) {
    outcome = { failed: true, error };
  }

  try {
    await clearAiScript(integrationTest, spec.id);
  } catch (clearError) {
    if (!outcome.failed) throw clearError;
    console.warn(`ai-stub: script "${spec.id}" could not be cleared after a failure: ${String(clearError)}`);
  }

  if (outcome.failed) throw outcome.error;
  return outcome.value;
}
