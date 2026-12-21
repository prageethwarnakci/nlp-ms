/**
 * Operation Catalogue (PRD M2)
 *
 * Loads the NLP resolver's operation set from an OpenAPI document
 * (catalogue/intent-operations.openapi.yaml) rather than hardcoding it in code.
 * The OAS is a derived artifact; the IC-MS/ID-MS markdown specs remain the
 * source of truth for semantics (see the header of the YAML).
 *
 * The win: adding an operation, changing its safety class, or moving it between
 * rollout phases is a catalogue edit — no classifier code change. The classifier
 * still owns the NLP→operation *heuristic* (regex/AI), but every operation's
 * metadata (service, method, path, safety class, scope, target/If-Match needs)
 * is read from here.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'yaml';
import type { IntentOperation, OperationClass } from './operation-classifier';

export interface OperationMeta {
  operationId: IntentOperation;
  service: 'ic-ms' | 'id-ms';
  method: string;            // POST | GET | PUT | PATCH | DELETE
  path: string;              // e.g. /intent/{id}
  safetyClass: OperationClass;
  phase: number;             // 1 = writes, 2 = reads, 3 = destructive/admin
  inScope: boolean;          // enactable now (Phase-1 writes only)
  requiresTarget: boolean;   // operates on an existing resource id
  ifMatch: boolean;          // requires If-Match (ETag)
  summary?: string;
}

const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'patch'] as const;

function catalogueFilePath(): string {
  // Mirrors the prompt loader: __dirname is src/tools (or dist/tools); the
  // catalogue lives at the project root under catalogue/. Overridable for tests.
  const override = process.env.INTENT_OPERATION_CATALOGUE;
  if (override) return override;
  return path.join(__dirname, '..', '..', 'catalogue', 'intent-operations.openapi.yaml');
}

let cache: Map<IntentOperation, OperationMeta> | null = null;

function parseCatalogue(doc: unknown): Map<IntentOperation, OperationMeta> {
  const out = new Map<IntentOperation, OperationMeta>();
  const paths = (doc as { paths?: Record<string, unknown> })?.paths;
  if (!paths || typeof paths !== 'object') {
    throw new Error('Operation catalogue has no "paths" — invalid OpenAPI document.');
  }

  for (const [routePath, pathItemRaw] of Object.entries(paths)) {
    const pathItem = pathItemRaw as Record<string, unknown>;
    for (const method of HTTP_METHODS) {
      const op = pathItem[method] as Record<string, unknown> | undefined;
      if (!op) continue;
      const operationId = op.operationId as IntentOperation | undefined;
      if (!operationId) continue;

      const safetyClass = (op['x-safety-class'] as OperationClass) ?? 'unknown';
      const phase = typeof op['x-phase'] === 'number' ? (op['x-phase'] as number) : 99;
      const inScope = op['x-in-scope'] === true;

      out.set(operationId, {
        operationId,
        service: (op['x-service'] as 'ic-ms' | 'id-ms') ?? 'ic-ms',
        method: method.toUpperCase(),
        path: routePath,
        safetyClass,
        phase,
        inScope,
        requiresTarget: op['x-requires-target'] === true,
        ifMatch: op['x-if-match'] === true,
        ...(typeof op.summary === 'string' ? { summary: op.summary } : {}),
      });
    }
  }

  if (!out.size) throw new Error('Operation catalogue parsed but contained no operations.');
  return out;
}

/** Load + cache the catalogue. Throws if the file is missing/invalid (fail
 *  loud — a bad catalogue should not silently degrade classification). */
export function getOperationCatalogue(): Map<IntentOperation, OperationMeta> {
  if (cache) return cache;
  const file = catalogueFilePath();
  const content = fs.readFileSync(file, 'utf8');
  cache = parseCatalogue(yaml.parse(content));
  return cache;
}

/** Test/hot-reload hook: drop the cached catalogue. */
export function resetOperationCatalogue(): void {
  cache = null;
}

export function getOperationMeta(op: IntentOperation): OperationMeta | undefined {
  return getOperationCatalogue().get(op);
}

/** Is this a known, catalogued operation? ('unknown' is a sentinel, never catalogued.) */
export function isCatalogued(op: IntentOperation): boolean {
  return getOperationCatalogue().has(op);
}
