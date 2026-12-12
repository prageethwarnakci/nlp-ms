/**
 * Vercel AI Provider Implementation
 *
 * Implements AIProvider interface using Vercel AI SDK.
 * Supports the full SupportedProvider set through a unified interface --
 * see the switch in initializeModel() below (currently: openai, google,
 * google_flash, anthropic + variants, xai, kimi + variants, amazon_bedrock,
 * openrouter, deepseek, custom, copilot, host, and more).
 */

import { generateText, jsonSchema, tool, stepCountIs } from 'ai';
import type { JSONSchema7 } from 'json-schema';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createXai } from '@ai-sdk/xai';
import { createAmazonBedrock } from '@ai-sdk/amazon-bedrock';
import { createOpenRouter } from '@openrouter/ai-sdk-provider';
import { makeCopilotCredentialResolver } from './copilot-token-exchanger';
import { retryCopilotAuthStatuses } from './copilot-fetch-retry';
import { AI_SERVICE_ERROR_TEMPLATES } from '../constants';
import {
  AIProvider,
  AIResponse,
  AIProviderConfig,
  ToolLoopConfig,
  AgenticResult,
} from '../ai-provider.interface';
import {
  generateDebugId,
  debugLogInteraction,
  debugLogPromptOnly,
  createAndLogAgenticResult,
  logEvaluationDataset,
  EvaluationMetrics,
} from './provider-debug-utils';
import { CURRENT_MODELS } from '../model-config';
import { INVESTIGATION_MESSAGES } from '../constants/investigation';
import { withAITracing } from '../tracing/ai-tracing';
import { getMaxRetries } from '../ai-retry-config';
import type { LanguageModel } from 'ai';

type SupportedProvider = keyof typeof CURRENT_MODELS;

// Type for Vercel AI SDK tool execution
interface ToolCallRecord {
  tool: string;
  input: unknown;
  output: unknown;
}

// Type for Vercel AI SDK message content parts
interface MessageContentPart {
  type: string;
  text?: string;
  toolName?: string;
  output?: unknown;
  result?: unknown;
  content?: unknown;
}

// Type for Vercel AI SDK messages
interface VercelMessage {
  role: string;
  content: string | MessageContentPart[];
  providerOptions?: Record<string, unknown>;
}

// Type for Vercel AI SDK usage with cache fields
interface VercelUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  cachedTokens?: number;
  cached_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

// Type for tool result
interface ToolResultPart {
  toolName?: string;
  output?: unknown;
}

// Copilot's model catalog requires dot notation (e.g. "claude-haiku-4.5",
// see the routing comment in initializeModel()'s 'copilot' case), but
// @ai-sdk/anthropic's internal getModelCapabilities() (node_modules/@ai-sdk/
// anthropic/dist/internal/index.mjs) matches known models by DASH notation
// (e.g. "claude-haiku-4-5"). Every Copilot Claude model ID therefore misses
// that lookup entirely, so the SDK can't determine the model's real
// max_tokens limit and falls back to a default that doesn't match what
// Copilot's backend actually enforces per model — e.g. it sent 128000 for
// claude-haiku-4.5, which Copilot rejected with "max_tokens: 128000 > 64000,
// which is the maximum allowed number of output tokens for
// claude-haiku-4-5-20251001" (confirmed live, 2026-07-25).
//
// This table mirrors that same SDK's real per-model breakpoints (copied
// from the dash-notation table above, keyed on the dot-notation IDs Copilot
// actually uses) so we can pass an explicit, correct maxOutputTokens for
// this path instead of relying on the SDK's broken auto-detection. Only
// applies to the copilot+Claude routing branch; every other provider still
// omits maxOutputTokens and lets the SDK use the model's natural maximum.
function getCopilotClaudeMaxOutputTokens(modelId: string): number {
  if (
    modelId.includes('claude-opus-4.8') ||
    modelId.includes('claude-opus-4.7') ||
    modelId.includes('claude-fable-5')
  ) {
    return 128000;
  }
  if (modelId.includes('claude-sonnet-4.6') || modelId.includes('claude-opus-4.6')) {
    return 128000;
  }
  if (
    modelId.includes('claude-sonnet-4.5') ||
    modelId.includes('claude-opus-4.5') ||
    modelId.includes('claude-haiku-4.5')
  ) {
    return 64000;
  }
  if (modelId.includes('claude-opus-4.1')) {
    return 32000;
  }
  if (modelId.includes('claude-sonnet-4')) {
    return 64000;
  }
  if (modelId.includes('claude-opus-4')) {
    return 32000;
  }
  if (modelId.includes('claude-3-haiku')) {
    return 4096;
  }
  // Conservative fallback for any Claude model not yet in this table —
  // matches the lowest "modern" (4.x/4-family) tier above rather than
  // risking another over-limit rejection.
  return 64000;
}

// Providers whose constructor branch calls @ai-sdk/openai's createOpenAI(),
// the SDK package that actually reads providerOptions.openai. 'deepseek' is
// deliberately excluded — it uses createOpenAICompatible from a different
// package, which does not read this namespace despite deepseek's API being
// wire-compatible with OpenAI's.
const OPENAI_SDK_PROVIDERS = new Set<SupportedProvider>(['openai', 'kimi', 'kimi_thinking', 'custom']);

// The GPT-6 model family (e.g. gpt-6-luna). Shared by the copilot routing in
// initializeModel() (served only on /responses) and by toolLoop's
// providerOptions (store:false, see toolLoop) so both agree on what "gpt-6" is.
function isGpt6Model(model: string): boolean {
  return model.startsWith('gpt-6');
}

export class VercelProvider implements AIProvider {
  private providerType: SupportedProvider;
  private model: string;
  private apiKey: string;
  private debugMode: boolean;
  private baseURL?: string;
  private customHeaders?: Record<string, string>;
  private authToken?: string;
  private modelInstance!: LanguageModel; // Vercel AI SDK model instance - initialized by initializeModel()
  // Tool-calling fallback instance — only set for copilot + gpt-5* models
  // (NOT gpt-6*: its /chat/completions always 400s, see initializeModel()).
  // Copilot's Responses API (modelInstance, above) rejects requests that
  // include `tools` with 404 "not_found" for at least gpt-5-mini, while
  // /chat/completions accepts tool-calling for that same model (confirmed
  // empirically — see vercel-provider.copilot.createOpenAI.test.ts Suite 3).
  // toolLoop uses this instance instead of modelInstance when set.
  private toolCallingModelInstance?: LanguageModel;
  // Explicit maxOutputTokens override for the copilot+Claude routing branch
  // — see getCopilotClaudeMaxOutputTokens() above for why this is needed.
  // undefined for every other provider/model, which preserves the existing
  // "let the SDK use the model's natural maximum" behavior everywhere else.
  private maxOutputTokensOverride?: number;

  constructor(config: AIProviderConfig) {
    this.apiKey = config.apiKey;
    this.providerType = config.provider as SupportedProvider;
    this.model = config.model || this.getDefaultModel();
    this.debugMode = config.debugMode ?? process.env.DEBUG_NLP_MS === 'true';
    this.baseURL = config.baseURL;
    this.customHeaders = config.customHeaders;
    this.authToken = config.authToken;

    this.validateConfiguration();
    this.initializeModel();
  }

  private validateConfiguration(): void {
    // Copilot resolves its credential from the env chain at fetch time — no apiKey required.
    if (!this.apiKey && !this.authToken && this.providerType !== 'copilot') {
      throw new Error(AI_SERVICE_ERROR_TEMPLATES.API_KEY_REQUIRED(this.providerType));
    }
    // Provider support is validated by the switch in initializeModel() —
    // no hardcoded provider list here.
  }

  private initializeModel(): void {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Vercel AI SDK provider types vary
      let provider: any;
      const headers = this.customHeaders;

      switch (this.providerType) {
        case 'openai':
          provider = createOpenAI({
            apiKey: this.apiKey,
            baseURL: this.baseURL || undefined,
            ...(headers && { headers }),
          });
          break;
        case 'google':
        case 'google_flash': // PRD #294: Gemini 3 Flash variant
          provider = createGoogleGenerativeAI({
            apiKey: this.apiKey,
            ...(headers && { headers }),
          });
          break;
        case 'anthropic':
        case 'anthropic_opus':
        case 'anthropic_haiku': {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const anthropicOpts: any = {
            ...(this.authToken ? { authToken: this.authToken } : { apiKey: this.apiKey }),
            ...(this.baseURL && { baseURL: this.baseURL }),
            ...(headers !== undefined && { headers }),
          };
          provider = createAnthropic(anthropicOpts);
          break;
        }
        case 'xai':
          provider = createXai({
            apiKey: this.apiKey,
            ...(headers && { headers }),
          });
          break;
        case 'kimi':
        case 'kimi_thinking':
          // Moonshot AI Kimi K2 - uses OpenAI-compatible API
          // Respect AI_PROVIDER_BASE_URL if set, otherwise use default
          provider = createOpenAI({
            apiKey: this.apiKey,
            baseURL: this.baseURL || 'https://api.moonshot.ai/v1',
          });
          this.modelInstance = provider.chat(this.model);
          return;
        case 'amazon_bedrock':
          // PRD #175: Amazon Bedrock provider
          // AWS SDK automatically uses credential chain:
          // 1. Environment variables (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_REGION)
          // 2. ~/.aws/credentials file
          // 3. IAM roles (EC2 instance profiles, ECS roles, EKS service accounts)
          provider = createAmazonBedrock({
            region: process.env.AWS_REGION || 'us-east-1',
          });
          break;
        case 'openrouter':
          // PRD #194: OpenRouter custom endpoint support
          // Use dedicated OpenRouter provider for proper format conversion
          provider = createOpenRouter({
            apiKey: this.apiKey,
          });
          break;
        case 'deepseek':
          // DeepSeek uses OpenAI-compatible API at api.deepseek.com
          // Respect AI_PROVIDER_BASE_URL if set, otherwise use default
          provider = createOpenAICompatible({
            name: 'deepseek',
            baseURL: this.baseURL || 'https://api.deepseek.com/v1',
            apiKey: this.apiKey,
          });
          this.modelInstance = provider.chatModel(this.model);
          return;
        case 'custom':
          // PRD #194: Generic custom endpoint support for OpenAI-compatible APIs
          // For non-OpenRouter custom endpoints (Ollama, vLLM, LiteLLM, etc.)
          if (!this.baseURL) {
            throw new Error(
              'Custom endpoint requires CUSTOM_LLM_BASE_URL to be set'
            );
          }
          provider = createOpenAI({
            apiKey: this.apiKey,
            baseURL: this.baseURL,
            ...(headers && { headers }),
          });
          // Use .chat() explicitly for custom endpoints to use /chat/completions instead of /responses
          this.modelInstance = provider.chat(this.model);
          return; // Early return - model instance already set
        case 'copilot': {
          // PRD #587: GitHub Copilot provider
          // Uses the raw GitHub token (gho_*, ghu_*) directly as a
          // Bearer credential against api.githubcopilot.com — no token-exchange step.
          //
          // Routing (mirrors Hermes Agent):
          //   - Claude model IDs (claude-*) → createAnthropic at githubcopilot.com
          //     because the Copilot OpenAI-compat non-streaming response for Claude omits
          //     the "index" field that @ai-sdk/openai requires, causing parse failures.
          //   - All other models → createOpenAI at githubcopilot.com (OpenAI-compat path)
          //
          // Model IDs must use dot notation matching the Copilot catalog
          //   (e.g. claude-sonnet-4.6, NOT claude-sonnet-4-6).
          //
          // Retries on 401 AND 403 by the one Copilot retry rule,
          // retryCopilotAuthStatuses (./copilot-fetch-retry, which says why):
          // Copilot's intermittent generic 403 is transient, and the AI SDK never
          // retries a 403. The embedding path uses the same rule (#329).
          const resolver = makeCopilotCredentialResolver(this.apiKey);
          // These headers were captured from VS Code Copilot Chat network traffic.
          // They are required by api.githubcopilot.com to accept the request —
          // the endpoint validates the Integration-Id and Editor-Version before routing.
          // Future maintainers: if GitHub changes the required headers, update here.
          const copilotHeaders = {
            'Copilot-Integration-Id': 'vscode-chat',
            'Editor-Version': 'vscode/1.104.1',
            'Openai-Intent': 'conversation-edits',
            'x-initiator': 'user',
          };
          // Raised from 30s (known-issues task 5): visualization generation
          // (11 combined tools, a large session-data-embedded system prompt)
          // was hitting a raw client-side AbortError — no HTTP response at
          // all — well before Copilot ever replied. Direct testing against
          // the real Copilot API showed even a much simpler tool-calling
          // request taking ~13.6s when it didn't hit a transient 403, and
          // the real production prompt is substantially larger, so 30s was
          // too tight a budget for this reasoning model under a large tool
          // schema. Applies to every Copilot-routed call (chat, tool_loop,
          // wrap_up) since they all share this fetch wrapper; a longer
          // timeout is harmless for fast calls, which finish long before
          // hitting the cap regardless.
          const COPILOT_FETCH_TIMEOUT_MS = 90000; // 90s
          const copilotFetch = (
            url: Parameters<typeof fetch>[0],
            init?: Parameters<typeof fetch>[1]
          ): Promise<Response> =>
            retryCopilotAuthStatuses(async () => {
              // Re-resolve on every attempt — cheap, and correct for the 401 case
              // where credentials may have been refreshed externally.
              const token = resolver.resolve();
              const headers = new Headers(init?.headers);
              headers.set('Authorization', `Bearer ${token}`);
              for (const [k, v] of Object.entries(copilotHeaders)) {
                headers.set(k, v);
              }
              const controller = new AbortController();
              const timeoutId = setTimeout(() => controller.abort(), COPILOT_FETCH_TIMEOUT_MS);
              try {
                return await fetch(url, { ...init, headers, signal: controller.signal });
              } finally {
                clearTimeout(timeoutId);
              }
            });
          const isClaudeModel = this.model.startsWith('claude-');
          if (isClaudeModel) {
            // Use Anthropic SDK routed through the Copilot endpoint.
            // baseURL must include /v1 — the SDK appends /messages, so the
            // final URL is https://api.githubcopilot.com/v1/messages.
            const anthropicProvider = createAnthropic({
              baseURL: 'https://api.githubcopilot.com/v1',
              apiKey: 'unused',    // required by SDK but overridden by copilotFetch
              fetch: copilotFetch,
            });
            this.modelInstance = anthropicProvider(this.model);
            this.maxOutputTokensOverride = getCopilotClaudeMaxOutputTokens(this.model);
          } else {
            provider = createOpenAI({
              apiKey: 'unused',
              baseURL: 'https://api.githubcopilot.com',
              fetch: copilotFetch,
            });
            // GPT-5- and GPT-6-family models are only accessible via OpenAI's
            // newer Responses API, not Chat Completions — Copilot's gateway
            // rejects them on /chat/completions with 400
            // "unsupported_api_for_model". The SDK's provider(model) call
            // defaults to /responses; .chat(model) forces /chat/completions.
            // Same baseURL either way, just a different sub-path the SDK
            // appends. Confirmed empirically against gpt-5.4-mini, and against
            // gpt-6-luna (catalog supported_endpoints: ["/responses",
            // "ws:/responses"]; /chat/completions 400s, /responses returns 200
            // with and without tools — verified 2026-10-26).
            const usesResponsesApi =
              this.model.startsWith('gpt-5') || isGpt6Model(this.model);
            this.modelInstance = usesResponsesApi
              ? provider(this.model)
              : provider.chat(this.model);
            // Tool-calling fallback: Copilot's Responses API rejects requests
            // that include `tools` with 404 "not_found" for at least
            // gpt-5-mini (confirmed empirically), even though the same model
            // works fine there for plain generation. /chat/completions DOES
            // accept tool-calling for gpt-5-mini — but NOT for every gpt-5
            // variant (gpt-5.4-mini still gets 400 unsupported_api_for_model
            // there), so this fallback instance may itself fail for some
            // gpt-5-family models. toolLoop (the only tool-calling call site)
            // prefers this instance when set; everything else keeps using
            // modelInstance (Responses API) unchanged.
            //
            // Deliberately gated on gpt-5 ONLY, NOT on usesResponsesApi: the
            // fallback exists because gpt-5-mini's /responses rejected `tools`.
            // gpt-6* has no such problem (its /responses accepts `tools`) and
            // its /chat/completions rejects every request, so setting this
            // instance for gpt-6* would make toolLoop prefer it and send all
            // tool-calling to the endpoint that always 400s.
            const needsChatToolFallback = this.model.startsWith('gpt-5');
            if (needsChatToolFallback) {
              this.toolCallingModelInstance = provider.chat(this.model);
            }
          }
          return; // Early return - model instance already set
        }
        default:
          throw new Error(
            `Cannot initialize model for provider: ${this.providerType}`
          );
      }

      this.modelInstance = provider(this.model);
    } catch (error) {
      throw new Error(
        `Failed to initialize ${this.providerType} model: ${error}`
      );
    }
  }

  getProviderType(): string {
    return this.providerType;
  }

  getDefaultModel(): string {
    return CURRENT_MODELS[this.providerType];
  }

  getModelName(): string {
    return this.model;
  }

  isInitialized(): boolean {
    return this.modelInstance !== undefined;
  }

  private logDebugIfEnabled(
    operation: string,
    prompt: string,
    response: AIResponse
  ): { promptFile: string; responseFile: string } | null {
    if (!this.debugMode) return null;

    const debugId = generateDebugId(operation);
    debugLogInteraction(
      debugId,
      prompt,
      response,
      operation,
      this.getProviderType(),
      this.model,
      this.debugMode
    );

    // Return the actual debug file names created
    return {
      promptFile: `${debugId}_prompt.md`,
      responseFile: `${debugId}_response.md`,
    };
  }

  async sendMessage(
    message: string,
    operation: string = 'generic',
    evaluationContext?: {
      user_intent?: string;
      interaction_id?: string;
    },
    options?: {
      abortSignal?: AbortSignal;
    }
  ): Promise<AIResponse> {
    if (!this.isInitialized()) {
      throw new Error(`${this.providerType} provider not initialized`);
    }

    return await withAITracing(
      {
        provider: this.providerType,
        model: this.model,
        operation: 'chat',
      },
      async () => {
        const startTime = Date.now();

        try {
          // Use Vercel AI SDK generateText
          // Note: maxOutputTokens not specified - provider will use model's
          // natural maximum, EXCEPT for copilot+Claude models, where
          // maxOutputTokensOverride is set — see getCopilotClaudeMaxOutputTokens().
          const result = await generateText({
            model: this.modelInstance,
            prompt: message,
            maxRetries: getMaxRetries('chat'),
            // Only when the caller gave one (GitHub issue #242, item 3): the
            // SDK stops the request and its own retries when it aborts.
            ...(options?.abortSignal && { abortSignal: options.abortSignal }),
            ...(this.maxOutputTokensOverride !== undefined && {
              maxOutputTokens: this.maxOutputTokensOverride,
            }),
            // Force system role (not developer) for OpenAI-compatible
            // providers only. Previously included unconditionally for every
            // provider — @ai-sdk's providerOptions are namespaced per SDK
            // package, so a non-matching provider ignores its own key
            // harmlessly, but sending it regardless is misleading (contrary
            // to this comment's own stated intent) and wastes a field on
            // every non-OpenAI request (cross-agent review CR-006,
            // 2026-07-28). copilot is intentionally excluded here even
            // though its non-Claude models route through createOpenAI too
            // (see the constructor's 'copilot' case) — sendMessage has no
            // cheap way to know which of copilot's two model-dependent
            // routes was taken.
            ...(OPENAI_SDK_PROVIDERS.has(this.providerType) && {
              providerOptions: {
                openai: { systemMessageMode: 'system' },
              },
            }),
          });

          const response: AIResponse = {
            content: result.text,
            usage: {
              input_tokens:
                (result.totalUsage || result.usage).inputTokens || 0,
              output_tokens:
                (result.totalUsage || result.usage).outputTokens || 0,
            },
          };

          const durationMs = Date.now() - startTime;

          // Debug log the interaction if enabled
          if (this.debugMode) {
            const debugId = generateDebugId(operation);
            debugLogInteraction(
              debugId,
              message,
              response,
              operation,
              this.getProviderType(),
              this.model,
              this.debugMode
            );

            // PRD #154: Always use new evaluation dataset system
            const evaluationMetrics: EvaluationMetrics = {
              // Core execution data
              operation,
              sdk: this.getProviderType(),
              inputTokens: response.usage.input_tokens,
              outputTokens: response.usage.output_tokens,
              durationMs,

              // Required fields
              iterationCount: 1,
              toolCallCount: 0,
              status: 'completed',
              completionReason: 'stop',
              modelVersion: this.model,

              // Required evaluation context - NO DEFAULTS, must be provided
              test_scenario: operation,
              ai_response_summary: response.content,
              user_intent: evaluationContext?.user_intent || '',
              interaction_id: evaluationContext?.interaction_id || '',

              // Optional performance data
              ...(response.usage.cache_creation_input_tokens && {
                cacheCreationTokens: response.usage.cache_creation_input_tokens,
              }),
              ...(response.usage.cache_read_input_tokens && {
                cacheReadTokens: response.usage.cache_read_input_tokens,
              }),
            };

            // Calculate cache hit rate if applicable
            if (
              response.usage.cache_read_input_tokens &&
              response.usage.input_tokens > 0
            ) {
              evaluationMetrics.cacheHitRate = Math.round(
                (response.usage.cache_read_input_tokens /
                  response.usage.input_tokens) *
                  100
              );
            }

            logEvaluationDataset(evaluationMetrics, this.debugMode);
          }

          return response;
        } catch (error) {
          // Log the prompt that caused the error for debugging
          if (this.debugMode) {
            const debugId = generateDebugId(operation);
            debugLogPromptOnly(
              debugId,
              message,
              operation,
              this.getProviderType(),
              this.model,
              this.debugMode
            );
          }

          // Generate dataset for failed AI interaction
          if (this.debugMode && evaluationContext) {
            const failureMetrics: EvaluationMetrics = {
              operation,
              user_intent: evaluationContext.user_intent || '',
              ai_response_summary: `Error: ${error instanceof Error ? error.message : String(error)}`,
              durationMs: Date.now() - startTime,
              inputTokens: 0,
              outputTokens: 0,
              iterationCount: 0,
              toolCallCount: 0,
              status: 'failed',
              completionReason: 'error',
              sdk: this.getProviderType(),
              modelVersion: this.model,
              test_scenario: operation,
              interaction_id:
                evaluationContext.interaction_id || generateDebugId(operation),
              failure_analysis: {
                failure_type: 'error',
                failure_reason: `${this.providerType} API error: ${error instanceof Error ? error.message : String(error)}`,
                time_to_failure: Date.now() - startTime,
              },
            };

            logEvaluationDataset(failureMetrics, this.debugMode);
          }

          throw new Error(
            `${this.providerType} API error: ${error instanceof Error ? error.message : error}`,
            { cause: error }
          );
        }
      },
      (response: AIResponse) => ({
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
        cacheReadTokens: response.usage.cache_read_input_tokens,
        cacheCreationTokens: response.usage.cache_creation_input_tokens,
      })
    );
  }

  /**
   * Agentic tool loop using Vercel AI SDK
   *
   * Implements multi-turn tool calling using generateText with maxSteps.
   * The Vercel AI SDK handles the conversation loop automatically.
   *
   * Provider-specific caching:
   * - Anthropic: Manual cache control via providerOptions
   * - OpenAI: Automatic caching (no code changes needed)
   * - Google: Check Gemini caching capabilities
   *
   * See PRD #143 Milestone 2.5 for Vercel provider implementation details.
   */
  async toolLoop(config: ToolLoopConfig): Promise<AgenticResult> {
    if (!this.isInitialized()) {
      throw new Error(`${this.providerType} provider not initialized`);
    }

    return await withAITracing(
      {
        provider: this.providerType,
        model: this.model,
        operation: 'tool_loop',
      },
      async () => {
        const startTime = Date.now();
        const maxIterations = config.maxIterations || 20;
        const operation = config.operation || 'tool-loop';

        // Convert AITool[] to Vercel AI SDK tool format
        const tools: Record<string, unknown> = {};

        // PRD #320: Capture tool calls during execution (not reconstruction from steps)
        // This ensures toolCallsExecuted has actual data for visualization
        const toolCallsExecuted: ToolCallRecord[] = [];

        for (let i = 0; i < config.tools.length; i++) {
          const aiTool = config.tools[i];
          const isLastTool = i === config.tools.length - 1;

          const toolDef = tool({
            description: aiTool.description,
            inputSchema: jsonSchema(aiTool.inputSchema as JSONSchema7),
            execute: async (input: unknown) => {
              // Execute and capture result
              const output = await config.toolExecutor(aiTool.name, input);
              // Capture for toolCallsExecuted array
              toolCallsExecuted.push({
                tool: aiTool.name,
                input,
                output,
              });
              return output;
            },
          });

          // Add cache control ONLY to last tool for Anthropic (max 4 cache breakpoints)
          // This caches the system prompt + all tools together
          if (
            (this.providerType === 'anthropic' ||
              this.providerType === 'anthropic_opus' ||
              this.providerType === 'anthropic_haiku') &&
            isLastTool
          ) {
            (toolDef as unknown as { providerOptions: Record<string, unknown> }).providerOptions = {
              anthropic: {
                cacheControl: { type: 'ephemeral' },
              },
            };
          }
          // TODO: Check if Google Gemini supports caching in future SDK versions
          // Google Gemini may have caching capabilities - research providerOptions.google syntax
          // if (this.providerType === 'google' && isLastTool) {
          //   (toolDef as any).providerOptions = {
          //     google: { /* caching config if available */ }
          //   };
          // }

          tools[aiTool.name] = toolDef;
        }

        // Build messages array with system prompt
        // NOTE: System prompt is always placed in messages array (not via system parameter)
        // because some providers (DeepSeek) don't support the 'developer' role that the
        // Vercel AI SDK converts the system parameter to for OpenAI-compatible providers.
        const messages: VercelMessage[] = [];

        if (
          this.providerType === 'anthropic' ||
          this.providerType === 'anthropic_opus' ||
          this.providerType === 'anthropic_haiku'
        ) {
          // For Anthropic: Put system in messages array with cacheControl
          messages.push({
            role: 'system',
            content: config.systemPrompt,
            providerOptions: {
              anthropic: {
                cacheControl: { type: 'ephemeral' },
              },
            },
          });
        } else {
          // For all other providers: Put system in messages array directly
          // This avoids the Vercel AI SDK converting system → developer role
          messages.push({
            role: 'system',
            content: config.systemPrompt,
          });
        }

        // Add user message
        messages.push({
          role: 'user',
          content: config.userMessage,
        });

        // TODO: Check if Google Gemini supports system prompt caching in future SDK versions
        // if (this.providerType === 'google') {
        //   messages.unshift({
        //     role: 'system',
        //     content: config.systemPrompt,
        //     providerOptions: {
        //       google: { /* caching config if available */ }
        //     }
        //   });
        //   systemParam = undefined;
        // }

        try {
          // Use Vercel AI SDK's generateText with stopWhen for automatic loop
          // Default is stepCountIs(1) - we need to increase for multi-step investigation
          // Note: maxOutputTokens not specified - provider will use model's
          // natural maximum, EXCEPT for copilot+Claude models, where
          // maxOutputTokensOverride is set — see getCopilotClaudeMaxOutputTokens().
          let stepIteration = 0;
          const generateConfig: {
            model: LanguageModel;
            messages: VercelMessage[];
            tools: Record<string, unknown>;
            stopWhen: ReturnType<typeof stepCountIs>;
            maxRetries: number;
            maxOutputTokens?: number;
            providerOptions?: Record<string, unknown>;
            onStepFinish?: (step: unknown) => void;
          } = {
            // Prefer the tool-calling fallback instance (copilot + gpt-5*,
            // routed via Chat Completions) over the primary Responses API
            // instance, which rejects requests that include `tools`.
            model: this.toolCallingModelInstance ?? this.modelInstance,
            messages,
            tools,
            stopWhen: stepCountIs(maxIterations),
            maxRetries: getMaxRetries('tool_loop'),
            ...(this.maxOutputTokensOverride !== undefined && {
              maxOutputTokens: this.maxOutputTokensOverride,
            }),
            // Force system role (not developer) for OpenAI-compatible providers (DeepSeek, Kimi, etc.)
            // DeepSeek doesn't support the 'developer' role that Vercel AI SDK auto-converts to
            providerOptions: {
              openai: {
                systemMessageMode: 'system',
                // Copilot's /responses answers HTTP 503 ("high demand") to any
                // request whose input contains an `item_reference` item, and
                // @ai-sdk/openai emits one for a prior step's reasoning output
                // whenever `store` is truthy (its default). A gpt-6 step that
                // reasons and then calls a tool would therefore fail the next
                // step with AI_RetryError / "Service Unavailable". store:false
                // makes the SDK send that reasoning item inline instead;
                // `include` asks Copilot to return the encrypted content the
                // inline item needs. Gated to copilot + gpt-6* because
                // providerOptions.openai is also read by the openai/custom/kimi
                // providers and gpt-5* tool loops run on /chat/completions.
                // Only this multi-step call can build an item_reference — the
                // wrap-up call and sendMessage are left untouched.
                ...(this.providerType === 'copilot' &&
                  isGpt6Model(this.model) && {
                    store: false,
                    include: ['reasoning.encrypted_content'],
                  }),
              },
            },
            // config.onIteration was declared on ToolLoopConfig and honoured by
            // host-provider.ts, but silently never invoked here — this SDK's
            // per-step callback is the equivalent hook for the generateText-based
            // loop. Purely observability; does not affect stopWhen/maxIterations.
            onStepFinish: () => {
              stepIteration++;
              if (config.onIteration) {
                try {
                  config.onIteration(stepIteration, toolCallsExecuted);
                } catch {
                  // Ignore errors in callback, same as host-provider.ts
                }
              }
            },
          };

          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Vercel AI SDK types are complex, use any for compatibility
          const result = await generateText(generateConfig as any);

          // Log raw response immediately after generation (before any processing)
          let debugFiles: { promptFile: string; responseFile: string } | null =
            null;
          if (this.debugMode) {
            // Build the full conversation context like Anthropic provider does
            let finalPrompt = `System: ${config.systemPrompt}\n\n`;

            // Always include the original user intent first
            finalPrompt += `user: ${config.userMessage}\n\n`;

            // Then add the conversation history if available
            if (result.response?.messages) {
              finalPrompt += result.response.messages
                .map(msg => {
                  if (typeof msg.content === 'string') {
                    return `${msg.role}: ${msg.content}`;
                  } else if (Array.isArray(msg.content)) {
                    const contentParts = msg.content
                      .map(part => {
                        const typedPart = part as MessageContentPart;
                        if (typedPart.type === 'text') {
                          return typedPart.text;
                        } else if (typedPart.type === 'tool-call') {
                          return `[TOOL_USE: ${typedPart.toolName}]`;
                        } else if (typedPart.type === 'tool-result') {
                          const resultData =
                            typedPart.output ||
                            typedPart.result ||
                            typedPart.content;
                          if (typeof resultData === 'string') {
                            return `[TOOL_RESULT: ${typedPart.toolName}]\n${resultData}`;
                          } else if (resultData) {
                            return `[TOOL_RESULT: ${typedPart.toolName}]\n${JSON.stringify(resultData, null, 2)}`;
                          }
                          return `[TOOL_RESULT: ${typedPart.toolName}]`;
                        }
                        return `[${typedPart.type}]`;
                      })
                      .join(' ');
                    return `${msg.role}: ${contentParts}`;
                  }
                  return `${msg.role}: [complex_content]`;
                })
                .join('\n\n');
            }

            // Create raw response content that includes ALL data from result
            let rawResponseContent = `# RAW RESPONSE DATA\n\n`;
            rawResponseContent += `**result.text**: ${result.text || '[EMPTY]'}\n\n`;

            if (result.steps && result.steps.length > 0) {
              rawResponseContent += `**Steps (${result.steps.length})**:\n`;
              result.steps.forEach((step, i) => {
                rawResponseContent += `\nStep ${i + 1}:\n`;
                rawResponseContent += `- text: ${step.text || '[EMPTY]'}\n`;
                if (step.toolCalls) {
                  rawResponseContent += `- toolCalls: ${step.toolCalls.length}\n`;
                }
                if (step.toolResults) {
                  rawResponseContent += `- toolResults: ${step.toolResults.length}\n`;
                }
              });
              rawResponseContent += '\n';
            }

            // Add the last step's text for easy access
            let lastStepText = '';
            if (result.steps && result.steps.length > 0) {
              for (let i = result.steps.length - 1; i >= 0; i--) {
                if (result.steps[i].text && result.steps[i].text.trim()) {
                  lastStepText = result.steps[i].text;
                  break;
                }
              }
            }
            rawResponseContent += `**Last step with text**: ${lastStepText || '[NONE]'}\n\n`;

            const usage = result.totalUsage || result.usage;
            const rawAiResponse = {
              content: rawResponseContent,
              usage: {
                input_tokens: usage.inputTokens || 0,
                output_tokens: usage.outputTokens || 0,
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: 0,
              },
            };

            debugFiles = this.logDebugIfEnabled(
              `${operation}-raw`,
              finalPrompt,
              rawAiResponse
            );
          }

          // PRD #320: toolCallsExecuted is now captured during execution (see tool wrapper above)
          // This replaces the old reconstruction from result.steps which lost input/output data

          // Normalize token metrics across providers
          // NOTE: Vercel AI SDK had token reporting bugs that were fixed in PR #8945 (merged Sept 26, 2025)
          // - GitHub Issue #8349: cache tokens only reflected last step, not summed across all steps
          // - GitHub Issue #8795: Token reporting issues with Anthropic provider (streaming)
          // Our version (5.0.60, released Oct 2, 2025) includes these fixes.
          // However, testing still shows ~70% fewer tokens reported vs Anthropic native SDK.
          // Root cause: We were using result.usage (final step only) instead of result.totalUsage (sum of all steps)!
          const usage = result.totalUsage || result.usage;
          const typedUsage = usage as VercelUsage;
          let cacheReadTokens = 0;
          let cacheCreationTokens = 0;

          // Anthropic via Vercel uses cachedInputTokens (confirmed in AI SDK 5+)
          if (typedUsage.cachedInputTokens) {
            cacheReadTokens = typedUsage.cachedInputTokens;
          }
          // OpenAI uses cached_tokens or cachedTokens (automatic caching, no config needed)
          if (typedUsage.cachedTokens || typedUsage.cached_tokens) {
            cacheReadTokens =
              typedUsage.cachedTokens || typedUsage.cached_tokens || 0;
          }
          // Anthropic native SDK uses separate cache_creation and cache_read fields
          if (typedUsage.cache_creation_input_tokens) {
            cacheCreationTokens = typedUsage.cache_creation_input_tokens;
          }
          if (typedUsage.cache_read_input_tokens) {
            cacheReadTokens = typedUsage.cache_read_input_tokens;
          }

          // TODO: Check if Google Gemini reports cache metrics in future SDK versions
          // Google Gemini may return cache-related metrics - check usage object structure
          // Possible fields: cachedTokens, cacheHits, or provider-specific naming
          // Add normalization logic here when Gemini caching is confirmed

          // Extract final text from the last step (result.text might be empty if last step had tool calls)
          let finalText = result.text;
          if (!finalText || finalText.trim().length === 0) {
            // If result.text is empty, find the last text response from steps
            for (let i = (result.steps || []).length - 1; i >= 0; i--) {
              const step = result.steps![i];
              if (step.text && step.text.trim().length > 0) {
                finalText = step.text;
                break;
              }
            }
          }

          // Check if we hit max iterations without a proper summary
          // If so, make one final wrap-up call WITHOUT tools to force summary generation
          const stepsUsed = result.steps?.length || 0;
          const hasProperSummary = finalText && finalText.includes('{') && finalText.includes('}');

          if (stepsUsed >= maxIterations && !hasProperSummary) {
            try {
              // Build wrap-up messages with full conversation history
              const wrapUpMessages: VercelMessage[] = [];

              // Add system message for ALL providers in messages array
              // (avoids Vercel AI SDK converting system param → developer role for OpenAI-compatible providers)
              wrapUpMessages.push({
                role: 'system',
                content: config.systemPrompt,
              });

              // Add original user message
              wrapUpMessages.push({
                role: 'user',
                content: config.userMessage,
              });

              // Add conversation history from steps
              for (const step of result.steps || []) {
                if (step.text) {
                  wrapUpMessages.push({
                    role: 'assistant',
                    content: step.text,
                  });
                }
                // Add tool results as user messages
                for (const toolResult of step.toolResults || []) {
                  const typedToolResult = toolResult as ToolResultPart;
                  wrapUpMessages.push({
                    role: 'user',
                    content: `Tool result from ${typedToolResult.toolName}: ${JSON.stringify(typedToolResult.output || toolResult)}`,
                  });
                }
              }

              // Add wrap-up instruction
              wrapUpMessages.push({
                role: 'user',
                content: INVESTIGATION_MESSAGES.WRAP_UP,
              });

              // Make final call WITHOUT tools
              const wrapUpConfig: {
                model: LanguageModel;
                messages: VercelMessage[];
                maxRetries: number;
                maxOutputTokens?: number;
                providerOptions?: Record<string, unknown>;
              } = {
                model: this.modelInstance,
                messages: wrapUpMessages,
                maxRetries: getMaxRetries('wrap_up'),
                ...(this.maxOutputTokensOverride !== undefined && {
                  maxOutputTokens: this.maxOutputTokensOverride,
                }),
                // NO tools - forces text response
                // Force system role (not developer) for OpenAI-compatible providers
                providerOptions: {
                  openai: { systemMessageMode: 'system' },
                },
              };

              // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Vercel AI SDK types are complex, use any for compatibility
              const wrapUpResult = await generateText(wrapUpConfig as any);
              finalText = wrapUpResult.text || finalText;
            } catch (wrapUpError) {
              // If wrap-up fails, continue with whatever we have
              console.warn('Wrap-up call failed, using existing response:', wrapUpError);
            }
          }

          // Log processed summary response (keep existing functionality)
          if (this.debugMode && debugFiles === null) {
            // Only log summary if we haven't already logged raw response
            const finalPrompt = `System: ${config.systemPrompt}\n\nuser: ${config.userMessage}`;

            const aiResponse: AIResponse = {
              content: finalText || '',
              usage: {
                input_tokens: usage.inputTokens || 0,
                output_tokens: usage.outputTokens || 0,
                cache_creation_input_tokens: cacheCreationTokens,
                cache_read_input_tokens: cacheReadTokens,
              },
            };

            debugFiles = this.logDebugIfEnabled(
              `${operation}-summary`,
              finalPrompt,
              aiResponse
            );
          }

          return createAndLogAgenticResult({
            finalMessage: finalText || '',
            iterations: result.steps?.length || 1,
            toolCallsExecuted,
            totalTokens: {
              input: usage.inputTokens || 0,
              output: usage.outputTokens || 0,
              cacheCreation: cacheCreationTokens,
              cacheRead: cacheReadTokens,
            },
            status: 'success',
            completionReason: 'investigation_complete',
            modelVersion: this.model,
            operation: `${operation}-summary`,
            sdk: this.getProviderType(),
            startTime,
            debugMode: this.debugMode,
            debugFiles,
            evaluationContext: config.evaluationContext,
            interaction_id: config.interaction_id,
          });
        } catch (error) {
          // DIAGNOSTIC: toolLoop's error result only ever carries error.message
          // downstream, and only under DEBUG_NLP_MS. Log the raw error here so a
          // silent/empty message doesn't hide the real cause (e.g. AI SDK
          // APICallError fields like statusCode/url/requestBodyValues/responseBody
          // aren't on .message — this is exactly what surfaced the gpt-5/Copilot
          // Responses API tool-calling 404 in known-issues task 1). Gated behind
          // debugMode (like the rest of this file's diagnostics) — requestBodyValues/
          // responseBody can carry provider payloads or user content and must never
          // land in unconditional logs.
          if (this.debugMode) {
            console.error('[VercelProvider.toolLoop] generateText failed', {
              name: (error as { name?: string })?.name,
              message: (error as { message?: string })?.message,
              statusCode: (error as { statusCode?: unknown })?.statusCode,
              stack: (error as { stack?: string })?.stack,
              url: (error as { url?: unknown })?.url,
              requestBodyValues: (error as { requestBodyValues?: unknown })
                ?.requestBodyValues,
              responseBody: (error as { responseBody?: unknown })
                ?.responseBody,
              data: (error as { data?: unknown })?.data,
            });
          }
          // Return error result with extended metrics
          const errorStatusCode = (error as { statusCode?: unknown })?.statusCode;
          return createAndLogAgenticResult({
            finalMessage: `Error during investigation: ${error instanceof Error ? error.message : String(error)}`,
            iterations: 0,
            toolCallsExecuted: [],
            totalTokens: {
              input: 0,
              output: 0,
              cacheCreation: 0,
              cacheRead: 0,
            },
            status: 'failed',
            completionReason: 'error',
            modelVersion: this.model,
            errorStatusCode: typeof errorStatusCode === 'number' ? errorStatusCode : undefined,
            operation: `${operation}-error`,
            sdk: this.getProviderType(),
            startTime,
            debugMode: this.debugMode,
            evaluationContext: config.evaluationContext,
            interaction_id: config.interaction_id,
          });
        }
      },
      (result: AgenticResult) => ({
        inputTokens: result.totalTokens.input,
        outputTokens: result.totalTokens.output,
        cacheReadTokens: result.totalTokens.cacheRead,
        cacheCreationTokens: result.totalTokens.cacheCreation,
      })
    );
  }
}
