/**
 * A stateful in-memory fake of the agentic-tools plugin calls that the knowledge ingest and the
 * cutover reconciler make (OpenSpec change reconcile-stuck-kb-cutover, design D9).
 *
 * It sits on the plugin registry through `usePluginHandler` (vector-plugin-stub.ts), so the real
 * ingest, the real `setChunksLifecycleState` and the real reconciler run against it. It models:
 * `vector_query` with `must` / `must_not` match filters and a limit, and, for a request that carries
 * `offset`, Qdrant's scroll paging as measured on v1.15.5 (GitHub issue #266, OpenSpec change
 * page-the-cutover-reconciler-scan: id order, an inclusive offset, `nextOffset` the id the next page
 * starts at or `null`), `vector_get`, `vector_store` (plain upsert, or insert-if-absent whose check
 * and write have no `await` between them, like the plugin's per-point lock), `vector_delete`,
 * `vector_list` (every point, unfiltered), `knowledge_chunk` (a fixed 6-character chunker whose checksum, like the plugin's, is the SHA-256 of
 * the chunk's text: GitHub issue #264) and `collection_initialize`. Everything a test
 * must assert on is recorded: every write with whether it overwrote a point, every delete, every
 * query. `paging` makes `vector_query` answer as a plugin built before paging does, or as one that
 * ignores `offset`; `rewriteQuery` scripts any other answer. Timing is controlled with `hold`, a
 * gate that keeps matching calls waiting until released, never by sleeping, so an interleaving is
 * the same on every run.
 *
 * It also models the plugin's lifecycle write guard (GitHub issue #263, OpenSpec change
 * make-kb-lifecycle-flips-conditional): a `vector_query` that carries `guard` (a key) answers with
 * the key's current `guardToken` beside `data`; a `vector_store` that carries `guard: { key, token }`
 * is stored only while that token is still the key's current one, and then the key gets a new token,
 * returned as `data.guardToken`; otherwise nothing is stored and the answer is `stored: false`. The
 * check and the write have no `await` between them, like the plugin's per-key lock. `guards('none')`
 * answers like a plugin built before the guard (it ignores `guard`), `rotateGuards()` replaces
 * every token, as a plugin restart or a second plugin pod would, and `staleGuardsOn` makes matching
 * guarded writes lose the race to an unseen writer.
 *
 * And the plugin's payload-only update (GitHub issue #278, OpenSpec change
 * stop-lifecycle-flips-recreating-deleted-chunks): `vector_update_payload` replaces the payload of a
 * point that exists, keeps its vector, and never creates one: for a missing point it answers
 * `updated: false` and writes nothing (Qdrant's overwrite-payload answers 404, measured on v1.15.5).
 * With `guard` it follows the guard as `vector_store` does, except that a refusal answers
 * `{ updated: false, refused: true }` and the key gets a new token whenever the token was current,
 * whether or not the point existed. A plugin that predates the tool answers `UNKNOWN_TOOL` and does
 * nothing: under `guards('none')` and for the writes of `guards('reads-only')` (both older than the
 * guard, so older than this tool), and under `payloadUpdates('unknown-tool')` (a plugin that has the
 * guard but not this tool). `payloadUpdates('ignores-guard')` answers a guarded update without the
 * guard's fields after writing it, which no released plugin does: it reaches the server's handling
 * of a write made without the guard. `vector_delete_all` and `collection_stats` serve the
 * `deleteAll` operation.
 *
 * `interleave` runs several operations one plugin call at a time, in an order the test writes down
 * (GitHub issue #283, OpenSpec change close-concurrent-cutover-two-active): two ingests of one uri
 * whose claims, stores, cutover reads and flips alternate exactly as a script says, which `hold`
 * cannot express for more than a few calls.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { pluginFail, pluginOk, usePluginHandler } from './vector-plugin-stub';
import type { InvokeResponse } from '../../../../src/core/plugin-types';

export type Payload = Record<string, unknown>;
export interface Chunk {
  id: string;
  payload: Payload;
}

export const CHUNK_SIZE = 6;

/** The id the fake's chunker gives a chunk, and the one `buildVersion` gives, so they agree. */
export const chunkIdOf = (uri: string, version: number, index: number): string => `${uri}#v${version}#${index}`;

export interface VersionSpec {
  /** `totalChunks` every stored chunk of the version claims. Default 3. */
  total?: number;
  /** The chunk indexes actually stored. Default: 0 .. total-1 (a complete version). */
  indexes?: number[];
  /** The lifecycle state of every stored chunk. `'none'` omits the field (a legacy chunk counts as active). Default 'active'. */
  state?: 'active' | 'retired' | 'none';
  /** Overrides `state` for one chunk index. */
  stateOf?: (index: number) => 'active' | 'retired' | 'none';
  /** `ingestedAt` of every chunk; `null` omits the field. Default: a fixed time long ago. */
  ingestedAt?: string | null;
  /** Omit the `version` field, as a chunk written before versioning (it counts as version 1). */
  legacy?: boolean;
}

/** The chunks of one stored version of a uri, as `vector_query` returns them (pure: no fake needed). */
export function buildVersion(uri: string, version: number, spec: VersionSpec = {}): Chunk[] {
  const total = spec.total ?? 3;
  const indexes = spec.indexes ?? Array.from({ length: total }, (_, index) => index);
  return indexes.map((index) => {
    const state = spec.stateOf ? spec.stateOf(index) : (spec.state ?? 'active');
    const payload: Payload = {
      content: `v${version} chunk ${index}`,
      uri,
      metadata: {},
      checksum: `sum-${version}-${index}`,
      chunkIndex: index,
      totalChunks: total,
    };
    if (!spec.legacy) payload.version = version;
    if (state !== 'none') payload.lifecycleState = state;
    if (spec.ingestedAt !== null) payload.ingestedAt = spec.ingestedAt ?? '2026-01-01T00:00:00.000Z';
    return { id: chunkIdOf(uri, version, index), payload };
  });
}

interface Point {
  id: string;
  vector: number[];
  payload: Payload;
}

export interface WriteRecord {
  id: string;
  payload: Payload;
  /** The tool that made the write: an upsert (`vector_store`) or a payload-only update of an existing point (`vector_update_payload`). */
  via: 'vector_store' | 'vector_update_payload';
  ifAbsent: boolean;
  /** The write carried a guard (and the guard let it through: a refused write is in `refusedWrites`). */
  guarded: boolean;
  /** A point with this id existed when the write ran. */
  overwrote: boolean;
  previousPayload?: Payload;
}

/** A guarded `vector_store` the guard refused: nothing was stored. */
export interface RefusedWriteRecord {
  id: string;
  payload: Payload;
  key: string;
}

/**
 * How the fake treats a `guard` input:
 * - `'honored'` (default): as the plugin does since the guard exists.
 * - `'none'`: as a plugin built before the guard: `guard` is ignored, no `guardToken`, no `stored`.
 * - `'reads-only'`: the overlap of a plugin rolling update, where reads reach the newer pod (a
 *   `guardToken`) and writes the older one (`guard` ignored, no `stored`).
 */
export type GuardMode = 'honored' | 'none' | 'reads-only';

/**
 * How the fake answers `vector_update_payload` while the guard is honored:
 * - `'supported'` (default): as the plugin does since the tool exists.
 * - `'unknown-tool'`: a plugin that has the guard but predates the tool: `UNKNOWN_TOOL`, nothing written.
 * - `'ignores-guard'`: the update is made, and a guarded one is answered without `guardToken` or `refused`
 *   (no released plugin does this; it reaches the server's handling of a write made without the guard).
 */
export type PayloadUpdateMode = 'supported' | 'unknown-tool' | 'ignores-guard';

/** A `vector_update_payload` whose point did not exist: nothing was written or created. */
export interface MissingUpdateRecord {
  id: string;
  payload: Payload;
  guarded: boolean;
}

type Condition = { key: string; match: { value: unknown } };
export interface QueryFilter {
  must?: Condition[];
  must_not?: Condition[];
}

type CallArgs = Record<string, unknown>;

/**
 * How `vector_query` answers a request that carries `offset`:
 * - `'qdrant'` (default): Qdrant's scroll paging, as measured on v1.15.5.
 * - `'none'`: a plugin built before paging: it ignores `offset` and returns no `nextOffset`.
 * - `'ignores-offset'`: a broken plugin that returns Qdrant's cursor but always the first page.
 */
export type PagingMode = 'qdrant' | 'none' | 'ignores-offset';

export interface QueryRecord {
  filter: QueryFilter;
  limit: number;
  /** Present only when the request carried `offset`. */
  offset?: unknown;
  /** Present only when the request carried `guard`. */
  guard?: unknown;
}

/** A successful `vector_query` answer that carries a continuation, as the paging plugin returns it. */
export function pagedOk(data: Chunk[], nextOffset: unknown): InvokeResponse {
  return { sessionId: 's1', success: true, result: { success: true, data, message: `Found ${data.length} documents`, nextOffset }, state: {} };
}

interface Failure {
  tool: string;
  when: (args: CallArgs) => boolean;
  message: string;
  /** 'invoke': the plugin call fails. 'tool': the call succeeds and the tool result says `success: false`. */
  kind: 'invoke' | 'tool';
  once: boolean;
  used: boolean;
}

export interface Hold {
  /** Resolves when the first matching call has arrived and is waiting. */
  reached: Promise<void>;
  /** Lets every waiting and later matching call through. */
  release: () => void;
}

/** A plugin call that `interleave` let through: which operation made it, the tool, and the point id it named. */
export interface TurnRecord {
  operation: string;
  tool: string;
  id?: string;
}

/** Tools that neither read nor write the store: an interleaved operation's calls of them never wait for a turn. */
const STATELESS_TOOLS = new Set(['knowledge_chunk', 'collection_initialize']);

/** Let every pending promise callback run (a macrotask turn comes after all of them). */
const settleCallbacks = () => new Promise<void>((resolve) => setImmediate(resolve));

export function installKnowledgeStoreFake() {
  const store = new Map<string, Point>();
  const writes: WriteRecord[] = [];
  const deletes: string[] = [];
  const queries: QueryRecord[] = [];
  let paging: PagingMode = 'qdrant';
  const rewrites: Array<{ when: (args: CallArgs) => boolean; rewrite: (answer: InvokeResponse, args: CallArgs, call: number) => InvokeResponse; calls: number }> = [];
  const failures: Failure[] = [];
  const holds: Array<{
    tools: string[];
    when: (args: CallArgs) => boolean;
    arrivals: number;
    releaseAfter?: number;
    open: Promise<void>;
    openGate: () => void;
    markReached: () => void;
  }> = [];
  let collectionMissing = false;
  let guardMode: GuardMode = 'honored';
  const refusedWrites: RefusedWriteRecord[] = [];
  const missingUpdates: MissingUpdateRecord[] = [];
  let payloadUpdateMode: PayloadUpdateMode = 'supported';
  /** How many `vector_delete_all` calls cleared the store. */
  let deleteAllCalls = 0;
  /** The current token of each guard key; a key that has none gets a fresh one when it is first read. */
  const guardTokens = new Map<string, string>();
  let guardEpoch = 0;
  let guardCounter = 0;
  /** Guarded writes that find their key written by "another operation" just before they are checked. */
  const staleWhen: Array<(args: CallArgs) => boolean> = [];
  const freshToken = () => `fake-${guardEpoch}-${++guardCounter}`;
  const currentToken = (key: string): string => {
    const token = guardTokens.get(key) ?? freshToken();
    guardTokens.set(key, token);
    return token;
  };
  const toolError = (message: string): InvokeResponse => ({ sessionId: 's1', success: true, result: { success: false, error: message, message }, state: {} });
  /** What every plugin answers for a tool it does not have (packages/agentic-tools/src/hooks/invoke.ts): nothing runs. */
  const unknownTool = (tool: string): InvokeResponse => ({
    sessionId: 's1',
    success: false,
    error: { code: 'UNKNOWN_TOOL', message: `Tool '${tool}' is not implemented` },
    state: {},
  });
  const isGuardInput = (guard: { key?: unknown; token?: unknown } | null | undefined): guard is { key: string; token: string } =>
    typeof guard === 'object' && guard !== null && typeof guard.key === 'string' && guard.key !== '' && typeof guard.token === 'string' && guard.token !== '';

  const matches =(payload: Payload, condition: Condition) => payload[condition.key] === condition.match.value;
  const passes = (payload: Payload, filter: QueryFilter) =>
    (filter.must ?? []).every((condition) => matches(payload, condition)) &&
    !(filter.must_not ?? []).some((condition) => matches(payload, condition));

  /** Wait at every gate that matches this call (the call is recorded as an arrival first). */
  const passHolds = async (tool: string, args: CallArgs): Promise<void> => {
    for (const hold of holds.filter((candidate) => candidate.tools.includes(tool) && candidate.when(args))) {
      hold.arrivals += 1;
      hold.markReached();
      if (hold.releaseAfter !== undefined && hold.arrivals >= hold.releaseAfter) hold.openGate();
      await hold.open;
    }
  };

  /** The injected failure for this call, if one matches (it is marked used). */
  const injectedFailure = (tool: string, args: CallArgs): InvokeResponse | undefined => {
    const failure = failures.find((candidate) => candidate.tool === tool && !(candidate.once && candidate.used) && candidate.when(args));
    if (!failure) return undefined;
    failure.used = true;
    return failure.kind === 'invoke'
      ? pluginFail(failure.message)
      : { sessionId: 's1', success: true, result: { success: false, error: failure.message, message: failure.message }, state: {} };
  };

  const answerQuery = (args: CallArgs): InvokeResponse => {
    const filter = args.filter as QueryFilter;
    const limit = args.limit as number;
    const paged = 'offset' in args;
    const guarded = 'guard' in args && guardMode !== 'none';
    queries.push({ filter, limit, ...(paged ? { offset: args.offset } : {}), ...('guard' in args ? { guard: args.guard } : {}) });
    if (collectionMissing) return pluginFail('Not Found');
    const matching = [...store.values()].filter((point) => passes(point.payload, filter));
    const toChunk = (point: Point): Chunk => ({ id: point.id, payload: structuredClone(point.payload) });
    if (guarded) {
      // The plugin refuses what it cannot honor instead of ignoring it: a key that is not a non-empty string, or a paged read.
      if (typeof args.guard !== 'string' || args.guard === '') return toolError('guard must be a non-empty string');
      if (paged) return toolError('guard cannot be combined with offset');
      return { sessionId: 's1', success: true, result: { success: true, data: matching.slice(0, limit).map(toChunk), guardToken: currentToken(args.guard) }, state: {} };
    }
    if (!paged || paging === 'none') {
      // A request without `offset`, or a plugin that predates paging (it ignores `offset`): one page, no `nextOffset`.
      return pluginOk(matching.slice(0, limit).map(toChunk));
    }
    // Qdrant's scroll: id order, the page starts at the first id >= `offset`, and the cursor is the first id of the next page.
    const ordered = matching.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
    const cursor = paging === 'ignores-offset' ? null : (args.offset as string | null);
    const start = cursor === null ? 0 : ordered.findIndex((point) => point.id >= cursor);
    const from = start === -1 ? ordered.length : start;
    const next = ordered[from + limit];
    return pagedOk(ordered.slice(from, from + limit).map(toChunk), next ? next.id : null);
  };

  /** The operation a call belongs to, while `interleave` runs it. */
  const operation = new AsyncLocalStorage<string>();
  /** The call each interleaved operation is waiting to make, by operation name. */
  const waiting = new Map<string, { tool: string; args: CallArgs; go: () => void }>();
  const turns: TurnRecord[] = [];
  /** Wait for this call's turn if an interleaved operation makes it; any other call goes straight on. */
  const awaitTurn = (tool: string, args: CallArgs): Promise<void> | undefined => {
    const name = operation.getStore();
    if (name === undefined || STATELESS_TOOLS.has(tool)) return undefined;
    return new Promise<void>((go) => {
      waiting.set(name, { tool, args, go });
    });
  };

  const handler = async (_plugin: string, tool: string, args: CallArgs): Promise<InvokeResponse> => {
    const turn = awaitTurn(tool, args);
    if (turn) await turn;
    await passHolds(tool, args);

    const failed = injectedFailure(tool, args);
    if (failed) return failed;

    switch (tool) {
      case 'vector_query': {
        const answer = answerQuery(args);
        const rewrite = rewrites.find((candidate) => candidate.when(args));
        if (!rewrite) return answer;
        rewrite.calls += 1;
        return rewrite.rewrite(answer, args, rewrite.calls);
      }
      case 'vector_get': {
        const point = store.get(args.id as string);
        // The real tool answers a missing point with `data: null`.
        return pluginOk(point ? { id: point.id, payload: structuredClone(point.payload), vector: point.vector } : null);
      }
      case 'vector_store': {
        const id = args.id as string;
        const payload = structuredClone(args.payload as Payload);
        const existing = store.get(id);
        const ifAbsent = args.ifAbsent === true;
        const guard = guardMode === 'honored' ? (args.guard as { key?: unknown; token?: unknown } | undefined) : undefined;
        // No `await` between the check and the write: that is what the plugin's per-point lock gives an `ifAbsent` call,
        // and its per-key lock a guarded one.
        if (ifAbsent && existing) return pluginOk({ id, created: false });
        if (guard !== undefined) {
          if (typeof guard !== 'object' || guard === null || typeof guard.key !== 'string' || guard.key === '' || typeof guard.token !== 'string' || guard.token === '') {
            return toolError('guard must be an object with a non-empty string key and token');
          }
          if (ifAbsent) return toolError('guard cannot be combined with ifAbsent');
          if (staleWhen.some((when) => when(args))) guardTokens.set(guard.key, freshToken());
          if (guardTokens.get(guard.key) !== guard.token) {
            refusedWrites.push({ id, payload, key: guard.key });
            return pluginOk({ id, stored: false });
          }
        }
        store.set(id, { id, vector: args.embedding as number[], payload });
        writes.push({ id, payload, via: 'vector_store', ifAbsent, guarded: guard !== undefined, overwrote: existing !== undefined, previousPayload: existing && structuredClone(existing.payload) });
        if (guard !== undefined) {
          const next = freshToken();
          guardTokens.set(guard.key as string, next);
          return pluginOk({ id, stored: true, guardToken: next });
        }
        return pluginOk(ifAbsent ? { id, created: true } : { id });
      }
      case 'vector_update_payload': {
        // A plugin older than the guard (and the older pod of a rolling update) is older than this tool too.
        if (guardMode !== 'honored' || payloadUpdateMode === 'unknown-tool') return unknownTool(tool);
        const id = args.id as string;
        const payload = structuredClone(args.payload as Payload);
        const guard = args.guard as { key?: unknown; token?: unknown } | null | undefined;
        const guarded = guard !== undefined && payloadUpdateMode !== 'ignores-guard';
        // No `await` from here to the answer: the plugin's per-key lock makes the token check, the update and
        // the new token one step, and Qdrant checks that the point exists when it applies the update.
        if (guarded) {
          if (!isGuardInput(guard)) return toolError('guard must be an object with a non-empty string key and token');
          if (staleWhen.some((when) => when(args))) guardTokens.set(guard.key, freshToken());
          if (guardTokens.get(guard.key) !== guard.token) {
            refusedWrites.push({ id, payload, key: guard.key });
            return pluginOk({ id, updated: false, refused: true });
          }
        }
        const existing = store.get(id);
        if (existing) {
          writes.push({ id, payload, via: 'vector_update_payload', ifAbsent: false, guarded, overwrote: true, previousPayload: structuredClone(existing.payload) });
          existing.payload = payload;
        } else {
          missingUpdates.push({ id, payload, guarded });
        }
        if (guarded && isGuardInput(guard)) {
          const next = freshToken();
          guardTokens.set(guard.key, next);
          return pluginOk({ id, updated: existing !== undefined, guardToken: next });
        }
        return pluginOk({ id, updated: existing !== undefined });
      }
      case 'vector_list':
        // Every stored point: the fake does not apply the tool's filter, which no test here depends on.
        return pluginOk([...store.values()].map((point) => ({ id: point.id, payload: structuredClone(point.payload) })));
      case 'vector_delete':
        deletes.push(args.id as string);
        store.delete(args.id as string);
        return pluginOk({ id: args.id });
      case 'vector_delete_all':
        deleteAllCalls += 1;
        deletes.push(...store.keys());
        store.clear();
        return pluginOk({ collection: args.collection });
      case 'collection_stats':
        return pluginOk({ pointsCount: store.size, vectorSize: 3, status: 'green', exists: true });
      case 'knowledge_chunk': {
        const pieces = (args.content as string).match(/[\s\S]{1,6}/g) ?? [];
        return pluginOk({
          chunks: pieces.map((content, chunkIndex) => ({
            id: chunkIdOf(args.uri as string, args.version as number, chunkIndex),
            content,
            chunkIndex,
            totalChunks: pieces.length,
            // The SHA-256 of the chunk's text, as the plugin's chunker gives it (GitHub issue #264).
            checksum: createHash('sha256').update(content).digest('hex'),
          })),
          totalChunks: pieces.length,
          uri: args.uri,
        });
      }
      case 'collection_initialize':
        return pluginOk({});
      default:
        throw new Error(`Unexpected plugin tool invocation: ${tool}`);
    }
  };

  const spy = usePluginHandler(handler);

  /**
   * Run `operations` one plugin call at a time, in the order `script` gives (GitHub issue #283). Each
   * step is `'<operation>'` or `'<operation> <tool>'`: that operation makes its next call that reads or
   * writes the store (`knowledge_chunk` and `collection_initialize` never wait), the call is answered,
   * and the step ends once the operation is waiting for its next turn or has finished. A step whose
   * tool is not the call the operation is waiting to make throws, so a script cannot silently drift
   * from the code. A step that names a finished operation does nothing, so one script can drive code
   * that needs fewer calls. After the script, the operations that are still running take one call
   * each in turn, in the order of `operations`, until all have finished. Every call let through is in
   * `turns`. Resolves with each operation's result, by name; an operation that throws rejects it.
   */
  const interleave = async <T>(operations: Record<string, () => Promise<T>>, script: string[]): Promise<Record<string, T>> => {
    const names = Object.keys(operations);
    const results: Record<string, T> = {};
    const finished = new Set<string>();
    let failure: { error: unknown } | undefined;
    for (const name of names) {
      operation.run(name, () => {
        void operations[name]().then(
          (result) => {
            results[name] = result;
            finished.add(name);
          },
          (error: unknown) => {
            failure ??= { error };
            finished.add(name);
          }
        );
      });
    }
    /** Until every operation waits for a turn or has finished. Nothing between two plugin calls waits for a timer, so a few macrotask turns are plenty. */
    const settle = async () => {
      const stuck = () => names.filter((name) => !finished.has(name) && !waiting.has(name));
      for (let round = 0; round < 5 && stuck().length > 0; round++) await settleCallbacks();
      if (stuck().length > 0) throw new Error(`interleave: ${stuck().join(', ')} neither waits for a plugin call nor has finished`);
    };
    const step = async (name: string, tool?: string) => {
      if (!(name in operations)) throw new Error(`interleave: no operation ${name}`);
      if (finished.has(name)) return;
      const call = waiting.get(name)!;
      if (tool !== undefined && call.tool !== tool) throw new Error(`interleave: the next call of ${name} is ${call.tool}, not ${tool} (turn ${turns.length + 1})`);
      waiting.delete(name);
      turns.push({ operation: name, tool: call.tool, ...(typeof call.args.id === 'string' ? { id: call.args.id } : {}) });
      call.go();
      await settle();
    };

    await settle();
    for (const entry of script) {
      const [name, tool] = entry.split(' ');
      await step(name, tool);
    }
    while (finished.size < names.length) {
      for (const name of names) await step(name);
    }
    if (failure) throw failure.error;
    return results;
  };

  return {
    store,
    writes,
    refusedWrites,
    interleave,
    /** The calls `interleave` let through, in order. */
    turns,
    /** `vector_update_payload` calls whose point did not exist: nothing was written for them. */
    missingUpdates,
    deletes,
    queries,
    spy,
    /** How many `vector_delete_all` calls cleared the store. */
    get deleteAllCalls(): number {
      return deleteAllCalls;
    },
    /** How `guard` inputs are treated (see `GuardMode`); it can change between two calls. */
    guards(mode: GuardMode): void {
      guardMode = mode;
    },
    /** How `vector_update_payload` is answered while the guard is honored (see `PayloadUpdateMode`); it can change between two calls. */
    payloadUpdates(mode: PayloadUpdateMode): void {
      payloadUpdateMode = mode;
    },
    /** The ids of the points still stored for `uri`, sorted. */
    pointsOf(uri: string): string[] {
      return [...store.values()]
        .filter((point) => point.payload.uri === uri)
        .map((point) => point.id)
        .sort((a, b) => a.localeCompare(b));
    },
    /** Give every guard key a new token, as a plugin restart or a second plugin pod would: every token handed out so far is stale. */
    rotateGuards(): void {
      guardEpoch += 1;
      guardTokens.clear();
    },
    /**
     * Make every matching guarded `vector_store` find its key's token replaced just before it is
     * checked, as if another lifecycle operation had written the key in between: it is refused.
     */
    staleGuardsOn(when: (args: CallArgs) => boolean): void {
      staleWhen.push(when);
    },
    /** Put chunks into the store as already-stored points (a state to be repaired). */
    seed(chunks: Chunk[]): void {
      for (const chunk of chunks) store.set(chunk.id, { id: chunk.id, vector: [0.1, 0.2, 0.3], payload: structuredClone(chunk.payload) });
    },
    /** How `vector_query` answers a request that carries `offset` (see `PagingMode`); it can change between two calls. */
    paging(mode: PagingMode): void {
      paging = mode;
    },
    /**
     * Replace the answer to matching `vector_query` calls: `rewrite` gets what the fake would have
     * answered (the call is recorded and the store is read as usual), the call's arguments and how
     * many matching calls there have been, counting this one.
     */
    rewriteQuery(when: (args: CallArgs) => boolean, rewrite: (answer: InvokeResponse, args: CallArgs, call: number) => InvokeResponse): void {
      rewrites.push({ when, rewrite, calls: 0 });
    },
    /** Make every `vector_query` answer as a missing collection does. */
    missingCollection(): void {
      collectionMissing = true;
    },
    /** Make matching calls of `tool` fail (once by default). */
    failOn(tool: string, when: (args: CallArgs) => boolean, message: string, options: { kind?: 'invoke' | 'tool'; once?: boolean } = {}): void {
      failures.push({ tool, when, message, kind: options.kind ?? 'invoke', once: options.once ?? false, used: false });
    },
    /**
     * Keep matching calls of `tool` (or of any of several tools) waiting until `release()` is called
     * or, with `releaseAfter`, until that many matching calls have arrived.
     */
    hold(tool: string | string[], options: { when?: (args: CallArgs) => boolean; releaseAfter?: number } = {}): Hold {
      let openGate!: () => void;
      let markReached!: () => void;
      const open = new Promise<void>((resolve) => {
        openGate = resolve;
      });
      const reached = new Promise<void>((resolve) => {
        markReached = resolve;
      });
      holds.push({ tools: Array.isArray(tool) ? tool : [tool], when: options.when ?? (() => true), arrivals: 0, releaseAfter: options.releaseAfter, open, openGate, markReached });
      return { reached, release: openGate };
    },
    /** The versions of `uri` that have at least one chunk whose `lifecycleState` is not retired (a missing state counts as active). */
    activeVersions(uri: string): number[] {
      const versions = [...store.values()]
        .filter((point) => point.payload.uri === uri && point.payload.lifecycleState !== 'retired')
        .map((point) => (point.payload.version as number | undefined) ?? 1);
      return [...new Set(versions)].sort((a, b) => a - b);
    },
  };
}

export type KnowledgeStoreFake = ReturnType<typeof installKnowledgeStoreFake>;
