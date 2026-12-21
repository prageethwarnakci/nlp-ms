/**
 * Knowledge ingestion job orchestration
 *
 * Creates a Kubernetes Job that runs the ingestion worker in-cluster,
 * waits for completion, and returns the worker result.
 */

import { invokePluginTool, isPluginInitialized } from './plugin-registry';
import { Logger } from './error-handling';
import { IngestResponse } from './knowledge-types';
import { isIngestConflictCode, KnowledgeIngestionConflictError, narrowIngestConflict } from './knowledge-ingest-conflict';
import { takeIngestionSlot } from './knowledge-ingestion-concurrency';
import {
  KnowledgeIngestionJobError,
  KnowledgeIngestionRequestRefusedError,
  KnowledgeIngestionRequestTooLargeError,
} from './knowledge-ingestion-job-error';
import {
  annotationTooLargeMessage,
  contentHoldsNulMessage,
  contentTooLargeMessage,
  envValueBytes,
  envValueMaxBytes,
  escapeEnvValue,
  JOB_ANNOTATION_MAX_BYTES,
  KNOWLEDGE_INGESTION_CONTENT_ENV,
  KNOWLEDGE_INGESTION_METADATA_ENV,
  KNOWLEDGE_INGESTION_URI_ENV,
  metadataTooLargeMessage,
  REFUSAL_LOG_URI_MAX_CHARS,
  uriHoldsNulMessage,
  uriTooLargeMessage,
} from './knowledge-ingestion-limits';
import { MAX_TEXT_BEFORE_REDACTION, safeErrorText } from './safe-error-text';

const PLUGIN_NAME = 'agentic-tools';

export interface KnowledgeIngestionJobInput {
  content: string;
  uri: string;
  metadata?: Record<string, unknown>;
  requestId: string;
}

interface JobEnvVar {
  name: string;
  value?: string;
  valueFrom?: {
    secretKeyRef: {
      name: string;
      key: string;
      optional?: boolean;
    };
  };
}

// The suffix is the last 16 alphanumerics of the request id (GitHub issue #406, design D1). A request id ends in a UUID, so
// these are its last 16 hex digits: 62 random bits, because the variant nibble fixes two. Eight (32 bits) were too few: two
// different ids can share their last 8, and two ingests would then be one Job, because Jobs are created by apply. The name
// stays at most `kb-ingest-` (10) + slug (24) + `-` + 16 = 51 characters, inside the 63 of a DNS-1123 label.
const JOB_NAME_SUFFIX_LENGTH = 16;

function getJobName(uri: string, requestId: string): string {
  const slug = uri
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);

  const suffix =
    requestId.replace(/[^a-z0-9]+/gi, '').toLowerCase().slice(-JOB_NAME_SUFFIX_LENGTH) || Date.now().toString(36);
  return `kb-ingest-${slug || 'doc'}-${suffix}`.slice(0, 63).replace(/-+$/g, '');
}

// The worker is a caller of the plugin's POST /execute, which wants a bearer token (GitHub #619, OpenSpec change
// authenticate-plugin-execute-calls, design D6). The client reads the token from the variable named by the plugin entry's
// `tokenEnvVar`, and the Job container gets that variable from the Secret by reference. The chart gives the server the key
// name of the worker token in the first variable below; unset means authentication is off (or an older chart), and the Job is
// built exactly as it was before.
const PLUGIN_TOKEN_KEY_NAME_ENV = 'KNOWLEDGE_INGESTION_PLUGIN_TOKEN_KEY_NAME';
const SECRET_NAME_ENV = 'KNOWLEDGE_INGESTION_SECRET_NAME';
// `PLUGIN_AUTH_<PLUGIN NAME UPPERCASED, "-" to "_">`, the name the chart gives every workload (design D6).
const PLUGIN_TOKEN_ENV_NAME = 'PLUGIN_AUTH_AGENTIC_TOOLS';

// With plugin TLS on (GitHub #646, OpenSpec change add-plugin-tls, design D7), the chart gives the server the https URL and,
// in the first variable below, the ConfigMap with the CA bundle that vouches for the plugin; in the second, the key in it.
// Unset means TLS is off, and the Job is built exactly as it was before. The mount and the file name are fixed, since the
// admission policy states them (charts/templates/job-admission-policy.yaml).
const PLUGIN_CA_CONFIGMAP_ENV = 'KNOWLEDGE_INGESTION_PLUGIN_CA_CONFIGMAP';
const PLUGIN_CA_KEY_ENV = 'KNOWLEDGE_INGESTION_PLUGIN_CA_KEY';
const PLUGIN_CA_MOUNT_DIR = '/etc/nlp-ms-plugin-ca';
const PLUGIN_CA_FILE = 'ca.crt';

/** The volume and mount of the plugin's CA bundle, or undefined when TLS is off. A ConfigMap: the Job never gets a key. */
function getPluginCaMount() {
  const configMap = getEnvValue(PLUGIN_CA_CONFIGMAP_ENV);
  if (!configMap) {
    return undefined;
  }
  return {
    volume: {
      name: 'plugin-ca',
      configMap: { name: configMap, items: [{ key: getEnvValue(PLUGIN_CA_KEY_ENV) || PLUGIN_CA_FILE, path: PLUGIN_CA_FILE }] },
    },
    volumeMount: { name: 'plugin-ca', mountPath: PLUGIN_CA_MOUNT_DIR, readOnly: true },
  };
}

function getPluginConfigJson(): string {
  const url = process.env.KNOWLEDGE_INGESTION_PLUGIN_URL;
  if (!url) {
    throw new KnowledgeIngestionJobError('KNOWLEDGE_INGESTION_PLUGIN_URL is required for job-based knowledge ingestion');
  }

  return JSON.stringify([
    {
      name: 'agentic-tools',
      url,
      required: true,
      ...(getPluginCaMount() ? { caCertFile: `${PLUGIN_CA_MOUNT_DIR}/${PLUGIN_CA_FILE}` } : {}),
      ...(getPluginTokenReference() ? { tokenEnvVar: PLUGIN_TOKEN_ENV_NAME } : {}),
    },
  ]);
}

function getEnvValue(name: string): string | undefined {
  const value = process.env[name];
  return value && value.trim() ? value : undefined;
}

interface PluginTokenReference {
  secretName: string;
  keyName: string;
}

/**
 * Where the Job's worker finds the plugin token: the Secret named by KNOWLEDGE_INGESTION_SECRET_NAME and the key named by
 * KNOWLEDGE_INGESTION_PLUGIN_TOKEN_KEY_NAME, or undefined when no key name is set. A key name without a Secret name throws
 * before anything is applied, with fixed text that names the two variables and holds no value (an env value is never
 * echoed: design D6 and the design of ingest-job-security-context-and-resources, D4). The caller never falls back to
 * anything else: without a Secret there is no reference to give, and a worker with no token would be refused by the plugin.
 */
function getPluginTokenReference(): PluginTokenReference | undefined {
  const keyName = getEnvValue(PLUGIN_TOKEN_KEY_NAME_ENV);
  if (!keyName) {
    return undefined;
  }

  const secretName = getEnvValue(SECRET_NAME_ENV);
  if (!secretName) {
    throw new KnowledgeIngestionJobError(`${SECRET_NAME_ENV} is required when ${PLUGIN_TOKEN_KEY_NAME_ENV} is set`);
  }

  return { secretName, keyName };
}

/**
 * The container's plugin token variable, as a reference to the Secret and nothing else. It is NOT built by
 * `buildSecretOrValueEnv`: that helper falls back to copying a literal from the server's own environment when there is no
 * Secret, and a literal here would travel inside the `kubectl_apply` request to the plugin and be stored in the Job object,
 * which anyone who can `get jobs` can read (design D6). `optional: true` as on every other entry of this Job and of the
 * chart's Deployments: a Secret without the key does not keep the pod from starting, and the worker then fails loudly on
 * the empty variable (design D5).
 */
function buildPluginTokenEnv(): JobEnvVar | null {
  const reference = getPluginTokenReference();
  if (!reference) {
    return null;
  }

  return {
    name: PLUGIN_TOKEN_ENV_NAME,
    valueFrom: {
      secretKeyRef: {
        name: reference.secretName,
        key: reference.keyName,
        optional: true,
      },
    },
  };
}

/** The two variables of the server that name where a credential is: the Secret's name, then the key in it. */
type SecretRefVariables = [secretName: string, keyName: string];

/** A reference to the Secret of the first of `references` whose two variables are set, else the server's own value. */
function buildSecretOrValueEnv(
  targetEnvName: string,
  directEnvNames: string[],
  ...references: SecretRefVariables[]
): JobEnvVar | null {
  for (const [secretNameEnv, keyNameEnv] of references) {
    const secretName = getEnvValue(secretNameEnv);
    const secretKey = getEnvValue(keyNameEnv);

    if (secretName && secretKey) {
      return {
        name: targetEnvName,
        valueFrom: {
          secretKeyRef: {
            name: secretName,
            key: secretKey,
            // Mirror the main deployment: the secret only contains keys for
            // configured providers, so a missing key (e.g. google-api-key when
            // Google isn't used) must not block the ingestion pod from starting.
            optional: true,
          },
        },
      };
    }
  }

  for (const envName of directEnvNames) {
    const value = getEnvValue(envName);
    if (value) {
      return { name: targetEnvName, value };
    }
  }

  return null;
}

// Path the corporate-ca ConfigMap is mounted at inside the ingestion job pod
// -- must match the mountPath used in buildKnowledgeIngestionJobManifest's
// volumeMounts below, and mirrors the fixed path deployment.yaml uses for
// the main nlp-ms server container.
const CORPORATE_CA_MOUNT_PATH = '/etc/ssl/certs/corporate-ca.pem';

function buildWorkerEnv(input: KnowledgeIngestionJobInput, metadataJson: string): JobEnvVar[] {
  const env: JobEnvVar[] = [
    { name: 'NLP_MS_PLUGINS_CONFIG', value: getPluginConfigJson() },
    { name: 'EMBEDDINGS_PROVIDER', value: process.env.EMBEDDINGS_PROVIDER || 'openai' },
    // The caller's text, the three values Kubernetes must not expand (GitHub issue #712). The request id is the server's own.
    { name: KNOWLEDGE_INGESTION_URI_ENV, value: escapeEnvValue(input.uri) },
    { name: KNOWLEDGE_INGESTION_CONTENT_ENV, value: escapeEnvValue(input.content) },
    { name: KNOWLEDGE_INGESTION_METADATA_ENV, value: escapeEnvValue(metadataJson) },
    { name: 'KNOWLEDGE_INGESTION_REQUEST_ID', value: input.requestId },
  ];

  const optionalValueEnvNames = [
    'EMBEDDINGS_MODEL',
    'EMBEDDINGS_DIMENSIONS',
    'EMBEDDINGS_BASE_URL',
    'CUSTOM_EMBEDDINGS_BASE_URL', // legacy
    'AWS_REGION',
  ];

  for (const envName of optionalValueEnvNames) {
    const value = getEnvValue(envName);
    if (value) {
      env.push({ name: envName, value });
    }
  }

  // Optional corporate proxy CA (see deployment.yaml's corporateCa.* /
  // Dockerfile / scripts/*.nu for the same pattern elsewhere in this repo):
  // this Job manifest is hand-built here rather than templated by Helm, so
  // it doesn't automatically inherit the server pod's NODE_EXTRA_CA_CERTS.
  // Without it, on a machine behind a TLS-intercepting proxy (e.g.
  // Netskope), the worker's own embedding-API call fails with "self-signed
  // certificate in certificate chain" (confirmed live 2026-07-25). The
  // corporate-ca ConfigMap name is passed through from the server pod's own
  // env (set by deployment.yaml when corporateCa.configMapName is
  // configured) via KNOWLEDGE_INGESTION_CORPORATE_CA_CONFIGMAP; the volume
  // mount itself is added in buildKnowledgeIngestionJobManifest below.
  // No-op when unset, matching every other corporateCa.* pattern.
  if (getEnvValue('KNOWLEDGE_INGESTION_CORPORATE_CA_CONFIGMAP')) {
    env.push({ name: 'NODE_EXTRA_CA_CERTS', value: CORPORATE_CA_MOUNT_PATH });
  }

  // The provider keys (GitHub #711): the chart names the Secret and key the server itself reads each one from, so the Job
  // carries that reference and not the value. KNOWLEDGE_INGESTION_GOOGLE_KEY_NAME, which the chart never sets, still wins
  // for both when set by hand.
  const googleKey: SecretRefVariables = [SECRET_NAME_ENV, 'KNOWLEDGE_INGESTION_GOOGLE_KEY_NAME'];
  const authEnvVars = [
    buildSecretOrValueEnv('OPENAI_API_KEY', ['OPENAI_API_KEY'], [SECRET_NAME_ENV, 'KNOWLEDGE_INGESTION_OPENAI_KEY_NAME']),
    buildSecretOrValueEnv('AI_PROVIDER_KEY', ['AI_PROVIDER_KEY'], googleKey, [
      'KNOWLEDGE_INGESTION_AI_PROVIDER_SECRET_NAME',
      'KNOWLEDGE_INGESTION_AI_PROVIDER_KEY_NAME',
    ]),
    buildSecretOrValueEnv('GENERATIVE_AI_PROVIDER_KEY', ['GENERATIVE_AI_PROVIDER_KEY'], googleKey, [
      'KNOWLEDGE_INGESTION_GENERATIVE_AI_PROVIDER_SECRET_NAME',
      'KNOWLEDGE_INGESTION_GENERATIVE_AI_PROVIDER_KEY_NAME',
    ]),
    buildSecretOrValueEnv('EMBEDDINGS_API_KEY', ['EMBEDDINGS_API_KEY', 'CUSTOM_EMBEDDINGS_API_KEY'], [
      SECRET_NAME_ENV,
      'KNOWLEDGE_INGESTION_CUSTOM_EMBEDDINGS_KEY_NAME',
    ]),
  ];

  // Last, so a server with no key name builds the same env list as before. A reference only, never a value (see
  // buildPluginTokenEnv).
  const pluginTokenEnv = buildPluginTokenEnv();

  return env.concat(
    authEnvVars.filter((entry): entry is JobEnvVar => entry !== null),
    pluginTokenEnv ? [pluginTokenEnv] : []
  );
}

// How long Kubernetes keeps a finished ingest Job and its pod (`ttlSecondsAfterFinished`). Production keeps 300 s.
// KNOWLEDGE_INGESTION_JOB_TTL_SECONDS replaces it only when it is a whole number of seconds Kubernetes accepts for this
// int32 field, written as plain decimal digits; anything else keeps 300, so a bad value can never make the Job
// unappliable. The chart does not set it; the integration test runner sets it through `extraEnv` so a failed run's
// capture still finds every ingest Job of the run (GitHub issue #305, OpenSpec change
// keep-kb-failure-evidence-across-ttl-and-redeploy, design D1).
const DEFAULT_JOB_TTL_SECONDS_AFTER_FINISHED = 300;
const MAX_JOB_TTL_SECONDS_AFTER_FINISHED = 2147483647;

function jobTtlSecondsAfterFinished(): number {
  const value = process.env.KNOWLEDGE_INGESTION_JOB_TTL_SECONDS;
  if (value && /^[1-9]\d*$/.test(value) && Number(value) <= MAX_JOB_TTL_SECONDS_AFTER_FINISHED) {
    return Number(value);
  }
  return DEFAULT_JOB_TTL_SECONDS_AFTER_FINISHED;
}

// The pod's security context, the container's security context and the container's resources come from the chart, as one JSON
// object each in these variables (charts/templates/deployment.yaml; the values are `podSecurityContext`, `securityContext` and
// `knowledge.ingestionJob.resources` in charts/values.yaml). The Job is a manifest the chart does not render, so it cannot
// inherit them from a pod template the way the chart's other pods do; the server's own settings reach it through env, as the
// corporate CA does (GitHub issue #584, OpenSpec change ingest-job-security-context-and-resources, design D1). The object is put
// on the Job as it is: this file holds no default and checks no field (the chart checks them when it renders, and the API
// server checks the applied Job).
//
// An unset, blank or empty `{}` variable means "none": the chart renders none when a value is set to null. Anything else that is
// not a JSON object (malformed JSON, or an array, a string, a number, a boolean or `null`) fails the ingest before any Job is
// applied, and it never falls back to a Job without the context, as the TTL above falls back to 300: a TTL of 300 is harmless,
// but a security context that quietly became "none" would put a pod that can escalate where the operator asked for a restricted
// one (design D4). The error text is fixed and names only the variable: the value is not ours to repeat (`extraEnv` can set it,
// and an error's text reaches the caller, Engram #1057) and neither is the JSON parser's message, which quotes its input.
const POD_SECURITY_CONTEXT_ENV = 'KNOWLEDGE_INGESTION_POD_SECURITY_CONTEXT';
const CONTAINER_SECURITY_CONTEXT_ENV = 'KNOWLEDGE_INGESTION_CONTAINER_SECURITY_CONTEXT';
const RESOURCES_ENV = 'KNOWLEDGE_INGESTION_RESOURCES';

function getJsonObjectFromEnv(name: string): Record<string, unknown> | undefined {
  const raw = getEnvValue(name);
  if (raw === undefined) {
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new KnowledgeIngestionJobError(`${name} must be a JSON object`);
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new KnowledgeIngestionJobError(`${name} must be a JSON object`);
  }

  const object = parsed as Record<string, unknown>;
  return Object.keys(object).length > 0 ? object : undefined;
}

// The Job is submitted by client-side apply, which stores a copy of the whole object in the Job's own
// `kubectl.kubernetes.io/last-applied-configuration` annotation, and the API server refuses an object whose annotations
// together are over 262,144 bytes (GitHub issue #617, OpenSpec change ingest-job-content-byte-limit, design D2). The copy is the
// object as compact JSON, `"annotations":{}` added to its metadata, and a newline; the key of the annotation counts too. Measured
// on a real cluster: a Job whose content is N ASCII bytes has an annotation of N + 2,191 bytes, key included, and the cluster
// took N = 259,953 and refused 259,954.
const ANNOTATION_KEY_BYTES = Buffer.byteLength('kubectl.kubernetes.io/last-applied-configuration');
const EMPTY_ANNOTATIONS_BYTES = Buffer.byteLength(',"annotations":{}');
const ANNOTATION_NEWLINE_BYTES = 1;
// For anything the terms below do not list (another Go version, a longer key): the bound is never to be below the real annotation.
const ANNOTATION_BOUND_MARGIN_BYTES = 1024;
// What the apply writes longer than JSON.stringify does: Go's encoder escapes `<`, `>` and `&` as six-byte `\u003c` and so on, and
// U+2028 and U+2029 as six bytes where JSON.stringify leaves them raw at three. U+0008 and U+000C are not here: Go 1.22 and later
// write them as the two-byte `\b` and `\f`, the same as JSON.stringify, and the images pin kubectl v1.36.0 (Dockerfile:37,
// packages/agentic-tools/Dockerfile:13), built with a far newer Go. A kubectl built with an older Go writes them as six bytes, four more
// than counted, so a document of enough of them (a few hundred when the document is already close to the limit, many more
// otherwise) could pass the bound and fail the apply (the uncontrolled error of before this change): that kubectl is not
// supported by this bound (review finding CR-001, design D2). An escape pair (a backslash and the
// character after it) is matched whole first, so the `b` of `\\b` (a backslash in the text, then `b`) is never taken for an escape of
// its own; no entry of the map is a pair now, so this changes no count today and keeps a later entry from misreading the text.
const APPLY_ESCAPES = /\\[\s\S]|[<>&\u2028\u2029]/g;
const APPLY_ESCAPE_EXTRA_BYTES: ReadonlyMap<string, number> = new Map([
  ['<', 5],
  ['>', 5],
  ['&', 5],
  ['\u2028', 3],
  ['\u2029', 3],
]);

/**
 * An upper bound of the bytes the apply's annotation (its value and its key) takes for this Job (GitHub issue #617, design D2):
 * the Job as compact JSON, the extra bytes of the characters that Go's encoder writes longer than JSON.stringify (5 for each
 * `<`, `>` and `&`, 3 for each U+2028 and U+2029, counted over the whole Job, whatever field holds them), the 48-byte key, the 17
 * bytes of the empty annotations, the newline, and a margin of 1 KiB. U+0008 and U+000C add nothing: Go 1.22 and later write them
 * as the two-byte `\b` and `\f`, as JSON.stringify does, and the images pin kubectl v1.36.0. A kubectl built with an older Go is
 * not supported by this bound: it writes them as six bytes, so a document with enough of them (a few hundred when the
 * document is already close to the limit, many more otherwise) could pass the bound and fail the apply. The Job is refused when
 * this is over 262,144; it is never below the annotation a supported kubectl builds, so a Job
 * the cluster would refuse is never submitted, and a Job within the margin of the limit may be refused although the cluster
 * would have taken it.
 */
export function jobAnnotationBoundBytes(manifest: unknown): number {
  const json = JSON.stringify(manifest);
  let extraBytes = 0;
  for (const match of json.matchAll(APPLY_ESCAPES)) {
    extraBytes += APPLY_ESCAPE_EXTRA_BYTES.get(match[0]) ?? 0;
  }
  return (
    Buffer.byteLength(json) +
    extraBytes +
    ANNOTATION_KEY_BYTES +
    EMPTY_ANNOTATIONS_BYTES +
    ANNOTATION_NEWLINE_BYTES +
    ANNOTATION_BOUND_MARGIN_BYTES
  );
}

/**
 * Refuse, before anything is submitted, a Job the cluster cannot take or whose pod cannot start because of the request it
 * carries: the content or the uri with a U+0000 (GitHub issue #629; the metadata's JSON text writes one as six ordinary
 * characters), then the uri, the content or the metadata JSON over what one environment value holds (the content first, then
 * the metadata, then the uri), then the annotation bound over 262,144 (GitHub issue #617, design D2). The sizes are of the
 * values as the Job writes them, each `$` twice (GitHub issue #712). Pure: it reads only its arguments. Throws
 * KnowledgeIngestionRequestRefusedError for a U+0000 and KnowledgeIngestionRequestTooLargeError for a size; the message names
 * the cause and the input and the details are numbers; nothing of the request is in either. The details of a refusal for the metadata or the uri hold that
 * input's own size and limit (`metadataBytes` or `uriBytes` with `maxBytes`) and no `contentBytes`, because a `maxBytes` next
 * to the content's size would describe two different inputs (design D3).
 */
export function assertJobRequestWithinLimits(
  manifest: unknown,
  request: { uri: string; content: string; metadataJson: string }
): void {
  const contentLength = request.content.length;
  const contentNulIndex = request.content.indexOf('\u0000');
  if (contentNulIndex !== -1) {
    throw new KnowledgeIngestionRequestRefusedError(contentHoldsNulMessage(), { contentLength, contentNulIndex });
  }
  const uriNulIndex = request.uri.indexOf('\u0000');
  if (uriNulIndex !== -1) {
    throw new KnowledgeIngestionRequestRefusedError(uriHoldsNulMessage(), { contentLength, uriNulIndex });
  }

  const contentBytes = envValueBytes(request.content);

  const contentMax = envValueMaxBytes(KNOWLEDGE_INGESTION_CONTENT_ENV);
  if (contentBytes > contentMax) {
    throw new KnowledgeIngestionRequestTooLargeError(contentTooLargeMessage(contentMax), { contentLength, contentBytes, maxBytes: contentMax });
  }
  const metadataMax = envValueMaxBytes(KNOWLEDGE_INGESTION_METADATA_ENV);
  const metadataBytes = envValueBytes(request.metadataJson);
  if (metadataBytes > metadataMax) {
    throw new KnowledgeIngestionRequestTooLargeError(metadataTooLargeMessage(metadataMax), { contentLength, metadataBytes, maxBytes: metadataMax });
  }
  const uriMax = envValueMaxBytes(KNOWLEDGE_INGESTION_URI_ENV);
  const uriBytes = envValueBytes(request.uri);
  if (uriBytes > uriMax) {
    throw new KnowledgeIngestionRequestTooLargeError(uriTooLargeMessage(uriMax), { contentLength, uriBytes, maxBytes: uriMax });
  }

  const annotationBytes = jobAnnotationBoundBytes(manifest);
  if (annotationBytes > JOB_ANNOTATION_MAX_BYTES) {
    throw new KnowledgeIngestionRequestTooLargeError(annotationTooLargeMessage(JOB_ANNOTATION_MAX_BYTES), {
      contentLength,
      contentBytes,
      annotationBytes,
      maxAnnotationBytes: JOB_ANNOTATION_MAX_BYTES,
    });
  }
}

// The ingest Job's container. The pod diagnostics read its termination reason by this name.
const WORKER_CONTAINER_NAME = 'knowledge-ingest';

export function buildKnowledgeIngestionJobManifest(input: KnowledgeIngestionJobInput): {
  namespace: string;
  jobName: string;
  manifest: string;
} {
  const namespace = process.env.KNOWLEDGE_INGESTION_NAMESPACE || 'nlp-ms';
  const image = process.env.KNOWLEDGE_INGESTION_JOB_IMAGE;
  if (!image) {
    throw new KnowledgeIngestionJobError('KNOWLEDGE_INGESTION_JOB_IMAGE is required for job-based knowledge ingestion');
  }

  const jobName = getJobName(input.uri, input.requestId);
  const metadataJson = JSON.stringify(input.metadata || {});
  const serviceAccountName = getEnvValue('KNOWLEDGE_INGESTION_SERVICE_ACCOUNT_NAME');
  const corporateCaConfigMap = getEnvValue('KNOWLEDGE_INGESTION_CORPORATE_CA_CONFIGMAP');
  const corporateCaKey = getEnvValue('KNOWLEDGE_INGESTION_CORPORATE_CA_KEY') || 'corporate-ca.pem';
  // Read before the manifest is built, so a bad value throws before the caller can submit anything.
  const podSecurityContext = getJsonObjectFromEnv(POD_SECURITY_CONTEXT_ENV);
  const containerSecurityContext = getJsonObjectFromEnv(CONTAINER_SECURITY_CONTEXT_ENV);
  const resources = getJsonObjectFromEnv(RESOURCES_ENV);
  const pluginCa = getPluginCaMount();
  // In this order: the admission policy compares both lists as they are.
  const volumeMounts = [
    ...(corporateCaConfigMap
      ? [{ name: 'corporate-ca', mountPath: CORPORATE_CA_MOUNT_PATH, subPath: corporateCaKey, readOnly: true }]
      : []),
    ...(pluginCa ? [pluginCa.volumeMount] : []),
  ];
  const volumes = [
    ...(corporateCaConfigMap ? [{ name: 'corporate-ca', configMap: { name: corporateCaConfigMap } }] : []),
    ...(pluginCa ? [pluginCa.volume] : []),
  ];

  const manifest = {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: {
      name: jobName,
      namespace,
      labels: {
        app: 'nlp-ms',
        component: 'knowledge-ingestion',
        requestId: input.requestId,
      },
    },
    spec: {
      backoffLimit: 1,
      ttlSecondsAfterFinished: jobTtlSecondsAfterFinished(),
      template: {
        metadata: {
          labels: {
            app: 'nlp-ms',
            component: 'knowledge-ingestion',
            jobName,
          },
        },
        spec: {
          // `serviceAccountName` stays so the account's imagePullSecrets still apply. The token is not mounted: the worker talks to
          // the plugin over HTTP and never calls the Kubernetes API, while the chart's account can create and delete Jobs and read
          // pods and their logs in the release namespace, read four named cluster objects and, with
          // serviceAccount.wildcardClusterRole=true, change any object in the cluster, so a mounted token would hand code that runs
          // in this pod (it parses untrusted markdown) whatever the account holds. The pod's setting wins over the account's, so
          // this holds for any account the operator supplies, and it is not configurable (GitHub issue #618, OpenSpec change
          // ingest-job-no-service-account-token, design D1 and D2; the account's rules: OpenSpec change narrow-plugin-clusterrole).
          ...(serviceAccountName ? { serviceAccountName } : {}),
          automountServiceAccountToken: false,
          restartPolicy: 'Never',
          ...(podSecurityContext ? { securityContext: podSecurityContext } : {}),
          containers: [
            {
              name: WORKER_CONTAINER_NAME,
              image,
              imagePullPolicy: process.env.KNOWLEDGE_INGESTION_IMAGE_PULL_POLICY || 'IfNotPresent',
              command: ['node', '/usr/local/lib/node_modules/@prageethw/nlp-ms/dist/jobs/knowledge-ingest-worker.js'],
              ...(containerSecurityContext ? { securityContext: containerSecurityContext } : {}),
              ...(resources ? { resources } : {}),
              env: buildWorkerEnv(input, metadataJson),
              ...(volumeMounts.length > 0 ? { volumeMounts } : {}),
            },
          ],
          ...(volumes.length > 0 ? { volumes } : {}),
        },
      },
    },
  };

  // So no caller can build a Job the cluster cannot take, and runKnowledgeIngestionJob, which builds before it calls
  // kubectl_apply, submits nothing for a request that is too large (GitHub issue #617).
  assertJobRequestWithinLimits(manifest, { uri: input.uri, content: input.content, metadataJson });

  return {
    namespace,
    jobName,
    manifest: JSON.stringify(manifest, null, 2),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const DEFAULT_JOB_TIMEOUT_SECONDS = 600;
const DEFAULT_JOB_POLL_MS = 5000;

// Reads a positive-number setting from the environment at call time. A value
// that is not a finite number greater than zero (unset, empty, `abc`, `0`,
// `-5`, `Infinity`) falls back to the default instead of becoming NaN, a zero
// interval or a deadline that never arrives.
function positiveNumberFromEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

type JobTerminalCondition = 'Complete' | 'Failed';

// `kubectl get job -o jsonpath={.status.conditions[?(@.status=="True")].type}`
// prints the types of the conditions that are true, separated by spaces:
// `Complete`, `Failed`, or nothing while the Job runs. Newer Kubernetes
// versions add types such as `SuccessCriteriaMet`, `FailureTarget` and
// `Suspended`; only the words `Complete` and `Failed` end the wait, so the
// extra types are ignored.
function terminalConditionFromJobStatus(output: string | undefined): JobTerminalCondition | undefined {
  const conditionTypes = (output || '').split(/\s+/).filter(Boolean);
  if (conditionTypes.includes('Complete')) {
    return 'Complete';
  }
  if (conditionTypes.includes('Failed')) {
    return 'Failed';
  }
  return undefined;
}

// Waits for the ingestion Job by polling its conditions with short calls
// instead of one long blocking call. Every call is a short `kubectl get`, far
// below the plugin client's 300s timeout and the transport's headers timeout,
// so neither of those limits can end the wait early. The status query has no
// `--request-timeout`: with kubectl v1.36.0 in the plugin pod any non-zero
// value makes kubectl ignore its in-cluster configuration and send its
// discovery requests to http://localhost:8080, so every poll fails with
// NotFound (a zero value is accepted but means no timeout), and the plugin
// tool takes no timeout argument. The bound on one query is therefore the
// plugin's own 30s process limit: a query that hangs is killed there, fails,
// and ends the wait as a failed query (design D2, D5). The first poll is
// immediate; after each poll the loop sleeps one interval; the wall-clock
// deadline is checked before each poll. That is the polling-only bound: the
// polling can overrun the configured timeout by at most one interval plus the
// 30s plugin process limit. The pod diagnostics below add to it before the
// error is thrown (design D2, D3, D4).
//
// Returns once the Job reports `Complete`. Throws, with the existing pod
// diagnostics, when the Job reports `Failed` (a crashed Job is reported at the
// first successful poll after it fails, not when the timeout elapses) or the
// timeout elapses. The diagnostics are two more steps, `kubectl get pods` and
// then `kubectl_logs` (two reads at once), each call with the same 30s process
// limit, and they run before either error is thrown. Only when the API server answers slowly,
// at the defaults (5s interval), the error can therefore follow a Failed Job by
// up to 125s (65s of polling: a query already in flight when the Job fails
// takes up to 30s and shows the old state, then one interval, then a query of
// up to 30s; plus 2 x 30s of diagnostics) and follow the timeout by up to 95s
// (one interval, plus a query of up to 30s, plus 2 x 30s of diagnostics).
// Normally a Failed Job is reported within one poll interval. A status query
// that fails ends the wait at once and is never retried: retrying would blur a
// slow Job with a broken environment.
//
// When the Job is deleted, and when it is not (GitHub issue #242, item 1; design
// D1-D3 of cancel-kb-work-when-caller-moves-on). The Job is deleted,
// best-effort, by cancelKnowledgeIngestionJob when the wait ends without a
// result and the Job's state is unknown, so it may still be running and writing
// to the knowledge base: on the timeout, and on a failed status query (the plugin
// call returns success:false or is rejected, or kubectl returns a nested
// failure). It is NOT deleted when the Job reports `Failed` (it has stopped, so
// it cannot write, and its pods and logs stay for the 300s TTL) and not after
// `Complete` or in any later step. The delete runs AFTER the diagnostics, so the
// error message is unchanged, and the original error is always the one thrown:
// a delete that fails is logged and never replaces it. The delete is one more
// plugin call with the same 30s process limit, so in the failure paths that
// reach it every bound above grows by up to 30s (a Failed Job is unaffected; the
// timeout bound becomes up to 125s, a nested kubectl failure follows its query
// by up to 90s, and a failed or rejected status query ends the wait after the
// query plus up to 30s).
async function waitForJobCompletion(namespace: string, jobName: string, requestId: string, logger: Logger): Promise<void> {
  const timeoutSeconds = positiveNumberFromEnv('KNOWLEDGE_INGESTION_JOB_TIMEOUT_SECONDS', DEFAULT_JOB_TIMEOUT_SECONDS);
  const pollMs = positiveNumberFromEnv('KNOWLEDGE_INGESTION_JOB_POLL_MS', DEFAULT_JOB_POLL_MS);
  const deadline = Date.now() + timeoutSeconds * 1000;
  let polls = 0;

  while (Date.now() < deadline) {
    polls += 1;
    let statusResponse: Awaited<ReturnType<typeof invokePluginTool>>;
    try {
      statusResponse = await invokePluginTool(PLUGIN_NAME, 'kubectl_exec_command', {
        args: [
          'get',
          `job/${jobName}`,
          '-n',
          namespace,
          '-o',
          'jsonpath={.status.conditions[?(@.status=="True")].type}',
        ],
      });
    } catch (error) {
      // The status call was rejected: the Job's state is unknown, so it is
      // deleted, best-effort, and the very same rejection is rethrown.
      await cancelKnowledgeIngestionJob(namespace, jobName, requestId, logger);
      throw error;
    }

    if (!statusResponse.success) {
      const error = statusResponse.error as { message?: string } | undefined;
      const failure = new Error(error?.message || 'Knowledge ingestion job did not complete');
      await cancelKnowledgeIngestionJob(namespace, jobName, requestId, logger);
      throw failure;
    }

    // `kubectl_exec_command`'s handler catches kubectl's own failure
    // internally and returns it as a nested {success:false} result rather than
    // rejecting - checking only the RPC-level `statusResponse.success` above
    // would miss a kubectl error (Job not found, forbidden) and treat it as
    // "no terminal condition yet". Report it at once, with the pod diagnostics.
    const statusPayload = statusResponse.result as
      | { success: boolean; data?: string; error?: string; message?: string }
      | undefined;
    if (statusPayload && statusPayload.success === false) {
      const failureDetail = await describeJobFailureForDiagnostics(namespace, jobName, requestId, logger);
      const failure = new Error(
        `Knowledge ingestion job did not complete${failureDetail ? ` (${failureDetail})` : ''}: ${
          statusPayload.error || statusPayload.message || 'condition never met'
        }`
      );
      // Not-found, forbidden or any other kubectl error says nothing about
      // whether the Job is still running, so it is deleted after the diagnostics.
      await cancelKnowledgeIngestionJob(namespace, jobName, requestId, logger);
      throw failure;
    }

    const condition = terminalConditionFromJobStatus(statusPayload?.data);
    if (condition === 'Complete') {
      logger.info('Knowledge ingestion job reported Complete', { requestId, jobName, namespace, polls });
      return;
    }
    if (condition === 'Failed') {
      logger.warn('Knowledge ingestion job reported Failed', { requestId, jobName, namespace, polls });
      const failureDetail = await describeJobFailureForDiagnostics(namespace, jobName, requestId, logger);
      throw new KnowledgeIngestionJobError(
        `Knowledge ingestion job did not complete${failureDetail ? ` (${failureDetail})` : ''}: the Job reported the Failed condition`
      );
    }

    await sleep(pollMs);
  }

  logger.warn('Knowledge ingestion job did not reach a terminal condition before the timeout', {
    requestId,
    jobName,
    namespace,
    polls,
    timeoutSeconds,
  });
  const failureDetail = await describeJobFailureForDiagnostics(namespace, jobName, requestId, logger);
  const failure = new KnowledgeIngestionJobError(
    `Knowledge ingestion job did not complete${failureDetail ? ` (${failureDetail})` : ''}: timed out after ${timeoutSeconds}s`
  );
  // The Job may still be running and writing to the knowledge base after the
  // caller has this error: delete it, after the diagnostics.
  await cancelKnowledgeIngestionJob(namespace, jobName, requestId, logger);
  throw failure;
}

// Even after the Job reports `Complete`, a field-selector query for the
// Succeeded pod can transiently return zero results: the Job controller's
// condition and the Pod's phase reaching the API server's watch cache are
// eventually consistent, not atomic. Retry to absorb that race instead of
// failing on the first empty result.
//
// Widened from an initial 5x200ms (1s) budget after that proved insufficient
// in CI: under real resource contention the lag measured well over a second,
// so 5 attempts still exhausted before the pod became visible. The 20x750ms
// defaults give ~15s of headroom, still tiny next to the 600s per-job wait
// timeout. Configurable so tests aren't stuck waiting on real timers.
async function findSucceededPodName(namespace: string, jobName: string): Promise<string> {
  const maxAttempts = Number(process.env.KNOWLEDGE_INGESTION_POD_LOOKUP_MAX_ATTEMPTS || '20');
  const retryDelayMs = Number(process.env.KNOWLEDGE_INGESTION_POD_LOOKUP_RETRY_MS || '750');

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const podsResponse = await invokePluginTool(PLUGIN_NAME, 'kubectl_exec_command', {
      args: [
        'get',
        'pods',
        '-n',
        namespace,
        '-l',
        `job-name=${jobName}`,
        '--field-selector=status.phase=Succeeded',
        '-o',
        // [*] rather than [0]: kubectl's jsonpath errors out (exit 1) when
        // indexing into an empty items array, instead of just returning ''.
        'jsonpath={.items[*].metadata.name}',
      ],
    });

    if (!podsResponse.success) {
      const error = podsResponse.error as { message?: string } | undefined;
      throw new Error(error?.message || 'Failed to look up the succeeded knowledge ingestion pod');
    }

    const podsPayload = podsResponse.result as { success: boolean; data?: string; error?: string; message?: string };
    if (!podsPayload?.success) {
      throw new Error(
        podsPayload?.error || podsPayload?.message || 'Failed to look up the succeeded knowledge ingestion pod'
      );
    }

    const podName = (podsPayload.data || '').trim().split(/\s+/)[0];
    if (podName) {
      return podName;
    }

    if (attempt < maxAttempts) {
      await sleep(retryDelayMs);
    }
  }

  const diagnostics = await describeJobPodsForDiagnostics(namespace, jobName);
  throw new KnowledgeIngestionJobError(
    `Knowledge ingestion job completed but no succeeded pod could be found${diagnostics ? ` (pods: ${diagnostics})` : ''}`
  );
}

// The termination reasons the pod summary may carry. A reason is Kubernetes' or the container runtime's text, and text we
// did not write reaches a caller only when it is one of a fixed set of words (GitHub issue #620).
const POD_TERMINATION_REASONS = new Set([
  'OOMKilled',
  'Error',
  'Completed',
  'ContainerCannotRun',
  'DeadlineExceeded',
  'StartError',
]);

// The listing is `<name>=<phase> ... |<reason>;<reason>;...`: every pod's name and phase, then every pod's termination
// reason in the same order. A reason is read only from the second part and only as a whole listed word, so nothing it
// holds can add a pod, or text of its own, to the summary.
function boundPodSummary(listing: string): string {
  const [podPart, ...reasonParts] = listing.split('|');
  const pods = podPart.split(/\s+/).filter(Boolean);
  // Every reason ends with `;`. Another count means a reason holds a `;`, and then they cannot be told apart.
  const reasons = reasonParts.join('|').split(';').slice(0, -1);
  const aligned = reasons.length === pods.length;
  return pods
    .map((pod, index) => (aligned && POD_TERMINATION_REASONS.has(reasons[index]) ? `${pod}/${reasons[index]}` : pod))
    .join(' ');
}

// Best-effort diagnostic snapshot of every pod for this job (no phase
// filter), so a repeat failure shows real pod state (Pending = scheduling
// starvation, Failed = a real crash, Running = still executing) instead of
// requiring another blind guess. A pod whose worker container has ended also
// says why, for example `Failed/OOMKilled`. Must never itself throw -- a
// failed diagnostic query should not mask the original "no succeeded pod" error.
async function describeJobPodsForDiagnostics(namespace: string, jobName: string): Promise<string> {
  try {
    const response = await invokePluginTool(PLUGIN_NAME, 'kubectl_exec_command', {
      args: [
        'get',
        'pods',
        '-n',
        namespace,
        '-l',
        `job-name=${jobName}`,
        '-o',
        'jsonpath={range .items[*]}{.metadata.name}{"="}{.status.phase}{" "}{end}{"|"}{range .items[*]}' +
          `{.status.containerStatuses[?(@.name=="${WORKER_CONTAINER_NAME}")].state.terminated.reason}{";"}{end}`,
      ],
    });

    if (!response.success) {
      return '';
    }

    const payload = response.result as { success: boolean; data?: string };
    if (!payload?.success) {
      return '';
    }

    return boundPodSummary(payload.data || '');
  } catch {
    return '';
  }
}

/**
 * The longest worker failure message the diagnostics hand the caller: one line, redacted, marker included. The same
 * bound the `version` tool gives a dependency's diagnostic (GitHub issue #385).
 */
const MAX_CALLER_FAILURE_RESULT_LENGTH = 500;

/**
 * What the caller is told when a Complete Job's result line is the worker's own failure (GitHub issue #401): this text, then
 * `: <the worker's message>` when it gave a usable one. Not "Failed to parse knowledge ingestion job output": the line parsed.
 */
const WORKER_FAILED_MESSAGE = 'Knowledge ingestion job failed';

/**
 * The longest failed-pod log tail written to the server log: one line, redacted, marker included. The bound
 * `logUnexpectedError` gives a stack (MAX_LOGGED_STACK_LENGTH). A longer tail keeps its END (see `loggedFailedPodTail`).
 */
const MAX_LOGGED_FAILED_POD_TAIL_LENGTH = 4000;

/** Starts a logged failed-pod tail whose beginning was cut off. It counts inside MAX_LOGGED_FAILED_POD_TAIL_LENGTH. */
const LOGGED_FAILED_POD_TAIL_MARKER = '(truncated)...';

/**
 * The most raw characters of a failed-pod tail that reach the redaction: the redaction's own window, 1 MiB
 * (MAX_TEXT_BEFORE_REDACTION), so a tail that fits is not cut again by the runner: `safeErrorText` reads it whole. A longer
 * raw tail is first reduced to its last whole lines that fit (see `startOfLastLines`), reviews CR-001 and CR-101.
 */
const MAX_RAW_FAILED_POD_TAIL_LENGTH = MAX_TEXT_BEFORE_REDACTION;

/** How many of the failed pod's last lines go to the server log. */
const LOGGED_FAILED_POD_TAIL_LINES = 50;

/**
 * How many of the failed pod's last lines are read for context: the logged ones and 200 lines in front of them. The extra lines are never
 * logged; they are the context the first logged line is judged against (see `loggedFailedPodTail`, GitHub issues #452 and #526).
 */
const FAILED_POD_LOG_READ_LINES = LOGGED_FAILED_POD_TAIL_LINES + 200;

/**
 * The output bound `loggedFailedPodTail` gives `safeErrorText`: none that any text could reach. The redaction can make text
 * longer (`?a ` becomes `?*** `, 3 characters to 5), and `safeErrorText` cuts an output over its bound to the START of the
 * text behind a trailing `...(truncated)`, which would lose the end of the tail, the cause, again (review CR-101). With this
 * bound `safeErrorText` returns the redacted text whole, with no marker (its input is at most
 * MAX_RAW_FAILED_POD_TAIL_LENGTH characters, so it never cuts the input either), and the only cut left is the one
 * `loggedFailedPodTail` makes itself, at the end.
 */
const FAILED_POD_TAIL_REDACTION_OUTPUT_BOUND = Number.MAX_SAFE_INTEGER;

/**
 * The worker's own failure message, when the failed pod's log ends with its result (GitHub issue #400, design D1).
 *
 * The last non-empty line is the worker's result only when the worker got as far as printing one (the success path reads
 * its log the same way). It is a failure result only when it is a JSON object whose `success` is `false` and whose
 * `error.message` is a non-empty string. Anything else, a stack frame of a worker that crashed before it printed a result,
 * another log line, JSON of another shape, gives `undefined`: none of the log's text is then the caller's to see. The
 * message is cut to one line of at most MAX_CALLER_FAILURE_RESULT_LENGTH characters with credential-shaped values
 * redacted, because it can carry text from below the worker (a plugin's, say). Never throws.
 */
function workerFailureMessage(logTail: string): string | undefined {
  const lastLine = logTail.trim().split('\n').filter(Boolean).pop();
  if (!lastLine) {
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(lastLine);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }

  const { success, error } = parsed as { success?: unknown; error?: unknown };
  if (success !== false || typeof error !== 'object' || error === null) {
    return undefined;
  }

  return boundedWorkerMessage((error as { message?: unknown }).message);
}

/**
 * A worker's failure message as the caller may see it: one line, credential-shaped values redacted, at most
 * MAX_CALLER_FAILURE_RESULT_LENGTH characters. `undefined` when the message is not a non-empty string or is only
 * whitespace, which would leave nothing after the label it is put behind. Both places that hand a worker's message to the
 * caller use it: the failed pod's result (`workerFailureMessage`) and a Complete Job's result (GitHub issue #401).
 */
function boundedWorkerMessage(message: unknown): string | undefined {
  if (typeof message !== 'string' || !message) {
    return undefined;
  }
  return safeErrorText(message, MAX_CALLER_FAILURE_RESULT_LENGTH) || undefined;
}

/**
 * The failed pod's log tail as the server log gets it (GitHub issue #400, design D2; GitHub issue #452): one line,
 * redacted, at most MAX_LOGGED_FAILED_POD_TAIL_LENGTH characters. A tail that is too long keeps its END behind a leading
 * marker, not its start (which is what `safeErrorText(tail, max)` alone keeps), because the end is where the cause is: the
 * worker's result is the last line and a crash's stack trace starts a few lines from the end, while the first lines are
 * routine (a real pod's first line is a plugin-discovery record that lists every tool).
 *
 * ORDER MATTERS: the tail is redacted first and the end is taken after. Cutting the raw text at a character offset could
 * start the tail in the middle of a secret, and a suffix of a secret has no key in front of it, which the redaction cannot
 * recognise.
 *
 * Three steps come before the redaction, and each starts the redacted text at a line boundary.
 *
 * (1) The last LOGGED_FAILED_POD_TAIL_LINES lines. The pod's log is read with 200 lines more than that (see
 * FAILED_POD_LOG_READ_LINES; with one line more when that read fails), and those are CONTEXT: they are never logged, they are what the first logged line is judged
 * against (step 3). A log of at most 50 lines is the whole log and is logged whole.
 *
 * (2) A very large raw tail (reviews CR-001 and CR-101). `safeErrorText` cuts text over 1 MiB to its FIRST MiB before it does
 * anything else, so a raw tail over 1 MiB (`kubectl_logs` output can reach 100 MiB, and a worker line can be long) would
 * lose its end, the cause, and a credential split by that cut would have no `@` or key left to be recognised. So a raw tail
 * over MAX_RAW_FAILED_POD_TAIL_LENGTH, the redaction's own 1 MiB window, is reduced to its last WHOLE lines that fit in it
 * (see `startOfLastLines`). A final line that alone is longer contributes no text (nothing it holds is worth half a
 * credential), and the logged tail is then the marker alone. A tail that lost lines this way starts with the marker, as one
 * cut at the end of the redaction does. The lines read before the cut are the context for step 3.
 *
 * (3) Lines at the front that a credential begun before them would swallow (GitHub issue #452). The redaction sees only the
 * text it is given, and `safeErrorText` turns every whitespace run into one space before it redacts, so a credential written
 * on more than one line (`password:` at the end of a line and the value on the next, a quoted value with a real line break,
 * `Authorization: Bearer` and then the token, `password` at the end of a line and `: value` on the next) is one credential to
 * it, and is redacted whole whenever both lines are in the text. At the start of the text that is not so: the key is on a line that is not there, and the first line is a bare value
 * that the redaction logs as written. A boundary inside a multi-line quoted value also changes how the redaction pairs the
 * quotes after it (it pairs a quote with the next one), so a LATER credential written on one line could be logged as written
 * too. So the context is tested with `leavesCredentialOpen`, and while the text so far (the context and the lines
 * dropped after it) leaves a credential open, the next line is dropped. The context is judged twice, and either judgement
 * drops the line: the one line before the text alone, and all the lines read before the text (GitHub issue #526: a key
 * further back, or a blank line between a key and its value). The longer text does not replace the one line, because it can
 * read as closed where the line alone reads as open (`Authorization: Bearer` and then `password:` reads as a bearer token),
 * and reading more must only ever drop more. A harmless context drops nothing, so the first
 * logged line of an ordinary tail is still logged. A tail that dropped lines this way starts with the marker, as for any tail
 * that lost lines. The LAST line is never dropped (it is the worker's result or the end of a stack, the cause), so at most one
 * line less than the text has is dropped, and the tail is never the marker alone for that reason; a last line that follows an
 * open credential and is its value is therefore logged as written (only when it is the whole text: the log's last line alone).
 *
 * Why the drop is conditional on the line BEFORE the text, not on the first line: dropping the first line unconditionally
 * only moves the boundary. When the first line is the KEY's line, dropping it leaves the value's line first, which is the
 * leak (the auditor of #400 measured 14 of 14 inputs leaking on one side of an unconditional trim). The lines before the text
 * say whether the first line is a value, and that is what the extra lines read give.
 *
 * The context lines are for this warning only: the result the caller's message is read from, and the check that the log is not
 * empty, are made on the last LOGGED_FAILED_POD_TAIL_LINES lines (see `describeJobFailureForDiagnostics`).
 *
 * Limits that remain (best effort, GitHub issue #526): the context is the 200 lines before the 50, so a key further back is
 * not seen, and a value line of it can be logged; the context is judged by its last 1 MiB, so a quoted value that
 * opened more than 1 MiB before its end is not seen. A line that merely ends in a credential word (`expired token`) is read as
 * a key whose separator is still to come, and costs the next line, blank lines in between or not. (The pairing of quotes INSIDE the
 * logged lines, which used to leak `S` of `safeErrorText('token="zzz\npassword="S"')`, is closed in `safeErrorText`: a quoted
 * value ends where another credential begins.) A secret in a shape the redaction does not know (no key) is not caught either. This
 * is the best-effort limit of the redaction, as the `safeErrorText` header already says of a PEM key: it reaches the server
 * log only, never a caller, and it is not a guarantee.
 *
 * Everything after those steps: the kept text is never over 1 MiB, so `safeErrorText` cuts none of its input, and it is given
 * an output bound no text can reach (FAILED_POD_TAIL_REDACTION_OUTPUT_BOUND), so it cuts none of its output and adds no
 * marker of its own, even where the redaction made the text longer. The only cut left is the one made here, at the end.
 * Never throws.
 */
function loggedFailedPodTail(log: string): string {
  const { start, cutByLength } = startOfLastLines(log, MAX_RAW_FAILED_POD_TAIL_LENGTH, LOGGED_FAILED_POD_TAIL_LINES);
  let rest = log.slice(start);
  // The one line before the text, then all that was read before it: the shorter one first, as it is the cheaper to judge.
  // Of all of it only the last 1 MiB is kept: no more is judged, and the whole would be copied for every line judged.
  const contexts =
    start > 0
      ? [
          lineEndingAt(log, start - 1),
          log.slice(Math.max(0, start - 1 - MAX_TEXT_BEFORE_REDACTION), start - 1),
        ]
      : [''];
  let dropped = '';
  let droppedLines = cutByLength;
  const leftOpen = () => contexts.some((context) => leavesCredentialOpen(context + dropped));
  // Only a line that another line follows is dropped: the last line, the worker's result or the end of a stack, is the cause
  // and is always kept. At most LOGGED_FAILED_POD_TAIL_LINES - 1 lines are dropped, as the text has no more.
  for (let lineEnd = rest.indexOf('\n'); lineEnd >= 0 && leftOpen(); lineEnd = rest.indexOf('\n')) {
    dropped += `\n${rest.slice(0, lineEnd)}`;
    rest = rest.slice(lineEnd + 1);
    droppedLines = true;
  }
  const redacted = rest ? safeErrorText(rest, FAILED_POD_TAIL_REDACTION_OUTPUT_BOUND) : '';
  if (!droppedLines && redacted.length <= MAX_LOGGED_FAILED_POD_TAIL_LENGTH) {
    return redacted;
  }
  return (
    LOGGED_FAILED_POD_TAIL_MARKER +
    redacted.slice(-(MAX_LOGGED_FAILED_POD_TAIL_LENGTH - LOGGED_FAILED_POD_TAIL_MARKER.length))
  );
}

/** A word no log line holds, put after a text to see whether the redaction masks what comes after it. */
const CREDENTIAL_PROBE = 'zq7probe9';

/**
 * Whether the text leaves a credential open at its end: a key and its separator, an authorization scheme, or an unterminated
 * quote of a credential's value, with the value still to come; or a key with its SEPARATOR still to come (`password` at the
 * end of a line and `: value` on the next one, which the redaction reads as one credential when both lines are in its text).
 * Judged by the redaction itself: a word that follows the text, alone and then behind a `:`, is masked as the credential's
 * value when the text leaves one open, and comes back unchanged otherwise. So it recognises what the redaction recognises, no
 * more. A line that merely ends in a credential word (`token expired for token`) counts as open and costs the next line: the
 * safe direction. Only the last 1 MiB of the text is judged (the redaction reads no more), so a credential whose open quote
 * began more than that before the end is not seen. Never throws.
 */
function leavesCredentialOpen(text: string): boolean {
  if (!text.trim()) {
    return false;
  }
  // The redaction reads at most 1 MiB of its text: keep the END of a longer one, where an open credential would be.
  const end = text.slice(-(MAX_TEXT_BEFORE_REDACTION - CREDENTIAL_PROBE.length - 4));
  return [` ${CREDENTIAL_PROBE}`, ` : ${CREDENTIAL_PROBE}`].some(
    (probe) =>
      !safeErrorText(`${end}${probe}`, FAILED_POD_TAIL_REDACTION_OUTPUT_BOUND).endsWith(probe)
  );
}

/** The line of `text` whose last character is at `lastIndex` (a line break there is not part of it). */
function lineEndingAt(text: string, lastIndex: number): string {
  const end = text.charAt(lastIndex) === '\n' ? lastIndex : lastIndex + 1;
  return text.slice(text.lastIndexOf('\n', end - 1) + 1, end);
}

/**
 * Where the last whole lines of `text` (split on `\n`) start: at most `maxLines` of them, with a total length, separators
 * included, of at most `maxLength`. `cutByLength` is true when the length, not the number of lines, stopped the walk (a
 * line that does not fit, so a last line that alone is too long gives `start` at the end of the text and no text at all).
 * Lines are kept from the end and never in part, so `start` is a line boundary. Walks back with `lastIndexOf`, so it copies
 * none of a very large text.
 */
function startOfLastLines(
  text: string,
  maxLength: number,
  maxLines: number
): { start: number; cutByLength: boolean } {
  let start = text.length;
  let lineEnd = text.length;
  let lines = 0;
  while (lineEnd > 0 && lines < maxLines) {
    const lineStart = text.lastIndexOf('\n', lineEnd - 1) + 1;
    if (text.length - lineStart > maxLength) {
      return { start, cutByLength: true };
    }
    start = lineStart;
    lineEnd = lineStart - 1;
    lines += 1;
  }
  return { start, cutByLength: false };
}

// Best-effort: when the Job never reaches Complete, say which pods it had and, for the first Failed pod, why it failed
// (GitHub issue #400, design D1-D4). Returns `pods: <summary>`, plus `; <pod> result: <message>` when that pod's log ends
// with the worker's failure result; no other text of the log reaches the caller, because the runner's message is the
// caller's to see and a pod's log is server log text. The last 50 lines are written to the server log once, one line,
// redacted and bounded (a longer tail keeps its end, see loggedFailedPodTail). Never throws: the whole body, the log
// write included, is inside the `try`, so a log that cannot be read, parsed or written costs at most the worker's
// result, never the error being reported.
async function describeJobFailureForDiagnostics(
  namespace: string,
  jobName: string,
  requestId: string,
  logger: Logger
): Promise<string> {
  const podsSummary = await describeJobPodsForDiagnostics(namespace, jobName);
  if (!podsSummary) {
    return '';
  }

  const failedPodName = podsSummary
    .split(/\s+/)
    .filter(Boolean)
    .map((entry) => entry.split(/[=/]/))
    .find(([, phase]) => phase === 'Failed')?.[0];

  if (!failedPodName) {
    return `pods: ${podsSummary}`;
  }

  // The last `lines` lines of the pod's log, or `undefined` when they cannot be read.
  const readLog = async (lines: number): Promise<string | undefined> => {
    try {
      const response = await invokePluginTool(PLUGIN_NAME, 'kubectl_logs', {
        resource: `pod/${failedPodName}`,
        namespace,
        args: [`--tail=${lines}`],
      });
      const payload = response.success ? (response.result as { success: boolean; data?: string }) : undefined;
      return payload?.success ? payload.data || '' : undefined;
    } catch {
      return undefined;
    }
  };

  try {
    // The longer read can fail where a short one succeeds: the plugin buffers 100 MiB at most. So the logged lines and one
    // line of context are read beside it, not after it, which keeps the diagnostics to two calls' time.
    const [longRead, shortRead] = await Promise.all([
      readLog(FAILED_POD_LOG_READ_LINES),
      readLog(LOGGED_FAILED_POD_TAIL_LINES + 1),
    ]);
    const data = longRead ?? shortRead;
    if (data === undefined) {
      return `pods: ${podsSummary}`;
    }

    // The log's own last line terminator ends its last line; it does not start another one. The lines before the last 50 are
    // context for the logged warning only: the result the caller sees and the empty-log check read the last 50 lines.
    const log = data.replace(/\r?\n$/, '');
    const logTail = log.slice(startOfLastLines(log, Infinity, LOGGED_FAILED_POD_TAIL_LINES).start).trim();
    if (!logTail) {
      return `pods: ${podsSummary}`;
    }

    logger.warn('Knowledge ingestion job failed pod log tail', {
      requestId,
      jobName,
      namespace,
      pod: failedPodName,
      tail: loggedFailedPodTail(log),
    });

    const result = workerFailureMessage(logTail);
    return result ? `pods: ${podsSummary}; ${failedPodName} result: ${result}` : `pods: ${podsSummary}`;
  } catch {
    return `pods: ${podsSummary}`;
  }
}

// Best-effort cancellation of the ingestion Job (GitHub issue #242, item 1;
// OpenSpec change cancel-kb-work-when-caller-moves-on, design D1 and D3).
// Called when the wait ended without a result and the Job's state is unknown:
// a timeout, or a status query that failed. Such a Job may still be running and
// writing to the knowledge base after the caller has been given an error, and
// `ttlSecondsAfterFinished` only removes a Job that has FINISHED.
//
// The delete goes through the same plugin tool as the status queries, by the
// exact Job name from `getJobName` (never a label selector, which could match
// more than one Job) and with an argument array, never a shell string. The name
// is not an ownership check: it keeps only the first 24 characters of the
// lowercase slugified uri (`doc` when that is empty) and up to the last
// `JOB_NAME_SUFFIX_LENGTH` lowercase alphanumeric characters of the request id
// (a base-36 timestamp when none remain; see the comment on that constant for
// why it is not shorter). It is safe in practice because this request's
// own `kubectl apply` of the Job succeeded before the wait began, and a second
// Job of the same name cannot be applied while the first exists (its
// `spec.template` is immutable); the one gap is a Job that disappears on its
// own and is re-created under the same name by a colliding request before this
// delete runs (design.md of cancel-kb-work-when-caller-moves-on, audit finding
// SEC-001). `--ignore-not-found` makes
// it safe when the Job is already gone; `--wait=false` returns at once instead
// of holding the caller's error back until the pods terminate. It has no
// `--request-timeout` or `--timeout` for the same reason the status query has
// none (see the comment on waitForJobCompletion): the bound is the plugin's own
// 30s process limit.
//
// Must never itself throw -- like the pod diagnostics, a failed delete (the
// likely case when the status query failed because the plugin is down) must not
// mask the original error. It logs one warning with the request id, Job name and
// namespace for a plugin-level failure, a nested kubectl failure or a rejection,
// and returns.
async function cancelKnowledgeIngestionJob(
  namespace: string,
  jobName: string,
  requestId: string,
  logger: Logger
): Promise<void> {
  const logFailure = (reason: string): void => {
    logger.warn('Failed to delete the knowledge ingestion job after its wait ended without a result', {
      requestId,
      jobName,
      namespace,
      reason: reason.slice(0, 500),
    });
  };

  try {
    const response = await invokePluginTool(PLUGIN_NAME, 'kubectl_exec_command', {
      args: ['delete', `job/${jobName}`, '-n', namespace, '--ignore-not-found=true', '--wait=false'],
    });

    if (!response.success) {
      const error = response.error as { message?: string } | undefined;
      logFailure(error?.message || 'the plugin call failed');
      return;
    }

    const payload = response.result as { success: boolean; error?: string; message?: string } | undefined;
    if (payload && payload.success === false) {
      logFailure(payload.error || payload.message || 'kubectl reported a failure');
      return;
    }

    logger.info('Deleted the knowledge ingestion job after its wait ended without a result', {
      requestId,
      jobName,
      namespace,
    });
  } catch (error) {
    logFailure(error instanceof Error ? error.message : String(error));
  }
}

export async function runKnowledgeIngestionJob(
  input: KnowledgeIngestionJobInput,
  logger: Logger
): Promise<IngestResponse> {
  if (!isPluginInitialized()) {
    throw new KnowledgeIngestionJobError('Plugin system not initialized');
  }

  const { namespace, jobName, manifest } = buildKnowledgeIngestionJobManifest(input);

  // The cap on the ingest Jobs this process waits on at once (GitHub issue #621, OpenSpec change cap-concurrent-ingest-jobs, design D2).
  // The slot is taken after the build, so a request a Job cannot carry is still refused for its content (INVALID_CONTENT) when the
  // server is full and takes no slot, and before the first plugin call, so an ingest refused for the cap creates no Job and makes no
  // call. It is taken on the line before the `try`, with nothing between that can throw, and given back by the `finally` on every way
  // out: a result, a failed Job, a timeout (after the diagnostics and the Job's deletion), a rejected plugin call, any other error.
  const slot = takeIngestionSlot(logger);
  try {
    logger.info('Submitting knowledge ingestion job', {
      requestId: input.requestId,
      jobName,
      namespace,
    });

    const applyResponse = await invokePluginTool(PLUGIN_NAME, 'kubectl_apply', {
      manifest,
      namespace,
    });

    if (!applyResponse.success) {
      const error = applyResponse.error as { message?: string } | undefined;
      throw new Error(error?.message || 'Failed to submit knowledge ingestion job');
    }

    const applyPayload = applyResponse.result as { success: boolean; error?: string; message?: string } | undefined;
    if (applyPayload && applyPayload.success === false) {
      throw new Error(applyPayload.error || applyPayload.message || 'Failed to submit knowledge ingestion job');
    }

    // A Job that never reaches Complete (e.g. BackoffLimitExceeded - every pod
    // attempt crashed) must be reported as the real crash reason, not fall
    // through to the pod lookup and the misleading "no succeeded pod could be
    // found". waitForJobCompletion throws for Failed, timeout and a failed query.
    await waitForJobCompletion(namespace, jobName, input.requestId, logger);

    // `kubectl logs job/<name>` picks whichever pod the API lists first for the
    // job's selector, which can be a crashed earlier retry attempt rather than
    // the one that actually completed (backoffLimit allows a failed pod before
    // a successful retry). Look up the Succeeded pod by name explicitly so logs
    // always come from the attempt that produced the result.
    const succeededPodName = await findSucceededPodName(namespace, jobName);

    const logsResponse = await invokePluginTool(PLUGIN_NAME, 'kubectl_logs', {
      resource: `pod/${succeededPodName}`,
      namespace,
      args: ['--tail=200'],
    });

    if (!logsResponse.success) {
      const error = logsResponse.error as { message?: string } | undefined;
      throw new Error(error?.message || 'Failed to read knowledge ingestion job logs');
    }

    const logPayload = logsResponse.result as { success: boolean; data?: string; error?: string; message?: string };
    const rawLogs = logPayload?.data || '';
    const lastLine = rawLogs.trim().split('\n').filter(Boolean).pop() || '';

    if (!lastLine) {
      throw new KnowledgeIngestionJobError('Knowledge ingestion job did not emit a result');
    }

    try {
      const parsed = JSON.parse(lastLine) as
        | IngestResponse
        | { success: false; error?: { message?: string; code?: unknown; [key: string]: unknown } };
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error(`the last log line is not a result object: ${lastLine}`);
      }
      if (!parsed.success) {
        // A result is an object whose `success` is `true` or `false` (the worker prints `JSON.stringify(result)`). Anything
        // else without a truthy `success` (`{}`, a stray JSON log line) did not parse as a result, so it is a failure to parse
        // the output, not the worker's own failure (GitHub issue #401, review CR-002). The line is in the message for the server
        // log (a plain Error: the caller gets the fixed text, see manageKnowledge's Job-mode ingest).
        if ((parsed as { success?: unknown }).success !== false) {
          throw new Error(`the last log line is not a result, it has no "success" of true or false: ${lastLine}`);
        }
        // A controlled conflict of two concurrent ingests of one uri (GitHub issue #246): the worker
        // ended normally after printing it, so the Job is Complete and it is read here. Keep its code
        // for the caller instead of wrapping it as an output that could not be parsed. The worker's
        // error object is not passed on: the caller gets the fixed message of the code and only the
        // allow-listed, typed fields (GitHub issue #480, OpenSpec change bound-kb-ingest-conflict-409-payload).
        if ('error' in parsed && parsed.error && isIngestConflictCode(parsed.error.code)) {
          const payload = narrowIngestConflict(parsed.error.code, parsed.error);
          throw new KnowledgeIngestionConflictError(payload.message, parsed.error.code, payload.details);
        }
        // The worker's own message: from below the runner (a plugin's text can reach it), so it is cut and redacted before it
        // reaches the caller, as the message of a Failed Job's pod is (GitHub issue #401).
        const workerMessage = boundedWorkerMessage('error' in parsed ? parsed.error?.message : undefined);
        throw new KnowledgeIngestionJobError(workerMessage ? `${WORKER_FAILED_MESSAGE}: ${workerMessage}` : WORKER_FAILED_MESSAGE);
      }
      // The worker prints a long uri cut, since its line stays in the pod's log (GitHub issue #633): the caller gets its own back.
      return input.uri.length > REFUSAL_LOG_URI_MAX_CHARS && 'uri' in parsed ? { ...parsed, uri: input.uri } : parsed;
    } catch (error) {
      if (error instanceof KnowledgeIngestionConflictError || error instanceof KnowledgeIngestionJobError) {
        // The worker's own failed result, thrown above: it parsed, so it is not a failure to parse (GitHub issue #401).
        throw error;
      }
      throw new Error(`Failed to parse knowledge ingestion job output: ${error instanceof Error ? error.message : String(error)}`);
    }
  } finally {
    slot.release();
  }
}
