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

// PRD #62: serviceClass/priority/redundancy detection in the regex fallback
// path must be KB-driven (each domain's own Field Patterns / defaults
// blocks), not hardcoded phrase lists that miss real KB-declared values —
// confirmed gaps: mobile-connectivity's "critical-iot" serviceClass,
// ran-energy's "low" priority, surgical-slice's "urgent" priority,
// fixed-connectivity's "failover"/"diverse path", mobile-connectivity's
// "dual SIM"/"multi-SIM", surgical-slice's "fault tolerance"/"no single
// point of failure" redundancy phrases.

const SURGICAL_CONFIG = `
{
  "serviceTypes": {
    "surgical slice, hospital connectivity": "surgical-connectivity"
  }
}

## Field Patterns

- **Priority**: "critical", "emergency", "high", "urgent"
- **Redundancy**: "redundant", "backup path", "HA", "fault tolerance", "no single point of failure"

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

const RAN_ENERGY_CONFIG = `
{
  "serviceTypes": {
    "RAN energy, radio energy optimisation": "ran-energy-optimisation"
  }
}

## Field Patterns

- **Priority**: "critical", "high", "standard", "low"
- **Redundancy**: "redundant", "backup", "HA", "high availability"

{
  "defaults": {
    "serviceType": "ran-energy-optimisation",
    "serviceClass": "standard",
    "priority": "standard",
    "redundancyRequired": false
  }
}
`;

const RAN_ENERGY_SPEC = `
| RAN energy, radio energy optimisation | ispec-ran-eo-001 | ran-energy-optimisation-spec | https://example.com/ran | 1.0 |
`;

const MOBILE_CONNECTIVITY_CONFIG = `
{
  "serviceTypes": {
    "mobile broadband, cellular": "mobile-broadband",
    "IoT cellular, connected devices": "iot-connectivity"
  }
}

## Field Patterns

- **Priority**: "standard", "high", "critical", "premium"
- **Redundancy**: "redundant", "dual SIM", "multi-SIM", "failover", "backup connectivity"

{
  "defaults": {
    "serviceType": "mobile-broadband",
    "serviceClass": "standard",
    "priority": "standard",
    "redundancyRequired": false
  }
}

{
  "defaults": {
    "serviceType": "iot-connectivity",
    "serviceClass": "critical-iot",
    "priority": "high",
    "redundancyRequired": true
  }
}
`;

const MOBILE_CONNECTIVITY_SPEC = `
| mobile broadband, cellular | ispec-mb-001 | mobile-broadband-spec | https://example.com/mobile | 1.0 |
| IoT cellular, connected devices | ispec-iot-001 | iot-connectivity-spec | https://example.com/iot | 1.0 |
`;

const FIXED_CONNECTIVITY_CONFIG = `
{
  "serviceTypes": {
    "fiber, fibre, broadband": "fixed-broadband"
  }
}

## Field Patterns

- **Priority**: "standard", "high", "critical", "premium"
- **Redundancy**: "redundant", "active-active", "HA", "backup link", "failover", "diverse path"

{
  "defaults": {
    "serviceType": "fixed-broadband",
    "serviceClass": "standard",
    "priority": "standard",
    "redundancyRequired": false
  }
}
`;

const FIXED_CONNECTIVITY_SPEC = `
| fiber, fibre, broadband | ispec-fb-001 | fixed-broadband-spec | https://example.com/fixed | 1.0 |
`;

const LOAD_BALANCER_CONFIG = `
{
  "serviceTypes": {
    "load balancer, LB, ALB": "load-balancing"
  }
}

## Field Patterns

- **Priority**: "critical", "high", "standard"
- **Redundancy**: "redundant", "active-active", "active-passive", "HA"

{
  "defaults": {
    "serviceType": "load-balancing",
    "serviceClass": "premium",
    "priority": "high",
    "redundancyRequired": true
  }
}
`;

const LOAD_BALANCER_SPEC = `
| load balancer, LB, ALB | ispec-lb-001 | application-load-balancer-spec | https://example.com/lb | 1.0 |
`;

/** Queues the 4 parallel searchKnowledgeBase calls intentRegexResolution makes. */
function mockKBSearches(opts: {
  configChunks: ReturnType<typeof makeChunk>[];
  specChunks: ReturnType<typeof makeChunk>[];
}) {
  vi.mocked(searchKnowledgeBase)
    .mockResolvedValueOnce({ success: true, chunks: opts.configChunks, totalMatches: opts.configChunks.length } as any)
    .mockResolvedValueOnce({ success: true, chunks: opts.specChunks, totalMatches: opts.specChunks.length } as any)
    .mockResolvedValueOnce({ success: true, chunks: [], totalMatches: 0 } as any)
    .mockResolvedValueOnce({ success: true, chunks: [], totalMatches: 0 } as any);
}

describe('KB-driven serviceClass detection (PRD #62)', () => {
  describe('Positive Cases', () => {
    test('detects "critical-iot" service class (previously undetectable — not in the hardcoded list)', async () => {
      mockKBSearches({
        configChunks: [
          makeChunk('https://x/mobile-connectivity/resolution-config.md', MOBILE_CONNECTIVITY_CONFIG),
        ],
        specChunks: [
          makeChunk('https://x/mobile-connectivity/spec-identity-catalogue.md', MOBILE_CONNECTIVITY_SPEC),
        ],
      });

      const result = await intentRegexResolution(
        'create IoT cellular connectivity in Sydney with critical-iot service class',
        true,
        logger as any,
        'req-sc-critical-iot'
      );

      expect(result.resolved).toBe(true);
      expect(result.constraints?.serviceClass).toBe('critical-iot');
    });

    test('still detects "critical-gold" (existing hardcoded phrase, regression guard)', async () => {
      mockKBSearches({
        configChunks: [makeChunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG)],
        specChunks: [makeChunk('https://x/surgical-slice/spec-identity-catalogue.md', SURGICAL_SPEC)],
      });

      const result = await intentRegexResolution(
        'create surgical slice in Sydney with critical gold service class',
        true,
        logger as any,
        'req-sc-critical-gold'
      );

      expect(result.resolved).toBe(true);
      expect(result.constraints?.serviceClass).toBe('critical-gold');
    });
  });

  describe('Negative Cases (fail-safe / regression guards)', () => {
    test('"silver"/"bronze" are not detected (dead alternatives, never in real KB data) — falls through to domain default', async () => {
      mockKBSearches({
        configChunks: [makeChunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG)],
        specChunks: [makeChunk('https://x/surgical-slice/spec-identity-catalogue.md', SURGICAL_SPEC)],
      });

      const result = await intentRegexResolution(
        'create surgical slice in Sydney with silver service class',
        true,
        logger as any,
        'req-sc-silver'
      );

      expect(result.resolved).toBe(true);
      expect(result.constraints?.serviceClass).toBe('critical-gold');
    });

    test('unrecognized service class phrase falls through to domain default', async () => {
      mockKBSearches({
        configChunks: [makeChunk('https://x/load-balancer/resolution-config.md', LOAD_BALANCER_CONFIG)],
        specChunks: [makeChunk('https://x/load-balancer/spec-identity-catalogue.md', LOAD_BALANCER_SPEC)],
      });

      const result = await intentRegexResolution(
        'create load balancer in Sydney with platinum service class',
        true,
        logger as any,
        'req-sc-unrecognized'
      );

      expect(result.resolved).toBe(true);
      expect(result.constraints?.serviceClass).toBe('premium');
    });
  });
});

describe('KB-driven priority detection (PRD #62)', () => {
  describe('Positive Cases', () => {
    test('detects "low" priority for ran-energy (previously undetectable)', async () => {
      mockKBSearches({
        configChunks: [makeChunk('https://x/ran-energy/resolution-config.md', RAN_ENERGY_CONFIG)],
        specChunks: [makeChunk('https://x/ran-energy/spec-identity-catalogue.md', RAN_ENERGY_SPEC)],
      });

      const result = await intentRegexResolution(
        'optimize RAN energy in Sydney with low priority',
        true,
        logger as any,
        'req-pri-low'
      );

      expect(result.resolved).toBe(true);
      expect(result.constraints?.priority).toBe('low');
    });

    test('detects "urgent" priority for surgical-slice (previously undetectable)', async () => {
      mockKBSearches({
        configChunks: [makeChunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG)],
        specChunks: [makeChunk('https://x/surgical-slice/spec-identity-catalogue.md', SURGICAL_SPEC)],
      });

      const result = await intentRegexResolution(
        'create surgical slice in Sydney with urgent priority',
        true,
        logger as any,
        'req-pri-urgent'
      );

      expect(result.resolved).toBe(true);
      expect(result.constraints?.priority).toBe('urgent');
    });

    test('still detects "critical"/"emergency"/"high" (existing phrases, regression guard)', async () => {
      mockKBSearches({
        configChunks: [makeChunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG)],
        specChunks: [makeChunk('https://x/surgical-slice/spec-identity-catalogue.md', SURGICAL_SPEC)],
      });

      const result = await intentRegexResolution(
        'create surgical slice in Sydney with emergency priority',
        true,
        logger as any,
        'req-pri-emergency'
      );

      expect(result.resolved).toBe(true);
      expect(result.constraints?.priority).toBe('emergency');
    });
  });

  describe('Negative Cases (fail-safe / regression guards)', () => {
    test('"premium" is NOT treated as a priority value even though it appears in Field Patterns (KB copy-paste artifact — it is a serviceClass, never a real priority default)', async () => {
      mockKBSearches({
        configChunks: [makeChunk('https://x/fixed-connectivity/resolution-config.md', FIXED_CONNECTIVITY_CONFIG)],
        specChunks: [makeChunk('https://x/fixed-connectivity/spec-identity-catalogue.md', FIXED_CONNECTIVITY_SPEC)],
      });

      const result = await intentRegexResolution(
        'create broadband in Sydney with premium priority',
        true,
        logger as any,
        'req-pri-premium-excluded'
      );

      expect(result.resolved).toBe(true);
      // "premium" must NOT become the priority value — falls through to
      // fixed-connectivity's own domain default ("standard") instead.
      expect(result.constraints?.priority).toBe('standard');
    });

    test('unrecognized priority phrase falls through to domain default', async () => {
      mockKBSearches({
        configChunks: [makeChunk('https://x/ran-energy/resolution-config.md', RAN_ENERGY_CONFIG)],
        specChunks: [makeChunk('https://x/ran-energy/spec-identity-catalogue.md', RAN_ENERGY_SPEC)],
      });

      const result = await intentRegexResolution(
        'optimize RAN energy in Sydney with ultra priority',
        true,
        logger as any,
        'req-pri-unrecognized'
      );

      expect(result.resolved).toBe(true);
      expect(result.constraints?.priority).toBe('standard');
    });
  });
});

describe('KB-driven redundancy detection (PRD #62)', () => {
  describe('Positive Cases', () => {
    test('detects "dual SIM" redundancy for mobile-connectivity (previously undetectable)', async () => {
      mockKBSearches({
        configChunks: [makeChunk('https://x/mobile-connectivity/resolution-config.md', MOBILE_CONNECTIVITY_CONFIG)],
        specChunks: [makeChunk('https://x/mobile-connectivity/spec-identity-catalogue.md', MOBILE_CONNECTIVITY_SPEC)],
      });

      const result = await intentRegexResolution(
        'create mobile broadband in Sydney with dual SIM redundancy',
        true,
        logger as any,
        'req-red-dualsim'
      );

      expect(result.resolved).toBe(true);
      expect(result.constraints?.redundancyRequired).toBe(true);
    });

    test('detects "failover" redundancy for fixed-connectivity (previously undetectable)', async () => {
      mockKBSearches({
        configChunks: [makeChunk('https://x/fixed-connectivity/resolution-config.md', FIXED_CONNECTIVITY_CONFIG)],
        specChunks: [makeChunk('https://x/fixed-connectivity/spec-identity-catalogue.md', FIXED_CONNECTIVITY_SPEC)],
      });

      const result = await intentRegexResolution(
        'create broadband in Sydney with failover',
        true,
        logger as any,
        'req-red-failover'
      );

      expect(result.resolved).toBe(true);
      expect(result.constraints?.redundancyRequired).toBe(true);
    });

    test('detects "no single point of failure" redundancy for surgical-slice (previously undetectable)', async () => {
      mockKBSearches({
        configChunks: [makeChunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG)],
        specChunks: [makeChunk('https://x/surgical-slice/spec-identity-catalogue.md', SURGICAL_SPEC)],
      });

      const result = await intentRegexResolution(
        'create surgical slice in Sydney with no single point of failure',
        true,
        logger as any,
        'req-red-nospof'
      );

      expect(result.resolved).toBe(true);
      expect(result.constraints?.redundancyRequired).toBe(true);
    });

    test('still detects "redundant"/"HA" (existing phrases, regression guard)', async () => {
      mockKBSearches({
        configChunks: [makeChunk('https://x/load-balancer/resolution-config.md', LOAD_BALANCER_CONFIG)],
        specChunks: [makeChunk('https://x/load-balancer/spec-identity-catalogue.md', LOAD_BALANCER_SPEC)],
      });

      const result = await intentRegexResolution(
        'create load balancer in Sydney with HA',
        true,
        logger as any,
        'req-red-ha'
      );

      expect(result.resolved).toBe(true);
      expect(result.constraints?.redundancyRequired).toBe(true);
    });
  });

  describe('Negative Cases (fail-safe / regression guards)', () => {
    test('no redundancy phrase mentioned falls through to domain default (false)', async () => {
      mockKBSearches({
        configChunks: [makeChunk('https://x/fixed-connectivity/resolution-config.md', FIXED_CONNECTIVITY_CONFIG)],
        specChunks: [makeChunk('https://x/fixed-connectivity/spec-identity-catalogue.md', FIXED_CONNECTIVITY_SPEC)],
      });

      const result = await intentRegexResolution(
        'create broadband in Sydney',
        true,
        logger as any,
        'req-red-none'
      );

      expect(result.resolved).toBe(true);
      expect(result.constraints?.redundancyRequired).toBe(false);
    });
  });
});
