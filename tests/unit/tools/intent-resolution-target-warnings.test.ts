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

// Mirrors the real domain defaults in
// examples/knowledgebase/im/baseline/nlp-kb/*/resolution-config.md so the
// premium/standard-tier split this feature depends on is grounded in actual
// KB data, not invented numbers.

const LOAD_BALANCER_CONFIG = `
{
  "serviceTypes": {
    "load balancer, LB, ALB": "load-balancing"
  }
}

{
  "locations": {
    "sydney": "AU-NSW-SYD-REG-001"
  }
}

{
  "defaults": {
    "serviceType": "load-balancing",
    "serviceClass": "premium",
    "priority": "high",
    "maxLatencyMs": 10,
    "minAvailabilityPercent": 99.99,
    "maxJitterMs": 5,
    "maxPacketLossPercent": 0.01,
    "redundancyRequired": true
  }
}
`;
const LOAD_BALANCER_SPEC = `
| load balancer, LB, ALB | ispec-lb-001 | application-load-balancer-spec | https://example.com/lb | 1.0 |
`;

const FIXED_CONNECTIVITY_CONFIG = `
{
  "serviceTypes": {
    "fiber, fibre, broadband": "fixed-broadband"
  }
}

{
  "locations": {
    "sydney": "AU-NSW-SYD-SUB-001"
  }
}

{
  "defaults": {
    "serviceType": "fixed-broadband",
    "serviceClass": "standard",
    "priority": "standard",
    "maxLatencyMs": 20,
    "minAvailabilityPercent": 99.9,
    "maxJitterMs": 10,
    "maxPacketLossPercent": 0.5,
    "redundancyRequired": false
  }
}
`;
const FIXED_CONNECTIVITY_SPEC = `
| fiber, fibre, broadband | ispec-fb-001 | fixed-broadband-spec | https://example.com/fixed | 1.0 |
`;

const MOBILE_CONNECTIVITY_CONFIG = `
{
  "serviceTypes": {
    "mobile broadband, cellular": "mobile-broadband"
  }
}

{
  "locations": {
    "sydney": "AU-NSW-SYD-MET-001"
  }
}

{
  "defaults": {
    "serviceType": "mobile-broadband",
    "serviceClass": "standard",
    "priority": "standard",
    "maxLatencyMs": 50,
    "minAvailabilityPercent": 99.5,
    "maxJitterMs": 15,
    "maxPacketLossPercent": 0.5,
    "redundancyRequired": false
  }
}
`;
const MOBILE_CONNECTIVITY_SPEC = `
| mobile broadband, cellular | ispec-mb-001 | mobile-broadband-spec | https://example.com/mobile | 1.0 |
`;

const RAN_ENERGY_CONFIG = `
{
  "serviceTypes": {
    "RAN energy, radio energy optimisation": "ran-energy-optimisation"
  }
}

{
  "locations": {
    "sydney": "AU-NSW-SYD-REG-002"
  }
}

{
  "defaults": {
    "serviceType": "ran-energy-optimisation",
    "serviceClass": "standard",
    "priority": "standard",
    "maxLatencyMs": 100,
    "minAvailabilityPercent": 99.5,
    "maxJitterMs": 20,
    "maxPacketLossPercent": 0.5,
    "redundancyRequired": false
  }
}
`;
const RAN_ENERGY_SPEC = `
| RAN energy, radio energy optimisation | ispec-ran-eo-001 | ran-energy-optimisation-spec | https://example.com/ran | 1.0 |
`;

const SURGICAL_SLICE_CONFIG = `
{
  "serviceTypes": {
    "surgical slice, hospital connectivity": "surgical-connectivity"
  }
}

{
  "locations": {
    "sydney": "AU-NSW-SYD-HOSP-001"
  }
}

{
  "defaults": {
    "serviceType": "surgical-connectivity",
    "serviceClass": "critical-gold",
    "priority": "critical",
    "maxLatencyMs": 10,
    "minAvailabilityPercent": 99.99,
    "maxJitterMs": 2,
    "maxPacketLossPercent": 0.01,
    "redundancyRequired": true
  }
}
`;
const SURGICAL_SLICE_SPEC = `
| surgical slice, hospital connectivity | ispec-hss-001 | hospital-surgical-slice-spec | https://example.com/surgical | 1.0 |
`;

/** Queues the 4 parallel searchKnowledgeBase calls intentRegexResolution makes. */
function mockKBSearches(config: string, spec: string, uriSlug: string) {
  vi.mocked(searchKnowledgeBase)
    .mockResolvedValueOnce({ success: true, chunks: [makeChunk(`https://x/${uriSlug}/resolution-config.md`, config)], totalMatches: 1 } as any)
    .mockResolvedValueOnce({ success: true, chunks: [makeChunk(`https://x/${uriSlug}/spec-identity-catalogue.md`, spec)], totalMatches: 1 } as any)
    .mockResolvedValueOnce({ success: true, chunks: [], totalMatches: 0 } as any)
    .mockResolvedValueOnce({ success: true, chunks: [], totalMatches: 0 } as any);
}

describe('Target Qualifier Unparsed Warnings', () => {
  describe('Availability', () => {
    test('warns when "high availability" is used but no explicit value is parsed, and the default is below the high bar', async () => {
      mockKBSearches(FIXED_CONNECTIVITY_CONFIG, FIXED_CONNECTIVITY_SPEC, 'fixed-connectivity');

      const result = await intentRegexResolution(
        'fixed broadband in Sydney with high availability',
        true,
        logger as any,
        'req-avail-warn',
      );

      expect(result.resolved).toBe(true);
      expect(result.targets!.minAvailabilityPercent).toBe(99.9);
      expect(result.warnings?.some((w) => w.reason === 'TARGET_QUALIFIER_UNPARSED')).toBe(true);
    });

    test('does not warn when the domain default already meets the high bar (load balancer, 99.99%)', async () => {
      mockKBSearches(LOAD_BALANCER_CONFIG, LOAD_BALANCER_SPEC, 'load-balancer');

      const result = await intentRegexResolution(
        'load balancer in Sydney with high availability',
        true,
        logger as any,
        'req-avail-no-warn-premium',
      );

      expect(result.resolved).toBe(true);
      expect(result.targets!.minAvailabilityPercent).toBe(99.99);
      expect(result.warnings?.some((w) => w.reason === 'TARGET_QUALIFIER_UNPARSED')).toBeFalsy();
    });

    test('does not warn when an explicit percentage is also given', async () => {
      mockKBSearches(FIXED_CONNECTIVITY_CONFIG, FIXED_CONNECTIVITY_SPEC, 'fixed-connectivity');

      const result = await intentRegexResolution(
        'fixed broadband in Sydney with high availability, 99.99% availability',
        true,
        logger as any,
        'req-avail-explicit',
      );

      expect(result.resolved).toBe(true);
      expect(result.targets!.minAvailabilityPercent).toBe(99.99);
      expect(result.warnings?.some((w) => w.reason === 'TARGET_QUALIFIER_UNPARSED')).toBeFalsy();
    });

    test('does not warn when no qualitative language is used at all (plain default fallback)', async () => {
      mockKBSearches(FIXED_CONNECTIVITY_CONFIG, FIXED_CONNECTIVITY_SPEC, 'fixed-connectivity');

      const result = await intentRegexResolution(
        'fixed broadband in Sydney',
        true,
        logger as any,
        'req-avail-no-qualifier',
      );

      expect(result.resolved).toBe(true);
      expect(result.targets!.minAvailabilityPercent).toBe(99.9);
      expect(result.warnings?.some((w) => w.reason === 'TARGET_QUALIFIER_UNPARSED')).toBeFalsy();
    });

    test('word boundary: "highway available" does not falsely match "high availability"', async () => {
      mockKBSearches(FIXED_CONNECTIVITY_CONFIG, FIXED_CONNECTIVITY_SPEC, 'fixed-connectivity');

      const result = await intentRegexResolution(
        'fixed broadband highway available in Sydney',
        true,
        logger as any,
        'req-avail-highway',
      );

      expect(result.resolved).toBe(true);
      expect(result.warnings?.some((w) => w.reason === 'TARGET_QUALIFIER_UNPARSED')).toBeFalsy();
    });
  });

  describe('Latency', () => {
    test('warns on "low latency" with no explicit ms value, below-threshold default', async () => {
      mockKBSearches(RAN_ENERGY_CONFIG, RAN_ENERGY_SPEC, 'ran-energy');

      const result = await intentRegexResolution(
        'RAN energy optimisation in Sydney with low latency',
        true,
        logger as any,
        'req-latency-warn',
      );

      expect(result.resolved).toBe(true);
      expect(result.targets!.maxLatencyMs).toBe(100);
      expect(result.warnings?.some((w) => w.reason === 'TARGET_QUALIFIER_UNPARSED')).toBe(true);
    });

    test('does not warn when the domain default already meets the low-latency bar (load balancer, 10ms)', async () => {
      mockKBSearches(LOAD_BALANCER_CONFIG, LOAD_BALANCER_SPEC, 'load-balancer');

      const result = await intentRegexResolution(
        'load balancer in Sydney with low latency',
        true,
        logger as any,
        'req-latency-no-warn',
      );

      expect(result.resolved).toBe(true);
      expect(result.targets!.maxLatencyMs).toBe(10);
      expect(result.warnings?.some((w) => w.reason === 'TARGET_QUALIFIER_UNPARSED')).toBeFalsy();
    });

    test('does not warn when an explicit ms value is also given', async () => {
      mockKBSearches(RAN_ENERGY_CONFIG, RAN_ENERGY_SPEC, 'ran-energy');

      const result = await intentRegexResolution(
        'RAN energy optimisation in Sydney with low latency, 10 ms latency',
        true,
        logger as any,
        'req-latency-explicit',
      );

      expect(result.resolved).toBe(true);
      expect(result.targets!.maxLatencyMs).toBe(10);
      expect(result.warnings?.some((w) => w.reason === 'TARGET_QUALIFIER_UNPARSED')).toBeFalsy();
    });
  });

  describe('Jitter', () => {
    test('warns on "low jitter" with no explicit ms value, below-threshold default', async () => {
      mockKBSearches(MOBILE_CONNECTIVITY_CONFIG, MOBILE_CONNECTIVITY_SPEC, 'mobile-connectivity');

      const result = await intentRegexResolution(
        'mobile broadband in Sydney with low jitter',
        true,
        logger as any,
        'req-jitter-warn',
      );

      expect(result.resolved).toBe(true);
      expect(result.targets!.maxJitterMs).toBe(15);
      expect(result.warnings?.some((w) => w.reason === 'TARGET_QUALIFIER_UNPARSED')).toBe(true);
    });

    test('does not warn when the domain default already meets the strict-jitter bar (load balancer, 5ms)', async () => {
      mockKBSearches(LOAD_BALANCER_CONFIG, LOAD_BALANCER_SPEC, 'load-balancer');

      const result = await intentRegexResolution(
        'load balancer in Sydney with strict jitter',
        true,
        logger as any,
        'req-jitter-no-warn',
      );

      expect(result.resolved).toBe(true);
      expect(result.targets!.maxJitterMs).toBe(5);
      expect(result.warnings?.some((w) => w.reason === 'TARGET_QUALIFIER_UNPARSED')).toBeFalsy();
    });
  });

  describe('Packet loss', () => {
    test('warns on "low packet loss" with no explicit % value, below-threshold default', async () => {
      mockKBSearches(MOBILE_CONNECTIVITY_CONFIG, MOBILE_CONNECTIVITY_SPEC, 'mobile-connectivity');

      const result = await intentRegexResolution(
        'mobile broadband in Sydney with low packet loss',
        true,
        logger as any,
        'req-packetloss-warn',
      );

      expect(result.resolved).toBe(true);
      expect(result.targets!.maxPacketLossPercent).toBe(0.5);
      expect(result.warnings?.some((w) => w.reason === 'TARGET_QUALIFIER_UNPARSED')).toBe(true);
    });

    test('does not warn when the domain default already meets the minimal-packet-loss bar (surgical slice, 0.01%)', async () => {
      mockKBSearches(SURGICAL_SLICE_CONFIG, SURGICAL_SLICE_SPEC, 'surgical-slice');

      const result = await intentRegexResolution(
        'surgical slice in Sydney with minimal packet loss',
        true,
        logger as any,
        'req-packetloss-no-warn',
      );

      expect(result.resolved).toBe(true);
      expect(result.targets!.maxPacketLossPercent).toBe(0.01);
      expect(result.warnings?.some((w) => w.reason === 'TARGET_QUALIFIER_UNPARSED')).toBeFalsy();
    });
  });

  describe('Multiple qualifiers in one intent', () => {
    test('emits one warning per unparsed field', async () => {
      // ran-energy: both availability (99.5% < 99.95 bar) and latency
      // (100ms > 20ms bar) are below the high bar, unlike fixed-connectivity
      // whose 20ms latency default sits exactly AT the bar (inclusive, so it
      // alone would stay silent) — this domain isolates the "both warn" case.
      mockKBSearches(RAN_ENERGY_CONFIG, RAN_ENERGY_SPEC, 'ran-energy');

      const result = await intentRegexResolution(
        'RAN energy optimisation in Sydney with high availability and low latency',
        true,
        logger as any,
        'req-multi-warn',
      );

      expect(result.resolved).toBe(true);
      const reasons = result.warnings?.filter((w) => w.reason === 'TARGET_QUALIFIER_UNPARSED') ?? [];
      expect(reasons).toHaveLength(2);
    });

    test('does not warn on any field when all domain defaults already meet the high bar (load balancer)', async () => {
      mockKBSearches(LOAD_BALANCER_CONFIG, LOAD_BALANCER_SPEC, 'load-balancer');

      const result = await intentRegexResolution(
        'load balancer in Sydney with high availability and low latency',
        true,
        logger as any,
        'req-multi-no-warn',
      );

      expect(result.resolved).toBe(true);
      expect(result.warnings?.some((w) => w.reason === 'TARGET_QUALIFIER_UNPARSED')).toBeFalsy();
    });
  });
});
