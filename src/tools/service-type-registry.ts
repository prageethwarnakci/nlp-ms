/**
 * Service Type Registry & Spec Resolver
 *
 * Reusable system for managing service type aliases and resolving
 * intentSpecifications across multiple domains.
 *
 * Extensible design: new domains can be added to KB without code changes.
 */

export interface ServiceTypeMapping {
  aliases: Record<string, string>; // alias → canonical type
  canonical: string; // canonical service type
}

export interface Specification {
  specId: string;
  specKey: string;
  iri: string;
  activeVersion?: string;
}

export interface SpecCatalogueEntry {
  queryPatterns: string;
  specification: Specification;
}

/**
 * Per-domain fields needed to AUTHOR a new IntentSpecification
 * (POST /intentSpecification), as opposed to CITING an existing one (the
 * specId/specKey/iri triplet above). Mirrors the ID MS consumer-submitted
 * DRAFT-creation profile — see
 * examples/knowledgebase/im/baseline/intent/id-ms/id_ms_spec_profile_decision.md
 * §5.1/5.2. These fields are structurally domain-specific (a surgical-slice
 * expression schema is nothing like a load-balancer's) so they cannot live
 * in the flat Query-Pattern table; they come from a separate KB block.
 */
export interface SpecAuthoringTemplate {
  expressionSpecification?: Record<string, unknown>;
  targetEntitySchema?: Record<string, unknown>;
  specCharacteristic?: unknown[];
  intentBehaviour?: Record<string, unknown>;
  intentLayer?: string;
  isBundle?: boolean;
}

/** Keys of SpecAuthoringTemplate, used to sanity-check a parsed KB block actually looks like one (see extractAuthoringTemplatesFromKBText). */
const SPEC_AUTHORING_TEMPLATE_FIELDS: (keyof SpecAuthoringTemplate)[] = [
  'expressionSpecification', 'targetEntitySchema', 'specCharacteristic', 'intentBehaviour', 'intentLayer', 'isBundle',
];

/**
 * Manages service type aliases across all domains.
 * Built from KB extraction, cached for performance.
 */
export class ServiceTypeRegistry {
  private registry: Map<string, ServiceTypeMapping> = new Map();
  private aliasToCanonical: Map<string, string> = new Map(); // fast lookup

  constructor() {}

  /**
   * Register a service type with its aliases.
   * Can be called multiple times for different domains.
   */
  registerServiceType(canonical: string, aliases: string[]): void {
    // Merge into existing mapping so multiple registerServiceType calls for the
    // same canonical accumulate aliases instead of replacing them.
    const mapping: ServiceTypeMapping = this.registry.get(canonical) || {
      aliases: {},
      canonical,
    };

    for (const alias of aliases) {
      const lowerAlias = alias.toLowerCase();
      mapping.aliases[lowerAlias] = canonical;
      this.aliasToCanonical.set(lowerAlias, canonical);
    }

    this.registry.set(canonical, mapping);
  }

  /**
   * Extract service types from JSON configuration.
   * Handles multiple domain configs in concatenated KB text.
   */
  extractFromKBText(allText: string): void {
    for (const match of allText.matchAll(/"serviceTypes"\s*:\s*\{([^}]+)\}/g)) {
      for (const [, alias, canonical] of match[1].matchAll(/"([^"]+)"\s*:\s*"([^"]+)"/g)) {
        const aliases = alias.split(',').map(a => a.trim());
        this.registerServiceType(canonical, aliases);
      }
    }
  }

  /**
   * Find canonical service type by any alias.
   * Returns null if not found.
   */
  findCanonicalType(alias: string): string | null {
    return this.aliasToCanonical.get(alias.toLowerCase()) || null;
  }

  /**
   * Check if a canonical type is registered.
   */
  isRegistered(canonical: string): boolean {
    return this.registry.has(canonical);
  }

  /**
   * Get all registered canonical types.
   */
  getCanonicalTypes(): string[] {
    return Array.from(this.registry.keys());
  }

  /**
   * Get all aliases for a canonical type.
   */
  getAliases(canonical: string): string[] {
    const mapping = this.registry.get(canonical);
    if (!mapping) return [];
    return Object.keys(mapping.aliases);
  }

  /**
   * Get all alias-to-canonical mappings (flat).
   * Returns Record<lowercase-alias, canonical-type>
   */
  getAllAliases(): Record<string, string> {
    const result: Record<string, string> = {};
    for (const [, mapping] of this.registry) {
      for (const [alias, canonical] of Object.entries(mapping.aliases)) {
        result[alias] = canonical;
      }
    }
    return result;
  }
}

/**
 * Resolves IntentSpecifications from spec catalogue.
 * Supports multi-domain with service-type-aware matching.
 */
export class SpecCatalogueResolver {
  private entries: SpecCatalogueEntry[] = [];
  private authoringTemplates: Map<string, SpecAuthoringTemplate> = new Map(); // specKey -> template

  constructor() {}

  /**
   * Extract specifications from KB spec catalogue.
   * Parses markdown table format with optional backticks:
   * | Query Pattern | `intentSpecification.id` | `specKey` | `expression.iri` | `activeVersion` |
   * or without backticks
   *
   * Also parses the separate "Spec Authoring Template: <specKey>" fenced-JSON
   * blocks (see SpecAuthoringTemplate) — additive, so KB text with only the
   * identity table (no authoring blocks) continues to work unchanged.
   *
   * Table rows are read from `rowText` only (issue #431: the caller passes the
   * catalogue documents' text); authoring blocks are read from `allText`.
   */
  extractFromKBText(allText: string, rowText: string = allText): void {
    // Handle both with and without backticks: `ispec-...` or ispec-...
    const regex = /\|([^|]+?)\|[\s\n]*`?(ispec-[a-zA-Z0-9-]+)`?\s*\|[\s\n]*`?([a-zA-Z0-9-]+)`?\s*\|[\s\n]*`?(https?:\/\/[^\s|`"]+)`?[\s\n]*(?:\|[\s\n]*`?([0-9.]+)?`?)?/g;

    for (const match of rowText.matchAll(regex)) {
      this.entries.push({
        queryPatterns: match[1].trim(),
        specification: {
          specId: match[2],
          specKey: match[3],
          iri: match[4],
          activeVersion: match[5],
        },
      });
    }

    this.extractAuthoringTemplatesFromKBText(allText);
  }

  /**
   * Parse "### Spec Authoring Template: <specKey>" headings followed by a
   * fenced ```json block. A malformed block is skipped (logged nowhere —
   * this is a pure parser; callers own logging) rather than thrown, so one
   * bad KB entry doesn't take down parsing for every other domain.
   *
   * `allText` here is a concatenation of SEVERAL independently-scored KB
   * search results (config/spec/serviceTypes/location queries), not one
   * contiguous document. That means a different chunk's own ```json fence
   * (e.g. resolution-config.md's "serviceTypes"/"defaults" block) can land
   * between our heading and our real fence, and the same heading can appear
   * more than once (pulled in by more than one query). Two guards handle
   * this (see the regression tests this fixes, 2026-07-10):
   *   1. A parsed candidate must actually look like a SpecAuthoringTemplate
   *      (have at least one recognized field) — rejects an unrelated block
   *      that happened to parse as valid JSON but isn't ours.
   *   2. First valid match for a given specKey wins — a later, wrongly
   *      paired occurrence of the same heading never overwrites it.
   */
  private extractAuthoringTemplatesFromKBText(allText: string): void {
    // Non-greedy [\s\S]*? between the specKey and the fence tolerates
    // explanatory prose a KB author writes between the heading and the JSON
    // block (real-world KB authoring style), not just immediate adjacency.
    const regex = /###\s*Spec Authoring Template:\s*([a-zA-Z0-9-]+)[\s\S]*?```json\s*\n([\s\S]*?)\n```/g;

    for (const match of allText.matchAll(regex)) {
      const specKey = match[1].trim();
      if (this.authoringTemplates.has(specKey)) continue; // first valid match wins

      let template: SpecAuthoringTemplate;
      try {
        template = JSON.parse(match[2]) as SpecAuthoringTemplate;
      } catch {
        // Malformed JSON in a KB-authored block — skip this entry only.
        continue;
      }

      if (!SPEC_AUTHORING_TEMPLATE_FIELDS.some((field) => field in template)) {
        continue; // parsed OK but isn't shaped like a template — not ours
      }
      this.authoringTemplates.set(specKey, template);
    }
  }

  /** Direct lookup by specKey (the stable join key with the identity table). */
  findAuthoringTemplateBySpecKey(specKey: string): SpecAuthoringTemplate | null {
    return this.authoringTemplates.get(specKey) || null;
  }

  /**
   * Resolve an authoring template by the same NLP alias used for spec
   * identity resolution. Returns null (never a cross-domain guess) when the
   * alias is absent, unmatched, or matched but has no authoring template —
   * a domain can have identity (for citation) without yet having an
   * authoring template (for creation).
   */
  resolveAuthoringTemplate(nlAlias: string | null): SpecAuthoringTemplate | null {
    if (!nlAlias) return null;
    const spec = this.findByAlias(nlAlias);
    if (!spec) return null;
    return this.findAuthoringTemplateBySpecKey(spec.specKey);
  }

  /**
   * Find spec by NLP alias (e.g., "load balancer", "LB").
   * Searches spec table for matching query pattern.
   */
  findByAlias(nlAlias: string): Specification | null {
    const lowerAlias = nlAlias.toLowerCase();

    for (const entry of this.entries) {
      const patterns = entry.queryPatterns.split(',').map(p => p.trim().toLowerCase());

      // Exact match, or the (usually short, canonical) registered pattern
      // appears inside the (usually longer, natural-language) alias — e.g.
      // pattern "load balancer" inside alias "application load balancer".
      // Previously this checked the reverse (`p.includes(lowerAlias)`),
      // which asks whether the short pattern contains the long alias — a
      // condition that's nearly always false and made findByAlias fail for
      // any multi-word alias not registered verbatim, even though the
      // sibling ServiceTypeRegistry.findCanonicalType matched the identical
      // alias via its own exact-alias map. Confirmed live 2026-07-18: alias
      // "application load balancer" resolved a serviceType via
      // findCanonicalType but returned spec:null/confidence:0 here despite
      // "load balancer" being a registered pattern.
      if (patterns.includes(lowerAlias) || patterns.some(p => lowerAlias.includes(p))) {
        return entry.specification;
      }
    }

    return null;
  }

  /**
   * Get all specifications (fallback to first if no match found).
   */
  getAllSpecs(): Specification[] {
    return this.entries.map(e => e.specification);
  }

  /**
   * Get all Query-Pattern-to-specId mappings (flat), for cross-domain
   * collision detection (see detectSpecPatternCollisions). Mirrors
   * ServiceTypeRegistry.getAllAliases() but for the spec catalogue's Query
   * Patterns column rather than the serviceTypes JSON block — a separate
   * data source that a bare/overly-generic pattern (e.g. "5G" instead of "5G
   * data") can slip into without being caught by detectAliasCollisions.
   */
  getAllPatterns(): Record<string, string> {
    const result: Record<string, string> = {};
    for (const entry of this.entries) {
      const patterns = entry.queryPatterns.split(',').map(p => p.trim().toLowerCase()).filter(Boolean);
      for (const pattern of patterns) {
        result[pattern] = entry.specification.specId;
      }
    }
    return result;
  }

  /**
   * Resolve spec by NLP alias with confidence score.
   *
   * When nlAlias is null (no service type detected) or provided but unmatched,
   * return null rather than the first spec. Returning an arbitrary spec from
   * a different domain (cross-domain contamination) produces a wrong request
   * body that silently passes through to II MS with a mismatched
   * intentSpecification.
   */
  resolve(nlAlias: string | null): { spec: Specification | null; confidence: number } {
    if (!nlAlias) {
      // No domain alias was selected — don't guess a spec from an unrelated domain.
      // In single-domain deployments the caller provides the spec context; in
      // multi-domain deployments this would produce cross-domain contamination.
      return { spec: null, confidence: 0.0 };
    }

    const spec = this.findByAlias(nlAlias);
    if (spec) {
      return { spec, confidence: 1.0 };
    }

    // Alias was detected but no spec matched it — do not fall back to a
    // potentially unrelated domain's spec.
    return { spec: null, confidence: 0.0 };
  }
}

/**
 * Multi-Domain Resolver - coordinates service type and spec resolution.
 */
export class MultiDomainResolver {
  serviceTypeRegistry: ServiceTypeRegistry;
  private specResolver: SpecCatalogueResolver;

  constructor() {
    this.serviceTypeRegistry = new ServiceTypeRegistry();
    this.specResolver = new SpecCatalogueResolver();
  }

  /**
   * Initialize from KB chunks.
   * Call once after KB ingestion.
   *
   * `catalogueText` is the text of the specification catalogue documents
   * alone, the only text a catalogue row is read from (issue #431). It has no
   * default, so a caller cannot pass every document's rows by leaving it out.
   */
  initializeFromKB(allText: string, catalogueText: string): void {
    this.serviceTypeRegistry.extractFromKBText(allText);
    this.specResolver.extractFromKBText(allText, catalogueText);
  }

  /**
   * Resolve service type from NLP alias.
   */
  resolveServiceType(nlAlias: string): string | null {
    return this.serviceTypeRegistry.findCanonicalType(nlAlias);
  }

  /**
   * Resolve spec from NLP alias (preserves alias for spec matching).
   */
  resolveSpec(nlAlias: string | null): { spec: Specification | null; confidence: number } {
    return this.specResolver.resolve(nlAlias);
  }

  /**
   * The rows this resolver's spec catalogue parsed (specId, specKey, IRI, activeVersion), in catalogue order, for the
   * dispatch hold on a specification identity that is no single catalogue row (OpenSpec change
   * hold-spec-identity-outside-catalogue, issue #407). Delegates to SpecCatalogueResolver.getAllSpecs: it adds no parse and
   * reads nothing the resolver does not already hold.
   */
  getSpecifications(): Specification[] {
    return this.specResolver.getAllSpecs();
  }

  /**
   * Get all spec Query-Pattern-to-specId mappings (flat), for cross-domain
   * collision detection (see detectSpecPatternCollisions).
   */
  getAllSpecPatterns(): Record<string, string> {
    return this.specResolver.getAllPatterns();
  }

  /**
   * Resolve the per-domain spec AUTHORING template (for building a
   * POST /intentSpecification body), as opposed to resolveSpec's identity
   * triplet (for citing an existing spec from an Intent).
   */
  resolveSpecAuthoringTemplate(nlAlias: string | null): SpecAuthoringTemplate | null {
    return this.specResolver.resolveAuthoringTemplate(nlAlias);
  }

  /**
   * Full resolution: alias → canonical type + spec.
   */
  resolve(nlAlias: string | null): {
    serviceType: string | null;
    spec: Specification | null;
    confidence: number;
  } {
    const serviceType = nlAlias ? this.resolveServiceType(nlAlias) : null;
    const { spec, confidence } = this.resolveSpec(nlAlias);

    return { serviceType, spec, confidence };
  }

  /**
   * Get diagnostics for debugging.
   */
  getDiagnostics() {
    return {
      canonicalTypes: this.serviceTypeRegistry.getCanonicalTypes(),
      specCount: this.specResolver.getAllSpecs().length,
    };
  }
}

/** One service-type alias claimed by more than one KB domain. */
export interface AliasCollision {
  alias: string;            // the colliding alias text (lowercased)
  domains: string[];        // domainKeys that registered this alias
  canonicalTypes: string[]; // distinct canonical types it maps to across domains
}

/**
 * Shared core for both collision detectors below: given each domain's
 * alias→target map, find aliases/patterns claimed by more than one domain.
 */
function detectCollisions(
  domains: { domainKey: string; aliases: Record<string, string> }[]
): AliasCollision[] {
  // alias → (domainKey → target)
  const byAlias = new Map<string, Map<string, string>>();

  for (const { domainKey, aliases } of domains) {
    for (const [aliasRaw, target] of Object.entries(aliases)) {
      const alias = aliasRaw.toLowerCase();
      const perDomain = byAlias.get(alias) ?? new Map<string, string>();
      perDomain.set(domainKey, target);
      byAlias.set(alias, perDomain);
    }
  }

  const collisions: AliasCollision[] = [];
  for (const [alias, perDomain] of byAlias) {
    if (perDomain.size > 1) {
      collisions.push({
        alias,
        domains: Array.from(perDomain.keys()),
        canonicalTypes: Array.from(new Set(perDomain.values())),
      });
    }
  }
  return collisions;
}

/**
 * Detect service-type aliases that are claimed by more than one domain.
 *
 * Cross-domain alias overlap is a KB-hygiene problem: any intent using such an
 * alias is forced into the ambiguous path (and rejected) because it matches
 * multiple domains at once. Catching it lets a KB author fix the catalogue
 * rather than discover it as runtime refinement.
 *
 * Pure and reusable: callable at resolution time (to warn) or at ingest time
 * (to validate). `serviceAliases` is the flat alias→canonical map per domain,
 * e.g. the output of `MultiDomainResolver.serviceTypeRegistry.getAllAliases()`.
 */
export function detectAliasCollisions(
  domains: { domainKey: string; serviceAliases: Record<string, string> }[]
): AliasCollision[] {
  return detectCollisions(domains.map(({ domainKey, serviceAliases }) => ({ domainKey, aliases: serviceAliases })));
}

/**
 * Detect spec-catalogue Query Patterns claimed by more than one domain.
 *
 * A second, independent collision surface from `detectAliasCollisions`: the
 * spec-identity-catalogue's Query Patterns column is parsed separately by
 * `SpecCatalogueResolver` and is NOT covered by `detectAliasCollisions`, which
 * only audits `ServiceTypeRegistry`'s `serviceTypes`-block aliases. A pattern
 * literally duplicated across two domains' Query Patterns tables would cause
 * the same "forced into ambiguous" KB-hygiene problem, invisibly to the
 * original detector. (This does not catch every source of false-positive
 * ambiguity — e.g. a single overly-generic pattern registered in only one
 * domain, which is instead addressed by only counting direct serviceTypes
 * hits toward ambiguity in `selectDomainContext` — but it closes the gap for
 * genuine cross-domain duplicates.)
 */
export function detectSpecPatternCollisions(
  domains: { domainKey: string; specPatterns: Record<string, string> }[]
): AliasCollision[] {
  return detectCollisions(domains.map(({ domainKey, specPatterns }) => ({ domainKey, aliases: specPatterns })));
}
