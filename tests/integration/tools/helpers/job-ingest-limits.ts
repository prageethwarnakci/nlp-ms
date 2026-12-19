/**
 * Documents, requests and Job reads for the Job-mode content byte limit tests
 * (GitHub #617, OpenSpec change ingest-job-content-byte-limit; used by tests/integration/tools/manage-knowledge.test.ts).
 *
 * Every document is generated here, never read from a fixture file, and the generator checks the exact UTF-8 byte
 * length it was asked for with Buffer.byteLength and throws when it is off, so a wrong generator fails the test loudly
 * instead of testing a different size than the one named.
 *
 * The numbers are the ones measured on the test cluster and recorded in the OpenSpec change (design.md D1, D2):
 * one environment string takes at most 131,072 bytes in all (`NAME=value` and its NUL), so the content (variable
 * KNOWLEDGE_INGESTION_CONTENT, 27 bytes) takes at most 131,043 bytes, and the metadata JSON (KNOWLEDGE_INGESTION_METADATA,
 * 28 bytes) at most 131,042; all annotations of one object together take at most 262,144 bytes.
 */

import { randomBytes } from 'node:crypto';
import * as http from 'node:http';
import { URL } from 'node:url';
import { HttpRestApiClient } from '../../helpers/http-client.js';
import type { IntegrationTest } from '../../helpers/test-base.js';
// The server's own bound of the annotation (design D2). Its module reads no environment when it is imported.
import { jobAnnotationBoundBytes } from '../../../../src/core/knowledge-ingestion-job.js';

/** The most bytes of content a Job-mode ingest accepts: 131,072 less `KNOWLEDGE_INGESTION_CONTENT`, the `=` and the NUL. */
export const JOB_CONTENT_MAX_BYTES = 131_043;
/** The most bytes of metadata JSON text a Job carries: 131,072 less `KNOWLEDGE_INGESTION_METADATA`, the `=` and the NUL. */
export const JOB_METADATA_MAX_BYTES = 131_042;
/** The most bytes all annotations of one Kubernetes object may total. */
export const ANNOTATION_MAX_BYTES = 262_144;
/**
 * How far above the real annotation (its value and its key) the server's bound may be before the bound counts as loose. Computed
 * from the annotation text itself, the bound is 1,041 bytes above it: its 1,024-byte margin, and the 17 bytes of the empty
 * `annotations` object that the annotation already holds and the bound adds once more (the annotation's newline and key cancel).
 * 4,096 leaves room for a Go version that writes a few characters differently, and fails loudly when a term of the bound drifts.
 */
export const ANNOTATION_BOUND_MAX_SLACK_BYTES = 4_096;

/** The key of the annotation the apply stores its copy of the Job under. It counts in the 262,144 bytes as well as its value. */
const LAST_APPLIED_ANNOTATION_KEY = 'kubectl.kubernetes.io/last-applied-configuration';

/** The namespace the chart installs into and the server creates its ingest Jobs in (KNOWLEDGE_INGESTION_NAMESPACE). */
const INGESTION_JOB_NAMESPACE = 'nlp-ms';

// ── Documents ───────────────────────────────────────────────────────────────

/** A token that is unique to one test run, safe in a uri and in Kubernetes names: the time in base 36, then six random hex digits. */
export function uniqueToken(): string {
  return `${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;
}

/**
 * A subject has its own title and its own sentences, so documents on two subjects do not look alike to the duplicate
 * search that REST runs before an ingest (it compares the first 500 characters with the stored chunks and refuses a
 * different uri whose chunks are 0.90 similar). `{n}` and `{k}` are replaced by numbers that change from paragraph to
 * paragraph, so no two paragraphs of one document are the same text.
 */
export interface Subject {
  title: string;
  sentences: readonly [string, string, string, string, string];
}

export const SUBJECTS = {
  saltMarsh: {
    title: 'Tidal salt marsh restoration field notes',
    sentences: [
      'The restoration crew re-cut {n} drainage channels across the tidal salt marsh before the autumn spring tides arrived.',
      'Cordgrass plugs were set out in rows {k} centimetres apart, and each row was staked so the flooding tide could not float the seedlings away.',
      'Salinity readings from the creek mouth stayed between {k} and {n} parts per thousand while the mudflat invertebrate survey continued.',
      'Migrating curlews and redshanks fed along the new creek banks, and the volunteers counted them at low water from the seawall path.',
      'The sediment pins showed the marsh surface rising by about {k} millimetres since the breach in the old embankment was opened.',
    ],
  },
  glacier: {
    title: 'Glacier mass balance survey log',
    sentences: [
      'The survey team drilled {n} ablation stakes into the glacier tongue and measured how far each stake had emerged from the ice since spring.',
      'Winter snow depth was probed along a transect {k} metres long, and the density of every probed layer was recorded in the field book.',
      'Meltwater discharge from the terminal stream peaked in the afternoon, and the gauge at the moraine bridge logged {k} cubic metres per second.',
      'The mass balance of the glacier was negative again, with the terminus retreating by roughly {n} metres compared with the previous summer.',
      'Crevasse patterns near the icefall were photographed from the ridge so that next year the flow velocity can be estimated from the displacement.',
    ],
  },
  bees: {
    title: 'Winter beekeeping hive management diary',
    sentences: [
      'Hive number {n} was weighed on the platform scale before dusk, and the winter stores of honey were estimated at {k} kilograms.',
      'The colony clustered tightly over the brood frames while the outside air stayed below freezing, and the beekeeper listened at the entrance for the low hum.',
      'Mouse guards were fitted to the entrances and the hive stands were levelled so that melting snow would not pool beneath the floorboards.',
      'Varroa counts from the sticky boards averaged {k} mites per week, so the treatment plan was moved forward by {n} days.',
      'Sugar fondant was laid directly above the cluster as a safety reserve, and the lids were strapped down against the gales.',
    ],
  },
  lighthouse: {
    title: 'Coastal lighthouse lamp room maintenance logbook',
    sentences: [
      'The lamp room of the lighthouse was cleaned on watch {n}, and the brass fittings around the great lens were polished until they shone.',
      'The keeper wound the clockwork that turns the lens and counted {k} revolutions against the chronometer to check that the flash period had not drifted.',
      'Salt spray had etched {n} panes of the lantern gallery glazing, so the glazier was asked to cut replacements before the winter gales.',
      'The foghorn compressor ran for {k} hours during the night, and the keeper logged each blast in the book beside the spiral stair.',
      'Supply boats landed fresh paraffin and spare mantles at the jetty, and the crew carried the drums up the cliff path in two trips.',
    ],
  },
  watch: {
    title: 'Mechanical watch escapement adjustment bench record',
    sentences: [
      'The escapement of watch {n} was checked on the timing machine, and the beat error settled at {k} tenths of a millisecond.',
      'The pallet stones were adjusted so that the lock stayed deep and the draw pulled the fork firmly against the banking pins.',
      'Amplitude in the dial-up position measured {k} degrees, which is healthy for a movement of this age and balance spring.',
      'The watchmaker oiled the pallet jewels sparingly with a fine pin, because too much oil spreads and slows the balance wheel.',
      'After a full day on the wrist the rate drifted by only {n} seconds, so the regulator index was left exactly where it was.',
    ],
  },
  kiln: {
    title: 'Pottery studio kiln firing journal',
    sentences: [
      'Firing {n} was loaded with bisqued stoneware bowls, and the shelves were washed with alumina before the first pot went in.',
      'The kiln climbed at {k} degrees an hour through the quartz inversion, and the damper was closed a finger width at a time.',
      'Cone ten bent evenly on both the top and the bottom shelf, so the glaze on tray {n} came out without the usual dry patches.',
      'The celadon pooled in the carved lines to a deeper green, while the tenmoku broke to rust on the rims of {k} mugs.',
      'After cooling for two full days the door was unbricked and every foot ring was ground smooth on the diamond wheel.',
    ],
  },
} satisfies Record<string, Subject>;

/** `count` sentences of a subject, starting at a different one for each paragraph `n`. Plain ASCII, no `<`, `>` or `&`. */
function proseOf(subject: Subject, n: number, count: number): string {
  const k = (n * 7 + 3) % 97;
  return Array.from({ length: count }, (_, i) => subject.sentences[(n + i) % subject.sentences.length])
    .map((sentence) => sentence.replaceAll('{n}', String(n)).replaceAll('{k}', String(k)))
    .join(' ');
}

function assertByteLength(text: string, bytes: number, what: string): void {
  const actual = Buffer.byteLength(text, 'utf8');
  if (actual !== bytes) {
    throw new Error(`The ${what} generator is wrong: it built ${actual} UTF-8 bytes, the test needs exactly ${bytes}`);
  }
}

/** Plain ASCII text of exactly `length` characters that neither starts nor ends with a space. */
function closingParagraph(length: number): string {
  const text = 'Closing remark for the archive reader. '.repeat(Math.ceil(length / 30) + 1).slice(0, length);
  return text.endsWith(' ') ? `${text.slice(0, -1)}.` : text;
}

/**
 * Markdown of exactly `bytes` ASCII bytes: the heading, then paragraphs from `paragraph(n)` separated by a blank line,
 * as many as leave room for the closing paragraph, which is plain text sized to land on `bytes` exactly.
 */
function fillMarkdown(bytes: number, heading: string, paragraph: (n: number) => string): string {
  const MIN_CLOSING_BYTES = 40;
  const parts = [heading];
  let size = Buffer.byteLength(heading, 'utf8');
  for (let n = 0; ; n++) {
    const next = paragraph(n);
    const nextSize = Buffer.byteLength(next, 'utf8');
    if (size + 2 + nextSize + 2 + MIN_CLOSING_BYTES > bytes) break;
    parts.push(next);
    size += 2 + nextSize;
  }
  parts.push(closingParagraph(bytes - size - 2));
  return parts.join('\n\n');
}

/** Ordinary markdown (a heading and paragraphs of prose) of exactly `bytes` UTF-8 bytes, unique through `token`. */
export function markdownOfBytes(bytes: number, subject: Subject, token: string): string {
  const content = fillMarkdown(bytes, `# ${subject.title} ${token}`, (n) => `Section ${n}. ${proseOf(subject, n, 5)}`);
  assertByteLength(content, bytes, 'markdown document');
  return content;
}

/** A document of `count` characters U+20AC (3 bytes each in UTF-8) and nothing else. */
export function euroDocument(count: number): string {
  const content = '€'.repeat(count);
  assertByteLength(content, count * 3, 'euro document');
  return content;
}

/** `bytes` bytes made only of `<`, `>` and `&`, in lines of 1,000 bytes (999 of them and a newline) so that it chunks. */
export function escapeOnlyDocument(bytes: number): string {
  const LINE_BYTES = 1000;
  if (bytes % LINE_BYTES !== 0) throw new Error(`escapeOnlyDocument builds whole lines of ${LINE_BYTES} bytes, not ${bytes}`);
  const line = `${'<>&'.repeat(LINE_BYTES / 3).slice(0, LINE_BYTES - 1)}\n`;
  const content = line.repeat(bytes / LINE_BYTES);
  assertByteLength(content, bytes, 'escape-only document');
  return content;
}

/**
 * Markdown of exactly `bytes` ASCII bytes in which about one byte in five is `<`, `>` or `&`: after every two sentences
 * of prose a line of `x<y y>z z&w ` groups. The Job's last-applied annotation writes each of those characters as a
 * six-byte escape, so the annotation of the Job that carries the document is about `bytes` + 5 x `specialCount` + 2.2 KB.
 * Returns the document and how many `<`, `>` and `&` it holds (checked to be between 20,000 and 26,000 for 125,000 bytes).
 */
export function escapeHeavyMarkdown(bytes: number, subject: Subject, token: string): { content: string; specialCount: number } {
  const formula = 'x<y y>z z&w '.repeat(60).trimEnd();
  const content = fillMarkdown(
    bytes,
    `# ${subject.title} ${token}`,
    (n) => `Section ${n}. ${proseOf(subject, n, 2)}\n\nRelation ${n}: ${formula}`
  );
  assertByteLength(content, bytes, 'escape-heavy markdown document');
  const specialCount = (content.match(/[<>&]/g) ?? []).length;
  const wanted = (bytes * 24_000) / 125_000;
  if (specialCount < wanted * 0.85 || specialCount > wanted * 1.1) {
    throw new Error(
      `The escape-heavy generator is wrong: ${specialCount} of < > & in ${bytes} bytes, the test needs about ${Math.round(wanted)}`
    );
  }
  return { content, specialCount };
}

/** U+0008 (backspace) and U+000C (form feed): one byte each in UTF-8; `JSON.stringify` writes them as `\b` and `\f`. */
const BACKSPACE = '\u0008';
const FORM_FEED = '\u000c';

/**
 * Markdown of exactly `bytes` bytes that holds `eachCount` U+0008 and `eachCount` U+000C characters, alternating and spread evenly
 * through the text after the heading (one control character about every `bytes / (2 x eachCount)` bytes, 25 for 100,000 bytes and
 * 2,000 of each), every one of them between a space and the first letter of a word: never at the start of a line, so no markdown
 * structure changes, and never next to another. The text
 * around them is the plain prose of `markdownOfBytes` (ASCII, no `<`, `>`, `&`, quote or backslash), so the only characters that
 * the Job's last-applied annotation writes differently from `JSON.stringify` are these, and only in the Go versions before 1.22
 * (six bytes, `\u0008` and `\u000c`; Go 1.22 and later write the two bytes `\b` and `\f`, as `JSON.stringify` does).
 * Returns the document and the counts it holds; the generator throws when the size or a count is off.
 */
export function controlCharacterMarkdown(
  bytes: number,
  subject: Subject,
  token: string,
  eachCount: number
): { content: string; backspaceCount: number; formFeedCount: number } {
  const total = 2 * eachCount;
  const base = markdownOfBytes(bytes - total, subject, token);
  // The characters are spread over the text after the heading, so the heading stays a plain heading.
  const start = base.indexOf('\n\n') + 2;
  const isWordStart = (i: number): boolean => base[i - 1] === ' ' && /[A-Za-z]/.test(base[i]);
  const pieces: string[] = [];
  let copied = 0;
  for (let k = 0; k < total; k++) {
    // The word start (after a space, before a letter) nearest to this character's even place, always after the last one placed.
    const target = start + Math.floor(((k + 0.5) * (base.length - start)) / total);
    let at = -1;
    for (let distance = 0; at < 0 && distance < base.length; distance++) {
      for (const candidate of [target + distance, target - distance]) {
        if (candidate > Math.max(copied, start) && candidate < base.length && isWordStart(candidate)) {
          at = candidate;
          break;
        }
      }
    }
    if (at < 0) {
      throw new Error(`The control-character generator is wrong: no word start left for character ${k + 1} of ${total} in ${base.length} bytes`);
    }
    pieces.push(base.slice(copied, at), k % 2 === 0 ? BACKSPACE : FORM_FEED);
    copied = at;
  }
  pieces.push(base.slice(copied));
  const content = pieces.join('');
  assertByteLength(content, bytes, 'control-character markdown document');
  const backspaceCount = content.split(BACKSPACE).length - 1;
  const formFeedCount = content.split(FORM_FEED).length - 1;
  if (backspaceCount !== eachCount || formFeedCount !== eachCount) {
    throw new Error(
      `The control-character generator is wrong: ${backspaceCount} U+0008 and ${formFeedCount} U+000C, the test needs ${eachCount} of each`
    );
  }
  return { content, backspaceCount, formFeedCount };
}

/** Metadata whose `JSON.stringify` text is exactly `jsonBytes` bytes: one ASCII string field. */
export function metadataOfJsonBytes(jsonBytes: number): { padding: string } {
  const emptyBytes = Buffer.byteLength(JSON.stringify({ padding: '' }), 'utf8');
  const metadata = { padding: 'p'.repeat(jsonBytes - emptyBytes) };
  assertByteLength(JSON.stringify(metadata), jsonBytes, 'metadata');
  return metadata;
}

// ── Requests through the ingress ────────────────────────────────────────────

/**
 * How long one request may wait for its answer: an ingest waits for its Job (up to 600 s, DEFAULT_JOB_TIMEOUT_SECONDS in
 * src/core/knowledge-ingestion-job.ts), and the ingress waits an hour (charts/values.yaml proxy-read-timeout). Below the
 * 720,000 ms timeout of the tests that wait for a Job.
 */
const REQUEST_TIMEOUT_MS = 690_000;

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
}

/**
 * Where the other integration tests send requests: the shared client (tests/integration/helpers/http-client.ts) resolves it, so this
 * file holds no URL of its own. That is MCP_BASE_URL, else the ingress of the test cluster, else a local server; a nip.io name is
 * already turned into 127.0.0.1 with the name kept as the Host header (MCP_HOST replaces the header). This file still makes its own
 * `node:http` requests rather than going through the client's methods, because it needs what they hide: the HTTP status of the
 * reply (the client returns only the body), the reply's headers (the MCP session id) and the exact bytes of the body it sends.
 * Constructing the client sends nothing.
 */
function target(): { host: string; port: number; hostHeader?: string } {
  const client = new HttpRestApiClient();
  const url = new URL(client.getBaseUrl());
  return {
    host: url.hostname,
    port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)),
    hostHeader: client.getHostHeader(),
  };
}

/** One request, whose payload (when given) is sent as JSON; the reply keeps its status, which the shared http client hides. */
function send(method: string, path: string, payload?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  const { host, port, hostHeader } = target();
  const authToken = process.env.NLP_MS_AUTH_TOKEN;
  const text = payload === undefined ? undefined : JSON.stringify(payload);
  return new Promise<Reply>((resolve, reject) => {
    const request = http.request(
      {
        host,
        port,
        path,
        method,
        agent: false,
        timeout: REQUEST_TIMEOUT_MS,
        headers: {
          Accept: 'application/json, text/event-stream',
          Connection: 'close',
          ...(text === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) }),
          ...(hostHeader ? { Host: hostHeader } : {}),
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
          ...headers,
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () =>
          resolve({ status: response.statusCode ?? 0, headers: response.headers, text: Buffer.concat(chunks).toString('utf-8') })
        );
      }
    );
    request.on('timeout', () => request.destroy(new Error(`${method} ${path} timed out after ${REQUEST_TIMEOUT_MS} ms`)));
    request.on('error', reject);
    request.end(text);
  });
}

/** The first JSON message of an answer: a JSON body, or the first `data:` event of an event stream. */
function firstJsonMessage(reply: Reply): unknown {
  if (reply.text.trim() === '') return undefined;
  if (!reply.headers['content-type']?.includes('text/event-stream')) return JSON.parse(reply.text);
  const event = reply.text
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice('data:'.length).trim())
    .find((data) => data !== '');
  return event === undefined ? undefined : JSON.parse(event);
}

/** What `PUT /api/v1/knowledge` answered: the HTTP status and the JSON body (`success`, `data` or `error`, `meta`). */
export interface RestIngestReply {
  status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
}

/** `PUT /api/v1/knowledge` with this body, answered with its status and JSON body. */
export async function putKnowledge(body: { uri: string; content: string; metadata?: unknown }): Promise<RestIngestReply> {
  const reply = await send('PUT', '/api/v1/knowledge', body);
  let parsed: unknown;
  try {
    parsed = firstJsonMessage(reply);
  } catch {
    throw new Error(`PUT /api/v1/knowledge answered ${reply.status} with a body that is not JSON: ${reply.text.slice(0, 300)}`);
  }
  return { status: reply.status, body: parsed };
}

/** The answer of the MCP `manageKnowledge` tool: the tool's own JSON result (`success`, `error` or the ingest result). */
export interface McpToolReply {
  /** The HTTP status of the `tools/call` request. */
  status: number;
  /** The JSON the tool put in its text content; undefined when the call has no such content (a protocol error). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  answer: any;
  /** The whole JSON-RPC message, for a failure message. */
  rpc: unknown;
}

let nextRpcId = 1;
const rpc = (method: string, params?: unknown) => ({
  jsonrpc: '2.0',
  id: nextRpcId++,
  method,
  ...(params === undefined ? {} : { params }),
});

/**
 * The MCP `manageKnowledge` tool's `ingest` operation, called as a client does: `initialize`,
 * `notifications/initialized`, `tools/call`, and a DELETE of the session once the answer is in.
 */
export async function ingestThroughMcp(args: { uri: string; content: string; metadata?: unknown }): Promise<McpToolReply> {
  const initialized = await send(
    'POST',
    '/mcp',
    rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'job-ingest-limits-integration-test', version: '1.0.0' } })
  );
  const sessionHeader = initialized.headers['mcp-session-id'];
  const sessionId = typeof sessionHeader === 'string' ? sessionHeader : undefined;
  if (initialized.status !== 200 || !sessionId) {
    throw new Error(`MCP initialize answered ${initialized.status} without a session: ${initialized.text.slice(0, 300)}`);
  }
  const session = { 'Mcp-Session-Id': sessionId };
  try {
    const acknowledged = await send('POST', '/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' }, session);
    if (acknowledged.status !== 202) {
      throw new Error(`MCP notifications/initialized answered ${acknowledged.status}: ${acknowledged.text.slice(0, 300)}`);
    }
    const called = await send(
      'POST',
      '/mcp',
      rpc('tools/call', { name: 'manageKnowledge', arguments: { operation: 'ingest', ...args } }),
      session
    );
    const message = firstJsonMessage(called) as { result?: { content?: Array<{ type?: string; text?: string }> } } | undefined;
    const text = message?.result?.content?.find((part) => part.type === 'text')?.text;
    return { status: called.status, answer: text === undefined ? undefined : JSON.parse(text), rpc: message };
  } finally {
    await send('DELETE', '/mcp', undefined, session).catch(() => undefined);
  }
}

// ── The ingest Jobs on the cluster ──────────────────────────────────────────

export interface IngestionJob {
  name: string;
  uri: string;
  /** The Job reports the Complete condition. */
  complete: boolean;
  /** The Job reports the Failed condition. */
  failed: boolean;
}

/** Printed after a listing that kubectl made to its end, so that a kubectl that failed is not read as an empty list. */
const LISTED_MARKER = '__JOBS_LISTED__';

/**
 * The ingest Jobs whose container carries exactly this URI (`KNOWLEDGE_INGESTION_URI`), with their Complete and Failed
 * conditions. The Jobs of every request carry a unique URI in these tests, so an empty list means no Job was submitted
 * for the request. Throws when kubectl fails (IntegrationTest.kubectl() returns an empty string then).
 */
export async function listIngestionJobsByUri(integrationTest: IntegrationTest, uri: string): Promise<IngestionJob[]> {
  const jsonpath =
    '{range .items[*]}{.metadata.name}{"|"}' +
    '{.spec.template.spec.containers[0].env[?(@.name=="KNOWLEDGE_INGESTION_URI")].value}{"|"}' +
    '{.status.conditions[?(@.type=="Complete")].status}{"|"}' +
    String.raw`{.status.conditions[?(@.type=="Failed")].status}{"\n"}{end}`;
  const listing = await integrationTest.kubectl(
    `get jobs -n ${INGESTION_JOB_NAMESPACE} -l component=knowledge-ingestion -o jsonpath='${jsonpath}' && echo ${LISTED_MARKER}`
  );
  if (!listing.includes(LISTED_MARKER)) {
    throw new Error(`kubectl could not list the ingest Jobs in namespace ${INGESTION_JOB_NAMESPACE}; it printed: ${JSON.stringify(listing.slice(0, 300))}`);
  }
  return listing
    .split('\n')
    .map((line) => line.split('|'))
    .filter(([name, jobUri]) => name && jobUri === uri)
    .map(([name, jobUri, complete, failed]) => ({ name, uri: jobUri, complete: complete === 'True', failed: failed === 'True' }));
}

/**
 * The last-applied-configuration annotation of a Job, as the API server stores it: its length in bytes and its text.
 * It is the copy of the Job that `kubectl apply` makes, and the cluster refuses an object whose annotations together
 * exceed 262,144 bytes. Throws when kubectl cannot read it.
 */
export async function readLastAppliedAnnotation(
  integrationTest: IntegrationTest,
  jobName: string
): Promise<{ bytes: number; text: string }> {
  const marker = '__ANNOTATION_END__';
  const output = await integrationTest.kubectl(
    `get job/${jobName} -n ${INGESTION_JOB_NAMESPACE} ` +
      String.raw`-o jsonpath='{.metadata.annotations.kubectl\.kubernetes\.io/last-applied-configuration}' && echo ${marker}`
  );
  const end = output.lastIndexOf(marker);
  if (end < 0) {
    throw new Error(`kubectl could not read the last-applied-configuration annotation of job/${jobName}; it printed: ${JSON.stringify(output.slice(0, 300))}`);
  }
  const text = output.slice(0, end);
  return { bytes: Buffer.byteLength(text, 'utf8'), text };
}

/** What the cluster stored for a Job and what the server's bound says about it. */
export interface AnnotationMeasure {
  /** The bytes of the annotation's value, its newline included: what `readLastAppliedAnnotation` measures. */
  annotationBytes: number;
  /** The bytes of the annotation's key (48): the cluster counts the key with the value. */
  keyBytes: number;
  /** `jobAnnotationBoundBytes` of the Job recovered from the annotation text: what the server would have bounded the annotation at. */
  bound: number;
  /** The annotation's text. */
  text: string;
}

/**
 * Reads the last-applied-configuration annotation of a Job, recovers the Job from it (`JSON.parse`: the annotation holds the whole
 * object) and computes the server's bound for that Job, so a test can compare the real annotation with the bound. The recovered
 * Job already carries the empty `annotations` and the newline that the bound adds, so the bound comes out 1,041 bytes above the
 * annotation's value and key together (ANNOTATION_BOUND_MAX_SLACK_BYTES). Throws when kubectl cannot read it or it is not JSON.
 */
export async function measureAnnotationAgainstBound(integrationTest: IntegrationTest, jobName: string): Promise<AnnotationMeasure> {
  const annotation = await readLastAppliedAnnotation(integrationTest, jobName);
  let job: unknown;
  try {
    job = JSON.parse(annotation.text);
  } catch {
    throw new Error(
      `The last-applied-configuration annotation of job/${jobName} is not JSON; it starts with ${JSON.stringify(annotation.text.slice(0, 200))}`
    );
  }
  return {
    annotationBytes: annotation.bytes,
    keyBytes: Buffer.byteLength(LAST_APPLIED_ANNOTATION_KEY, 'utf8'),
    bound: jobAnnotationBoundBytes(job),
    text: annotation.text,
  };
}
