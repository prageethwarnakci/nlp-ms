/**
 * REST API Response Schemas
 *
 * Central export for all REST API Zod schemas.
 * PRD #354: REST API Route Registry with Auto-Generated OpenAPI and Test Fixtures
 *
 * Usage:
 * ```typescript
 * import { VisualizationResponseSchema, ToolDiscoveryResponseSchema } from '../schemas';
 * ```
 */

// Common schemas
export {
  MetaSchema,
  ErrorDetailsSchema,
  RestApiResponseSchema,
  ErrorResponseSchema,
  NotFoundErrorSchema,
  BadRequestErrorSchema,
  MethodNotAllowedErrorSchema,
  PayloadTooLargeErrorSchema,
  ServiceUnavailableErrorSchema,
  InternalServerErrorSchema,
  createSuccessResponseSchema,
  type Meta,
  type ErrorDetails,
  type RestApiResponse,
  type ErrorResponse,
} from './common';

// Tool schemas
export {
  ToolParameterSchema,
  ToolInfoSchema,
  ToolDiscoveryDataSchema,
  ToolDiscoveryResponseSchema,
  ToolExecutionDataSchema,
  ToolExecutionResponseSchema,
  ToolNotFoundErrorSchema,
  InvalidToolRequestErrorSchema,
  ToolExecutionErrorSchema,
  ToolDiscoveryErrorSchema,
  type ToolParameter,
  type ToolInfo,
  type ToolDiscoveryData,
  type ToolDiscoveryResponse,
  type ToolExecutionData,
  type ToolExecutionResponse,
} from './tools';

// Knowledge schemas
export {
  DeleteBySourceDataSchema,
  DeleteBySourceResponseSchema,
  DeleteBySourceBadRequestErrorSchema,
  DeleteBySourcePluginUnavailableErrorSchema,
  DeleteBySourceErrorSchema,
  KnowledgeDocumentSummarySchema,
  KnowledgeDocumentsDataSchema,
  KnowledgeDocumentsResponseSchema,
  KnowledgeDocumentsBadRequestErrorSchema,
  KnowledgeDocumentsPluginUnavailableErrorSchema,
  KnowledgeDocumentsErrorSchema,
  // Knowledge Ingest schemas (RESTful POST)
  KnowledgeIngestRequestSchema,
  KnowledgeIngestDataSchema,
  KnowledgeIngestResponseSchema,
  KnowledgeIngestBadRequestErrorSchema,
  KnowledgeIngestDuplicateUriErrorSchema,
  KnowledgeIngestDuplicateContentErrorSchema,
  KnowledgeIngestInvalidUriErrorSchema,
  KnowledgeIngestInvalidContentErrorSchema,
  KnowledgeIngestPluginUnavailableErrorSchema,
  KnowledgeIngestBusyErrorSchema,
  KnowledgeIngestErrorSchema,
  // Knowledge Search schemas (RESTful GET)
  KnowledgeSearchChunkSchema,
  KnowledgeSearchDataSchema,
  KnowledgeSearchResponseSchema,
  KnowledgeSearchBadRequestErrorSchema,
  KnowledgeSearchPluginUnavailableErrorSchema,
  KnowledgeSearchErrorSchema,
  // Knowledge Delete All schemas (RESTful DELETE)
  KnowledgeDeleteAllDataSchema,
  KnowledgeDeleteAllResponseSchema,
  KnowledgeDeleteAllPluginUnavailableErrorSchema,
  KnowledgeDeleteAllErrorSchema,
  // Knowledge Version History / Rollback schemas (PRD #108 Milestone 6)
  KnowledgeVersionInfoSchema,
  KnowledgeVersionsDataSchema,
  KnowledgeVersionsResponseSchema,
  KnowledgeVersionsBadRequestErrorSchema,
  KnowledgeVersionsPluginUnavailableErrorSchema,
  KnowledgeVersionsErrorSchema,
  KnowledgeRollbackRequestSchema,
  KnowledgeRollbackDataSchema,
  KnowledgeRollbackResponseSchema,
  KnowledgeRollbackBadRequestErrorSchema,
  KnowledgeRollbackVersionNotFoundErrorSchema,
  KnowledgeRollbackPluginUnavailableErrorSchema,
  KnowledgeRollbackErrorSchema,
  // Knowledge Ask schemas (PRD #356)
  KnowledgeAskSourceSchema,
  KnowledgeAskChunkSchema,
  KnowledgeAskDataSchema,
  KnowledgeAskResponseSchema,
  KnowledgeAskBadRequestErrorSchema,
  KnowledgeAskAIUnavailableErrorSchema,
  KnowledgeAskPluginUnavailableErrorSchema,
  KnowledgeAskErrorSchema,
  type DeleteBySourceData,
  type DeleteBySourceResponse,
  type KnowledgeDocumentSummary,
  type KnowledgeDocumentsData,
  type KnowledgeDocumentsResponse,
  type KnowledgeIngestRequest,
  type KnowledgeIngestData,
  type KnowledgeIngestResponse,
  type KnowledgeIngestDuplicateUriError,
  type KnowledgeIngestDuplicateContentError,
  type KnowledgeIngestInvalidUriError,
  type KnowledgeIngestInvalidContentError,
  type KnowledgeIngestBusyError,
  type KnowledgeSearchChunk,
  type KnowledgeSearchData,
  type KnowledgeSearchResponse,
  type KnowledgeDeleteAllData,
  type KnowledgeDeleteAllResponse,
  type KnowledgeVersionsData,
  type KnowledgeVersionsResponse,
  type KnowledgeRollbackRequest,
  type KnowledgeRollbackData,
  type KnowledgeRollbackResponse,
  type KnowledgeAskSource,
  type KnowledgeAskChunk,
  type KnowledgeAskData,
  type KnowledgeAskResponse,
} from './knowledge';

// Audit trail schemas (PRD #40)
export {
  AuditResolutionsQuerySchema,
  AuditDispatchesQuerySchema,
  AuditRequestIdParamsSchema,
  AuditResolutionsDataSchema,
  AuditDispatchesDataSchema,
  AuditResolutionWithDispatchesDataSchema,
  AuditResolutionsResponseSchema,
  AuditDispatchesResponseSchema,
  AuditResolutionWithDispatchesResponseSchema,
  AuditBadRequestErrorSchema,
  AuditNotFoundErrorSchema,
} from './audit';
