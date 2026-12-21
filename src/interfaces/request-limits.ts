/**
 * Request input limits (GitHub issue #318, OpenSpec change cap-request-body-and-intent-length; GitHub issue #345,
 * OpenSpec change bound-mcp-ingest-session-and-query-length).
 *
 * The knowledge-base content limits and the request body cap derived from them live here together, so the ingest's
 * content check and the HTTP server's body cap read one value and cannot drift apart. The content check itself is here
 * too, so the REST and the MCP ingest apply one rule; so are the sessionId and knowledge query limits.
 */
import { parsePositiveIntEnv } from '../core/env-parse';
import {
  contentHoldsNulMessage,
  contentTooLargeMessage,
  envValueBytes,
  isJobIngestionMode,
  JOB_CONTENT_MAX_BYTES,
  uriHoldsNulMessage,
} from '../core/knowledge-ingestion-limits';

const DEFAULT_KNOWLEDGE_CONTENT_MIN_LENGTH = 50;
const DEFAULT_KNOWLEDGE_CONTENT_MAX_LENGTH = 10_485_760;

/**
 * The most bytes a valid JSON encoder writes for one character (UTF-16 code unit) of a string: the `\uXXXX` escape.
 * Python's json.dumps writes it for every non-ASCII character by default, and Go's encoding/json for `<`, `>` and `&`.
 */
const MAX_JSON_BYTES_PER_CHARACTER = 6;

/**
 * Room for the rest of an ingest body: the uri, the metadata, the keys and any whitespace. It is a bound on them, not
 * only headroom: neither field has a size limit of its own, so their share of the body is limited to this (design D1,
 * review finding CR-001).
 */
const BODY_ENVELOPE_BYTES = 1_048_576;

/**
 * The knowledge-base ingest's content length bounds, in characters (JavaScript string length), from
 * KNOWLEDGE_CONTENT_MIN_LENGTH and KNOWLEDGE_CONTENT_MAX_LENGTH (set by the chart from knowledge.validation). An unset
 * or invalid value keeps its default; a maximum that is not above the minimum falls back to the default maximum.
 */
export function knowledgeContentLimits(env: NodeJS.ProcessEnv = process.env): { min: number; max: number } {
  const min = parsePositiveIntEnv(env.KNOWLEDGE_CONTENT_MIN_LENGTH, DEFAULT_KNOWLEDGE_CONTENT_MIN_LENGTH);
  const maxFromEnv = parsePositiveIntEnv(env.KNOWLEDGE_CONTENT_MAX_LENGTH, DEFAULT_KNOWLEDGE_CONTENT_MAX_LENGTH);
  return { min, max: maxFromEnv > min ? maxFromEnv : DEFAULT_KNOWLEDGE_CONTENT_MAX_LENGTH };
}

/**
 * The cap on every POST and PUT body, in bytes: 6 × the maximum content length + 1 MiB (63,963,136 bytes with the
 * defaults). A knowledge-base ingest at its maximum content length fits under it however its JSON encoder wrote the
 * content, provided its uri, metadata and JSON framing together take at most 1 MiB (BODY_ENVELOPE_BYTES); larger ones
 * get the 413 (design D1). It follows the content limit, so raising that limit raises the cap.
 */
export function requestBodyLimitBytes(env: NodeJS.ProcessEnv = process.env): number {
  return knowledgeContentLimits(env).max * MAX_JSON_BYTES_PER_CHARACTER + BODY_ENVELOPE_BYTES;
}

/**
 * The longest `sessionId` resolveIntent and dispatchIntent accept: 256 characters (JavaScript string length) as received
 * (GitHub issue #345, design D4). A sessionId is an opaque correlation id; 256 is several times a UUID or a ULID and
 * keeps the audit `session_id` btree index entry far below PostgreSQL's limit. Enforced in each tool's handler, not in
 * its input schema (unchanged), so the MCP tool and the REST route answer it the same way.
 */
export const MAX_SESSION_ID_LENGTH = 256;

/**
 * The JSON type of a value, for a log line that must not carry the value itself: 'array', 'null', or its `typeof`
 * (GitHub issue #345, design D7: a refused non-string `sessionId` is logged by type only).
 */
export function jsonTypeOf(value: unknown): string {
  if (Array.isArray(value)) return 'array';
  if (value === null) return 'null';
  return typeof value;
}

/**
 * The longest knowledge `query` askQueries and the manageKnowledge search accept: 2,000 characters (JavaScript string
 * length) as received, the intent's limit (GitHub issue #345, design D5). It applies to caller input only, in each
 * tool's handler; the searches the service runs itself (askQueries' sub-queries, resolveIntent's searches, the REST
 * ingest's duplicate check) call searchKnowledgeBase directly and are not subject to it.
 */
export const MAX_KNOWLEDGE_QUERY_LENGTH = 2000;

/**
 * The longest `intent` resolveIntent accepts: 2,000 characters (JavaScript string length) of the intent as received,
 * before trimming (GitHub issue #318, OpenSpec change cap-request-body-and-intent-length, design D3). The longest intent
 * in the repository's tests and docs is 852 characters. Enforced at the top of handleResolveIntentTool, not in
 * RESOLVE_INTENT_TOOL_INPUT_SCHEMA (unchanged), so the MCP tool and the REST route, which does not validate against
 * that schema, answer it the same way.
 *
 * Defined here, beside the other input limits, so toolInputForTrace can apply it: src/tools/intent-resolution.ts
 * imports this module, so importing it from there would be circular. intent-resolution.ts re-exports it (issue #345, D8).
 */
export const MAX_INTENT_LENGTH = 2000;

/** The marker a tool span records in place of a refused value: its length if it is a string, else its JSON type. */
function refusedMarker(value: unknown): string {
  return typeof value === 'string' ? `[refused: ${value.length} characters]` : `[refused: ${jsonTypeOf(value)}]`;
}

/** Whether resolveIntent and dispatchIntent refuse this `sessionId`: present, not null, and not a string of at most 256. */
const sessionIdRefused = (value: unknown): boolean =>
  value !== undefined && value !== null && (typeof value !== 'string' || value.length > MAX_SESSION_ID_LENGTH);
const intentRefused = (value: unknown): boolean => typeof value === 'string' && value.length > MAX_INTENT_LENGTH;
const knowledgeQueryRefused = (value: unknown): boolean => typeof value === 'string' && value.length > MAX_KNOWLEDGE_QUERY_LENGTH;

/**
 * For each tool, by its registered name, the fields its handler refuses under the input limits, and the rule that
 * refuses each. The names are written out: the tool modules import this one, so importing their name constants here
 * would be circular (tests/unit/interfaces/tool-input-for-trace.test.ts pins that they match).
 */
const REFUSED_FIELDS_BY_TOOL: Readonly<Record<string, Readonly<Record<string, (value: unknown) => boolean>>>> = {
  resolveIntent: { sessionId: sessionIdRefused, intent: intentRefused },
  dispatchIntent: { sessionId: sessionIdRefused },
  askQueries: { query: knowledgeQueryRefused },
  manageKnowledge: { query: knowledgeQueryRefused },
};

/**
 * The input a tool span records for a call of `toolName` with `args` (GitHub issue #345, design D8, review finding
 * CR-001): a shallow copy of `args` in which each value the tool will refuse under the input limits is replaced by a
 * marker carrying only its length or JSON type, `[refused: 257 characters]` or `[refused: array]`. No part of the value
 * is kept, so a value the handler never echoes or logs is not exported in a trace either.
 *
 * - resolveIntent: a `sessionId` that is present, not null, and either not a string or over MAX_SESSION_ID_LENGTH (256);
 *   an `intent` over MAX_INTENT_LENGTH (2,000).
 * - dispatchIntent: `sessionId`, by the same rule.
 * - askQueries and manageKnowledge: a `query` over MAX_KNOWLEDGE_QUERY_LENGTH (2,000). For manageKnowledge only the
 *   search reads it; an over-long one is replaced whatever the operation.
 *
 * Every other value, field and tool is copied unchanged. `args` is never changed. Arguments that are not a plain object
 * (undefined, null, a primitive, an array) are returned as they are. withToolTracing caps whatever is recorded at
 * 65,536 characters.
 */
export function toolInputForTrace(toolName: string, args: unknown): unknown {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return args;
  const copy: Record<string, unknown> = { ...(args as Record<string, unknown>) };
  const refusedFields = Object.hasOwn(REFUSED_FIELDS_BY_TOOL, toolName) ? REFUSED_FIELDS_BY_TOOL[toolName] : {};
  for (const [field, isRefused] of Object.entries(refusedFields)) {
    if (Object.hasOwn(copy, field) && isRefused(copy[field])) copy[field] = refusedMarker(copy[field]);
  }
  return copy;
}

/** Why the shared ingest checks refused a request: REST's 400 code, message and details, unchanged. */
export interface KnowledgeContentLengthError {
  code: 'INVALID_CONTENT';
  message: string;
  details:
    | { contentLength: number; minLength: number }
    | { contentLength: number; maxLength: number }
    | { contentLength: number; contentNulIndex: number }
    | { contentLength: number; uriNulIndex: number }
    | { contentLength: number; contentBytes: number; maxBytes: number };
}

/**
 * The knowledge-base content rule, shared by the REST and the MCP ingest (GitHub issue #345, design D1): at least the minimum
 * after trimming, at most the maximum as received, both from `knowledgeContentLimits`. The minimum is checked first, as REST
 * always has. In Job mode (`KNOWLEDGE_INGESTION_MODE=job`) the Job carries the content in one environment value, so two more
 * rules run after the character rules: no U+0000, which an environment cannot hold (GitHub issue #629), and at most 131,043
 * bytes, because the kernel limits that string to 131,072 bytes in all and a pod over it cannot start (GitHub issue #617,
 * design D1). The bytes are UTF-8 bytes of the value as the Job writes it, each `$` twice (GitHub issue #712). Content over
 * the character maximum gets the character message. Direct mode has neither rule. Returns null for content within the bounds;
 * otherwise the error, whose `contentLength` is the content's length as received. No error holds any part of the content.
 */
export function checkKnowledgeContentLength(content: string, env: NodeJS.ProcessEnv = process.env): KnowledgeContentLengthError | null {
  const { min, max } = knowledgeContentLimits(env);
  if (content.trim().length < min) {
    return {
      code: 'INVALID_CONTENT',
      message: `Content must be at least ${min} characters`,
      details: { contentLength: content.length, minLength: min },
    };
  }
  if (content.length > max) {
    return {
      code: 'INVALID_CONTENT',
      message: `Content must not exceed ${max} characters`,
      details: { contentLength: content.length, maxLength: max },
    };
  }
  if (isJobIngestionMode(env)) {
    const contentNulIndex = content.indexOf('\u0000');
    if (contentNulIndex !== -1) {
      return { code: 'INVALID_CONTENT', message: contentHoldsNulMessage(), details: { contentLength: content.length, contentNulIndex } };
    }
    const contentBytes = envValueBytes(content);
    if (contentBytes > JOB_CONTENT_MAX_BYTES) {
      return {
        code: 'INVALID_CONTENT',
        message: contentTooLargeMessage(JOB_CONTENT_MAX_BYTES),
        details: { contentLength: content.length, contentBytes, maxBytes: JOB_CONTENT_MAX_BYTES },
      };
    }
  }
  return null;
}

/**
 * What REST and the MCP ingest check before anything else looks at the request: the content rule above and, in Job mode, a uri
 * without U+0000, which the Job's environment cannot hold either (GitHub issue #629). The uri is checked here, and not only by
 * the Job runner, so that the frontmatter check and the duplicate search cannot answer first, with a text that repeats it or
 * without naming the cause (review CR-001). No error holds any part of the request.
 */
export function checkKnowledgeIngestRequest(uri: string, content: string, env: NodeJS.ProcessEnv = process.env): KnowledgeContentLengthError | null {
  const contentError = checkKnowledgeContentLength(content, env);
  if (contentError) return contentError;
  const uriNulIndex = isJobIngestionMode(env) ? uri.indexOf('\u0000') : -1;
  if (uriNulIndex === -1) return null;
  return { code: 'INVALID_CONTENT', message: uriHoldsNulMessage(), details: { contentLength: content.length, uriNulIndex } };
}
