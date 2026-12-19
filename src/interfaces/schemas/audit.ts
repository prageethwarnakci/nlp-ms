/**
 * Audit Trail Schemas (PRD #40)
 *
 * GET /api/v1/nlp/audit/resolutions, /resolutions/:requestId, /dispatches.
 * Row shapes are permissive (z.record) rather than tightly typed field-by-field
 * — the tables are the source of truth (migrations/), and Postgres
 * driver output (jsonb columns parsed, timestamps as strings) is what actually
 * comes back, not a hand-maintained mirror of it.
 */

import { z } from 'zod';
import { createSuccessResponseSchema, ErrorResponseSchema, ErrorDetailsSchema } from './common';

export const AuditResolutionsQuerySchema = z.object({
  sessionId: z.string().optional().describe('Filter by session id'),
  specId: z.string().optional().describe('Filter by resolved specification id'),
  domainKey: z.string().optional().describe('Filter by resolved service domain'),
  operationName: z.string().optional().describe('Filter by classified operation (e.g. createIntent)'),
  resolved: z.coerce.boolean().optional().describe('Filter by resolution success'),
  from: z.string().optional().describe('ISO date — only rows created at or after this time'),
  to: z.string().optional().describe('ISO date — only rows created at or before this time'),
  limit: z.coerce.number().int().positive().max(100).optional().describe('Max rows to return (default 50, max 100)'),
  offset: z.coerce.number().int().nonnegative().optional().describe('Rows to skip (default 0)'),
});

export const AuditDispatchesQuerySchema = z.object({
  resolutionRequestId: z.string().optional().describe('Filter by the originating resolution\'s request id'),
  downstreamId: z.string().optional().describe('Filter by the IC-MS/ID-MS id returned on dispatch'),
  targetService: z.enum(['ic-ms', 'id-ms']).optional().describe('Filter by dispatch target service'),
  outcome: z.string().optional().describe('Filter by dispatch outcome (dispatched/rejected/error/...)'),
  from: z.string().optional().describe('ISO date — only rows created at or after this time'),
  to: z.string().optional().describe('ISO date — only rows created at or before this time'),
  limit: z.coerce.number().int().positive().max(100).optional().describe('Max rows to return (default 50, max 100)'),
  offset: z.coerce.number().int().nonnegative().optional().describe('Rows to skip (default 0)'),
});

export const AuditRequestIdParamsSchema = z.object({
  requestId: z.string().describe('The resolveIntent call\'s request id'),
});

const AuditRowSchema = z.record(z.string(), z.unknown());

export const AuditResolutionsDataSchema = z.object({
  resolutions: z.array(AuditRowSchema),
  total: z.number(),
});

export const AuditDispatchesDataSchema = z.object({
  dispatches: z.array(AuditRowSchema),
  total: z.number(),
});

export const AuditResolutionWithDispatchesDataSchema = z.object({
  resolution: AuditRowSchema,
  dispatches: z.array(AuditRowSchema),
});

export const AuditResolutionsResponseSchema = createSuccessResponseSchema(AuditResolutionsDataSchema);
export const AuditDispatchesResponseSchema = createSuccessResponseSchema(AuditDispatchesDataSchema);
export const AuditResolutionWithDispatchesResponseSchema = createSuccessResponseSchema(AuditResolutionWithDispatchesDataSchema);

export const AuditBadRequestErrorSchema = ErrorResponseSchema.extend({
  error: ErrorDetailsSchema.extend({ code: z.literal('INVALID_QUERY') }),
});

export const AuditNotFoundErrorSchema = ErrorResponseSchema.extend({
  error: ErrorDetailsSchema.extend({ code: z.literal('NOT_FOUND') }),
});
