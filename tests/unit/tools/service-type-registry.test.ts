import { describe, test, expect } from 'vitest';
import {
  ServiceTypeRegistry,
  SpecCatalogueResolver,
  MultiDomainResolver,
  detectAliasCollisions,
  detectSpecPatternCollisions,
} from '../../../src/tools/service-type-registry';

describe('ServiceTypeRegistry', () => {
  describe('Single domain registration', () => {
    test('should register service type with aliases', () => {
      const registry = new ServiceTypeRegistry();

      registry.registerServiceType('surgical-connectivity', [
        'surgical slice',
        'surgical connectivity',
        'hospital surgical',
      ]);

      expect(registry.isRegistered('surgical-connectivity')).toBe(true);
      expect(registry.getAliases('surgical-connectivity')).toContain('surgical slice');
    });

    test('should find canonical type by alias', () => {
      const registry = new ServiceTypeRegistry();

      registry.registerServiceType('surgical-connectivity', [
        'surgical slice',
        'hospital connectivity',
      ]);

      expect(registry.findCanonicalType('surgical slice')).toBe('surgical-connectivity');
      expect(registry.findCanonicalType('SURGICAL SLICE')).toBe('surgical-connectivity');
      expect(registry.findCanonicalType('unknown')).toBeNull();
    });
  });

  describe('Multi-domain registration', () => {
    test('should handle multiple domains', () => {
      const registry = new ServiceTypeRegistry();

      registry.registerServiceType('surgical-connectivity', ['surgical slice']);
      registry.registerServiceType('load-balancing', ['load balancer', 'LB', 'ALB']);
      registry.registerServiceType('ran-energy-optimisation', ['RAN energy', 'ran slice']);

      expect(registry.getCanonicalTypes()).toHaveLength(3);
      expect(registry.findCanonicalType('lb')).toBe('load-balancing');
      expect(registry.findCanonicalType('ran energy')).toBe('ran-energy-optimisation');
    });

    test('should extract from KB JSON', () => {
      const kbText = `
{
  "serviceTypes": {
    "surgical slice": "surgical-connectivity",
    "hospital connectivity": "surgical-connectivity"
  }
}

{
  "serviceTypes": {
    "load balancer": "load-balancing",
    "LB": "load-balancing",
    "ALB": "load-balancing"
  }
}

{
  "serviceTypes": {
    "RAN energy": "ran-energy-optimisation"
  }
}
`;

      const registry = new ServiceTypeRegistry();
      registry.extractFromKBText(kbText);

      expect(registry.getCanonicalTypes()).toHaveLength(3);
      expect(registry.findCanonicalType('surgical slice')).toBe('surgical-connectivity');
      expect(registry.findCanonicalType('lb')).toBe('load-balancing');
      expect(registry.findCanonicalType('ran energy')).toBe('ran-energy-optimisation');
    });
  });

  describe('Alias matching', () => {
    test('should handle case-insensitive matching', () => {
      const registry = new ServiceTypeRegistry();
      registry.registerServiceType('load-balancing', ['Load Balancer', 'LB', 'ALB']);

      expect(registry.findCanonicalType('load balancer')).toBe('load-balancing');
      expect(registry.findCanonicalType('LOAD BALANCER')).toBe('load-balancing');
      expect(registry.findCanonicalType('lb')).toBe('load-balancing');
      expect(registry.findCanonicalType('alb')).toBe('load-balancing');
    });

    test('should return null for unregistered aliases', () => {
      const registry = new ServiceTypeRegistry();
      registry.registerServiceType('surgical-connectivity', ['surgical slice']);

      expect(registry.findCanonicalType('load balancer')).toBeNull();
      expect(registry.findCanonicalType('unknown type')).toBeNull();
    });
  });
});

describe('SpecCatalogueResolver', () => {
  describe('Single domain spec resolution', () => {
    test('should find spec by NLP alias', () => {
      const resolver = new SpecCatalogueResolver();

      const kbText = `
| surgical slice, hospital connectivity | ispec-hss-001 | hospital-surgical-slice-spec | https://example.com/surgical |
`;

      resolver.extractFromKBText(kbText);
      const result = resolver.findByAlias('surgical slice');

      expect(result?.specId).toBe('ispec-hss-001');
      expect(result?.specKey).toBe('hospital-surgical-slice-spec');
    });
  });

  describe('Multi-domain spec resolution', () => {
    test('should extract all specs from KB', () => {
      const resolver = new SpecCatalogueResolver();

      const kbText = `
| surgical slice, hospital connectivity | ispec-hss-001 | hospital-surgical-slice-spec | https://example.com/surgical |
| load balancer, LB, ALB | ispec-lb-001 | application-load-balancer-spec | https://example.com/lb |
| RAN energy, radio energy optimisation | ispec-ran-eo-001 | ran-energy-optimisation-spec | https://example.com/ran |
`;

      resolver.extractFromKBText(kbText);
      expect(resolver.getAllSpecs()).toHaveLength(3);
    });

    test('should match NLP alias to correct spec row', () => {
      const resolver = new SpecCatalogueResolver();

      const kbText = `
| surgical slice, hospital connectivity | ispec-hss-001 | hospital-surgical-slice-spec | https://example.com/surgical |
| load balancer, LB, ALB | ispec-lb-001 | application-load-balancer-spec | https://example.com/lb |
| RAN energy, radio energy optimisation | ispec-ran-eo-001 | ran-energy-optimisation-spec | https://example.com/ran |
`;

      resolver.extractFromKBText(kbText);

      expect(resolver.findByAlias('surgical slice')?.specId).toBe('ispec-hss-001');
      expect(resolver.findByAlias('load balancer')?.specId).toBe('ispec-lb-001');
      expect(resolver.findByAlias('LB')?.specId).toBe('ispec-lb-001');
      expect(resolver.findByAlias('RAN energy')?.specId).toBe('ispec-ran-eo-001');
    });

    test('should return null for unmatched NLP alias', () => {
      const resolver = new SpecCatalogueResolver();

      const kbText = `
| surgical slice | ispec-hss-001 | hospital-surgical-slice-spec | https://example.com/surgical |
`;

      resolver.extractFromKBText(kbText);
      expect(resolver.findByAlias('load balancer')).toBeNull();
    });

    test('should match a longer natural-language alias containing a registered (shorter) pattern', () => {
      // Regression test: findByAlias previously checked `pattern.includes(alias)`
      // (does the short registered pattern contain the long alias — nearly
      // always false) instead of `alias.includes(pattern)` (does the alias
      // contain the pattern). Confirmed live 2026-07-18: "application load
      // balancer" resolved a serviceType via ServiceTypeRegistry's exact-alias
      // map but returned spec:null here despite "load balancer" being registered.
      const resolver = new SpecCatalogueResolver();

      const kbText = `
| load balancer, LB, ALB, load balancing, traffic distribution | ispec-lb-001 | application-load-balancer-spec | https://example.com/lb |
`;

      resolver.extractFromKBText(kbText);
      expect(resolver.findByAlias('application load balancer')?.specId).toBe('ispec-lb-001');
    });
  });

  describe('Spec resolution with confidence', () => {
    test('should return high confidence for exact alias match', () => {
      const resolver = new SpecCatalogueResolver();

      const kbText = `
| load balancer, LB | ispec-lb-001 | application-load-balancer-spec | https://example.com/lb |
`;

      resolver.extractFromKBText(kbText);
      const { spec, confidence } = resolver.resolve('load balancer');

      expect(spec?.specId).toBe('ispec-lb-001');
      expect(confidence).toBe(1.0);
    });

    test('should return null when alias provided but not matched — prevents cross-domain contamination', () => {
      const resolver = new SpecCatalogueResolver();

      const kbText = `
| surgical slice | ispec-hss-001 | hospital-surgical-slice-spec | https://example.com/surgical |
| load balancer | ispec-lb-001 | application-load-balancer-spec | https://example.com/lb |
`;

      resolver.extractFromKBText(kbText);
      const { spec, confidence } = resolver.resolve('unknown-alias');

      // Must NOT fall back to the first spec — that could be from a different domain.
      expect(spec).toBeNull();
      expect(confidence).toBe(0.0);
    });

    test('should return null spec when alias is null (no domain matched)', () => {
      const resolver = new SpecCatalogueResolver();

      const kbText = `
| surgical slice | ispec-hss-001 | hospital-surgical-slice-spec | https://example.com/surgical |
`;

      resolver.extractFromKBText(kbText);
      const { spec, confidence } = resolver.resolve(null);

      expect(spec).toBeNull();
      expect(confidence).toBe(0.0);
    });
  });

  describe('getAllPatterns (flattened Query Patterns for collision detection)', () => {
    test('should flatten comma-separated Query Patterns to pattern -> specId', () => {
      const resolver = new SpecCatalogueResolver();

      const kbText = `
| mobile connectivity, mobile broadband, 5G, 4G | ispec-mc-001 | mobile-connectivity-spec | https://example.com/mc |
`;

      resolver.extractFromKBText(kbText);
      const patterns = resolver.getAllPatterns();

      expect(patterns['5g']).toBe('ispec-mc-001');
      expect(patterns['mobile broadband']).toBe('ispec-mc-001');
      expect(patterns['4g']).toBe('ispec-mc-001');
    });

    test('should keep patterns from different specs distinct', () => {
      const resolver = new SpecCatalogueResolver();

      const kbText = `
| surgical slice | ispec-hss-001 | hospital-surgical-slice-spec | https://example.com/surgical |
| load balancer, LB | ispec-lb-001 | application-load-balancer-spec | https://example.com/lb |
`;

      resolver.extractFromKBText(kbText);
      const patterns = resolver.getAllPatterns();

      expect(patterns['surgical slice']).toBe('ispec-hss-001');
      expect(patterns['lb']).toBe('ispec-lb-001');
    });
  });
});

describe('MultiDomainResolver', () => {
  test('should coordinate service type and spec resolution', () => {
    const resolver = new MultiDomainResolver();

    const kbText = `
{
  "serviceTypes": {
    "load balancer": "load-balancing",
    "LB": "load-balancing"
  }
}

| load balancer, LB, ALB | ispec-lb-001 | application-load-balancer-spec | https://example.com/lb |
`;

    resolver.initializeFromKB(kbText, kbText);

    const result = resolver.resolve('LB');

    expect(result.serviceType).toBe('load-balancing');
    expect(result.spec?.specId).toBe('ispec-lb-001');
    expect(result.confidence).toBe(1.0);
  });

  test('should handle all three domains', () => {
    const resolver = new MultiDomainResolver();

    const kbText = `
{
  "serviceTypes": {
    "surgical slice": "surgical-connectivity",
    "load balancer": "load-balancing",
    "RAN energy": "ran-energy-optimisation"
  }
}

| surgical slice, hospital connectivity | ispec-hss-001 | hospital-surgical-slice-spec | https://example.com/surgical |
| load balancer, LB, ALB | ispec-lb-001 | application-load-balancer-spec | https://example.com/lb |
| RAN energy, radio energy optimisation | ispec-ran-eo-001 | ran-energy-optimisation-spec | https://example.com/ran |
`;

    resolver.initializeFromKB(kbText, kbText);
    const diag = resolver.getDiagnostics();

    expect(diag.canonicalTypes).toContain('surgical-connectivity');
    expect(diag.canonicalTypes).toContain('load-balancing');
    expect(diag.canonicalTypes).toContain('ran-energy-optimisation');
    expect(diag.specCount).toBe(3);
  });

  test('should resolve all service types correctly', () => {
    const resolver = new MultiDomainResolver();

    const kbText = `
{
  "serviceTypes": {
    "surgical slice": "surgical-connectivity",
    "load balancer": "load-balancing",
    "LB": "load-balancing",
    "ALB": "load-balancing",
    "RAN energy": "ran-energy-optimisation"
  }
}

| surgical slice | ispec-hss-001 | hospital-surgical-slice-spec | https://example.com/surgical |
| load balancer, LB, ALB | ispec-lb-001 | application-load-balancer-spec | https://example.com/lb |
| RAN energy | ispec-ran-eo-001 | ran-energy-optimisation-spec | https://example.com/ran |
`;

    resolver.initializeFromKB(kbText, kbText);

    const surgical = resolver.resolve('surgical slice');
    const lb = resolver.resolve('LB');
    const ran = resolver.resolve('RAN energy');

    expect(surgical.serviceType).toBe('surgical-connectivity');
    expect(surgical.spec?.specId).toBe('ispec-hss-001');

    expect(lb.serviceType).toBe('load-balancing');
    expect(lb.spec?.specId).toBe('ispec-lb-001');

    expect(ran.serviceType).toBe('ran-energy-optimisation');
    expect(ran.spec?.specId).toBe('ispec-ran-eo-001');
  });

  test('should return null spec for unknown alias — no cross-domain fallback', () => {
    const resolver = new MultiDomainResolver();

    const kbText = `
{
  "serviceTypes": {
    "surgical slice": "surgical-connectivity"
  }
}

| surgical slice | ispec-hss-001 | hospital-surgical-slice-spec | https://example.com/surgical |
`;

    resolver.initializeFromKB(kbText, kbText);

    const result = resolver.resolve('unknown-type');

    // Service type and spec are both unknown — returning ispec-hss-001 for a
    // non-surgical intent would produce a wrong request body.
    expect(result.serviceType).toBeNull();
    expect(result.spec).toBeNull();
    expect(result.confidence).toBe(0.0);
  });
});

describe('detectAliasCollisions', () => {
  test('returns no collisions when alias sets are disjoint', () => {
    const collisions = detectAliasCollisions([
      { domainKey: 'surgical-slice', serviceAliases: { 'surgical slice': 'surgical-connectivity' } },
      { domainKey: 'load-balancer', serviceAliases: { 'load balancer': 'load-balancing', lb: 'load-balancing' } },
    ]);
    expect(collisions).toEqual([]);
  });

  test('flags an alias claimed by more than one domain', () => {
    const collisions = detectAliasCollisions([
      { domainKey: 'surgical-slice', serviceAliases: { slice: 'surgical-connectivity' } },
      { domainKey: 'network-slice', serviceAliases: { slice: 'network-slicing' } },
    ]);

    expect(collisions).toHaveLength(1);
    expect(collisions[0]).toMatchObject({
      alias: 'slice',
      domains: expect.arrayContaining(['surgical-slice', 'network-slice']),
      canonicalTypes: expect.arrayContaining(['surgical-connectivity', 'network-slicing']),
    });
  });

  test('is case-insensitive when comparing aliases', () => {
    const collisions = detectAliasCollisions([
      { domainKey: 'a', serviceAliases: { LB: 'load-balancing' } },
      { domainKey: 'b', serviceAliases: { lb: 'something-else' } },
    ]);
    expect(collisions).toHaveLength(1);
    expect(collisions[0].alias).toBe('lb');
  });
});

describe('detectSpecPatternCollisions', () => {
  test('returns no collisions when Query Patterns are disjoint', () => {
    const collisions = detectSpecPatternCollisions([
      { domainKey: 'surgical-slice', specPatterns: { 'surgical slice': 'ispec-hss-001' } },
      { domainKey: 'load-balancer', specPatterns: { 'load balancer': 'ispec-lb-001', lb: 'ispec-lb-001' } },
    ]);
    expect(collisions).toEqual([]);
  });

  test('flags a Query Pattern claimed by more than one domain', () => {
    const collisions = detectSpecPatternCollisions([
      { domainKey: 'mobile-connectivity', specPatterns: { '5g': 'ispec-mc-001' } },
      { domainKey: 'ran-energy', specPatterns: { '5g': 'ispec-ran-eo-001' } },
    ]);

    expect(collisions).toHaveLength(1);
    expect(collisions[0]).toMatchObject({
      alias: '5g',
      domains: expect.arrayContaining(['mobile-connectivity', 'ran-energy']),
      canonicalTypes: expect.arrayContaining(['ispec-mc-001', 'ispec-ran-eo-001']),
    });
  });

  test('is independent from detectAliasCollisions — a serviceTypes collision does not appear here', () => {
    // "slice" collides in serviceAliases but each domain's spec patterns are disjoint.
    const collisions = detectSpecPatternCollisions([
      { domainKey: 'surgical-slice', specPatterns: { 'surgical slice': 'ispec-hss-001' } },
      { domainKey: 'network-slice', specPatterns: { 'network slice': 'ispec-ns-001' } },
    ]);
    expect(collisions).toEqual([]);
  });
});

// ── Spec Authoring Templates (spec-creation-nlp PRD, task 2/3) ──────────────
//
// The Query-Pattern table (tested above) only carries the reference triplet
// (specId, specKey, iri) — enough to CITE an existing spec from an Intent.
// Authoring a NEW spec (POST /intentSpecification) additionally needs
// nested, per-domain fields (expressionSpecification, targetEntitySchema,
// specCharacteristic) that don't fit a flat table cell. These are carried in
// a separate "Spec Authoring Template: <specKey>" fenced-JSON KB block,
// joined to the existing table by specKey — additive and backward
// compatible: KB text with only the table (no authoring block) still works.
describe('SpecCatalogueResolver — authoring templates', () => {
  const kbText = `
| Query Pattern | \`intentSpecification.id\` | \`specKey\` | \`expression.iri\` |
|---|---|---|---|
| surgical slice, hospital connectivity | ispec-hss-001 | hospital-surgical-slice-spec | https://example.com/surgical |
| load balancer, LB | ispec-lb-001 | application-load-balancer-spec | https://example.com/lb |

### Spec Authoring Template: hospital-surgical-slice-spec

\`\`\`json
{
  "expressionSpecification": {
    "expressionLanguage": "JSON-LD",
    "iri": "https://example.com/tio/hospital-surgical-slice/v1.0"
  },
  "targetEntitySchema": {
    "@schemaLocation": "https://example.com/schemas/hospital-surgical-slice.expression.schema.json"
  },
  "specCharacteristic": [
    {
      "id": "context",
      "name": "context",
      "valueType": "object",
      "configurable": true,
      "minCardinality": 1,
      "maxCardinality": 1
    }
  ]
}
\`\`\`
`;

  describe('Positive cases', () => {
    test('extractFromKBText parses both the identity table and the authoring template block', () => {
      const resolver = new SpecCatalogueResolver();
      resolver.extractFromKBText(kbText);

      const template = resolver.findAuthoringTemplateBySpecKey('hospital-surgical-slice-spec');
      expect(template).toMatchObject({
        expressionSpecification: {
          expressionLanguage: 'JSON-LD',
          iri: 'https://example.com/tio/hospital-surgical-slice/v1.0',
        },
        targetEntitySchema: {
          '@schemaLocation': 'https://example.com/schemas/hospital-surgical-slice.expression.schema.json',
        },
        specCharacteristic: [expect.objectContaining({ id: 'context' })],
      });

      // Identity table parsing is untouched by the new block.
      expect(resolver.findByAlias('surgical slice')).toMatchObject({ specId: 'ispec-hss-001' });
    });

    test('resolveAuthoringTemplate looks up the template via the same NLP alias used for spec identity', () => {
      const resolver = new SpecCatalogueResolver();
      resolver.extractFromKBText(kbText);

      const template = resolver.resolveAuthoringTemplate('surgical slice');
      expect(template?.expressionSpecification).toMatchObject({ expressionLanguage: 'JSON-LD' });
    });

    test('MultiDomainResolver exposes the authoring template alongside identity resolution', () => {
      const multi = new MultiDomainResolver();
      multi.initializeFromKB(kbText, kbText);

      const template = multi.resolveSpecAuthoringTemplate('surgical slice');
      expect(template?.targetEntitySchema).toMatchObject({
        '@schemaLocation': expect.stringContaining('hospital-surgical-slice'),
      });
    });
  });

  describe('Negative cases', () => {
    test('a domain with identity but no authoring template returns null, not a crash', () => {
      const resolver = new SpecCatalogueResolver();
      resolver.extractFromKBText(kbText);

      // "load balancer" has an identity row but no "Spec Authoring Template:" block.
      expect(resolver.resolveAuthoringTemplate('load balancer')).toBeNull();
    });

    test('unknown alias returns null rather than an arbitrary template (no cross-domain contamination)', () => {
      const resolver = new SpecCatalogueResolver();
      resolver.extractFromKBText(kbText);

      expect(resolver.resolveAuthoringTemplate('totally unknown domain')).toBeNull();
    });

    test('null alias returns null', () => {
      const resolver = new SpecCatalogueResolver();
      resolver.extractFromKBText(kbText);

      expect(resolver.resolveAuthoringTemplate(null)).toBeNull();
    });

    test('parses an authoring template with explanatory prose between the heading and the ```json fence (real KB-authoring style, not just adjacent)', () => {
      const proseKbText = `
| Query Pattern | \`intentSpecification.id\` | \`specKey\` | \`expression.iri\` |
|---|---|---|---|
| surgical slice | ispec-hss-001 | hospital-surgical-slice-spec | https://example.com/surgical |

### Spec Authoring Template: hospital-surgical-slice-spec

Fields consumed by resolveIntent when authoring a NEW IntentSpecification,
as opposed to the identity row above which is used when an Intent cites an
EXISTING spec. See the ID MS spec profile decision paper for the field
contract this template follows.

\`\`\`json
{ "expressionSpecification": { "expressionLanguage": "JSON-LD", "iri": "https://example.com/tio/hospital-surgical-slice/v1.0" } }
\`\`\`
`;
      const resolver = new SpecCatalogueResolver();
      resolver.extractFromKBText(proseKbText);

      expect(resolver.findAuthoringTemplateBySpecKey('hospital-surgical-slice-spec')).toMatchObject({
        expressionSpecification: { expressionLanguage: 'JSON-LD' },
      });
    });

    // Regression test for a real cluster bug found 2026-07-10: KB search
    // returns chunks from several independent, differently-scored queries
    // (config/spec/serviceTypes/location), then intentRegexResolution
    // concatenates them ALL into one allText blob. This can interleave a
    // DIFFERENT document's ```json fence (e.g. resolution-config.md's own
    // "serviceTypes"/"defaults" block) between our heading and our real
    // fence, so the old "heading + skip prose + find the next ```json"
    // regex silently paired the heading with the WRONG json — parsing
    // succeeded, so no error surfaced, but the resulting "template" had none
    // of the authoring fields, producing a near-empty requestBody in
    // production (specKey/name/@type/@baseType only, no
    // expressionSpecification/targetEntitySchema/specCharacteristic).
    test('a foreign ```json block from a different KB chunk lands between the heading and our real fence -> rejected as not template-shaped, not silently accepted', () => {
      const corruptedKbText = `
| Query Pattern | \`intentSpecification.id\` | \`specKey\` | \`expression.iri\` |
|---|---|---|---|
| surgical slice | ispec-hss-001 | hospital-surgical-slice-spec | https://example.com/surgical |

### Spec Authoring Template: hospital-surgical-slice-spec

Fields consumed by resolveIntent when authoring a NEW IntentSpecification.

\`\`\`json
{ "serviceTypes": { "surgical slice": "surgical-connectivity" } }
\`\`\`
`;
      const resolver = new SpecCatalogueResolver();
      resolver.extractFromKBText(corruptedKbText);

      // Must NOT silently accept the unrelated serviceTypes block as the
      // authoring template — that's the bug. Failing loud (null -> caller
      // returns SPEC_TEMPLATE_NOT_FOUND) is correct; a garbage minimal body
      // dispatched to ID-MS is not.
      expect(resolver.findAuthoringTemplateBySpecKey('hospital-surgical-slice-spec')).toBeNull();
    });

    test('when a valid template appears before a foreign json block for the same heading (duplicate heading from concatenated search results), the valid one is kept — not overwritten', () => {
      const kbTextWithDuplicateHeading = `
### Spec Authoring Template: hospital-surgical-slice-spec

\`\`\`json
{ "expressionSpecification": { "expressionLanguage": "JSON-LD", "iri": "https://example.com/tio/hospital-surgical-slice/v1.0" } }
\`\`\`

(simulating a second, later copy of the same chunk pulled in by a
different KB search query, this time paired with an unrelated fence)

### Spec Authoring Template: hospital-surgical-slice-spec

\`\`\`json
{ "defaults": { "priority": "critical" } }
\`\`\`
`;
      const resolver = new SpecCatalogueResolver();
      resolver.extractFromKBText(kbTextWithDuplicateHeading);

      expect(resolver.findAuthoringTemplateBySpecKey('hospital-surgical-slice-spec')).toMatchObject({
        expressionSpecification: { expressionLanguage: 'JSON-LD' },
      });
    });

    test('malformed JSON in an authoring template block is skipped, not thrown, and does not affect other entries', () => {
      const brokenKbText = `
| Query Pattern | \`intentSpecification.id\` | \`specKey\` | \`expression.iri\` |
|---|---|---|---|
| surgical slice | ispec-hss-001 | hospital-surgical-slice-spec | https://example.com/surgical |
| load balancer | ispec-lb-001 | application-load-balancer-spec | https://example.com/lb |

### Spec Authoring Template: hospital-surgical-slice-spec

\`\`\`json
{ this is not valid json,,, }
\`\`\`

### Spec Authoring Template: application-load-balancer-spec

\`\`\`json
{ "expressionSpecification": { "expressionLanguage": "JSON-LD", "iri": "https://example.com/lb/v1" } }
\`\`\`
`;
      const resolver = new SpecCatalogueResolver();
      expect(() => resolver.extractFromKBText(brokenKbText)).not.toThrow();

      // The malformed block yields no template...
      expect(resolver.findAuthoringTemplateBySpecKey('hospital-surgical-slice-spec')).toBeNull();
      // ...but doesn't prevent the well-formed sibling block from parsing.
      expect(resolver.findAuthoringTemplateBySpecKey('application-load-balancer-spec')).toMatchObject({
        expressionSpecification: { expressionLanguage: 'JSON-LD' },
      });
      // Identity-table parsing (unrelated regex) is unaffected either way.
      expect(resolver.findByAlias('surgical slice')?.specId).toBe('ispec-hss-001');
    });
  });
});
