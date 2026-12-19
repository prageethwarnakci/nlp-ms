/**
 * Core Intelligence Module
 * 
 * Shared intelligence for both CLI and MCP interfaces
 */

import { AIProvider } from './ai-provider.interface';
import { createAIProvider } from './ai-provider-factory';

// PRD #343: CoreConfig simplified - kubernetesConfig removed since all K8s ops go through plugin
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface CoreConfig {
  // Reserved for future configuration options
}

export class NlpMs {
  private config: CoreConfig;
  private initialized: boolean = false;

  public readonly ai: AIProvider;

  constructor() {
    this.config = {};
    this.ai = createAIProvider();
  }

  async initialize(): Promise<void> {
    this.initialized = true;
  }

  async initializeWithoutCluster(): Promise<void> {
    this.initialized = true;
  }

  isInitialized(): boolean {
    return this.initialized;
  }
}

// Re-export all modules for convenience
export { AIProvider, AIResponse, AIProviderConfig } from './ai-provider.interface';
export { createAIProvider, AIProviderFactory } from './ai-provider-factory';
export { OrganizationalPattern, CreatePatternRequest } from './pattern-types';
export { BaseOrganizationalEntity, PolicyIntent, CreatePolicyIntentRequest, DeployedPolicyReference } from './organizational-types';
export { BaseVectorService, BaseSearchOptions, BaseSearchResult, VectorDocument } from './base-vector-service';
export { PatternVectorService, PatternSearchOptions, PatternSearchResult } from './pattern-vector-service';
export { PolicyVectorService, PolicySearchOptions, PolicySearchResult } from './policy-vector-service';
export { CapabilityVectorService, ResourceCapability, CapabilitySearchOptions } from './capability-vector-service';
export { EmbeddingService, EmbeddingConfig, EmbeddingProvider, VercelEmbeddingProvider } from './embedding-service';
export { AgentDisplayOptions, buildAgentDisplayBlock } from './agent-display';
export { CircuitBreaker, CircuitBreakerFactory, CircuitBreakerConfig, CircuitBreakerStats, CircuitState, CircuitOpenError } from './circuit-breaker';

// Plugin system (PRD #343, #359)
export { PluginManager, PluginDiscoveryError } from './plugin-manager';
export { PluginClient, PluginClientError } from './plugin-client';
export {
  PluginConfig,
  PluginToolDefinition,
  DescribeResponse,
  InvokeResponse,
  InvokeSuccessResponse,
  InvokeErrorResponse,
  DiscoveredPlugin,
} from './plugin-types';

// Unified plugin registry (PRD #359)
export {
  initializePluginRegistry,
  getPluginManager,
  isPluginInitialized,
  invokePluginTool,
} from './plugin-registry';

// Default export
export default NlpMs; 