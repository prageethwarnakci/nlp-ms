/**
 * Shared leading YAML frontmatter parsing and OKF schema validation.
 *
 * Lives under src/core (not scripts/) so both scripts/validate-kb-frontmatter.ts
 * (run standalone via tsx, no rootDir restriction) and src/core/knowledge-ingestion.ts
 * (compiled by tsc with rootDir: "./src") can import it without violating tsc's
 * rootDir constraint. validateFrontmatter() lives here for the same reason:
 * ingestKnowledgeDocument() (src/core/knowledge-ingestion.ts) needs to call it
 * directly (openspec/changes/archive/2026-09-11-okf-schema-extension/design.md Decision 2).
 */

import { parseDocument } from 'yaml';

export const VALID_TYPES = ['intent-resolution-config', 'intent-spec-catalogue', 'location-registry', 'kb-index'] as const;
export type ValidType = (typeof VALID_TYPES)[number];

export interface Frontmatter {
  type?: string;
  title?: string;
  description?: string;
  tags?: string[];
  timestamp?: string;
  domain?: string;
  schema?: string;
  // OKF schema extension (PRD #108 Milestone 2) -- requiredness/defaults are
  // enforced by validateFrontmatter() (scripts/validate-kb-frontmatter.ts),
  // not by this type. See openspec/changes/archive/2026-09-11-okf-schema-extension/design.md
  // Decision 1 for the field table.
  scope?: 'public' | 'internal' | 'restricted';
  service?: string[];
  'trust-level'?: 'authoritative' | 'draft' | 'deprecated';
  'lifecycle-state'?: 'active' | 'retired';
  constraints?: Record<string, unknown>;
  'okf-version'?: string;
}

// Accepts \n or \r\n line endings for the opening fence, YAML block, and
// closing fence. The closing "---" is anchored to the start of its own line
// and must be followed by a line ending or end-of-string, so a malformed
// fence like "---oops" cannot match as the closer (CR-002).
export const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

/**
 * Thrown when a leading frontmatter fence is present but its YAML body fails
 * to parse. Deliberately carries no parser detail (no source excerpt, no
 * underlying YAMLParseError) so a caller can surface this message directly
 * to logs/API responses without risking a leak of sensitive frontmatter
 * content that happened to trigger the parse failure.
 */
export class FrontmatterParseError extends Error {
  constructor() {
    super('Invalid frontmatter: malformed YAML');
    this.name = 'FrontmatterParseError';
  }
}

export function splitFrontmatter(content: string): { frontmatter: Frontmatter | null; body: string } {
  const match = content.match(FRONTMATTER_RE);
  if (!match) return { frontmatter: null, body: content };
  // logLevel: 'silent' stops yaml from emitting parser warnings itself (which,
  // by default, print the raw offending source line via process.emitWarning —
  // e.g. an unresolved YAML tag around a sensitive value). Errors and warnings
  // are inspected explicitly below instead, and neither is ever surfaced with
  // source content attached (CR-001).
  const doc = parseDocument(match[1], { logLevel: 'silent' });
  if (doc.errors.length > 0 || doc.warnings.length > 0) {
    throw new FrontmatterParseError();
  }
  const parsed = doc.toJS();
  return { frontmatter: (parsed ?? {}) as Frontmatter, body: content.slice(match[0].length) };
}

export function extractFrontmatter(content: string): Frontmatter | null {
  return splitFrontmatter(content).frontmatter;
}

const VALID_SCOPES = ['public', 'internal', 'restricted'] as const;
const VALID_TRUST_LEVELS = ['authoritative', 'draft', 'deprecated'] as const;
const VALID_LIFECYCLE_STATES = ['active', 'retired'] as const;
const OKF_VERSION_RE = /^\d+\.\d+$/;

/**
 * Field-level frontmatter checks, operating on an already-parsed Frontmatter
 * object (no file path needed). Shared between CI (scripts/validate-kb-frontmatter.ts's
 * validateFile()) and ingestion-time validation (knowledge-ingestion.ts's
 * ingestKnowledgeDocument()) so both enforce the same rules from one place
 * (openspec/changes/archive/2026-09-11-okf-schema-extension/design.md Decision 2). Does not
 * check markdown links -- those aren't meaningful outside a file path.
 *
 * Every returned message names the offending field and its expected
 * constraint/enum but never echoes the submitted value -- frontmatter is
 * user-authored content and these messages are surfaced verbatim in server
 * logs and API error responses (CR-004), the same reasoning behind
 * FrontmatterParseError carrying no source-text detail above.
 */
export function validateFrontmatter(frontmatter: Frontmatter): string[] {
  const errors: string[] = [];

  if (frontmatter.type !== undefined && frontmatter.type !== null && typeof frontmatter.type !== 'string') {
    // Non-string truthy values (e.g. `type: [unexpected]`, `type: {foo: bar}`) are
    // valid YAML but not a valid 'type' -- reject before any string-specific check
    // (.trim()) runs on them, same class of fix as the constraints check (CR-005).
    errors.push(`Invalid 'type' value (must be one of: ${VALID_TYPES.join(', ')})`);
  } else if (!frontmatter.type || frontmatter.type.trim() === '') {
    errors.push(`Missing or empty 'type' field`);
  } else if (!(VALID_TYPES as readonly string[]).includes(frontmatter.type)) {
    // Value deliberately omitted from the message -- frontmatter is user-authored
    // content and this error is surfaced verbatim in logs and API responses (CR-004).
    errors.push(`Invalid 'type' value (must be one of: ${VALID_TYPES.join(', ')})`);
  } else if (frontmatter.type === 'location-registry' && frontmatter.domain !== 'shared') {
    errors.push(`location-registry.md must have domain: shared`);
  }

  if (!frontmatter.title) errors.push(`Missing 'title' field`);
  if (!frontmatter.description) errors.push(`Missing 'description' field`);
  if (!frontmatter.tags || !Array.isArray(frontmatter.tags) || frontmatter.tags.length === 0) {
    errors.push(`Missing 'tags' field`);
  }
  if (!frontmatter.timestamp) errors.push(`Missing 'timestamp' field`);

  if (!frontmatter.scope) {
    errors.push(`Missing 'scope' field (must be one of: ${VALID_SCOPES.join(', ')})`);
  } else if (!(VALID_SCOPES as readonly string[]).includes(frontmatter.scope)) {
    errors.push(`Invalid 'scope' value (must be one of: ${VALID_SCOPES.join(', ')})`);
  }

  // `domain` is only ever enforced against a specific value (`shared`) for
  // location-registry above -- otherwise it was previously unvalidated even
  // though it's promoted to a top-level, indexed Qdrant payload field for
  // every document type (buildOkfPayloadFields() in knowledge-ingestion.ts).
  // Validate its shape whenever present, regardless of type (audit finding).
  // `null` is explicitly present, not "not supplied" -- reject it here too
  // (CR-NEW-001) rather than let it fall through to buildOkfPayloadFields(),
  // which only tests `!== undefined` and would otherwise index a `null`
  // where the payload field is documented as a non-empty string.
  if (frontmatter.domain !== undefined) {
    if (typeof frontmatter.domain !== 'string' || frontmatter.domain.trim() === '') {
      errors.push(`Invalid 'domain' value (must be a non-empty string)`);
    }
  }

  const isValidServiceArray = (service: unknown): service is string[] =>
    Array.isArray(service) && service.length > 0 && service.every((entry) => typeof entry === 'string' && entry.trim() !== '');

  if (frontmatter.type === 'intent-resolution-config') {
    if (!frontmatter.service || !Array.isArray(frontmatter.service) || frontmatter.service.length === 0) {
      errors.push(`Missing 'service' field (required for type: intent-resolution-config)`);
    } else if (!isValidServiceArray(frontmatter.service)) {
      errors.push(`Invalid 'service' value (must be a non-empty array of non-empty strings)`);
    }
  } else if (frontmatter.service !== undefined) {
    // Same shape requirement as above, but `service` is optional for every
    // other type -- only validated when supplied (audit finding: a valid
    // non-resolution-config document could otherwise write an arbitrary
    // shape into the now-indexed `service` payload field). `null` is
    // explicitly present, not "not supplied" -- reject it too (CR-NEW-001),
    // same reasoning as `domain` above.
    if (!isValidServiceArray(frontmatter.service)) {
      errors.push(`Invalid 'service' value (must be a non-empty array of non-empty strings)`);
    }
  }

  if (frontmatter['trust-level'] !== undefined && !(VALID_TRUST_LEVELS as readonly string[]).includes(frontmatter['trust-level'])) {
    errors.push(`Invalid 'trust-level' value (must be one of: ${VALID_TRUST_LEVELS.join(', ')})`);
  }

  if (
    frontmatter['lifecycle-state'] !== undefined &&
    !(VALID_LIFECYCLE_STATES as readonly string[]).includes(frontmatter['lifecycle-state'])
  ) {
    errors.push(`Invalid 'lifecycle-state' value (must be one of: ${VALID_LIFECYCLE_STATES.join(', ')})`);
  }

  if (frontmatter.constraints !== undefined) {
    if (typeof frontmatter.constraints !== 'object' || frontmatter.constraints === null || Array.isArray(frontmatter.constraints)) {
      errors.push(`Invalid 'constraints' value (must be an object of non-negative numbers)`);
    } else {
      for (const [, value] of Object.entries(frontmatter.constraints)) {
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
          // Key name deliberately omitted -- constraint keys are themselves
          // user-submitted YAML, not a closed enum, so echoing the key would
          // defeat the same value-redaction reasoning as every other check
          // in this file (CR-004).
          errors.push(`Invalid 'constraints' entry (must be a non-negative number)`);
        }
      }
    }
  }

  if (
    frontmatter['okf-version'] !== undefined &&
    (typeof frontmatter['okf-version'] !== 'string' || !OKF_VERSION_RE.test(frontmatter['okf-version']))
  ) {
    errors.push(`Invalid 'okf-version' value (must match <major>.<minor>, e.g. "1.1")`);
  }

  return errors;
}
