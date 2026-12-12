import { describe, expect, test, vi } from 'vitest';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({
  searchKnowledgeBase: vi.fn(),
}));

import { searchKnowledgeBase } from '../../../src/tools/manage-knowledge.js';
import { intentRegexResolution } from '../../../src/tools/intent-resolution.js';

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
};

function makeChunk(uri: string, content: string) {
  return {
    id: `${uri}-0`,
    content,
    score: 1,
    matchType: 'keyword' as const,
    uri,
    metadata: {},
    chunkIndex: 0,
    totalChunks: 1,
  };
}

// PRD #58: bare city aliases ("melbourne", "sydney", "brisbane") must
// resolve to the location type each domain's own resolution-config.md
// declares via `defaultLocationType` (region for load-balancer et al.,
// hospital for surgical-slice) — not always to whichever location type
// happens to own that bare alias in location-registry.md today.

const LOAD_BALANCER_CONFIG = `
{
  "serviceTypes": {
    "load balancer, LB, ALB, load balancing": "load-balancing"
  }
}

## Default Location Type

\`\`\`yaml
defaultLocationType: region
\`\`\`

When user provides an ambiguous alias (e.g., "sydney", "melbourne"), NLP
resolves it to the region location.

{
  "defaults": {
    "serviceType": "load-balancing",
    "priority": "high",
    "serviceClass": "premium",
    "maxLatencyMs": 10,
    "minAvailabilityPercent": 99.99,
    "maxJitterMs": 5,
    "maxPacketLossPercent": 0.01,
    "redundancyRequired": true,
    "locationType": "datacenter",
    "geographicScope": "metro"
  }
}
`;

const LOAD_BALANCER_SPEC = `
| load balancer, LB, ALB | ispec-lb-001 | application-load-balancer-spec | https://example.com/lb | 2.0 |
`;

// A domain fixture that has never been migrated to declare a
// defaultLocationType at all (simulates a domain that predates this PRD,
// or one that's simply missing the section) — used for the fail-open
// regression case.
const UNMIGRATED_DOMAIN_CONFIG = `
{
  "serviceTypes": {
    "widget service": "widget-provisioning"
  }
}

{
  "defaults": {
    "serviceType": "widget-provisioning",
    "priority": "standard",
    "serviceClass": "standard",
    "maxLatencyMs": 50,
    "minAvailabilityPercent": 99.9,
    "maxJitterMs": 10,
    "maxPacketLossPercent": 0.1,
    "redundancyRequired": false,
    "locationType": "site",
    "geographicScope": "regional"
  }
}
`;

const UNMIGRATED_DOMAIN_SPEC = `
| widget service | ispec-widget-001 | widget-provisioning-spec | https://example.com/widget | 1.0 |
`;

// A domain fixture whose declared defaultLocationType ("cbd") has no
// matching candidate in the ambiguous alias's type group (only
// hospital/region exist for Melbourne) — used for the "no matching type"
// fail-safe regression case.
const CBD_DEFAULT_DOMAIN_CONFIG = `
{
  "serviceTypes": {
    "billboard service": "billboard-advertising"
  }
}

## Default Location Type

\`\`\`yaml
defaultLocationType: cbd
\`\`\`

{
  "defaults": {
    "serviceType": "billboard-advertising",
    "priority": "standard",
    "serviceClass": "standard",
    "maxLatencyMs": 50,
    "minAvailabilityPercent": 99.9,
    "maxJitterMs": 10,
    "maxPacketLossPercent": 0.1,
    "redundancyRequired": false,
    "locationType": "site",
    "geographicScope": "regional"
  }
}
`;

const CBD_DEFAULT_DOMAIN_SPEC = `
| billboard service | ispec-billboard-001 | billboard-advertising-spec | https://example.com/billboard | 1.0 |
`;

const SURGICAL_CONFIG = `
{
  "serviceTypes": {
    "surgical slice, hospital connectivity": "surgical-connectivity"
  }
}

## Default Location Type

\`\`\`yaml
defaultLocationType: hospital
\`\`\`

{
  "defaults": {
    "serviceType": "surgical-connectivity",
    "serviceClass": "critical-gold",
    "priority": "critical",
    "redundancyRequired": true
  }
}
`;

const SURGICAL_SPEC = `
| surgical slice, hospital connectivity | ispec-hss-001 | hospital-surgical-slice-spec | https://example.com/surgical | 1.0 |
`;

// Mirrors the real location-registry.md shape for Melbourne: a Hospital
// entry (bare "melbourne" alias, as it is registered today) and a Region
// entry — POST Part-A-fix state, with the bare "melbourne" alias also
// added to Region (this is what task 11's KB data change produces).
const MELBOURNE_LOCATION_REGISTRY = `
## Melbourne Hospital

**ID:** \`AU-VIC-MEL-HOSP-001\`

### Aliases
- melbourne
- melbourne hospital
- melbourne hosp

### Metadata
- Region: VIC
- City: Melbourne
- Type: hospital
- Geographic Scope: campus

---

## Melbourne Region

**ID:** \`AU-VIC-MEL-REG-001\`

### Aliases
- melbourne
- melbourne metro
- melbourne region
- melbourne area

### Metadata
- Region: VIC
- City: Melbourne
- Type: region
- Geographic Scope: metro
`;

const SYDNEY_LOCATION_REGISTRY = `
## Sydney Hospital

**ID:** \`AU-NSW-SYD-HOSP-001\`

### Aliases
- sydney
- sydney hospital

### Metadata
- Region: NSW
- City: Sydney
- Type: hospital
- Geographic Scope: campus

---

## Sydney Region

**ID:** \`AU-NSW-SYD-REG-001\`

### Aliases
- sydney
- sydney metro
- sydney region

### Metadata
- Region: NSW
- City: Sydney
- Type: region
- Geographic Scope: metro

---

## Sydney Data Center

**ID:** \`AU-NSW-SYD-DC-001\`

### Aliases
- sydney data center
- sydney dc

### Metadata
- Region: NSW
- City: Sydney
- Type: data-center
- Geographic Scope: metro
`;

// Single-entry city — bare "perth" is the ONLY location claiming that
// alias anywhere, so it must never be treated as ambiguous.
const PERTH_LOCATION_REGISTRY = `
## Perth Region

**ID:** \`AU-WA-PER-REG-001\`

### Aliases
- perth
- perth metro
- perth region

### Metadata
- Region: WA
- City: Perth
- Type: region
- Geographic Scope: metro
`;

/** Queues the 4 parallel searchKnowledgeBase calls intentRegexResolution makes. */
function mockKBSearches(opts: {
  configChunk: ReturnType<typeof makeChunk>;
  specChunk: ReturnType<typeof makeChunk>;
  locationChunk: ReturnType<typeof makeChunk>;
}) {
  vi.mocked(searchKnowledgeBase)
    .mockResolvedValueOnce({ success: true, chunks: [opts.configChunk], totalMatches: 1 } as any)
    .mockResolvedValueOnce({ success: true, chunks: [opts.specChunk], totalMatches: 1 } as any)
    .mockResolvedValueOnce({ success: true, chunks: [], totalMatches: 0 } as any)
    .mockResolvedValueOnce({ success: true, chunks: [opts.locationChunk], totalMatches: 1 } as any);
}

function getLocation(result: any) {
  return result?.requestBody?.expression?.expressionValue?.context?.constraints?.location;
}

describe('Domain-aware location-type resolution (PRD #58)', () => {
  describe('Positive Cases', () => {
    test('resolves ambiguous "melbourne" to the Region location for load-balancer (defaultLocationType: region)', async () => {
      mockKBSearches({
        configChunk: makeChunk('https://x/load-balancer/resolution-config.md', LOAD_BALANCER_CONFIG),
        specChunk: makeChunk('https://x/load-balancer/spec-identity-catalogue.md', LOAD_BALANCER_SPEC),
        locationChunk: makeChunk('https://x/nlp-kb/location-registry.md', MELBOURNE_LOCATION_REGISTRY),
      });

      const result = await intentRegexResolution(
        'create a load balancer in Melbourne with above 99% availability',
        true,
        logger as any,
        'req-lb-melbourne'
      );

      expect(result.resolved).toBe(true);
      expect(result.constraints?.locationId).toBe('AU-VIC-MEL-REG-001');
      expect(result.entityConfidence?.location).toBe(1.0);
      expect(result.entityConfidence?.locationStatus).toBe('grounded');
    });

    test('resolves ambiguous "melbourne" to the Hospital location for surgical-slice (defaultLocationType: hospital) — existing behavior unchanged', async () => {
      mockKBSearches({
        configChunk: makeChunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG),
        specChunk: makeChunk('https://x/surgical-slice/spec-identity-catalogue.md', SURGICAL_SPEC),
        locationChunk: makeChunk('https://x/nlp-kb/location-registry.md', MELBOURNE_LOCATION_REGISTRY),
      });

      const result = await intentRegexResolution(
        'create a surgical slice in Melbourne',
        true,
        logger as any,
        'req-surgical-melbourne'
      );

      expect(result.resolved).toBe(true);
      expect(result.constraints?.locationId).toBe('AU-VIC-MEL-HOSP-001');
      expect(result.entityConfidence?.locationStatus).toBe('grounded');
    });

    test('resolves ambiguous "sydney" to the Region location for load-balancer', async () => {
      mockKBSearches({
        configChunk: makeChunk('https://x/load-balancer/resolution-config.md', LOAD_BALANCER_CONFIG),
        specChunk: makeChunk('https://x/load-balancer/spec-identity-catalogue.md', LOAD_BALANCER_SPEC),
        locationChunk: makeChunk('https://x/nlp-kb/location-registry.md', SYDNEY_LOCATION_REGISTRY),
      });

      const result = await intentRegexResolution(
        'create a load balancer in Sydney with above 99% availability',
        true,
        logger as any,
        'req-lb-sydney'
      );

      expect(result.resolved).toBe(true);
      expect(result.constraints?.locationId).toBe('AU-NSW-SYD-REG-001');
    });

    test('explicit multi-word alias "sydney data center" is unaffected by ambiguous-alias disambiguation', async () => {
      mockKBSearches({
        configChunk: makeChunk('https://x/load-balancer/resolution-config.md', LOAD_BALANCER_CONFIG),
        specChunk: makeChunk('https://x/load-balancer/spec-identity-catalogue.md', LOAD_BALANCER_SPEC),
        locationChunk: makeChunk('https://x/nlp-kb/location-registry.md', SYDNEY_LOCATION_REGISTRY),
      });

      const result = await intentRegexResolution(
        'create a load balancer in sydney data center',
        true,
        logger as any,
        'req-lb-sydney-dc'
      );

      expect(result.resolved).toBe(true);
      expect(result.constraints?.locationId).toBe('AU-NSW-SYD-DC-001');
    });

    test('single-entry city "perth" (never ambiguous) resolves correctly for load-balancer', async () => {
      mockKBSearches({
        configChunk: makeChunk('https://x/load-balancer/resolution-config.md', LOAD_BALANCER_CONFIG),
        specChunk: makeChunk('https://x/load-balancer/spec-identity-catalogue.md', LOAD_BALANCER_SPEC),
        locationChunk: makeChunk('https://x/nlp-kb/location-registry.md', PERTH_LOCATION_REGISTRY),
      });

      const result = await intentRegexResolution(
        'create a load balancer in Perth with above 99% availability',
        true,
        logger as any,
        'req-lb-perth'
      );

      expect(result.resolved).toBe(true);
      expect(result.constraints?.locationId).toBe('AU-WA-PER-REG-001');
    });
  });

  describe('Negative Cases (fail-safe / regression guards)', () => {
    test('falls through to the flat-map value when the domain has no defaultLocationType at all', async () => {
      mockKBSearches({
        configChunk: makeChunk('https://x/widget-provisioning/resolution-config.md', UNMIGRATED_DOMAIN_CONFIG),
        specChunk: makeChunk('https://x/widget-provisioning/spec-identity-catalogue.md', UNMIGRATED_DOMAIN_SPEC),
        locationChunk: makeChunk('https://x/nlp-kb/location-registry.md', MELBOURNE_LOCATION_REGISTRY),
      });

      const result = await intentRegexResolution(
        'create a widget service in Melbourne',
        true,
        logger as any,
        'req-unmigrated-melbourne'
      );

      // No defaultLocationType declared -> disambiguation is skipped, falling
      // through to whatever the flat (non-domain-aware) alias map already
      // resolves to. That value is an implementation detail of block-parse
      // order, not a guarantee — the guardrail here is "resolves to a real
      // Melbourne location and doesn't crash," not a specific one.
      expect(result.resolved).toBe(true);
      expect(['AU-VIC-MEL-HOSP-001', 'AU-VIC-MEL-REG-001']).toContain(result.constraints?.locationId);
    });

    test('falls through to the flat-map value when defaultLocationType does not match any candidate type for the alias', async () => {
      mockKBSearches({
        configChunk: makeChunk('https://x/billboard-advertising/resolution-config.md', CBD_DEFAULT_DOMAIN_CONFIG),
        specChunk: makeChunk('https://x/billboard-advertising/spec-identity-catalogue.md', CBD_DEFAULT_DOMAIN_SPEC),
        locationChunk: makeChunk('https://x/nlp-kb/location-registry.md', MELBOURNE_LOCATION_REGISTRY),
      });

      const result = await intentRegexResolution(
        'create a billboard service in Melbourne',
        true,
        logger as any,
        'req-cbd-default-melbourne'
      );

      // defaultLocationType is "cbd", but Melbourne's ambiguous group only
      // has hospital/region candidates — must not crash, must fall through
      // to the flat-map value (whichever real Melbourne location that is)
      // rather than silently fabricating a third value.
      expect(result.resolved).toBe(true);
      expect(['AU-VIC-MEL-HOSP-001', 'AU-VIC-MEL-REG-001']).toContain(result.constraints?.locationId);
    });
  });
});

// PRD #60: locationType/geographicScope must be derived from location-
// registry.md's own Metadata (parseLocationGeographicScopeFromKB +
// deriveLocationSemantics), not hardcoded ID-substring guessing. The old
// inferLocationSemantics hardcoded geographicScope:'regional' for -REG- IDs,
// but every real Region entry in the KB says 'metro' — confirmed by
// grepping every Type:/Geographic Scope: pair in location-registry.md.
describe('KB-driven locationType/geographicScope derivation (PRD #60)', () => {
  describe('Positive Cases', () => {
    test('derives region/metro (not the old hardcoded "regional") for a Region-type location', async () => {
      mockKBSearches({
        configChunk: makeChunk('https://x/load-balancer/resolution-config.md', LOAD_BALANCER_CONFIG),
        specChunk: makeChunk('https://x/load-balancer/spec-identity-catalogue.md', LOAD_BALANCER_SPEC),
        locationChunk: makeChunk('https://x/nlp-kb/location-registry.md', MELBOURNE_LOCATION_REGISTRY),
      });

      const result = await intentRegexResolution(
        'create a load balancer in Melbourne with above 99% availability',
        true,
        logger as any,
        'req-locsem-region'
      );

      expect(result.constraints?.locationId).toBe('AU-VIC-MEL-REG-001');
      expect(getLocation(result)).toMatchObject({ locationType: 'region', geographicScope: 'metro' });
    });

    test('derives hospital/campus for a Hospital-type location', async () => {
      mockKBSearches({
        configChunk: makeChunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG),
        specChunk: makeChunk('https://x/surgical-slice/spec-identity-catalogue.md', SURGICAL_SPEC),
        locationChunk: makeChunk('https://x/nlp-kb/location-registry.md', MELBOURNE_LOCATION_REGISTRY),
      });

      const result = await intentRegexResolution(
        'create a surgical slice in Melbourne',
        true,
        logger as any,
        'req-locsem-hospital'
      );

      expect(result.constraints?.locationId).toBe('AU-VIC-MEL-HOSP-001');
      expect(getLocation(result)).toMatchObject({ locationType: 'hospital', geographicScope: 'campus' });
    });

    test('derives datacenter/metro for a Data Center-type location (explicit alias)', async () => {
      mockKBSearches({
        configChunk: makeChunk('https://x/load-balancer/resolution-config.md', LOAD_BALANCER_CONFIG),
        specChunk: makeChunk('https://x/load-balancer/spec-identity-catalogue.md', LOAD_BALANCER_SPEC),
        locationChunk: makeChunk('https://x/nlp-kb/location-registry.md', SYDNEY_LOCATION_REGISTRY),
      });

      const result = await intentRegexResolution(
        'create a load balancer in sydney data center',
        true,
        logger as any,
        'req-locsem-dc'
      );

      expect(result.constraints?.locationId).toBe('AU-NSW-SYD-DC-001');
      expect(getLocation(result)).toMatchObject({ locationType: 'datacenter', geographicScope: 'metro' });
    });
  });

  describe('Negative Cases (fail-safe / regression guards)', () => {
    test('falls back to domain defaults when the locationId never matched any KB location (unverified phrase)', async () => {
      mockKBSearches({
        configChunk: makeChunk('https://x/load-balancer/resolution-config.md', LOAD_BALANCER_CONFIG),
        specChunk: makeChunk('https://x/load-balancer/spec-identity-catalogue.md', LOAD_BALANCER_SPEC),
        locationChunk: makeChunk('https://x/nlp-kb/location-registry.md', SYDNEY_LOCATION_REGISTRY),
      });

      const result = await intentRegexResolution(
        'create a load balancer in Nowhereville',
        true,
        logger as any,
        'req-locsem-unverified'
      );

      expect(result.entityConfidence?.locationStatus).toBe('unverified');
      // Unknown location -> falls through to load-balancer's own domain
      // defaults (locationType: "datacenter", geographicScope: "metro" per
      // LOAD_BALANCER_CONFIG's defaults block), not a crash or undefined.
      expect(getLocation(result)).toMatchObject({ locationType: 'datacenter', geographicScope: 'metro' });
    });
  });
});
