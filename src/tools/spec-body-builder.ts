/**
 * Spec Body Builder — assembles a POST /intentSpecification DRAFT-creation
 * body (ID-MS), as opposed to intent-resolution.ts's Intent body builder
 * (IC-MS). See .taskmaster/docs/spec-creation-nlp-prd.txt and
 * examples/knowledgebase/im/baseline/intent/id-ms/id_ms_spec_profile_decision.md
 * §5.1/5.2 for the field contract this mirrors.
 *
 * Pure function: consumer-submitted DRAFT-creation fields only. Never emits
 * server-managed fields (id, draftId, version, href, _links, lifecycleStatus,
 * timestamps) — ID MS rejects a create request that supplies them.
 */

import type { SpecAuthoringTemplate } from './service-type-registry';

export interface SpecBodyNlpFields {
  specKey?: string;
  name?: string;
  description?: string;
  isBundle?: boolean;
}

export interface SpecBodyBuildContext {
  /** Resolved domain identifier (e.g. "surgical-connectivity"), used only for defaulting specKey/name when the NLP didn't state them explicitly. */
  domainKey: string;
  /** Per-domain authoring fields from the KB (service-type-registry.ts). Null when the domain has spec identity but no authoring template yet. */
  specTemplate: SpecAuthoringTemplate | null;
  /** Fields extracted from the natural-language intent (by the AI path or the regex fallback). */
  nlpExtractedFields: SpecBodyNlpFields;
}

function titleCase(domainKey: string): string {
  return domainKey
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

export function buildSpecificationRequestBody(context: SpecBodyBuildContext): Record<string, unknown> {
  const { domainKey, specTemplate, nlpExtractedFields } = context;

  // Minimum mandatory (id_ms_spec_profile_decision.md §5.1).
  const body: Record<string, unknown> = {
    specKey: nlpExtractedFields.specKey || `${domainKey}-spec`,
    name: nlpExtractedFields.name || `${titleCase(domainKey)} Intent Specification`,
    '@type': 'IntentSpecification',
    '@baseType': 'EntitySpecification',
  };

  // Strongly recommended (§5.2) — NLP-stated value wins; template supplies
  // a domain default only for isBundle (description has no sensible
  // domain-level default and is omitted rather than left blank).
  if (nlpExtractedFields.description) {
    body.description = nlpExtractedFields.description;
  }
  const isBundle = nlpExtractedFields.isBundle ?? specTemplate?.isBundle;
  if (isBundle !== undefined) {
    body.isBundle = isBundle;
  }

  // Domain-specific authoring fields — sourced entirely from the KB
  // template, never hardcoded (AGENTS.md). Omitted (not set to
  // null/undefined) when the domain has no authoring template yet.
  if (specTemplate?.expressionSpecification) body.expressionSpecification = specTemplate.expressionSpecification;
  if (specTemplate?.targetEntitySchema) body.targetEntitySchema = specTemplate.targetEntitySchema;
  if (specTemplate?.specCharacteristic) body.specCharacteristic = specTemplate.specCharacteristic;
  if (specTemplate?.intentBehaviour) body.intentBehaviour = specTemplate.intentBehaviour;
  if (specTemplate?.intentLayer) body.intentLayer = specTemplate.intentLayer;

  return body;
}

/**
 * Build the PATCH /intentSpecification/draft/{draftId} activation body
 * (ID-MS, authorSpecDraft). Per id_ms_specification.md §11, activation is a
 * small, fixed JSON Merge Patch — `{"lifecycleStatus": "ACTIVE"}` — NOT a
 * full field-editing body. It is fixed and domain-independent: no KB
 * lookup, no NL field extraction, unlike buildSpecificationRequestBody
 * above. General field-editing of an existing draft (changing description,
 * targets, etc.) is a different, deferred capability — see
 * spec-draft-activation-prd.txt.
 */
export function buildSpecActivationBody(): Record<string, unknown> {
  return { lifecycleStatus: 'ACTIVE' };
}
