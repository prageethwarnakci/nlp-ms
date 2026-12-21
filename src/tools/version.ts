/**
 * Version tool for MCP server
 *
 * Provides comprehensive system status including version information,
 * Vector DB connection status, and embedding service capabilities
 *
 * PRD #343: Kubernetes interactions migrated to plugin system
 */

import { readFileSync } from 'fs';
import { join } from 'path';
import { z } from 'zod';
import { Logger } from '../core/error-handling';
import { AI_SERVICE_ERRORS } from '../core/constants';
import { PatternVectorService, PolicyVectorService, CapabilityVectorService, EmbeddingService, buildAgentDisplayBlock } from '../core/index';
import { ResourceVectorService } from '../core/resource-vector-service';
import { getTracer } from '../core/tracing';
import { loadTracingConfig } from '../core/tracing/config';
import { GenericSessionManager } from '../core/generic-session-manager';
import { getVisualizationUrl, BaseVisualizationData } from '../core/visualization';
import { isPluginInitialized, invokePluginTool, getPluginManager } from '../core/plugin-registry';
import { isMcpClientInitialized, getMcpClientManager } from '../core/mcp-client-registry';
import { getCurrentIdentity } from '../interfaces/request-context';
import { logUnexpectedError, MAX_LOGGED_ERROR_TEXT_LENGTH, unexpectedErrorMessage } from '../core/unexpected-error';
import { safeErrorText } from '../core/safe-error-text';

export const VERSION_TOOL_NAME = 'version';
export const VERSION_TOOL_DESCRIPTION = 'Get comprehensive system health and diagnostics';
export const VERSION_TOOL_INPUT_SCHEMA = {
  interaction_id: z.string().optional().describe('INTERNAL ONLY - Do not populate. Used for evaluation dataset generation.')
};

export interface VersionInfo {
  version: string;
  nodeVersion: string;
  platform: string;
  arch: string;
}

export interface SystemStatus {
  version: VersionInfo;
  vectorDB: {
    connected: boolean;
    url: string;
    error?: string;
    collections: {
      patterns: {
        exists: boolean;
        documentsCount?: number;
        error?: string;
      };
      policies: {
        exists: boolean;
        documentsCount?: number;
        error?: string;
      };
      capabilities: {
        exists: boolean;
        documentsCount?: number;
        error?: string;
      };
      resources: {
        exists: boolean;
        documentsCount?: number;
        error?: string;
      };
      knowledgeBase: {
        exists: boolean;
        documentsCount?: number;
        error?: string;
      };
    };
  };
  embedding: {
    available: boolean;
    provider: string | null;
    model?: string;
    dimensions?: number;
    reason?: string;
  };
  aiProvider: {
    connected: boolean;
    keyConfigured: boolean;
    providerType?: string;
    modelName?: string;
    error?: string;
  };
  kubernetes: {
    connected: boolean;
    clusterInfo?: {
      endpoint?: string;
      version?: string;
      context?: string;
    };
    kubeconfig: string;
    error?: string;
    errorType?: string;
  };
  capabilities: {
    systemReady: boolean;
    vectorDBHealthy: boolean;
    collectionAccessible: boolean;
    storedCount?: number;
    error?: string;
    rawError?: string;
    lastDiagnosis: string;
  };
  kyverno: {
    installed: boolean;
    version?: string;
    webhookReady?: boolean;
    policyGenerationReady: boolean;
    error?: string;
    reason?: string;
  };
  tracing: {
    enabled: boolean;
    exporterType: string;
    endpoint?: string;
    serviceName: string;
    initialized: boolean;
  };
  plugins?: {
    pluginCount: number;
    toolCount: number;
    plugins: Array<{ name: string; version: string; toolCount: number }>;
    pendingDiscovery: string[];
    backgroundDiscoveryActive: boolean;
  };
  mcpServers?: {
    serverCount: number;
    toolCount: number;
    servers: Array<{
      name: string;
      version?: string;
      endpoint: string;
      attachTo: string[];
      toolCount: number;
      tools: string[];
    }>;
  };
}

// PRD #320: Session data for version tool visualization
export interface VersionSessionData extends BaseVisualizationData {
  toolName: 'version';
  system: SystemStatus;
  summary: {
    overall: 'healthy' | 'degraded';
    patternSearch: string;
    capabilityScanning: string;
    kubernetesAccess: string;
    policyIntentManagement: string;
    kyvernoPolicyGeneration: string;
    capabilities: string[];
  };
  timestamp: string;
  status: 'success' | 'error';
}

/** The longest diagnostic text the tool answers: the bound of a logged exception's text (MAX_LOGGED_ERROR_TEXT_LENGTH). */
const MAX_DIAGNOSTIC_TEXT_LENGTH = MAX_LOGGED_ERROR_TEXT_LENGTH;

/**
 * A probe's account of why a dependency is unreachable, as the tool answers it (GitHub issue #385). Saying why is the
 * tool's purpose, so the dependency's own text stays in its field (`error`, `reason`, `rawError`), but it is the text of an
 * error raised talking to Qdrant, the plugin, kubectl or the AI provider, and can be long, multi-line and carry a URL's
 * user info or a token. It goes through safeErrorText, as a log line does: one line, at most 500 characters,
 * credential-shaped content redacted (best effort, see safe-error-text.ts). Takes an Error (its message) or any value, and
 * never throws.
 */
function diagnosticText(value: unknown): string {
  return safeErrorText(value, MAX_DIAGNOSTIC_TEXT_LENGTH);
}

/**
 * Helper function to create error collections object
 * PRD #356: Added knowledgeBase collection
 */
function createErrorCollections(errorMessage: string): SystemStatus['vectorDB']['collections'] {
  return {
    patterns: { exists: false, error: errorMessage },
    policies: { exists: false, error: errorMessage },
    capabilities: { exists: false, error: errorMessage },
    resources: { exists: false, error: errorMessage },
    knowledgeBase: { exists: false, error: errorMessage },
  };
}

/**
 * Test Vector DB connectivity and get status for all collections
 * PRD #359: Uses plugin for all Qdrant operations, URL comes from plugin
 */
async function getVectorDBStatus(): Promise<SystemStatus['vectorDB']> {
  const fallbackUrl = 'unknown';

  try {
    // Test basic Vector DB connectivity via plugin
    const healthResponse = await invokePluginTool('agentic-tools', 'collection_stats', {
      collection: 'capabilities', // Use any collection for health check
    });

    if (!healthResponse.success) {
      return {
        connected: false,
        url: fallbackUrl,
        error: 'Health check failed - Vector DB not responding',
        collections: createErrorCollections('Vector DB not accessible'),
      };
    }

    // Extract URL from plugin response (PRD #359)
    const toolResult = healthResponse.result as { success?: boolean; data?: { url?: string } };
    // The configured QDRANT_URL, which can carry a credential in its user info or query: redacted like a diagnostic
    // (#385 review CR-002).
    const url = toolResult?.data?.url ? diagnosticText(toolResult.data.url) : fallbackUrl;

    // Test each collection separately
    const embeddingService = new EmbeddingService();

    // Test patterns collection
    const patternsStatus = await testCollectionStatus('patterns', () => {
      const patternService = new PatternVectorService('patterns', embeddingService);
      return patternService.getPatternsCount();
    });

    // Test policies collection
    const policiesStatus = await testCollectionStatus('policies', () => {
      const policyService = new PolicyVectorService(embeddingService);
      return policyService.getDataCount();
    });

    // Test capabilities collection
    const capabilitiesStatus = await testCollectionStatus('capabilities', () => {
      const capabilityService = new CapabilityVectorService('capabilities', embeddingService);
      return capabilityService.getCapabilitiesCount();
    });

    // Test resources collection and get synced types
    const resourcesStatus = await testResourcesCollectionStatus(embeddingService);

    // Test knowledge base collection (PRD #356)
    const knowledgeBaseStatus = await testKnowledgeBaseCollectionStatus();

    return {
      connected: true,
      url,
      collections: {
        patterns: patternsStatus,
        policies: policiesStatus,
        capabilities: capabilitiesStatus,
        resources: resourcesStatus,
        knowledgeBase: knowledgeBaseStatus,
      },
    };
  } catch (error) {
    return {
      connected: false,
      url: fallbackUrl,
      error: diagnosticText(error),
      collections: createErrorCollections('Vector DB connection failed'),
    };
  }
}

/**
 * Helper function to test individual collection status
 */
async function testCollectionStatus(
  collectionName: string, 
  getCountFn: () => Promise<number>
): Promise<{ exists: boolean; documentsCount?: number; error?: string; }> {
  try {
    const documentsCount = await getCountFn();
    return {
      exists: true,
      documentsCount
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    
    // Check if error indicates collection doesn't exist (vs other errors)
    const collectionNotExists = errorMessage.toLowerCase().includes('collection') && 
      (errorMessage.toLowerCase().includes('not exist') || 
       errorMessage.toLowerCase().includes('does not exist'));
    
    return {
      exists: false,
      error: collectionNotExists ? `${collectionName} collection does not exist` : diagnosticText(errorMessage)
    };
  }
}

/**
 * Test resources collection status
 */
async function testResourcesCollectionStatus(
  embeddingService: EmbeddingService
): Promise<{ exists: boolean; documentsCount?: number; error?: string }> {
  try {
    const resourceService = new ResourceVectorService('resources', embeddingService);

    const resources = await resourceService.listResources();
    const documentsCount = resources.length;

    return {
      exists: true,
      documentsCount
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);

    const collectionNotExists = errorMessage.toLowerCase().includes('collection') &&
      (errorMessage.toLowerCase().includes('not exist') ||
       errorMessage.toLowerCase().includes('does not exist'));

    return {
      exists: false,
      error: collectionNotExists ? 'resources collection does not exist' : diagnosticText(errorMessage)
    };
  }
}

/**
 * Test knowledge base collection status (PRD #356)
 * Uses plugin to query collection stats directly
 */
async function testKnowledgeBaseCollectionStatus(): Promise<{ exists: boolean; documentsCount?: number; error?: string }> {
  try {
    const response = await invokePluginTool('agentic-tools', 'collection_stats', {
      collection: 'knowledge-base',
    });

    if (!response.success) {
      const errorMessage = response.error?.message || 'Failed to get collection stats';
      const collectionNotExists = errorMessage.toLowerCase().includes('collection') &&
        (errorMessage.toLowerCase().includes('not exist') ||
         errorMessage.toLowerCase().includes('does not exist') ||
         errorMessage.toLowerCase().includes('not found'));

      return {
        exists: false,
        error: collectionNotExists ? 'knowledge-base collection does not exist' : diagnosticText(errorMessage)
      };
    }

    const result = response.result as { success?: boolean; data?: { pointsCount?: number }; error?: string };

    // Check for nested error in result
    if (result.success === false) {
      const errorMessage = result.error || 'Collection query failed';
      const collectionNotExists = errorMessage.toLowerCase().includes('collection') &&
        (errorMessage.toLowerCase().includes('not exist') ||
         errorMessage.toLowerCase().includes('does not exist') ||
         errorMessage.toLowerCase().includes('not found'));

      return {
        exists: false,
        error: collectionNotExists ? 'knowledge-base collection does not exist' : diagnosticText(errorMessage)
      };
    }

    return {
      exists: true,
      documentsCount: result.data?.pointsCount ?? 0
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);

    const collectionNotExists = errorMessage.toLowerCase().includes('collection') &&
      (errorMessage.toLowerCase().includes('not exist') ||
       errorMessage.toLowerCase().includes('does not exist') ||
       errorMessage.toLowerCase().includes('not found'));

    return {
      exists: false,
      error: collectionNotExists ? 'knowledge-base collection does not exist' : diagnosticText(errorMessage)
    };
  }
}

/**
 * Test embedding service status
 * Performs actual embedding generation test to verify service works
 */
async function getEmbeddingStatus(): Promise<SystemStatus['embedding']> {
  const embeddingService = new EmbeddingService();
  const status = embeddingService.getStatus();

  // If service reports available, actually test it to verify embeddings work
  if (status.available) {
    try {
      // Test embedding generation with a simple query
      await embeddingService.generateEmbedding('test');

      return {
        available: true,
        provider: status.provider,
        model: status.model,
        dimensions: status.dimensions
      };
    } catch (error) {
      // Embedding service initialized but doesn't actually work
      const errorMessage = error instanceof Error ? error.message : String(error);
      return {
        available: false,
        provider: status.provider,
        model: status.model,
        dimensions: status.dimensions,
        reason: diagnosticText(`Embedding generation test failed: ${errorMessage}`)
      };
    }
  }

  return {
    available: false,
    provider: status.provider,
    model: status.model,
    dimensions: status.dimensions,
    reason: status.reason
  };
}

/**
 * Test capability system readiness
 */
async function getCapabilityStatus(): Promise<SystemStatus['capabilities']> {
  const timestamp = new Date().toISOString();
  
  try {
    const capabilityService = new CapabilityVectorService();
    
    // Test Vector DB health for capabilities
    let vectorDBHealthy = false;
    let collectionAccessible = false;
    let storedCount: number | undefined;
    
    try {
      vectorDBHealthy = await capabilityService.healthCheck();
    } catch (error) {
      return {
        systemReady: false,
        vectorDBHealthy: false,
        collectionAccessible: false,
        error: diagnosticText(`Vector DB health check failed: ${error instanceof Error ? error.message : String(error)}`),
        lastDiagnosis: timestamp
      };
    }
    
    if (vectorDBHealthy) {
      // Test collection accessibility and storage operations
      try {
        await capabilityService.initialize();
        storedCount = await capabilityService.getCapabilitiesCount();
        collectionAccessible = true;
        
        // Test MCP-used operations: verify vector operations work
        const embeddingService = new EmbeddingService();
        const embeddingStatus = embeddingService.getStatus();
        const expectedDimensions = embeddingStatus.dimensions || 1536; // Use provider's dimension or default
        const testEmbedding = await embeddingService.generateEmbedding('diagnostic test query');

        if (!testEmbedding || testEmbedding.length !== expectedDimensions) {
          throw new Error(`Embedding dimension mismatch: expected ${expectedDimensions}, got ${testEmbedding?.length || 'null'} dimensions`);
        }
        
        // Validate embedding values are numbers (not NaN, Infinity, etc.)
        if (testEmbedding.some(val => !Number.isFinite(val))) {
          throw new Error('Embedding contains invalid values (NaN or Infinity)');
        }
        
        // Test core MCP operations: verify we can list capabilities (most basic operation)
        const capabilities = await capabilityService.getAllCapabilities(1);
        if (capabilities.length === 0 && storedCount > 0) {
          throw new Error('Capability listing failed - cannot retrieve stored capabilities');
        }
        
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        
        // Check for actual dimension mismatch errors (be specific)
        const isDimensionMismatch = (
          errorMessage.toLowerCase().includes('dimension') && 
          (errorMessage.toLowerCase().includes('mismatch') || errorMessage.toLowerCase().includes('expected'))
        ) || (
          errorMessage.toLowerCase().includes('vector') && 
          errorMessage.toLowerCase().includes('size')
        );
        
        // Since core MCP functionality works (list, search, ID-based get), downgrade severity
        const isCoreSystemWorking = vectorDBHealthy && collectionAccessible && (storedCount || 0) > 0;
        
        return {
          systemReady: isCoreSystemWorking, // Core system is ready if MCP operations work
          vectorDBHealthy: true,
          collectionAccessible: collectionAccessible,
          storedCount: storedCount,
          error: diagnosticText(isDimensionMismatch ?
            `Vector dimension mismatch detected: ${errorMessage}. The capabilities collection exists but has incompatible vector dimensions. Delete the collection to allow recreation with correct dimensions.` :
            `Capability system test failed: ${errorMessage}`),
          lastDiagnosis: timestamp,
          // The error's own text, for debugging: bounded and redacted like every diagnostic (issue #385)
          rawError: diagnosticText(errorMessage)
        };
      }
    }
    
    // Check embedding service (required for semantic search)
    const embeddingService = new EmbeddingService();
    const embeddingAvailable = embeddingService.isAvailable();
    
    // System is ready if Vector DB is healthy, collection is accessible, and embeddings available
    const systemReady = vectorDBHealthy && collectionAccessible && embeddingAvailable;
    
    return {
      systemReady,
      vectorDBHealthy,
      collectionAccessible,
      storedCount,
      lastDiagnosis: timestamp
    };
    
  } catch (error) {
    return {
      systemReady: false,
      vectorDBHealthy: false,
      collectionAccessible: false,
      error: diagnosticText(`Capability diagnostics failed: ${error instanceof Error ? error.message : String(error)}`),
      lastDiagnosis: timestamp
    };
  }
}

/**
 * Test AI provider connectivity
 */
async function getAIProviderStatus(interaction_id?: string): Promise<SystemStatus['aiProvider']> {
  try {
    // Import AI provider factory and test connectivity
    const { createAIProvider } = await import('../core/ai-provider-factory');
    const aiProvider = createAIProvider();

    if (!aiProvider.isInitialized()) {
      return {
        connected: false,
        keyConfigured: false,
        providerType: aiProvider.getProviderType(),
        error: AI_SERVICE_ERRORS.API_KEY_INVALID
      };
    }

    // Test with a minimal request to check connectivity
    await aiProvider.sendMessage('test', 'version-connectivity-check', {
      user_intent: 'Test AI provider connectivity and system version check',
      interaction_id: interaction_id
    });

    return {
      connected: true,
      keyConfigured: true,
      providerType: aiProvider.getProviderType(),
      modelName: aiProvider.getModelName()
    };
  } catch (error) {
    // Try to get provider type and model name even on error
    let providerType: string | undefined;
    let modelName: string | undefined;
    try {
      const { createAIProvider } = await import('../core/ai-provider-factory');
      const aiProvider = createAIProvider();
      providerType = aiProvider.getProviderType();
      modelName = aiProvider.getModelName();
    } catch {
      providerType = undefined;
      modelName = undefined;
    }

    // Capture detailed error information for debugging
    let errorMessage: string;
    if (error instanceof Error) {
      errorMessage = error.message;

      // If there are additional properties on the error object, include them
      const errorObj = error as Error & {
        cause?: unknown;
        url?: string;
        statusCode?: number;
        status?: number;
        statusText?: string;
        responseBody?: unknown;
      };
      const details: string[] = [];

      if (errorObj.cause) {
        details.push(`cause: ${String(errorObj.cause)}`);
      }
      if (errorObj.url) {
        details.push(`url: ${errorObj.url}`);
      }
      if (errorObj.statusCode || errorObj.status) {
        details.push(`status: ${errorObj.statusCode || errorObj.status}`);
      }
      if (errorObj.statusText) {
        details.push(`statusText: ${errorObj.statusText}`);
      }
      if (errorObj.responseBody) {
        try {
          details.push(`response: ${JSON.stringify(errorObj.responseBody)}`);
        } catch {
          details.push(`response: ${String(errorObj.responseBody)}`);
        }
      }

      // Add stack trace first line for context (shows where error originated)
      if (error.stack) {
        const stackLines = error.stack.split('\n');
        if (stackLines.length > 1) {
          details.push(`at: ${stackLines[1].trim()}`);
        }
      }

      if (details.length > 0) {
        errorMessage += ` (${details.join(', ')})`;
      }
    } else {
      errorMessage = String(error);
    }

    return {
      connected: false,
      keyConfigured: false,
      providerType,
      modelName,
      error: diagnosticText(errorMessage)
    };
  }
}

/**
 * Get version information from package.json
 */
export function getVersionInfo(): VersionInfo {
  // Find package.json relative to this module's location (MCP server's installation)
  let packageJson: { version?: string };

  try {
    // Get the directory where this module is installed
    // __dirname points to the compiled JS location (dist/tools/), go up two levels to find package.json
    const mcpServerDir = join(__dirname, '..', '..');
    const packageJsonPath = join(mcpServerDir, 'package.json');
    packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as { version?: string };
  } catch {
    // If package.json not found, use unknown version
    packageJson = { version: 'unknown' };
  }
  
  return {
    version: packageJson.version || 'unknown',
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch
  };
}

/**
 * Get OpenTelemetry tracing status
 */
export function getTracingStatus(): SystemStatus['tracing'] {
  const config = loadTracingConfig();
  const tracer = getTracer();

  return {
    enabled: config.enabled,
    exporterType: config.exporterType,
    endpoint: config.otlpEndpoint,
    serviceName: config.serviceName,
    initialized: tracer.isEnabled()
  };
}

/**
 * Get Kubernetes status via plugin (PRD #343)
 * PRD #359: Uses unified plugin registry
 */
async function getKubernetesStatusViaPlugin(): Promise<SystemStatus['kubernetes']> {
  try {
    const response = await invokePluginTool('agentic-tools', 'kubectl_version', {});

    if (!response.success) {
      return {
        connected: false,
        kubeconfig: 'in-cluster',
        error: diagnosticText(response.error?.message || 'Failed to get Kubernetes version via plugin'),
        errorType: response.error?.code
      };
    }

    // Check for nested error - plugin wraps kubectl errors in { success: false, error: "..." }
    const result = response.result as { success?: boolean; data?: string; error?: string; message?: string };
    if (result.success === false) {
      return {
        connected: false,
        kubeconfig: 'in-cluster',
        error: diagnosticText(result.error || result.message || 'kubectl version failed'),
        errorType: 'KUBECTL_ERROR'
      };
    }

    // Parse the kubectl version JSON output
    const versionData = JSON.parse(result.data || '{}');

    return {
      connected: true,
      clusterInfo: {
        version: versionData.serverVersion?.gitVersion,
        endpoint: undefined, // Not available from kubectl version
        context: 'in-cluster'
      },
      kubeconfig: 'in-cluster'
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return {
      connected: false,
      kubeconfig: 'in-cluster',
      error: diagnosticText(errorMessage),
      errorType: 'PLUGIN_ERROR'
    };
  }
}

/**
 * kubectl's answer for the CRD that the Kyverno check reads: the API server's NotFound for exactly that object, as kubectl
 * prints it, `Error from server (NotFound): customresourcedefinitions.apiextensions.k8s.io "clusterpolicies.kyverno.io" not
 * found`, at the start of a line (GitHub #661). The plugin sends a failed kubectl read as text only, with no structured kind,
 * so this narrow match is how "the CRD does not exist" is told from every other failure. A NotFound frame that names anything
 * else is not this answer: when kubectl's requests reach a server that is not the API server and that answers 404, it prints a
 * NotFound frame whose text names no object (client-go's generic `the server could not find the requested resource`), and
 * that says nothing about the CRD. kubectl in the plugin pod did reach such a server, the plugin's own, when it lost its
 * in-cluster configuration; the record of that (knowledge-ingestion-job.ts) holds the NotFound frame only, and the rest of the
 * line is client-go's wording, which was not measured here. It fails toward unknown, never toward "not installed", and it is
 * read, never copied. No `g` flag, so it holds no state between calls. The plugin's `errorKind` (GitHub #691) does not replace
 * it: NotFound there is the API server's reason without the object, and the same reason as client-go's generic line, so only
 * this line says that the CRD is absent.
 */
const CRD_NOT_FOUND_LINE =
  /^Error from server \(NotFound\): customresourcedefinitions\.apiextensions\.k8s\.io "clusterpolicies\.kyverno\.io" not found/m;

/**
 * kubectl's answer for the two objects that the Kyverno check reads after the CRD (GitHub #692), in the same narrow form as
 * CRD_NOT_FOUND_LINE: the API server's NotFound for exactly that object. They are the fallback for a plugin that sends no
 * `errorKind` (see kyvernoObjectFailureKind); the wording was not measured against a real API server here, and a different
 * wording reads as unknown, the safe direction. No `g` flag.
 */
const DEPLOYMENT_NOT_FOUND_LINE = /^Error from server \(NotFound\): deployments\.apps "kyverno-admission-controller" not found/m;
const WEBHOOK_NOT_FOUND_LINE =
  /^Error from server \(NotFound\): validatingwebhookconfigurations\.admissionregistration\.k8s\.io "kyverno-resource-validating-webhook-cfg" not found/m;

/** kubectl's frame for a refused read. It only picks the kind FORBIDDEN: with or without it the status is unknown. No `g` flag. */
const FORBIDDEN_FRAME = /^Error from server \(Forbidden\)/m;

/**
 * The `error.code` values of a call that came back with a failure that is no kubectl answer: the plugin manager's
 * (PLUGIN_NOT_AVAILABLE, which never reaches the plugin) and the plugin's own (UNKNOWN_TOOL, TOOL_EXECUTION_FAILED). The only
 * codes reported as they are.
 */
const PLUGIN_FAILURE_CODES = ['PLUGIN_NOT_AVAILABLE', 'UNKNOWN_TOOL', 'TOOL_EXECUTION_FAILED'] as const;

/** The closed list of kinds that say why a read of the Kyverno check (the CRD, the Deployment or the webhook configuration) failed; nothing else reaches the result. */
type KyvernoReadFailureKind = (typeof PLUGIN_FAILURE_CODES)[number] | 'PLUGIN_ERROR' | 'FORBIDDEN' | 'KUBECTL_ERROR';

/**
 * Tell NotFound from every other failure of kubectl, from the text of the plugin's nested failure: `error` when it is a
 * string, else `message` when it is a string, else nothing. The text matches of the Kyverno check (`notFoundLine`, one of the
 * lines above, and FORBIDDEN_FRAME); an unclear text is KUBECTL_ERROR, never NOT_FOUND.
 */
function kubectlFailureKind(
  failure: { error?: unknown; message?: unknown },
  notFoundLine: RegExp
): 'NOT_FOUND' | 'FORBIDDEN' | 'KUBECTL_ERROR' {
  let text = '';
  if (typeof failure.error === 'string') {
    text = failure.error;
  } else if (typeof failure.message === 'string') {
    text = failure.message;
  }

  if (notFoundLine.test(text)) {
    return 'NOT_FOUND';
  }
  return FORBIDDEN_FRAME.test(text) ? 'FORBIDDEN' : 'KUBECTL_ERROR';
}

/**
 * The kind of a failed read of the Kyverno Deployment or webhook configuration (GitHub #692): the `errorKind` that the plugin
 * sends next to the text of a failed kubectl read (GitHub #691) when it is one of the four values, else the text matches of
 * kubectlFailureKind (a plugin that sends none, or a value that is not listed). `errorKind` is read first, so it wins over the
 * text both ways. NotFound is the API server's reason without the object, and it is also the reason of client-go's generic
 * line from a server that is not the API server, so it is accepted here on an assumption and not on proof: these reads come
 * after the read of the CRD, which keeps the text-only match, so a generic line from a server that is not the API server ends
 * the check as unknown before they are made (see CRD_NOT_FOUND_LINE). If routing or configuration changed between the two
 * calls, a generic NotFound would read as "not ready", which is what the tool said for every failed read before GitHub #692.
 * Timeout and Other are KUBECTL_ERROR, as for the CRD: the list of kinds does not grow.
 */
function kyvernoObjectFailureKind(
  failure: { errorKind?: unknown; error?: unknown; message?: unknown },
  notFoundLine: RegExp
): 'NOT_FOUND' | 'FORBIDDEN' | 'KUBECTL_ERROR' {
  switch (failure.errorKind) {
    case 'NotFound':
      return 'NOT_FOUND';
    case 'Forbidden':
      return 'FORBIDDEN';
    case 'Timeout':
    case 'Other':
      return 'KUBECTL_ERROR';
    default:
      return kubectlFailureKind(failure, notFoundLine);
  }
}

/**
 * The kind of a call that came back with a failure that is no kubectl answer: its `error.code` when it is on the list, else
 * PLUGIN_ERROR (any other code, a code that is not a string, no `error`). The value returned is the list's own entry, so a code that is not on
 * the list is never echoed, and `error.message` is never read.
 */
function pluginFailureKind(error: { code?: unknown } | undefined): KyvernoReadFailureKind {
  return PLUGIN_FAILURE_CODES.find((code) => code === error?.code) ?? 'PLUGIN_ERROR';
}

/**
 * A read of the Kyverno check failed in any way but NotFound, so the tool cannot say whether Kyverno is installed (the CRD) or
 * ready (the Deployment, the webhook configuration): `error` and no `reason` (the shape of the `catch` of
 * getKyvernoStatusViaPlugin), with the kind of the failure and no text of it. `read` names what was read.
 */
function kyvernoStatusUnknown(kind: KyvernoReadFailureKind, read: 'CRD' | 'Deployment' | 'webhook configuration'): SystemStatus['kyverno'] {
  return {
    installed: false,
    policyGenerationReady: false,
    error: `Kyverno status unknown: the read of the Kyverno ${read} failed (${kind})`
  };
}

/** How the read of one object of the Kyverno check ended: the nested result of an answer, the API server's NotFound, or a failure of any other kind. */
type KyvernoObjectRead =
  | { outcome: 'FOUND'; result: { data?: string } }
  | { outcome: 'NOT_FOUND' }
  | { outcome: 'UNKNOWN'; kind: KyvernoReadFailureKind };

/** Read the Deployment or the webhook configuration, and tell NotFound from every other failure (GitHub #692). */
async function readKyvernoObject(args: Record<string, unknown>, notFoundLine: RegExp): Promise<KyvernoObjectRead> {
  const response = await invokePluginTool('agentic-tools', 'kubectl_get_resource_json', args);
  if (!response.success) {
    // A failure that is no kubectl answer (plugin not available, unknown tool, tool failure): nothing says the object is absent
    return { outcome: 'UNKNOWN', kind: pluginFailureKind(response.error) };
  }
  // What the plugin sends is not trusted to have a string `errorKind`, `error` or `message`: kyvernoObjectFailureKind checks them
  const result = response.result as { success?: unknown; errorKind?: unknown; error?: unknown; message?: unknown; data?: string };
  if (result?.success === false) {
    const kind = kyvernoObjectFailureKind(result, notFoundLine);
    return kind === 'NOT_FOUND' ? { outcome: 'NOT_FOUND' } : { outcome: 'UNKNOWN', kind };
  }
  return { outcome: 'FOUND', result };
}

/**
 * Get Kyverno status via plugin (PRD #343)
 * PRD #359: Uses unified plugin registry
 */
export async function getKyvernoStatusViaPlugin(): Promise<SystemStatus['kyverno']> {
  try {
    // Check if Kyverno CRD exists (clusterpolicies.kyverno.io)
    const crdResponse = await invokePluginTool('agentic-tools', 'kubectl_get_resource_json', {
      resource: 'crd/clusterpolicies.kyverno.io'
    });

    // Check both outer success and nested result.success
    if (!crdResponse.success) {
      // The call came back with a failure that is no kubectl answer (plugin not available, unknown tool, tool failure):
      // nothing says the CRD is absent
      return kyvernoStatusUnknown(pluginFailureKind(crdResponse.error), 'CRD');
    }
    // What the plugin sends is not trusted to have a string `error` or a `message`: kubectlFailureKind checks both
    const crdResult = crdResponse.result as { success?: unknown; error?: unknown; message?: unknown } | undefined;
    if (crdResult?.success === false) {
      const kind = kubectlFailureKind(crdResult, CRD_NOT_FOUND_LINE);
      if (kind === 'NOT_FOUND') {
        // kubectl says the CRD doesn't exist - Kyverno not installed
        return {
          installed: false,
          policyGenerationReady: false,
          reason: 'Kyverno CRDs not found in cluster - Kyverno is not installed'
        };
      }
      // Forbidden, kubectl's own timeout, an unreachable API server...: the CRD may exist, so the status is unknown
      return kyvernoStatusUnknown(kind, 'CRD');
    }

    // Kyverno CRDs exist, check deployment status
    let deploymentReady = false;
    let version: string | undefined;

    // Try to get kyverno-admission-controller deployment. Only NotFound means "not ready" (GitHub #692): any other failure of
    // the read leaves the status unknown, and the webhook configuration is not read after it.
    const deploymentRead = await readKyvernoObject(
      {
        resource: 'deployment/kyverno-admission-controller',
        namespace: 'kyverno'
      },
      DEPLOYMENT_NOT_FOUND_LINE
    );
    if (deploymentRead.outcome === 'UNKNOWN') {
      return kyvernoStatusUnknown(deploymentRead.kind, 'Deployment');
    }

    if (deploymentRead.outcome === 'FOUND') {
      const deployment = JSON.parse(deploymentRead.result.data || '{}');

      const readyReplicas = deployment.status?.readyReplicas || 0;
      const replicas = deployment.status?.replicas || 0;
      deploymentReady = readyReplicas > 0 && readyReplicas === replicas;

      // Extract version from image tag
      const container = deployment.spec?.template?.spec?.containers?.[0];
      if (container?.image) {
        const imageMatch = container.image.match(/:v?([0-9]+\.[0-9]+\.[0-9]+)/);
        if (imageMatch) {
          version = imageMatch[1];
        }
      }
    }

    // Check webhook configuration: the same rule, so an unknown here is unknown whatever the Deployment said
    const webhookRead = await readKyvernoObject(
      { resource: 'validatingwebhookconfiguration/kyverno-resource-validating-webhook-cfg' },
      WEBHOOK_NOT_FOUND_LINE
    );
    if (webhookRead.outcome === 'UNKNOWN') {
      return kyvernoStatusUnknown(webhookRead.kind, 'webhook configuration');
    }
    const webhookReady = webhookRead.outcome === 'FOUND';

    const policyGenerationReady = deploymentReady && webhookReady;

    if (!policyGenerationReady) {
      let reason = 'Kyverno is partially installed but not fully operational';
      if (!deploymentReady && !webhookReady) {
        reason = 'Kyverno deployment and admission webhook are not ready';
      } else if (!deploymentReady) {
        reason = 'Kyverno deployment is not ready';
      } else if (!webhookReady) {
        reason = 'Kyverno admission webhook is not ready';
      }

      return {
        installed: true,
        version,
        webhookReady,
        policyGenerationReady,
        reason
      };
    }

    return {
      installed: true,
      version,
      webhookReady: true,
      policyGenerationReady: true
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return {
      installed: false,
      policyGenerationReady: false,
      error: diagnosticText(`Kyverno detection via plugin failed: ${errorMessage}`)
    };
  }
}

/**
 * Handle version tool request with comprehensive system diagnostics
 *
 * PRD #359: Uses unified plugin registry for all K8s interactions
 */
interface VersionToolArgs {
  interaction_id?: string;
}

interface VersionToolResponse {
  content: Array<{ type: 'text'; text: string }>;
}

export async function handleVersionTool(
  args: VersionToolArgs | undefined,
  logger: Logger,
  requestId: string
): Promise<VersionToolResponse> {
  try {
    // Extract interaction_id for evaluation dataset generation
    const interaction_id = args?.interaction_id ? VERSION_TOOL_INPUT_SCHEMA.interaction_id.parse(args.interaction_id) : undefined;
    
    logger.info('Processing version tool request with system diagnostics', { requestId });
    
    // Get version info
    const version = getVersionInfo();

    // PRD #359: Check for plugins via unified registry
    const hasK8sPlugins = isPluginInitialized();

    // Run all diagnostics in parallel for better performance
    logger.info('Running system diagnostics...', { requestId, hasK8sPlugins });
    const [vectorDBStatus, embeddingStatus, aiProviderStatus, kubernetesStatus, capabilityStatus, kyvernoStatus] = await Promise.all([
      getVectorDBStatus(),
      getEmbeddingStatus(),
      getAIProviderStatus(interaction_id),
      hasK8sPlugins
        ? getKubernetesStatusViaPlugin()
        : Promise.resolve({ connected: false, kubeconfig: 'unknown', error: 'Kubernetes plugins not available' } as SystemStatus['kubernetes']),
      getCapabilityStatus(),
      hasK8sPlugins
        ? getKyvernoStatusViaPlugin()
        : Promise.resolve({ installed: false, policyGenerationReady: false, error: 'Kubernetes plugins not available' } as SystemStatus['kyverno'])
    ]);

    // Get tracing status synchronously (no async operations)
    const tracingStatus = getTracingStatus();

    // PRD #359: Add plugin stats via unified registry
    const pluginStats = getPluginManager()?.getStats();

    // PRD #358: Add MCP server stats
    const mcpManager = isMcpClientInitialized() ? getMcpClientManager() : null;
    const mcpServerStats = mcpManager ? {
      ...mcpManager.getStats(),
      servers: mcpManager.getDiscoveredServers().map(s => ({
        name: s.name,
        version: s.version,
        endpoint: s.endpoint,
        attachTo: s.attachTo,
        toolCount: s.tools.length,
        tools: s.tools.map(t => t.name),
      })),
    } : {
      serverCount: 0,
      toolCount: 0,
      servers: [],
    };

    const systemStatus: SystemStatus = {
      version,
      vectorDB: vectorDBStatus,
      embedding: embeddingStatus,
      aiProvider: aiProviderStatus,
      kubernetes: kubernetesStatus,
      capabilities: capabilityStatus,
      kyverno: kyvernoStatus,
      tracing: tracingStatus,
      plugins: pluginStats,
      mcpServers: mcpServerStats
    };
    
    // Log summary of system health
    logger.info('System diagnostics completed', {
      requestId,
      version: version.version,
      vectorDBConnected: vectorDBStatus.connected,
      embeddingAvailable: embeddingStatus.available,
      aiProviderConnected: aiProviderStatus.connected,
      kubernetesConnected: kubernetesStatus.connected,
      capabilitySystemReady: capabilityStatus.systemReady,
      kyvernoReady: kyvernoStatus.policyGenerationReady
    });
    
    // Build summary object
    const summary = {
      overall: (vectorDBStatus.connected && aiProviderStatus.connected && kubernetesStatus.connected && capabilityStatus.systemReady ? 'healthy' : 'degraded') as 'healthy' | 'degraded',
      patternSearch: embeddingStatus.available ? 'semantic+keyword' : 'keyword-only',
      capabilityScanning: capabilityStatus.systemReady && kubernetesStatus.connected ? 'ready' : 'not-ready',
      kubernetesAccess: kubernetesStatus.connected ? 'connected' : 'disconnected',
      policyIntentManagement: vectorDBStatus.connected && embeddingStatus.available ? 'ready' : 'not-ready',
      kyvernoPolicyGeneration: kyvernoStatus.policyGenerationReady ? 'ready' : 'not-ready',
      capabilities: [
        vectorDBStatus.connected && vectorDBStatus.collections.patterns.exists ? 'pattern-management' : null,
        // Policy intent management is available if Vector DB and embedding service are ready
        vectorDBStatus.connected && embeddingStatus.available ? 'policy-intent-management' : null,
        capabilityStatus.systemReady && kubernetesStatus.connected ? 'capability-scanning' : null,
        embeddingStatus.available ? 'semantic-search' : null,
        aiProviderStatus.connected ? 'ai-recommendations' : null,
        kubernetesStatus.connected ? 'kubernetes-integration' : null,
        // Kyverno policy generation is only available when Kyverno is installed
        kyvernoStatus.policyGenerationReady ? 'kyverno-policy-generation' : null
      ].filter(Boolean) as string[]
    };

    const timestamp = new Date().toISOString();

    // PRD #320: Create session for visualization
    const sessionManager = new GenericSessionManager<VersionSessionData>('ver');
    const session = sessionManager.createSession({
      toolName: 'version',
      system: systemStatus,
      summary,
      timestamp,
      status: 'success'
    });

    // PRD #320: Generate visualization URL if configured
    const visualizationUrl = getVisualizationUrl(session.sessionId);

    // PRD #380: Include authenticated user identity in output
    const identity = getCurrentIdentity();

    // Build response with optional visualization URL in JSON
    const responseData = {
      status: 'success',
      ...(identity ? { identity } : {}),
      system: systemStatus,
      summary,
      timestamp,
      ...(visualizationUrl ? { visualizationUrl } : {})
    };

    // Build content blocks - JSON for REST API, agent instruction for MCP agents
    const content: Array<{ type: 'text'; text: string }> = [{
      type: 'text' as const,
      text: JSON.stringify(responseData, null, 2)
    }];

    // Add agent instruction block if visualization URL is present
    const agentDisplayBlock = buildAgentDisplayBlock({ visualizationUrl });
    if (agentDisplayBlock) {
      content.push(agentDisplayBlock);
    }

    return { content };
  } catch (error) {
    // Issue #375: the caller gets a fixed message naming the requestId; the exception's text is logged only. (Each
    // diagnostic's own `error` field above reports a dependency it could not reach, bounded and redacted by
    // diagnosticText (issue #385), and is not this path.)
    logUnexpectedError(logger, 'Version tool request failed', error, { requestId });

    return {
      content: [{
        type: 'text' as const,
        text: JSON.stringify({
          status: 'error',
          error: unexpectedErrorMessage('running the version tool', requestId),
          timestamp: new Date().toISOString()
        }, null, 2)
      }]
    };
  }
}