/**
 * Shared harness for the unit tests of the reasoning summary (OpenSpec change
 * show-interpreted-query-and-reasoning-status): a canned one-domain knowledge base, scripted AI
 * providers and a single `resolve` call into handleResolveIntentTool.
 *
 * The importing test file MUST mock the two modules this harness drives, before importing it:
 *   vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
 *   vi.mock('../../../src/db/audit-repository.js', () => ({ auditResolution: vi.fn().mockResolvedValue(undefined) }));
 */
import { vi } from 'vitest';
import type { Logger } from '../../../../src/core/error-handling.js';
import type { NlpMs } from '../../../../src/core/index.js';
import type { AgenticResult } from '../../../../src/core/ai-provider.interface.js';
import { searchKnowledgeBase } from '../../../../src/tools/manage-knowledge.js';
import { handleResolveIntentTool, type IntentResolutionResult } from '../../../../src/tools/intent-resolution.js';

export const silentLogger: Logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };

export const SYDNEY_ID = 'AU-NSW-SYD-HOSP-001';

/**
 * The submit-override warning exactly as the service writes it, written out here on purpose (a test that read the
 * production text for its own expectation could not catch a change to it). OpenSpec change
 * service-own-submit-override-warning.
 */
export const SUBMIT_OVERRIDE_WARNING = {
  code: 'SUBMIT_OVERRIDE',
  reason: 'NL_DRAFT_OVERRIDDEN',
  message: 'Natural language requested a draft, but submit:true was provided — forcing Acknowledged. Omit submit to honour the NLP draft.',
  httpStatus: 200,
} as const;

/**
 * The same warning when the request body it describes carries `submit: false`: the body is not forced to Acknowledged, so
 * the text says what the body does instead. Written out in full for the same reason. OpenSpec change
 * check-ai-claimed-class-and-status (GitHub issue #240, item 2). Since settle-resolve-intent-open-questions the handler
 * imposes the caller's explicit `submit` on the body first (applyExplicitSubmit), so a response never carries this
 * wording; buildSubmitOverrideWarning still writes it for a body passed to it with `submit: false`.
 */
export const SUBMIT_OVERRIDE_NOT_APPLIED_WARNING = {
  ...SUBMIT_OVERRIDE_WARNING,
  message: 'Natural language requested a draft and submit:true was provided, but this request body has submit:false, so it creates a Draft, not Acknowledged. The service did not apply submit:true to it.',
} as const;

const KB_RESOLUTION_CONFIG = {
  defaults: { serviceType: 'surgical-connectivity', serviceClass: 'critical-gold', priority: 'critical', redundancyRequired: true },
  entityAliases: { locations: { Sydney: SYDNEY_ID }, serviceTypes: { 'surgical slice': 'surgical-connectivity' } },
};
const KB_CONFIG = JSON.stringify({ resolutionConfig: KB_RESOLUTION_CONFIG });
/** KB_CONFIG with an access-technology alias block (KbScript.accessTechnology): "fiber" and "fibre" name `fibre`. */
const KB_ACCESS_TECHNOLOGY_CONFIG = JSON.stringify({
  resolutionConfig: { ...KB_RESOLUTION_CONFIG, preferredAccessTechnology: { fibre: ['fiber', 'fibre'] } },
});
/** A second knowledge-base domain, served only when a script asks for it (KbScript.secondDomain). */
const KB_SECOND_DOMAIN_CONFIG = JSON.stringify({
  resolutionConfig: {
    defaults: { serviceType: 'load-balancing', serviceClass: 'gold', priority: 'high', redundancyRequired: false },
    entityAliases: { locations: { Sydney: SYDNEY_ID }, serviceTypes: { 'load balancing': 'load-balancing' } },
  },
});
/**
 * A domain's resolution-config text with the given default service type and, when `serviceTypes` is given, a `serviceTypes` alias
 * block (alias -> canonical value; a canonical value is a service type the domain declares). Left out, the text carries no
 * `serviceTypes` block at all, as when the chunk that holds it was not retrieved (issue #430): then the domain's only service type
 * is its default. For KbScript.domainText.
 */
export function domainConfig(options: { defaultServiceType: string; serviceTypes?: Record<string, string> }): string {
  return JSON.stringify({
    resolutionConfig: {
      defaults: { serviceType: options.defaultServiceType, serviceClass: 'critical-gold', priority: 'critical', redundancyRequired: true },
      entityAliases: { locations: { Sydney: SYDNEY_ID }, ...(options.serviceTypes ? { serviceTypes: options.serviceTypes } : {}) },
    },
  });
}

export const KB_SPEC =
  '| surgical slice, hospital connectivity | ispec-hss-001 | hospital-surgical-slice-spec | https://example.com/surgical | 1.0 |';
/**
 * A second catalogue row, of the load-balancer domain, served in that domain's own catalogue file only when a script asks for it
 * (KbScript.loadBalancerSpec): the catalogue is then two rows of two domains, as the real one is, which a hold on a spec triple that
 * is no single row (issue #407) needs to tell a mixed-row triple from a correct row of another domain. Its patterns share none
 * with the first row's, so no existing query matches it.
 */
export const KB_LB_SPEC =
  '| application load balancer, load balancer spec | ispec-lb-001 | application-load-balancer-spec | https://example.com/load-balancer | 2.1 |';

function chunk(uri: string, content: string) {
  return { id: `${uri}-0`, content, score: 1, matchType: 'keyword' as const, uri, metadata: {}, chunkIndex: 0, totalChunks: 1 };
}

export interface KbScript {
  /** The first N deterministic passes find nothing (a pass is one resolution-config query). */
  emptyPasses?: number;
  /** Any knowledge-base query containing this text rejects (the text is the rewrite being verified). */
  failWhenQueryIncludes?: string;
  /**
   * The resolution-config answers also carry a load-balancing domain (alias "load balancing"), so a query naming both
   * services ("surgical slice" and "load balancing") is domain-ambiguous on the deterministic path.
   */
  secondDomain?: boolean;
  /**
   * The canned domain declares `preferredAccessTechnology` aliases ("fiber" and "fibre" name `fibre`), so a query naming one
   * gives the deterministic body a `preferences` object, and the merge reconciles the AI's preferences with it (issue #390).
   */
  accessTechnology?: boolean;
  /**
   * The knowledge base also holds the load-balancer domain, with its resolution config (as `secondDomain`) and its own catalogue
   * file carrying a second row (KB_LB_SPEC), so the catalogue the deterministic path parses is the rows of two domains
   * (issue #407). A query that names only the surgical slice still selects the first domain.
   */
  loadBalancerSpec?: boolean;
  /**
   * The knowledge base answers the resolution-config queries but returns no chunk for the `spec identity` query, so no
   * retrieved chunk holds a catalogue row (rows are parsed from every retrieved chunk, whatever document it comes from) and the
   * deterministic path parses a catalogue with no rows (issue #407), as against `emptyPasses`, where it finds no chunk at all
   * and parses nothing.
   */
  withoutCatalogue?: boolean;
  /**
   * Replaces the text one domain's chunk carries (issue #430, hold-service-type-outside-spec-domain), to give a domain service
   * types, a default service type or a catalogue row of its own. Each applies only where that chunk is served: `surgicalConfig`
   * is the surgical domain's resolution config (see `domainConfig`), `loadBalancerConfig` the load-balancer domain's (served under
   * `secondDomain` or `loadBalancerSpec`), `loadBalancerCatalogue` that domain's catalogue file (served under `loadBalancerSpec`).
   */
  domainText?: { surgicalConfig?: string; loadBalancerConfig?: string; loadBalancerCatalogue?: string };
}

/** Answer each deterministic-path query by its prefix, so the number of passes does not matter. */
export function installKb(script: KbScript = {}): void {
  let passes = 0;
  vi.mocked(searchKnowledgeBase).mockImplementation((async ({ query }: { query: string }) => {
    if (query.startsWith('resolution-config')) passes += 1;
    if (script.failWhenQueryIncludes && query.includes(script.failWhenQueryIncludes)) throw new Error('knowledge base unavailable');
    const found = (content: string, file: string) => ({ success: true, chunks: [chunk(`https://x/surgical-slice/${file}`, content)], totalMatches: 1 });
    if (passes <= (script.emptyPasses ?? 0) || query.startsWith('serviceTypes')) return { success: true, chunks: [], totalMatches: 0 };
    if (query.startsWith('spec identity')) {
      if (script.withoutCatalogue) return { success: true, chunks: [], totalMatches: 0 };
      const catalogue = found(KB_SPEC, 'spec-identity-catalogue.md');
      if (!script.loadBalancerSpec) return catalogue;
      const loadBalancerCatalogue = script.domainText?.loadBalancerCatalogue ?? KB_LB_SPEC;
      return { ...catalogue, chunks: [...catalogue.chunks, chunk('https://x/load-balancer/spec-identity-catalogue.md', loadBalancerCatalogue)], totalMatches: 2 };
    }
    const config = found(script.domainText?.surgicalConfig ?? (script.accessTechnology ? KB_ACCESS_TECHNOLOGY_CONFIG : KB_CONFIG), 'resolution-config.md');
    if (!script.secondDomain && !script.loadBalancerSpec) return config;
    const secondConfig = script.domainText?.loadBalancerConfig ?? KB_SECOND_DOMAIN_CONFIG;
    return { ...config, chunks: [...config.chunks, chunk('https://x/load-balancer/resolution-config.md', secondConfig)], totalMatches: 2 };
  }) as unknown as typeof searchKnowledgeBase);
}

/** The canned domain's specification id, specKey, IRI (KB_SPEC) and service type (KB_CONFIG's default). */
export const AI_SPEC_ID = 'ispec-hss-001';
export const AI_SPEC_KEY = 'hospital-surgical-slice-spec';
export const AI_EXPRESSION_IRI = 'https://example.com/surgical';
export const AI_SERVICE_TYPE = 'surgical-connectivity';
/** The second catalogue row (KB_LB_SPEC, served under KbScript.loadBalancerSpec): the load-balancer domain's id, specKey and IRI. */
export const LB_SPEC_ID = 'ispec-lb-001';
export const LB_SPEC_KEY = 'application-load-balancer-spec';
export const LB_EXPRESSION_IRI = 'https://example.com/load-balancer';

/**
 * The request body of a resolved AI answer that follows the prompt: it carries its own copies of the specification id, the
 * specKey, the specification IRI and the service type, each equal to the deterministic one and to the answer's own top level
 * (issue #374: the verification compares them; issue #391 added the specKey, and issue #388 compares the body with the top
 * level when the deterministic path has no value). Only those copies beside `humanExpression` and `submit`, so a test that
 * pins a body sees the smallest one that agrees.
 */
export function aiRequestBody(): Record<string, unknown> {
  return {
    // A paraphrase on purpose: the handler must overwrite it with the query as received.
    humanExpression: 'the AI paraphrase of the query',
    submit: true,
    intentSpecification: { id: AI_SPEC_ID, specKey: AI_SPEC_KEY },
    expression: { iri: AI_EXPRESSION_IRI, expressionValue: { context: { constraints: { serviceType: AI_SERVICE_TYPE } } } },
  };
}

/** Where the request body carries each copy the verification compares (issue #374, design D1; the specKey since issue #391). */
export const BODY_COPY_PATHS = {
  specId: ['intentSpecification', 'id'],
  specKey: ['intentSpecification', 'specKey'],
  iri: ['expression', 'iri'],
  serviceType: ['expression', 'expressionValue', 'context', 'constraints', 'serviceType'],
} as const satisfies Record<string, readonly string[]>;

/**
 * aiRequestBody() with the value at `path` replaced by `value`, or its key removed when `value` is undefined. `path` may stop
 * at any level, to replace a whole parent with a malformed value. Every level of the default body is an object.
 */
export function aiRequestBodyWith(path: readonly string[], value: unknown): Record<string, unknown> {
  const body = aiRequestBody();
  let node = body;
  for (const key of path.slice(0, -1)) node = node[key] as Record<string, unknown>;
  const last = path[path.length - 1];
  if (value === undefined) delete node[last];
  else node[last] = value;
  return body;
}

/** A resolved AI answer for the canned domain; every value equals what the deterministic path derives, in the body too. */
export function aiResolved(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    resolved: true,
    confidence: 1,
    entityConfidence: { location: 1, serviceType: 1, spec: 1 },
    constraints: { locationId: SYDNEY_ID, serviceType: AI_SERVICE_TYPE, serviceClass: 'critical-gold', priority: 'critical', redundancyRequired: true },
    specification: { specId: AI_SPEC_ID, specKey: AI_SPEC_KEY, expressionIri: AI_EXPRESSION_IRI },
    targets: { maxLatencyMs: 50, minAvailabilityPercent: 99.9, maxJitterMs: 10, maxPacketLossPercent: 0.1 },
    operation: { service: 'ic-ms', operation: 'createIntent', operationClass: 'create', inScope: true, confidence: 1, reason: 'defined' },
    requestBody: aiRequestBody(),
    ...overrides,
  };
}

function nlpMsWith(toolLoop: () => Promise<AgenticResult>): NlpMs {
  return { ai: { isInitialized: vi.fn(() => true), toolLoop: vi.fn(toolLoop) } } as unknown as NlpMs;
}

const loopResult = (finalMessage: string, status?: AgenticResult['status']) =>
  ({ finalMessage, iterations: 1, toolCallsExecuted: [], ...(status ? { status } : {}) }) as unknown as AgenticResult;

/**
 * The AI's answer as raw text, for a value JSON.stringify cannot write but a model can: `1e999`, which JSON.parse reads as
 * Infinity (issue #303).
 */
export const nlpMsAnsweringText = (text: string): NlpMs => nlpMsWith(async () => loopResult(text));
export const nlpMsAnswering = (json: Record<string, unknown>): NlpMs => nlpMsAnsweringText(JSON.stringify(json));
export const nlpMsRejecting = (message = 'AI provider unavailable'): NlpMs =>
  nlpMsWith(async () => {
    throw new Error(message);
  });
export const nlpMsFailing = (message = 'Error during investigation: 403'): NlpMs => nlpMsWith(async () => loopResult(message, 'failed'));

/** One resolveIntent call through the real handler; `nlpMs: null` means no AI provider. */
export async function resolve(intent: string, nlpMs: NlpMs | null, submit?: boolean): Promise<IntentResolutionResult> {
  process.env.DISPATCH_TOKEN_SECRET = 'test-secret-123';
  const response = await handleResolveIntentTool({ intent, submit }, nlpMs, silentLogger, 'req-reasoning-summary');
  return JSON.parse((response as unknown as { content: Array<{ text: string }> }).content[0].text) as IntentResolutionResult;
}
