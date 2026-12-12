import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({
  searchKnowledgeBase: vi.fn(),
}));

import { searchKnowledgeBase } from '../../../src/tools/manage-knowledge.js';
import {
  intentRegexResolution,
  getAmbiguityPolicy,
  DEFAULT_AMBIGUITY_THRESHOLD,
  getToolLoopMaxIterations,
  DEFAULT_TOOL_LOOP_MAX_ITERATIONS,
} from '../../../src/tools/intent-resolution.js';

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

const SURGICAL_CONFIG = `
{
  "resolutionConfig": {
    "defaults": {
      "serviceType": "surgical-connectivity",
      "serviceClass": "critical-gold",
      "priority": "critical",
      "redundancyRequired": true
    },
    "entityAliases": {
      "locations": {
        "Sydney": "AU-NSW-SYD-HOSP-001"
      },
      "serviceTypes": {
        "surgical slice": "surgical-connectivity"
      },
      "preferredAccessTechnology": {
        "5G": ["5g"],
        "fibre": ["fibre", "fiber", "wired", "wired connection", "cable", "cabled", "fixed connection", "fixed link", "fixed line", "constant link", "hard link", "fix connection", "fix link", "fix line"],
        "private-wireless": ["dedicated", "dedicated link", "private wireless", "private-wireless", "private network"]
      }
    }
  }
}
`;

const SURGICAL_SPEC = `
| surgical slice, hospital connectivity | ispec-hss-001 | hospital-surgical-slice-spec | https://example.com/surgical | 1.0 |
`;

const LOAD_BALANCER_CONFIG = `
{
  "resolutionConfig": {
    "defaults": {
      "serviceType": "load-balancing",
      "serviceClass": "standard"
    },
    "entityAliases": {
      "locations": {
        "Sydney": "AU-NSW-SYD-DC-001"
      },
      "serviceTypes": {
        "load balancer": "load-balancing",
        "LB": "load-balancing"
      },
      "preferredAccessTechnology": {
        "5G": ["5g", "wireless", "wireles"],
        "fibre": ["fibre", "fiber"],
        "ethernet": ["ethernet", "wired"]
      },
      "preferredAccessTechnologyExclusions": ["private wireless", "fixed wireless"]
    }
  }
}
`;

// Same domain, but with a deliberately adversarial alias/exclusion mix: the
// "wired backhaul" alias has the same word count as the "private wireless"
// exclusion and appears EARLIER in the intent, so findBestAliasMatch's
// word-count-then-position scoring would rank the alias above the exclusion.
// Used to pin that exclusion-takes-precedence is an unconditional rule in
// extractAccessTechnology, not an incidental side effect of an exclusion
// phrase happening to be longer than the alias it must suppress.
const LOAD_BALANCER_SCORE_ORDER_CONFIG = `
{
  "resolutionConfig": {
    "defaults": {
      "serviceType": "load-balancing",
      "serviceClass": "standard"
    },
    "entityAliases": {
      "locations": {
        "Sydney": "AU-NSW-SYD-DC-001"
      },
      "serviceTypes": {
        "load balancer": "load-balancing",
        "LB": "load-balancing"
      },
      "preferredAccessTechnology": {
        "5G": ["5g", "wireless"],
        "ethernet": ["ethernet", "wired backhaul"]
      },
      "preferredAccessTechnologyExclusions": ["private wireless"]
    }
  }
}
`;

const LOAD_BALANCER_SPEC = `
| load balancer, LB, ALB | ispec-lb-001 | application-load-balancer-spec | https://example.com/lb | 2.0 |
`;

const RAN_CONFIG = `
{
  "resolutionConfig": {
    "defaults": {
      "serviceType": "ran-energy-optimisation",
      "serviceClass": "standard",
      "coveragePreserved": true
    },
    "entityAliases": {
      "locations": {
        "Sydney metro": "AU-NSW-SYD-REG-001",
        "Sydney": "AU-NSW-SYD-REG-001"
      },
      "serviceTypes": {
        "RAN energy": "ran-energy-optimisation",
        "radio energy": "ran-energy-optimisation"
      },
      "preferredAccessTechnology": {
        "5G": ["5g"],
        "fibre": ["fibre", "fiber"]
      }
    }
  }
}
`;

const RAN_SPEC = `
| RAN energy, radio energy optimisation | ispec-ran-eo-001 | ran-energy-optimisation-spec | https://example.com/ran | 1.0 |
`;

const FIXED_CONNECTIVITY_CONFIG = `
{
  "resolutionConfig": {
    "defaults": {
      "serviceType": "fixed-broadband",
      "serviceClass": "standard",
      "priority": "standard"
    },
    "entityAliases": {
      "locations": {
        "Sydney": "AU-NSW-SYD-SUB-001"
      },
      "serviceTypes": {
        "fixed connectivity": "fixed-broadband"
      },
      "preferredAccessTechnology": {
        "5G FWA": ["5g fwa"],
        "FTTP": ["fttp"],
        "FTTH": ["ftth"],
        "FWA": ["fixed wireless", "fwa"],
        "NBN": ["nbn"],
        "fibre": ["fibre", "fiber"]
      }
    }
  }
}
`;

const FIXED_CONNECTIVITY_SPEC = `
| fixed connectivity, fiber broadband, business ethernet | ispec-fc-001 | fixed-connectivity-spec | https://example.com/fixed | 1.0 |
`;

const MOBILE_CONNECTIVITY_CONFIG = `
{
  "resolutionConfig": {
    "defaults": {
      "serviceType": "mobile-broadband",
      "serviceClass": "standard",
      "priority": "standard"
    },
    "entityAliases": {
      "locations": {
        "Sydney": "AU-NSW-SYD-METRO-001"
      },
      "serviceTypes": {
        "mobile connectivity": "mobile-broadband"
      },
      "preferredAccessTechnology": {
        "5G SA": ["5g sa", "5g standalone"],
        "5G": ["5g"],
        "4G": ["4g"],
        "LTE-M": ["lte-m"],
        "LTE": ["lte"],
        "NB-IoT": ["nb-iot"],
        "Cat-M": ["cat-m"],
        "eSIM": ["esim"],
        "multi-SIM": ["multi-sim"]
      }
    }
  }
}
`;

const MOBILE_CONNECTIVITY_SPEC = `
| mobile connectivity, mobile broadband | ispec-mc-001 | mobile-connectivity-spec | https://example.com/mobile | 1.0 |
`;

describe('getAmbiguityPolicy', () => {
  const ENV_KEY = 'INTENT_AMBIGUITY_THRESHOLD';
  const original = process.env[ENV_KEY];

  afterEach(() => {
    if (original === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = original;
  });

  test('falls back to the built-in default', () => {
    delete process.env[ENV_KEY];
    expect(getAmbiguityPolicy().highConfidenceThreshold).toBe(DEFAULT_AMBIGUITY_THRESHOLD);
  });

  test('reads the threshold from the environment', () => {
    process.env[ENV_KEY] = '0.75';
    expect(getAmbiguityPolicy().highConfidenceThreshold).toBe(0.75);
  });

  test('explicit override beats env and default', () => {
    process.env[ENV_KEY] = '0.75';
    expect(getAmbiguityPolicy({ highConfidenceThreshold: 0.6 }).highConfidenceThreshold).toBe(0.6);
  });

  test('ignores a non-numeric env value', () => {
    process.env[ENV_KEY] = 'not-a-number';
    expect(getAmbiguityPolicy().highConfidenceThreshold).toBe(DEFAULT_AMBIGUITY_THRESHOLD);
  });
});

describe('getToolLoopMaxIterations', () => {
  const ENV_KEY = 'INTENT_TOOL_LOOP_MAX_ITERATIONS';
  const original = process.env[ENV_KEY];

  afterEach(() => {
    if (original === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = original;
  });

  test('falls back to the built-in default (8) with no env var and no override', () => {
    delete process.env[ENV_KEY];
    expect(getToolLoopMaxIterations()).toBe(DEFAULT_TOOL_LOOP_MAX_ITERATIONS);
    expect(getToolLoopMaxIterations()).toBe(8);
  });

  test('reads a valid positive integer from the environment', () => {
    process.env[ENV_KEY] = '12';
    expect(getToolLoopMaxIterations()).toBe(12);
  });

  test('explicit override beats env and default', () => {
    process.env[ENV_KEY] = '12';
    expect(getToolLoopMaxIterations(5)).toBe(5);
  });

  test('ignores a non-numeric env value', () => {
    process.env[ENV_KEY] = 'not-a-number';
    expect(getToolLoopMaxIterations()).toBe(DEFAULT_TOOL_LOOP_MAX_ITERATIONS);
  });

  test('ignores zero — a broken cap that would never let the tool loop run', () => {
    process.env[ENV_KEY] = '0';
    expect(getToolLoopMaxIterations()).toBe(DEFAULT_TOOL_LOOP_MAX_ITERATIONS);
  });

  test('ignores a negative value', () => {
    process.env[ENV_KEY] = '-5';
    expect(getToolLoopMaxIterations()).toBe(DEFAULT_TOOL_LOOP_MAX_ITERATIONS);
  });

  test('ignores a non-integer value', () => {
    process.env[ENV_KEY] = '3.5';
    expect(getToolLoopMaxIterations()).toBe(DEFAULT_TOOL_LOOP_MAX_ITERATIONS);
  });
});

describe('intentRegexResolution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test('keeps RAN energy resolution inside the matched domain', async () => {
    vi.mocked(searchKnowledgeBase)
      .mockResolvedValueOnce({
        success: true,
        chunks: [
          makeChunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG),
          makeChunk('https://x/ran-energy/resolution-config.md', RAN_CONFIG),
        ],
        totalMatches: 2,
      } as any)
      .mockResolvedValueOnce({
        success: true,
        chunks: [
          makeChunk('https://x/surgical-slice/spec-identity-catalogue.md', SURGICAL_SPEC),
          makeChunk('https://x/ran-energy/spec-identity-catalogue.md', RAN_SPEC),
        ],
        totalMatches: 2,
      } as any)
      .mockResolvedValueOnce({
        success: true,
        chunks: [],
        totalMatches: 0,
      } as any)
      .mockResolvedValueOnce({
        success: true,
        chunks: [
          makeChunk('https://x/ran-energy/resolution-config.md', RAN_CONFIG),
        ],
        totalMatches: 1,
      } as any);

    const result = await intentRegexResolution(
      'optimize RAN energy in Sydney metro with 30% power reduction and preserve coverage',
      true,
      logger as any,
      'req-ran'
    );

    expect(result).toMatchObject({
      resolved: true,
      specification: {
        specId: 'ispec-ran-eo-001',
        specKey: 'ran-energy-optimisation-spec',
      },
      constraints: {
        locationId: 'AU-NSW-SYD-REG-001',
        serviceType: 'ran-energy-optimisation',
        serviceClass: 'standard',
        priority: 'standard',
      },
      targets: {
        minAvailabilityPercent: 99.9,
      },
    });
    // PRD #60: locationType/geographicScope are now derived from KB Metadata
    // (location-registry.md's own Type:/Geographic Scope: lines), not
    // hardcoded ID-substring guessing. RAN_CONFIG's inline "locations" JSON
    // override (a legacy Format-1 fixture, no ### Metadata block) carries no
    // such KB data for this locationId, and RAN_CONFIG's own defaults block
    // doesn't declare locationType/geographicScope either — so this
    // correctly falls through to the generic base default ('site'/
    // 'regional'), not the old hardcoded '-REG-' -> 'region'/'regional'
    // guess (which never matched real KB data — see PRD #60).
    expect((result.requestBody as any).expression.expressionValue.context.constraints.location).toEqual({
      locationId: 'AU-NSW-SYD-REG-001',
      locationType: 'site',
      geographicScope: 'regional',
    });
  });

  test('uses the matched load-balancer domain location instead of hospital defaults', async () => {
    vi.mocked(searchKnowledgeBase)
      .mockResolvedValueOnce({
        success: true,
        chunks: [
          makeChunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG),
          makeChunk('https://x/load-balancer/resolution-config.md', LOAD_BALANCER_CONFIG),
        ],
        totalMatches: 2,
      } as any)
      .mockResolvedValueOnce({
        success: true,
        chunks: [
          makeChunk('https://x/surgical-slice/spec-identity-catalogue.md', SURGICAL_SPEC),
          makeChunk('https://x/load-balancer/spec-identity-catalogue.md', LOAD_BALANCER_SPEC),
        ],
        totalMatches: 2,
      } as any)
      .mockResolvedValueOnce({
        success: true,
        chunks: [],
        totalMatches: 0,
      } as any)
      .mockResolvedValueOnce({
        success: true,
        chunks: [
          makeChunk('https://x/load-balancer/resolution-config.md', LOAD_BALANCER_CONFIG),
        ],
        totalMatches: 1,
      } as any);

    const result = await intentRegexResolution(
      'create load balancer in Sydney',
      true,
      logger as any,
      'req-lb'
    );

    expect(result).toMatchObject({
      resolved: true,
      specification: {
        specId: 'ispec-lb-001',
      },
      constraints: {
        locationId: 'AU-NSW-SYD-DC-001',
        serviceType: 'load-balancing',
        serviceClass: 'standard',
      },
    });
    // PRD #60: same rationale as the RAN energy test above — LOAD_BALANCER_CONFIG's
    // inline "locations" JSON override has no KB Metadata for this locationId,
    // and its own defaults block doesn't declare locationType/geographicScope,
    // so this correctly falls through to the generic base default rather
    // than the old hardcoded '-DC-' -> 'datacenter'/'metro' guess.
    expect((result.requestBody as any).expression.expressionValue.context.constraints.location).toEqual({
      locationId: 'AU-NSW-SYD-DC-001',
      locationType: 'site',
      geographicScope: 'regional',
    });
  });

  // ── load-balancing access-technology vocabulary ─────────────────────────
  // "wireless" (and its common "wireles" single-s typo) normalizes to `5G`
  // — the only wireless-capable value in this domain's enum (5G | fibre |
  // ethernet). "private wireless"/"fixed wireless" contain that same
  // "wireless" alias but name technologies this domain's enum has no value
  // for, so the KB declares them in a sibling
  // preferredAccessTechnologyExclusions list (see
  // parseAccessTechExclusionsFromKB) rather than letting them fall through
  // to the bare "wireless" alias.
  describe('load-balancing "wireless" access-technology synonym', () => {
    function mockLoadBalancerOnlyKb() {
      vi.mocked(searchKnowledgeBase)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/load-balancer/resolution-config.md', LOAD_BALANCER_CONFIG)],
          totalMatches: 1,
        } as any)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/load-balancer/spec-identity-catalogue.md', LOAD_BALANCER_SPEC)],
          totalMatches: 1,
        } as any)
        .mockResolvedValueOnce({ success: true, chunks: [], totalMatches: 0 } as any)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/load-balancer/resolution-config.md', LOAD_BALANCER_CONFIG)],
          totalMatches: 1,
        } as any);
    }

    test('normalizes "wireless" to the 5G enum value', async () => {
      mockLoadBalancerOnlyKb();

      const result = await intentRegexResolution(
        'create load balancer in Sydney with a wireless connection',
        true,
        logger as any,
        'req-lb-wireless'
      );

      expect(result.resolved).toBe(true);
      const context = (result.requestBody as any).expression.expressionValue.context;
      expect(context.preferences).toEqual({ preferredAccessTechnology: '5G' });
    });

    test('normalizes "wireles" (typo) to the 5G enum value', async () => {
      mockLoadBalancerOnlyKb();

      const result = await intentRegexResolution(
        'create load balancer in Sydney with a wireles connection',
        true,
        logger as any,
        'req-lb-wireles-typo'
      );

      expect(result.resolved).toBe(true);
      const context = (result.requestBody as any).expression.expressionValue.context;
      expect(context.preferences).toEqual({ preferredAccessTechnology: '5G' });
    });

    // Was a known, accepted regression from moving off the old hardcoded
    // regex rules (which used a negative lookahead —
    // `(?<!private\s)(?<!fixed\s)` — to exclude these two phrases) to flat
    // KB-declared aliases, which couldn't express that exclusion on their
    // own. "private wireless" and "fixed wireless" describe technologies
    // this domain's enum has no matching value for (a dedicated private
    // network, and fixed-radio access respectively) — the KB's
    // preferredAccessTechnologyExclusions sibling list restores the
    // exclusion (parseAccessTechExclusionsFromKB /
    // extractAccessTechnology), so they must resolve with NO
    // preferredAccessTechnology preference instead of matching the bare
    // "wireless" alias they contain.
    test('excludes "private wireless" from the bare "wireless" alias (no preference)', async () => {
      mockLoadBalancerOnlyKb();

      const result = await intentRegexResolution(
        'create load balancer in Sydney over private wireless',
        true,
        logger as any,
        'req-lb-private-wireless'
      );

      expect(result.resolved).toBe(true);
      const context = (result.requestBody as any).expression.expressionValue.context;
      expect(context.preferences).toBeUndefined();
    });

    test('excludes "fixed wireless" from the bare "wireless" alias (no preference)', async () => {
      mockLoadBalancerOnlyKb();

      const result = await intentRegexResolution(
        'create load balancer in Sydney over fixed wireless',
        true,
        logger as any,
        'req-lb-fixed-wireless'
      );

      expect(result.resolved).toBe(true);
      const context = (result.requestBody as any).expression.expressionValue.context;
      expect(context.preferences).toBeUndefined();
    });

    // An exclusion is a statement about the intent text naming a technology
    // outside this domain's enum, so it only holds for a real \b-bounded
    // phrase occurrence. "private wirelessnetwork" contains the exclusion's
    // characters but has no trailing word boundary, so it must NOT be
    // excluded — the ordinary "wireless" alias still applies and resolves to
    // 5G. Mirrors the same boundary guarantee already pinned for the AI-value
    // guard (textMatchesAccessTechExclusion) in intent-resolution-merge.test.ts.
    test('does not exclude an embedded, non-boundary "private wireless" occurrence', async () => {
      mockLoadBalancerOnlyKb();

      const result = await intentRegexResolution(
        'create load balancer in Sydney over private wirelessnetwork',
        true,
        logger as any,
        'req-lb-private-wirelessnetwork'
      );

      expect(result.resolved).toBe(true);
      const context = (result.requestBody as any).expression.expressionValue.context;
      expect(context.preferences).toEqual({ preferredAccessTechnology: '5G' });
    });

    // Exclusion precedence must not depend on findBestAliasMatch's scoring
    // order. Here "wired backhaul" (an ordinary alias) has the same word
    // count as the "private wireless" exclusion and appears earlier, so it
    // would out-score the exclusion in a shared scoring pass — the exclusion
    // must still suppress the preference outright.
    test('exclusion wins over a higher-scoring ordinary alias match', async () => {
      vi.mocked(searchKnowledgeBase)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/load-balancer/resolution-config.md', LOAD_BALANCER_SCORE_ORDER_CONFIG)],
          totalMatches: 1,
        } as any)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/load-balancer/spec-identity-catalogue.md', LOAD_BALANCER_SPEC)],
          totalMatches: 1,
        } as any)
        .mockResolvedValueOnce({ success: true, chunks: [], totalMatches: 0 } as any)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/load-balancer/resolution-config.md', LOAD_BALANCER_SCORE_ORDER_CONFIG)],
          totalMatches: 1,
        } as any);

      const result = await intentRegexResolution(
        'create load balancer in Sydney with wired backhaul over private wireless',
        true,
        logger as any,
        'req-lb-exclusion-vs-score-order'
      );

      expect(result.resolved).toBe(true);
      const context = (result.requestBody as any).expression.expressionValue.context;
      expect(context.preferences).toBeUndefined();
    });
  });

  // ── Per-domain preferredAccessTechnology enum coverage ──────────────────
  // Each domain's own resolution-config.md declares its own valid tech
  // vocabulary via a KB "preferredAccessTechnology" alias block (see
  // parseAccessTechAliasesFromKB in intent-resolution.ts) — these were
  // previously untested at the regex-extraction level for ran-energy,
  // fixed-connectivity, and mobile-connectivity (only surgical-slice and
  // load-balancing had coverage here).
  describe('ran-energy access-technology enum', () => {
    function mockRanEnergyOnlyKb() {
      vi.mocked(searchKnowledgeBase)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/ran-energy/resolution-config.md', RAN_CONFIG)],
          totalMatches: 1,
        } as any)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/ran-energy/spec-identity-catalogue.md', RAN_SPEC)],
          totalMatches: 1,
        } as any)
        .mockResolvedValueOnce({ success: true, chunks: [], totalMatches: 0 } as any)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/ran-energy/resolution-config.md', RAN_CONFIG)],
          totalMatches: 1,
        } as any);
    }

    test('recognizes "5G"', async () => {
      mockRanEnergyOnlyKb();
      const result = await intentRegexResolution('optimize RAN energy in Sydney over 5G', true, logger as any, 'req-ran-5g');
      expect(result.resolved).toBe(true);
      const context = (result.requestBody as any).expression.expressionValue.context;
      expect(context.preferences).toEqual({ preferredAccessTechnology: '5G' });
    });

    test('recognizes "fiber" and normalizes to "fibre"', async () => {
      mockRanEnergyOnlyKb();
      const result = await intentRegexResolution('optimize RAN energy in Sydney over fiber', true, logger as any, 'req-ran-fiber');
      expect(result.resolved).toBe(true);
      const context = (result.requestBody as any).expression.expressionValue.context;
      expect(context.preferences).toEqual({ preferredAccessTechnology: 'fibre' });
    });

    test('omits preferences for a technology outside this domain\'s enum', async () => {
      mockRanEnergyOnlyKb();
      const result = await intentRegexResolution('optimize RAN energy in Sydney over satellite', true, logger as any, 'req-ran-satellite');
      expect(result.resolved).toBe(true);
      const context = (result.requestBody as any).expression.expressionValue.context;
      expect(context.preferences).toBeUndefined();
    });
  });

  describe('fixed-connectivity access-technology enum', () => {
    function mockFixedConnectivityOnlyKb() {
      vi.mocked(searchKnowledgeBase)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/fixed-connectivity/resolution-config.md', FIXED_CONNECTIVITY_CONFIG)],
          totalMatches: 1,
        } as any)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/fixed-connectivity/spec-identity-catalogue.md', FIXED_CONNECTIVITY_SPEC)],
          totalMatches: 1,
        } as any)
        .mockResolvedValueOnce({ success: true, chunks: [], totalMatches: 0 } as any)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/fixed-connectivity/resolution-config.md', FIXED_CONNECTIVITY_CONFIG)],
          totalMatches: 1,
        } as any);
    }

    test.each([
      ['5G FWA', '5G FWA'],
      ['FTTP', 'FTTP'],
      ['FTTH', 'FTTH'],
      ['fixed wireless', 'FWA'],
      ['NBN', 'NBN'],
      ['fibre', 'fibre'],
    ])('recognizes "%s"', async (phrase, expected) => {
      mockFixedConnectivityOnlyKb();
      const result = await intentRegexResolution(
        `provision fixed connectivity in Sydney over ${phrase}`,
        true,
        logger as any,
        `req-fixed-${expected}`
      );
      expect(result.resolved).toBe(true);
      const context = (result.requestBody as any).expression.expressionValue.context;
      expect(context.preferences).toEqual({ preferredAccessTechnology: expected });
    });

    test('omits preferences for a technology outside this domain\'s enum', async () => {
      mockFixedConnectivityOnlyKb();
      const result = await intentRegexResolution('provision fixed connectivity in Sydney over satellite', true, logger as any, 'req-fixed-satellite');
      expect(result.resolved).toBe(true);
      const context = (result.requestBody as any).expression.expressionValue.context;
      expect(context.preferences).toBeUndefined();
    });
  });

  describe('mobile-connectivity access-technology enum', () => {
    function mockMobileConnectivityOnlyKb() {
      vi.mocked(searchKnowledgeBase)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/mobile-connectivity/resolution-config.md', MOBILE_CONNECTIVITY_CONFIG)],
          totalMatches: 1,
        } as any)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/mobile-connectivity/spec-identity-catalogue.md', MOBILE_CONNECTIVITY_SPEC)],
          totalMatches: 1,
        } as any)
        .mockResolvedValueOnce({ success: true, chunks: [], totalMatches: 0 } as any)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/mobile-connectivity/resolution-config.md', MOBILE_CONNECTIVITY_CONFIG)],
          totalMatches: 1,
        } as any);
    }

    test.each([
      ['5G SA', '5G SA'],
      ['5G', '5G'],
      ['4G', '4G'],
      ['LTE-M', 'LTE-M'],
      ['LTE', 'LTE'],
      ['NB-IoT', 'NB-IoT'],
      ['Cat-M', 'Cat-M'],
      ['eSIM', 'eSIM'],
      ['multi-SIM', 'multi-SIM'],
    ])('recognizes "%s"', async (phrase, expected) => {
      mockMobileConnectivityOnlyKb();
      const result = await intentRegexResolution(
        `arrange mobile connectivity in Sydney over ${phrase}`,
        true,
        logger as any,
        `req-mobile-${expected}`
      );
      expect(result.resolved).toBe(true);
      const context = (result.requestBody as any).expression.expressionValue.context;
      expect(context.preferences).toEqual({ preferredAccessTechnology: expected });
    });

    test('omits preferences for a technology outside this domain\'s enum', async () => {
      mockMobileConnectivityOnlyKb();
      const result = await intentRegexResolution('arrange mobile connectivity in Sydney over satellite', true, logger as any, 'req-mobile-satellite');
      expect(result.resolved).toBe(true);
      const context = (result.requestBody as any).expression.expressionValue.context;
      expect(context.preferences).toBeUndefined();
    });
  });

  // ── Multi-domain ambiguity rejection (commit c59c7c7) ───────────────────
  // When the intent names two services that each match a domain alias exactly
  // (confidence 1.0), II MS cannot recover the user's true intent from the
  // structured request. The regex path must reject rather than guess.
  describe('multi-domain ambiguity', () => {
    test('rejects when two domains each match an alias exactly', async () => {
      vi.mocked(searchKnowledgeBase)
        .mockResolvedValueOnce({
          success: true,
          chunks: [
            makeChunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG),
            makeChunk('https://x/load-balancer/resolution-config.md', LOAD_BALANCER_CONFIG),
          ],
          totalMatches: 2,
        } as any)
        .mockResolvedValueOnce({
          success: true,
          chunks: [
            makeChunk('https://x/surgical-slice/spec-identity-catalogue.md', SURGICAL_SPEC),
            makeChunk('https://x/load-balancer/spec-identity-catalogue.md', LOAD_BALANCER_SPEC),
          ],
          totalMatches: 2,
        } as any)
        .mockResolvedValueOnce({ success: true, chunks: [], totalMatches: 0 } as any)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG)],
          totalMatches: 1,
        } as any);

      // "surgical slice" → surgical-connectivity (1.0); "load balancer" → load-balancing (1.0)
      const result = await intentRegexResolution(
        'create surgical slice and load balancer in Sydney',
        true,
        logger as any,
        'req-ambiguous'
      );

      // Must refine, not pick a winner. No spec/constraints are emitted, but
      // the competing candidates ARE surfaced so a caller can apply its own
      // policy instead of being trapped behind a boolean.
      expect(result).toMatchObject({
        resolved: false,
        refinementNeeded: true,
        ambiguous: true,
        guidance: expect.stringContaining('multiple services'),
        candidates: expect.arrayContaining([
          expect.objectContaining({ serviceType: 'surgical-connectivity', confidence: 1 }),
          expect.objectContaining({ serviceType: 'load-balancing', confidence: 1 }),
        ]),
      });
      expect(result.candidates).toHaveLength(2);
      // Guidance is derived from the matched candidates, not a hardcoded list
      expect(result.guidance).toContain('surgical-connectivity');
      expect(result.guidance).toContain('load-balancing');
      expect(result.specification).toBeUndefined();
      expect(result.constraints).toBeUndefined();
    });

    // Reproduces a live bug found via manual testing: a domain's
    // defaults.serviceType (parsed by parseDefaultsFromConfig scanning
    // whatever KB text chunks happen to be retrieved for that domain) is not
    // always available — confirmed live that the specific chunk containing
    // the "defaults" JSON block can rank just outside a semantic search's
    // top-K cutoff (an approximate-search boundary case, not a code bug) even
    // though the domain's "serviceTypes" alias mapping — which is what
    // actually qualified this domain as a match in the first place — is
    // fully available. Before the fix, this candidate's serviceType came
    // back as '' and the guidance text read "matches multiple services (,
    // load-balancing)" instead of naming both services.
    test('candidate serviceType comes from the matched alias even when the domain defaults chunk is missing', async () => {
      const SURGICAL_CONFIG_NO_DEFAULTS = `
{
  "resolutionConfig": {
    "entityAliases": {
      "locations": {
        "Sydney": "AU-NSW-SYD-HOSP-001"
      },
      "serviceTypes": {
        "surgical slice": "surgical-connectivity"
      }
    }
  }
}
`;

      vi.mocked(searchKnowledgeBase)
        .mockResolvedValueOnce({
          success: true,
          chunks: [
            // Only the alias-mapping chunk was retrieved for surgical-slice —
            // simulates the real KB search missing the chunk with "defaults".
            makeChunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG_NO_DEFAULTS),
            makeChunk('https://x/load-balancer/resolution-config.md', LOAD_BALANCER_CONFIG),
          ],
          totalMatches: 2,
        } as any)
        .mockResolvedValueOnce({
          success: true,
          chunks: [
            makeChunk('https://x/surgical-slice/spec-identity-catalogue.md', SURGICAL_SPEC),
            makeChunk('https://x/load-balancer/spec-identity-catalogue.md', LOAD_BALANCER_SPEC),
          ],
          totalMatches: 2,
        } as any)
        .mockResolvedValueOnce({ success: true, chunks: [], totalMatches: 0 } as any)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG_NO_DEFAULTS)],
          totalMatches: 1,
        } as any);

      const result = await intentRegexResolution(
        'create surgical slice and load balancer in Sydney',
        true,
        logger as any,
        'req-missing-defaults-chunk'
      );

      expect(result.ambiguous).toBe(true);
      expect(result.candidates).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ domainKey: 'surgical-slice', serviceType: 'surgical-connectivity' }),
        ])
      );
      expect(result.guidance).toContain('surgical-connectivity');
      expect(result.guidance).not.toContain('(, ');
    });

    test('honours a caller-supplied threshold (configurable policy)', async () => {
      vi.mocked(searchKnowledgeBase)
        .mockResolvedValueOnce({
          success: true,
          chunks: [
            makeChunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG),
            makeChunk('https://x/load-balancer/resolution-config.md', LOAD_BALANCER_CONFIG),
          ],
          totalMatches: 2,
        } as any)
        .mockResolvedValueOnce({
          success: true,
          chunks: [
            makeChunk('https://x/surgical-slice/spec-identity-catalogue.md', SURGICAL_SPEC),
            makeChunk('https://x/load-balancer/spec-identity-catalogue.md', LOAD_BALANCER_SPEC),
          ],
          totalMatches: 2,
        } as any)
        .mockResolvedValueOnce({ success: true, chunks: [], totalMatches: 0 } as any)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG)],
          totalMatches: 1,
        } as any);

      // Same dual-exact intent, but a threshold above the max confidence (1.0)
      // means no match counts toward ambiguity → it resolves instead of refining.
      const result = await intentRegexResolution(
        'create surgical slice and load balancer in Sydney',
        true,
        logger as any,
        'req-policy',
        { highConfidenceThreshold: 1.01 }
      );

      expect(result.ambiguous).toBeUndefined();
      expect(result.resolved).toBe(true);
    });

    // Documents the binary nature of scoreAliasMatch and the resulting
    // divergence from the AI path. The AI prompt instructs the model to refine
    // "surgical slice with load balancing", but the regex path only counts
    // EXACT word-boundary alias hits: "load balancing" is not an LB alias
    // ("load balancer"/"LB"), so only surgical matches (1.0) and the intent
    // resolves instead of refining. If LB aliases later cover the gerund form,
    // this test should flip to expecting refinement.
    test('near-miss phrasing of a second domain does NOT trigger ambiguity', async () => {
      vi.mocked(searchKnowledgeBase)
        .mockResolvedValueOnce({
          success: true,
          chunks: [
            makeChunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG),
            makeChunk('https://x/load-balancer/resolution-config.md', LOAD_BALANCER_CONFIG),
          ],
          totalMatches: 2,
        } as any)
        .mockResolvedValueOnce({
          success: true,
          chunks: [
            makeChunk('https://x/surgical-slice/spec-identity-catalogue.md', SURGICAL_SPEC),
            makeChunk('https://x/load-balancer/spec-identity-catalogue.md', LOAD_BALANCER_SPEC),
          ],
          totalMatches: 2,
        } as any)
        .mockResolvedValueOnce({ success: true, chunks: [], totalMatches: 0 } as any)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG)],
          totalMatches: 1,
        } as any);

      const result = await intentRegexResolution(
        'provision surgical slice with load balancing in Sydney',
        true,
        logger as any,
        'req-nearmiss'
      );

      expect(result).toMatchObject({
        resolved: true,
        specification: { specId: 'ispec-hss-001' },
        constraints: { serviceType: 'surgical-connectivity' },
      });
      expect(result.refinementNeeded).toBeUndefined();
    });
  });

  // ── Location preposition extraction ─────────────────────────────────────
  // "on" is a locative preposition. The domain ("surgical slice") matches
  // fine; the failure mode being fixed was that "on the moon" extracted no
  // location phrase and hard-failed with LOCATION_NOT_PROVIDED. With "on"
  // supported, the phrase is extracted and flows through at 0.85 — judging
  // whether "the moon" is a real location is II MS's job, not NLP's.
  describe('location preposition "on"', () => {
    test('extracts a place after "on" and flows through instead of failing', async () => {
      vi.mocked(searchKnowledgeBase)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG)],
          totalMatches: 1,
        } as any)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/surgical-slice/spec-identity-catalogue.md', SURGICAL_SPEC)],
          totalMatches: 1,
        } as any)
        .mockResolvedValueOnce({ success: true, chunks: [], totalMatches: 0 } as any)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG)],
          totalMatches: 1,
        } as any);

      const result = await intentRegexResolution(
        'create surgical slice on the moon',
        true,
        logger as any,
        'req-on-moon'
      );

      // Resolves (does NOT return LOCATION_NOT_PROVIDED); the unknown location
      // is preserved verbatim and flagged at 0.85 for downstream validation.
      expect(result).toMatchObject({
        resolved: true,
        specification: { specId: 'ispec-hss-001' },
        constraints: { serviceType: 'surgical-connectivity', locationId: 'the moon' },
        entityConfidence: { location: 0.85, locationStatus: 'unverified' },
      });
      expect(result.errors).toBeUndefined();
    });

    // Regression guard: "for" must NOT be treated as a locative preposition.
    // If it were, "...for emergency response in Sydney" would extract
    // "emergency response in Sydney" as the location instead of "Sydney".
    test('does not treat "for" as a locative preposition', async () => {
      vi.mocked(searchKnowledgeBase)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG)],
          totalMatches: 1,
        } as any)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/surgical-slice/spec-identity-catalogue.md', SURGICAL_SPEC)],
          totalMatches: 1,
        } as any)
        .mockResolvedValueOnce({ success: true, chunks: [], totalMatches: 0 } as any)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG)],
          totalMatches: 1,
        } as any);

      const result = await intentRegexResolution(
        'create surgical slice for emergency response in Sydney',
        true,
        logger as any,
        'req-for'
      );

      // Location is the KB-matched "Sydney", not the "for ..." phrase.
      expect(result.resolved).toBe(true);
      expect(result.constraints?.locationId).toBe('AU-NSW-SYD-HOSP-001');
      expect(result.entityConfidence?.location).toBe(1.0);
      expect(result.entityConfidence?.locationStatus).toBe('grounded');
    });
  });

  // ── Shared location-registry.md must resolve across domain buckets ──────
  // Reproduces a live bug found via manual testing: the real KB layout keeps
  // location aliases in a single top-level location-registry.md (referenced
  // by every domain's resolution-config.md as "see location-registry.md for
  // all available locations"), not embedded per-domain like the fixtures
  // above. extractDomainKeyFromUri buckets that file into its own pseudo-
  // domain ("nlp-kb", the parent directory) since it has no domain
  // subdirectory — completely separate from "surgical-slice". Because
  // buildDomainContexts scoped locationAliases to each domain's own bucketed
  // text, the selected "surgical-slice" domain's locationAliases never
  // included anything from location-registry.md — regex could NEVER resolve
  // any location correctly, 100% reproducible, regardless of AI variance.
  describe('shared location-registry.md across domain buckets', () => {
    const LOCATION_REGISTRY = `
## Sydney Hospital

**ID:** \`AU-NSW-SYD-HOSP-001\`

### Aliases
- sydney
- sydney hospital
`;

    test('resolves a location defined in a separately-bucketed location-registry.md', async () => {
      vi.mocked(searchKnowledgeBase)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/nlp-kb/surgical-slice/resolution-config.md', SURGICAL_CONFIG)],
          totalMatches: 1,
        } as any)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/nlp-kb/surgical-slice/spec-identity-catalogue.md', SURGICAL_SPEC)],
          totalMatches: 1,
        } as any)
        .mockResolvedValueOnce({ success: true, chunks: [], totalMatches: 0 } as any)
        // location-registry.md lives directly under nlp-kb/ (no domain subdirectory)
        // — extractDomainKeyFromUri buckets it as domain "nlp-kb", distinct from
        // "surgical-slice" (second-to-last path segment).
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/nlp-kb/location-registry.md', LOCATION_REGISTRY)],
          totalMatches: 1,
        } as any);

      const result = await intentRegexResolution(
        'create surgical slice in Sydney Hospital with 99.99% availability',
        true,
        logger as any,
        'req-shared-location'
      );

      expect(result.resolved).toBe(true);
      expect(result.constraints?.locationId).toBe('AU-NSW-SYD-HOSP-001');
      expect(result.entityConfidence?.location).toBe(1.0);
    });
  });

  // ── Spec-pattern fallback must not trigger cross-domain ambiguity ───────
  // Reproduces a live bug: "create surgical slice ... over 5G" was flagged
  // ambiguous even though "5g" is registered in exactly one domain (not a
  // literal alias collision). Root cause: when a domain has no direct
  // serviceTypes alias hit, selectDomainContext falls back to the spec
  // catalogue's Query Patterns table (findBestSpecPatternMatch), which is a
  // coarser signal meant to identify a spec once a domain is already known —
  // but it was being weighted equally with a direct serviceTypes alias hit
  // for ambiguity purposes. A bare, generic Query Pattern token ("5G") could
  // then make an unrelated domain look like a confidently-competing match.
  // Fix: only a direct serviceTypes alias hit counts toward ambiguity; the
  // spec-pattern fallback still works for resolving bestMatch as before.
  describe('spec-pattern fallback does not trigger ambiguity', () => {
    const MOBILE_CONFIG = `
{
  "resolutionConfig": {
    "defaults": { "serviceType": "mobile-broadband", "priority": "standard" },
    "entityAliases": {
      "locations": { "Sydney": "AU-NSW-SYD-REG-001" },
      "serviceTypes": { "mobile broadband": "mobile-broadband", "5G data": "mobile-broadband" }
    }
  }
}
`;
    const MOBILE_SPEC = `
| mobile connectivity, mobile broadband, 5G, 4G | ispec-mc-001 | mobile-connectivity-spec | https://example.com/mc | 1.0 |
`;

    test('a bare spec-pattern-only match ("5g") does not make surgical slice ambiguous', async () => {
      vi.mocked(searchKnowledgeBase)
        .mockResolvedValueOnce({
          success: true,
          chunks: [
            makeChunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG),
            makeChunk('https://x/mobile-connectivity/resolution-config.md', MOBILE_CONFIG),
          ],
          totalMatches: 2,
        } as any)
        .mockResolvedValueOnce({
          success: true,
          chunks: [
            makeChunk('https://x/surgical-slice/spec-identity-catalogue.md', SURGICAL_SPEC),
            makeChunk('https://x/mobile-connectivity/spec-identity-catalogue.md', MOBILE_SPEC),
          ],
          totalMatches: 2,
        } as any)
        .mockResolvedValueOnce({ success: true, chunks: [], totalMatches: 0 } as any)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG)],
          totalMatches: 1,
        } as any);

      const result = await intentRegexResolution(
        'create surgical slice in Sydney Hospital with 99.99% availability, 5ms latency, over 5G',
        true,
        logger as any,
        'req-5g-fallback'
      );

      expect(result.ambiguous).toBeUndefined();
      expect(result.refinementNeeded).toBeUndefined();
      expect(result).toMatchObject({
        resolved: true,
        specification: { specId: 'ispec-hss-001' },
        constraints: { serviceType: 'surgical-connectivity' },
      });
    });

    // Direct serviceTypes alias hits in BOTH domains must still trigger
    // ambiguity as before — this fix only narrows what counts, it doesn't
    // disable ambiguity detection.
    test('still flags ambiguity when both domains match via direct serviceTypes aliases', async () => {
      vi.mocked(searchKnowledgeBase)
        .mockResolvedValueOnce({
          success: true,
          chunks: [
            makeChunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG),
            makeChunk('https://x/mobile-connectivity/resolution-config.md', MOBILE_CONFIG),
          ],
          totalMatches: 2,
        } as any)
        .mockResolvedValueOnce({
          success: true,
          chunks: [
            makeChunk('https://x/surgical-slice/spec-identity-catalogue.md', SURGICAL_SPEC),
            makeChunk('https://x/mobile-connectivity/spec-identity-catalogue.md', MOBILE_SPEC),
          ],
          totalMatches: 2,
        } as any)
        .mockResolvedValueOnce({ success: true, chunks: [], totalMatches: 0 } as any)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG)],
          totalMatches: 1,
        } as any);

      const result = await intentRegexResolution(
        'create surgical slice and mobile broadband in Sydney',
        true,
        logger as any,
        'req-both-direct'
      );

      expect(result.ambiguous).toBe(true);
      expect(result.candidates).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ serviceType: 'surgical-connectivity' }),
          expect.objectContaining({ serviceType: 'mobile-broadband' }),
        ])
      );
    });
  });

  // ── Alias-collision warning wiring ──────────────────────────────────────
  // The pure detector is unit-tested in service-type-registry.test.ts; this
  // verifies intentRegexResolution actually surfaces the warning on a
  // resolved result when the KB contains a cross-domain alias collision.
  describe('alias-collision warnings', () => {
    const SURGICAL_CONFIG_COLLIDE = `
{
  "resolutionConfig": {
    "defaults": { "serviceType": "surgical-connectivity", "priority": "critical" },
    "entityAliases": {
      "locations": { "Sydney": "AU-NSW-SYD-HOSP-001" },
      "serviceTypes": { "surgical slice": "surgical-connectivity", "slice": "surgical-connectivity" }
    }
  }
}
`;
    const LB_CONFIG_COLLIDE = `
{
  "resolutionConfig": {
    "defaults": { "serviceType": "load-balancing", "serviceClass": "standard" },
    "entityAliases": {
      "locations": { "Sydney": "AU-NSW-SYD-DC-001" },
      "serviceTypes": { "load balancer": "load-balancing", "slice": "load-balancing" }
    }
  }
}
`;

    test('surfaces ALIAS_COLLISION as a non-fatal warning on a resolved result', async () => {
      vi.mocked(searchKnowledgeBase)
        .mockResolvedValueOnce({
          success: true,
          chunks: [
            makeChunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG_COLLIDE),
            makeChunk('https://x/load-balancer/resolution-config.md', LB_CONFIG_COLLIDE),
          ],
          totalMatches: 2,
        } as any)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/load-balancer/spec-identity-catalogue.md', LOAD_BALANCER_SPEC)],
          totalMatches: 1,
        } as any)
        .mockResolvedValueOnce({ success: true, chunks: [], totalMatches: 0 } as any)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/load-balancer/resolution-config.md', LB_CONFIG_COLLIDE)],
          totalMatches: 1,
        } as any);

      // "load balancer" is unique to the LB domain → resolves unambiguously,
      // but "slice" collides across both domains → warning is still emitted.
      const result = await intentRegexResolution(
        'create load balancer in Sydney',
        true,
        logger as any,
        'req-collide'
      );

      expect(result.resolved).toBe(true);
      expect(result.specification?.specId).toBe('ispec-lb-001');
      expect(result.warnings?.some((w) => w.reason === 'ALIAS_COLLISION')).toBe(true);
    });
  });

  // ── Read/destructive operations must skip the create-body location gate ──
  // Reproduces a live bug found via manual MCP testing: "check the status of
  // intent <uuid>" is correctly classified by classifyOperation as
  // operationClass:'read' (getIntent), but intentRegexResolution had no
  // early-exit for read/destructive ops — unlike authorSpecDraft/
  // createSpecification above — so it fell through to the KB-search/
  // location-gate pipeline meant only for createIntent/submitExistingDraft
  // bodies, and was rejected with a spurious LOCATION_NOT_PROVIDED error even
  // though a read has no location to provide. This directly contradicts the
  // assumption already documented at the dispatch gate (handleResolveIntentTool)
  // that read/destructive operations "never go through" that pipeline.
  describe('read/destructive operations skip the location gate', () => {
    test('getIntent ("check the status of intent <uuid>") resolves without requiring a location', async () => {
      const result = await intentRegexResolution(
        'check the status of intent 958c5c98-1f83-4b53-ac83-7244fa9e4800',
        undefined,
        logger as any,
        'req-get-intent'
      );

      expect(result).toMatchObject({
        resolved: true,
        operation: {
          operation: 'getIntent',
          operationClass: 'read',
          confidence: 1,
          target: { intentId: '958c5c98-1f83-4b53-ac83-7244fa9e4800' },
        },
      });
      expect(result.errors).toBeUndefined();
      expect(result.refinementNeeded).toBeUndefined();
      // No requestBody is built for reads — they dispatch off operation.target, not a body.
      expect(result.requestBody).toBeUndefined();
      // The KB/location pipeline must never run for reads.
      expect(searchKnowledgeBase).not.toHaveBeenCalled();
    });

    test('listIntents ("list all intents") resolves without a target id or location', async () => {
      const result = await intentRegexResolution(
        'list all intents',
        undefined,
        logger as any,
        'req-list-intents'
      );

      expect(result).toMatchObject({
        resolved: true,
        operation: { operation: 'listIntents', operationClass: 'read', confidence: 1 },
      });
      expect(result.errors).toBeUndefined();
      expect(searchKnowledgeBase).not.toHaveBeenCalled();
    });

    test('deleteIntent ("delete intent <uuid>") resolves without requiring a location', async () => {
      const result = await intentRegexResolution(
        'delete intent 958c5c98-1f83-4b53-ac83-7244fa9e4800',
        undefined,
        logger as any,
        'req-delete-intent'
      );

      expect(result).toMatchObject({
        resolved: true,
        operation: {
          operation: 'deleteIntent',
          operationClass: 'destructive',
          confidence: 1,
          target: { intentId: '958c5c98-1f83-4b53-ac83-7244fa9e4800' },
        },
      });
      expect(result.errors).toBeUndefined();
      expect(searchKnowledgeBase).not.toHaveBeenCalled();
    });

    // Regression guard: the fix must not blanket-disable the location gate.
    // createIntent (and other create/conditional ops) with genuinely no
    // location must still be rejected with LOCATION_NOT_PROVIDED.
    test('createIntent with no location is still rejected with LOCATION_NOT_PROVIDED (regression)', async () => {
      vi.mocked(searchKnowledgeBase)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/load-balancer/resolution-config.md', LOAD_BALANCER_CONFIG)],
          totalMatches: 1,
        } as any)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/load-balancer/spec-identity-catalogue.md', LOAD_BALANCER_SPEC)],
          totalMatches: 1,
        } as any)
        .mockResolvedValueOnce({ success: true, chunks: [], totalMatches: 0 } as any)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/load-balancer/resolution-config.md', LOAD_BALANCER_CONFIG)],
          totalMatches: 1,
        } as any);

      const result = await intentRegexResolution(
        'create a load balancer',
        true,
        logger as any,
        'req-create-no-location'
      );

      expect(result.resolved).toBe(false);
      expect(result.errors).toEqual([
        expect.objectContaining({ code: 'VALIDATION_FAILED', reason: 'LOCATION_NOT_PROVIDED' }),
      ]);
    });

    // Bugfix 2026-07-27: the read/destructive bypass above must not be a
    // blanket "any getIntent-shaped text resolves true". classifyOperation's
    // READ_VERB regex matches generic phrasing ("what is X") for ANY X, not
    // just requests about this system's own resources — a getIntent/
    // deleteIntent with no explicit target id and no PLURAL_OR_ALL domain
    // signal (unlike "list all intents" above, which the domain-plural
    // signal exempts) is too weak a classification to trust blindly. It must
    // fall through to the same KB-search/confidence pipeline every other
    // intent gets, so nonsense unrelated to any domain still gets rejected
    // instead of resolving as a confident, dispatchable read.
    test('a bare getIntent with no target id and no domain-plural signal falls through to the KB pipeline and is rejected', async () => {
      vi.mocked(searchKnowledgeBase)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG)],
          totalMatches: 1,
        } as any)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/surgical-slice/spec-identity-catalogue.md', SURGICAL_SPEC)],
          totalMatches: 1,
        } as any)
        .mockResolvedValueOnce({ success: true, chunks: [], totalMatches: 0 } as any)
        .mockResolvedValueOnce({
          success: true,
          chunks: [makeChunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG)],
          totalMatches: 1,
        } as any);

      const result = await intentRegexResolution(
        'what is the weather in London today',
        true,
        logger as any,
        'req-weather-gibberish'
      );

      expect(result.operation).toMatchObject({ operation: 'getIntent', operationClass: 'read', reason: 'defined' });
      expect(result.resolved).toBe(false);
      // Unlike the id/listIntents cases above, this DOES reach the KB
      // pipeline — that's what lets it get rejected instead of blindly
      // resolving true.
      expect(searchKnowledgeBase).toHaveBeenCalled();
    });

    // Different shape from the read case above: 'destructive' is
    // deliberately exempt from target-narrowing (see the comment on the
    // early-return above) — DELETE_VERB is a low-false-positive pattern, so
    // a bare "delete X" with no id is still a legitimate, in-scope
    // classification, not refused the way an ambiguous "what is X" is.
    test('a bare delete phrase with no target id still resolves (destructive is exempt from target-narrowing, PR #69)', async () => {
      const result = await intentRegexResolution(
        'delete my draft',
        undefined,
        logger as any,
        'req-delete-no-id'
      );

      expect(result.resolved).toBe(true);
      expect(result.operation).toMatchObject({ operation: 'deleteIntent', operationClass: 'destructive' });
    });
  });
});

// PRD #51: classifyOperation() takes only the intent string — it never
// receives `submit` at all. intentRegexResolution() is the first layer that
// accepts both, so it's the right level to prove `submit` never influences
// operation-type classification. Uses an empty KB response throughout since
// operation classification runs independently of entity/KB resolution (see
// intentRegexResolution's own "always classify, even on resolution failure"
// comment) — nothing here depends on realistic domain KB content.
describe('intentRegexResolution — submit is orthogonal to operation classification (PRD #51)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(searchKnowledgeBase).mockResolvedValue({ success: true, chunks: [], totalMatches: 0 } as any);
  });

  test('bare noun-phrase intent produces identical operation classification regardless of submit', async () => {
    const intent = 'surgical slice in Sydney with 99.99% availability';

    const withUndefined = await intentRegexResolution(intent, undefined, logger as any, 'req-submit-undef');
    const withTrue = await intentRegexResolution(intent, true, logger as any, 'req-submit-true');
    const withFalse = await intentRegexResolution(intent, false, logger as any, 'req-submit-false');

    for (const result of [withUndefined, withTrue, withFalse]) {
      expect(result.operation?.operation).toBe('unknown');
      expect(result.operation?.confidence).toBe(0.0);
      expect(result.operation?.reason).toBe('unresolvable');
    }
    expect(withUndefined.operation).toEqual(withTrue.operation);
    expect(withUndefined.operation).toEqual(withFalse.operation);
  });

  test('explicit-verb intent is unaffected by submit either (regression)', async () => {
    const intent = 'create surgical slice in Sydney';

    const withTrue = await intentRegexResolution(intent, true, logger as any, 'req-verb-true');
    const withFalse = await intentRegexResolution(intent, false, logger as any, 'req-verb-false');

    expect(withTrue.operation?.operation).toBe('createIntent');
    expect(withFalse.operation?.operation).toBe('createIntent');
    expect(withTrue.operation?.reason).toBe('defined');
    expect(withFalse.operation?.reason).toBe('defined');
  });
});
