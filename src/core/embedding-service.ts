/**
 * Embedding Service
 *
 * Provides semantic search embeddings for pattern matching, policy management,
 * and knowledge base search. Uses OpenAI text-embedding-3-small by default.
 *
 * Important: embedding configuration is independent from the main AI provider.
 * You can run the nlp-ms server with DeepSeek for chat/tool reasoning while
 * still using OpenAI for embeddings.
 *
 * Providers (EMBEDDING_PROVIDERS), chosen by EMBEDDINGS_PROVIDER; unset or an
 * unknown value means `openai` (DEFAULT_EMBEDDING_PROVIDER):
 *
 *   - openai: OPENAI_API_KEY wins. When it is set, it is the key and the
 *     native OpenAI endpoint is used: EMBEDDINGS_API_KEY and
 *     EMBEDDINGS_BASE_URL are ignored. Only when it is unset are
 *     EMBEDDINGS_API_KEY (legacy CUSTOM_EMBEDDINGS_API_KEY) and
 *     EMBEDDINGS_BASE_URL (legacy CUSTOM_EMBEDDINGS_BASE_URL) used, for an
 *     OpenAI-compatible endpoint. Model text-embedding-3-small, 1536
 *     dimensions, unless EMBEDDINGS_MODEL / EMBEDDINGS_DIMENSIONS say otherwise.
 *     When that base URL is a GitHub Copilot endpoint (isCopilotEndpoint), a
 *     401 or 403 is sent again by the chat path's Copilot retry rule
 *     (retryCopilotAuthStatuses, 3 attempts in all), so a transient Copilot
 *     403 does not count toward the circuit breaker. No other endpoint or
 *     provider retries a 401 or 403.
 *   - google: GOOGLE_GENERATIVE_AI_API_KEY or GOOGLE_API_KEY; model
 *     gemini-embedding-001 (or EMBEDDINGS_MODEL), 768 dimensions.
 *   - amazon_bedrock: no key here; the AWS credential chain and AWS_REGION
 *     (default us-east-1); model amazon.titan-embed-text-v2:0 (or
 *     EMBEDDINGS_MODEL), 1024 dimensions.
 *
 * When the chosen provider is openai or google and its key is not set, the
 * service is unavailable (isAvailable() is false). amazon_bedrock checks no
 * credential up front: it reports available, and missing AWS credentials show
 * up only when an embedding call fails. When the service is unavailable, there
 * is no keyword-only fallback for its callers:
 *   - generateEmbedding throws "Embedding service not available".
 *   - knowledge-base search (searchKnowledgeBase) returns success: false, no
 *     chunks and an "Embedding service not available" error. The KB search
 *     (manageKnowledge, GET /api/v1/knowledge) answers that as an error,
 *     askQueries' search tool reports a failed search, and resolveIntent's
 *     searches get no chunks: its deterministic path answers KB_UNAVAILABLE.
 *   - knowledge ingestion returns an error, and the pattern / policy /
 *     capability vector services throw on store and search.
 * Only generateEmbeddings (the batch call, which nothing outside this file
 * calls today) returns [] instead of throwing.
 */

import { createAmazonBedrock } from '@ai-sdk/amazon-bedrock';
import { google } from '@ai-sdk/google';
import { createOpenAI } from '@ai-sdk/openai';
import { embed, embedMany, EmbeddingModel } from 'ai';
import { CircuitBreaker, CircuitBreakerStats, CircuitOpenError } from './circuit-breaker';
import { withAITracing } from './tracing';
import { getMaxRetries } from './ai-retry-config';
import { isCopilotEndpoint, retryCopilotAuthStatuses } from './providers/copilot-fetch-retry';

/**
 * Module-level circuit breaker for embedding API calls.
 * Shared across all EmbeddingService instances since they hit the same API.
 * Opens after 3 consecutive failures, blocks for 30s before testing recovery.
 */
const embeddingCircuitBreaker = new CircuitBreaker('embedding-api', {
  failureThreshold: 3,      // Open after 3 consecutive failures
  cooldownPeriodMs: 30000,  // 30s cooldown before half-open
  halfOpenMaxAttempts: 1    // Allow 1 test request in half-open
});

/**
 * Supported embedding providers - single source of truth
 */
export const EMBEDDING_PROVIDERS = ['openai', 'google', 'amazon_bedrock'] as const;
export type EmbeddingProviderType = typeof EMBEDDING_PROVIDERS[number];

/**
 * Default embedding provider — OpenAI text-embedding-3-small.
 * All vector search operations (patterns, policies, capabilities, knowledge base)
 * depend on this provider. Change this constant to switch the system-wide default.
 */
export const DEFAULT_EMBEDDING_PROVIDER: EmbeddingProviderType = 'openai';

export interface EmbeddingConfig {
  provider?: EmbeddingProviderType;
  apiKey?: string;
  model?: string;
  dimensions?: number;
}

export interface EmbeddingProvider {
  generateEmbedding(text: string): Promise<number[]>;
  generateEmbeddings(texts: string[]): Promise<number[][]>;
  isAvailable(): boolean;
  getDimensions(): number;
  getModel(): string;
}

/**
 * Options for the embed() function
 */
interface EmbedOptions {
  model: EmbeddingModel;
  value: string;
  maxRetries?: number;
  providerOptions?: {
    google?: {
      outputDimensionality: number;
      taskType: string;
    };
  };
}

/**
 * Unified Vercel AI SDK Embedding Provider
 * Supports OpenAI, Google, and Amazon Bedrock through Vercel AI SDK
 */
export class VercelEmbeddingProvider implements EmbeddingProvider {
  private providerType: EmbeddingProviderType;
  private apiKey: string;
  private model: string;
  private dimensions: number;
  private available: boolean;
  private modelInstance: EmbeddingModel | undefined;

  constructor(config: EmbeddingConfig & { provider: EmbeddingProviderType }) {
    this.providerType = config.provider;
    this.available = false;

    // Get API key based on provider
    switch (this.providerType) {
      case 'openai':
        // OPENAI_API_KEY wins — if set, use native OpenAI endpoint and ignore
        // EMBEDDINGS_API_KEY / EMBEDDINGS_BASE_URL (same pattern as ANTHROPIC_API_KEY
        // overriding AI_PROVIDER for the chat AI provider).
        if (process.env.OPENAI_API_KEY) {
          this.apiKey = config.apiKey || process.env.OPENAI_API_KEY;
        } else {
          this.apiKey = config.apiKey
            || process.env.EMBEDDINGS_API_KEY
            || process.env.CUSTOM_EMBEDDINGS_API_KEY  // legacy
            || '';
        }
        this.model = config.model || process.env.EMBEDDINGS_MODEL || 'text-embedding-3-small';
        this.dimensions = config.dimensions || (process.env.EMBEDDINGS_DIMENSIONS ? parseInt(process.env.EMBEDDINGS_DIMENSIONS, 10) : 1536);
        break;
      case 'google':
        this.apiKey = config.apiKey || process.env.GOOGLE_GENERATIVE_AI_API_KEY || process.env.GOOGLE_API_KEY || '';
        this.model = config.model || process.env.EMBEDDINGS_MODEL || 'gemini-embedding-001';
        this.dimensions = config.dimensions || 768;
        break;
      case 'amazon_bedrock':
        // AWS SDK handles credentials automatically - no API key needed
        this.apiKey = 'bedrock-uses-aws-credentials';
        this.model = config.model || process.env.EMBEDDINGS_MODEL || 'amazon.titan-embed-text-v2:0';
        this.dimensions = config.dimensions || 1024; // Titan v2 default
        break;
    }

    if (!this.apiKey) {
      this.available = false;
      return;
    }

    try {
      // Initialize model instance based on provider
      switch (this.providerType) {
        case 'openai': {
          // Only use EMBEDDINGS_BASE_URL when OPENAI_API_KEY is NOT set.
          // If OPENAI_API_KEY is set, use native OpenAI endpoint.
          const baseURL = process.env.OPENAI_API_KEY
            ? undefined
            : (process.env.EMBEDDINGS_BASE_URL || process.env.CUSTOM_EMBEDDINGS_BASE_URL /* legacy */);
          // A Copilot endpoint answers valid requests with a 403 at times, which
          // the SDK never retries: send those through the chat path's Copilot
          // retry rule, so a recovered 403 never reaches the circuit breaker
          // (#329). globalThis.fetch is read per call, as the SDK's default is.
          const openai = createOpenAI({
            apiKey: this.apiKey,
            ...(baseURL && { baseURL }),
            ...(isCopilotEndpoint(baseURL) && {
              fetch: (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
                retryCopilotAuthStatuses(() => globalThis.fetch(url, init)),
            }),
          });
          this.modelInstance = openai.textEmbedding(this.model);
          break;
        }
        case 'google':
          // Set environment variable that Google SDK expects
          process.env.GOOGLE_GENERATIVE_AI_API_KEY = this.apiKey;
          this.modelInstance = google.textEmbedding(this.model);
          break;
        case 'amazon_bedrock': {
          // AWS SDK automatically uses credential chain:
          // 1. Environment variables (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_REGION)
          // 2. ~/.aws/credentials file
          // 3. IAM roles (EC2 instance profiles, ECS roles, EKS service accounts)
          const bedrock = createAmazonBedrock({
            region: process.env.AWS_REGION || 'us-east-1',
          });
          this.modelInstance = bedrock.textEmbeddingModel(this.model);
          break;
        }
      }
      this.available = true;
    } catch {
      this.available = false;
    }
  }

  async generateEmbedding(text: string): Promise<number[]> {
    if (!this.isAvailable()) {
      throw new Error(`${this.providerType} embedding provider not available`);
    }

    if (!text || text.trim().length === 0) {
      throw new Error('Text cannot be empty for embedding generation');
    }

    // Wrap embed() call with OpenTelemetry tracing
    return await withAITracing(
      {
        provider: this.providerType,
        model: this.model,
        operation: 'embeddings'
      },
      async () => {
        try {
          // Execute through circuit breaker to prevent cascading failures
          return await embeddingCircuitBreaker.execute(async () => {
            const embedOptions: EmbedOptions = {
              model: this.modelInstance!,
              value: text.trim(),
              maxRetries: getMaxRetries('embeddings'),
            };

            // Add Google-specific options
            if (this.providerType === 'google') {
              embedOptions.providerOptions = {
                google: {
                  outputDimensionality: this.dimensions,
                  taskType: 'SEMANTIC_SIMILARITY'
                }
              };
            }

            const result = await embed(embedOptions);
            return result.embedding;
          });
        } catch (error) {
          // Convert CircuitOpenError to descriptive message
          if (error instanceof CircuitOpenError) {
            throw new Error(`Embedding API circuit open: ${error.message}`);
          }
          if (error instanceof Error) {
            throw new Error(`${this.providerType} embedding failed: ${error.message}`);
          }
          throw new Error(`${this.providerType} embedding failed: ${String(error)}`);
        }
      },
      (embedding) => ({
        embeddingCount: 1,
        embeddingDimensions: embedding.length
      })
    );
  }

  async generateEmbeddings(texts: string[]): Promise<number[][]> {
    if (!this.isAvailable()) {
      throw new Error(`${this.providerType} embedding provider not available`);
    }

    if (!texts || texts.length === 0) {
      return [];
    }

    const validTexts = texts
      .map(t => t?.trim())
      .filter(t => t && t.length > 0);

    if (validTexts.length === 0) {
      return [];
    }

    // Wrap batch embed calls with OpenTelemetry tracing
    return await withAITracing(
      {
        provider: this.providerType,
        model: this.model,
        operation: 'embeddings'
      },
      async () => {
        try {
          // Execute through circuit breaker to prevent cascading failures
          return await embeddingCircuitBreaker.execute(async () => {
            const embedManyOptions: {
              model: EmbeddingModel;
              values: string[];
              maxRetries: number;
              providerOptions?: EmbedOptions['providerOptions'];
            } = {
              model: this.modelInstance!,
              values: validTexts,
              maxRetries: getMaxRetries('embeddings'),
            };

            // Add Google-specific options
            if (this.providerType === 'google') {
              embedManyOptions.providerOptions = {
                google: {
                  outputDimensionality: this.dimensions,
                  taskType: 'SEMANTIC_SIMILARITY'
                }
              };
            }

            const result = await embedMany(embedManyOptions);
            return result.embeddings;
          });
        } catch (error) {
          // Convert CircuitOpenError to descriptive message
          if (error instanceof CircuitOpenError) {
            throw new Error(`Embedding API circuit open: ${error.message}`);
          }
          if (error instanceof Error) {
            throw new Error(`${this.providerType} batch embedding failed: ${error.message}`);
          }
          throw new Error(`${this.providerType} batch embedding failed: ${String(error)}`);
        }
      },
      (embeddings) => ({
        embeddingCount: embeddings.length,
        embeddingDimensions: embeddings[0]?.length || this.dimensions
      })
    );
  }

  isAvailable(): boolean {
    return this.available;
  }

  getDimensions(): number {
    return this.dimensions;
  }

  getModel(): string {
    return this.model;
  }

  getProviderType(): string {
    return this.providerType;
  }
}

/**
 * Factory function to create embedding provider based on configuration
 */
function createEmbeddingProvider(config: EmbeddingConfig = {}): EmbeddingProvider | null {
  const providerType = (
    config.provider ||
    process.env.EMBEDDINGS_PROVIDER ||
    DEFAULT_EMBEDDING_PROVIDER
  ).toLowerCase();

  // Validate provider type using centralized list
  if (!EMBEDDING_PROVIDERS.includes(providerType as EmbeddingProviderType)) {
    console.warn(`Unknown embedding provider: ${providerType}, falling back to ${DEFAULT_EMBEDDING_PROVIDER}`);
    return createEmbeddingProvider({ ...config, provider: DEFAULT_EMBEDDING_PROVIDER });
  }

  try {
    const provider = new VercelEmbeddingProvider({
      ...config,
      provider: providerType as EmbeddingProviderType
    });
    return provider.isAvailable() ? provider : null;
  } catch (error) {
    console.error(`Failed to create ${providerType} embedding provider:`, error);
    return null;
  }
}

/**
 * Main Embedding Service
 * Provides optional semantic search capabilities with graceful degradation
 */
export class EmbeddingService {
  private provider: EmbeddingProvider | null;

  constructor(config: EmbeddingConfig = {}) {
    // Use factory to initialize appropriate provider
    this.provider = createEmbeddingProvider(config);
  }

  /**
   * Generate embedding for text 
   * Throws error if embeddings not available or generation fails
   */
  async generateEmbedding(text: string): Promise<number[]> {
    if (!this.isAvailable()) {
      throw new Error('Embedding service not available');
    }

    try {
      return await this.provider!.generateEmbedding(text);
    } catch (error) {
      // Throw error immediately - no silent fallback
      throw new Error(`Embedding generation failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Generate embeddings for multiple texts (optional enhancement)
   * Returns empty array if embeddings not available
   */
  async generateEmbeddings(texts: string[]): Promise<number[][]> {
    if (!this.isAvailable()) {
      return [];
    }

    try {
      return await this.provider!.generateEmbeddings(texts);
    } catch (error) {
      // Log the error but don't throw: the caller gets no embeddings. There is
      // no keyword-search fallback (see the header).
      console.warn('Batch embedding generation failed, returning no embeddings:', error);
      return [];
    }
  }

  /**
   * Check if semantic search is available
   */
  isAvailable(): boolean {
    return this.provider !== null && this.provider.isAvailable();
  }

  /**
   * Get embedding dimensions (if available)
   */
  getDimensions(): number {
    return this.provider?.getDimensions() || 1536;
  }

  /**
   * Get status information for debugging/logging
   */
  getStatus(): {
    available: boolean;
    provider: string | null;
    model?: string;
    dimensions?: number;
    reason?: string;
  } {
    if (this.isAvailable()) {
      // Get provider type from VercelEmbeddingProvider
      const providerName = (this.provider as VercelEmbeddingProvider).getProviderType?.() || 'unknown';

      return {
        available: true,
        provider: providerName,
        model: this.provider!.getModel(),
        dimensions: this.provider!.getDimensions()
      };
    }

    const requestedProvider = process.env.EMBEDDINGS_PROVIDER || DEFAULT_EMBEDDING_PROVIDER;
    const keyMap: Record<string, string> = {
      'openai': 'OPENAI_API_KEY or EMBEDDINGS_API_KEY',
      'google': 'GOOGLE_GENERATIVE_AI_API_KEY or GOOGLE_API_KEY',
      'amazon_bedrock': 'AWS credentials (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_REGION)'
    };
    const requiredKey = keyMap[requestedProvider as keyof typeof keyMap] || 'OPENAI_API_KEY or EMBEDDINGS_API_KEY';

    return {
      available: false,
      provider: null,
      reason: `${requiredKey} not set - vector operations will fail (embedding provider: ${requestedProvider}; AI provider is configured separately)`
    };
  }

  /**
   * Create searchable text from pattern data
   */
  createPatternSearchText(pattern: {
    description: string;
    triggers: string[];
    suggestedResources: string[];
    rationale: string;
  }): string {
    return [
      pattern.description,
      ...pattern.triggers,
      pattern.rationale,
      // Include resource types for better semantic matching
      ...pattern.suggestedResources.map(r => `kubernetes ${r.toLowerCase()}`)
    ].join(' ').trim();
  }

  /**
   * Get circuit breaker statistics for monitoring
   * Returns null if embedding service is not available
   */
  getCircuitBreakerStats(): CircuitBreakerStats | null {
    return embeddingCircuitBreaker.getStats();
  }
}
