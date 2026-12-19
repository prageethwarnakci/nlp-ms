# NLP Dev Cluster Commands

Comprehensive curl reference for the nlp-ms NLP dev cluster.

**Base URL:** `http://nlp-ms.127.0.0.1.nip.io`  
**Auth:** `Authorization: Bearer my-secret-token`  
**Response envelope (all endpoints):**

```json
{
  "success": true|false,
  "data": { ... },
  "error": { "code": "...", "message": "..." }  // only when success=false
}
```

---

## Table of Contents

1. [NLP: Intent Resolution](#1-nlp-intent-resolution)
2. [NLP: Knowledge Base Query](#2-nlp-knowledge-base-query)
3. [NLP: Intent Dispatch](#3-nlp-intent-dispatch)
4. [Knowledge Base: Ingest](#4-knowledge-base-ingest)
5. [Knowledge Base: Search](#5-knowledge-base-search)
6. [Knowledge Base: Documents & Delete](#6-knowledge-base-documents--delete)
7. [System: Version & Tools](#7-system-version--tools)
8. [IC-MS / ID-MS Proxy](#8-ic-ms--id-ms-proxy)
9. [Full Pipeline: Resolve → Dispatch](#9-full-pipeline-resolve--dispatch)
10. [NLP: Audit Trail](#10-nlp-audit-trail)

---

## 1. NLP: Intent Resolution

### `POST /api/v1/nlp/resolutions`

Converts natural language into a structured IC-MS intent request.

#### Positive Cases

**1a. Basic resolution — surgical slice with targets**

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/resolutions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{
    "intent": "create surgical slice in Sydney Hospital with 99.99% availability and 5ms latency"
  }' | jq .
```

Expected: `resolved: true`, spec/catalogue matched, `dispatch.ready: true` with confirmation token.

---

**1b. Load balancer with abbreviation**

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/resolutions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{
    "intent": "provision LB in Sydney DC with 99.99% availability",
    "submit": true
  }' | jq .
```

Expected: "LB" resolved to `load-balancing`, location resolved to Sydney DC.

---

**1c. Draft intent (via NLP keyword)**

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/resolutions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{
    "intent": "save as draft: surgical slice in Sydney"
  }' | jq .
```

Expected: `draftDetectedInNLP: true`, `requestBody.submit: false`.

---

**1d. Draft intent (via explicit submit flag)**

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/resolutions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{
    "intent": "surgical slice in Sydney with 99.99% availability",
    "submit": false
  }' | jq .
```

Expected: `requestBody.submit: false`, no `draftDetectedInNLP` (draft came from API flag).

---

**1e. With sessionId for correlation**

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/resolutions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{
    "intent": "create load balancer in Sydney with 99.99% availability",
    "sessionId": "my-session-001"
  }' | jq .
```

Expected: `sessionId: "my-session-001"` echoed in response.

---

#### Negative Cases

**1f. Intent too brief (< 5 characters)**

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/resolutions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{
    "intent": "surgical"
  }' | jq .
```

Expected: `resolved: false`, `refinementNeeded: true`, guidance message.

---

**1g. Missing location**

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/resolutions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{
    "intent": "create surgical slice with 99.99% availability"
  }' | jq .
```

Expected: error `LOCATION_NOT_PROVIDED`.

---

**1h. Empty body / missing required field**

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/resolutions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{}' | jq .
```

Expected: `resolved: false`, error about missing/empty intent.

---

**1i. Empty intent string**

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/resolutions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{
    "intent": ""
  }' | jq .
```

Expected: `resolved: false`, `refinementNeeded: true`, guidance to be more specific.

---

**1j. Intent matching unknown domain (KB empty)**

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/resolutions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{
    "intent": "create a quantum entanglement tunnel in Tokyo"
  }' | jq .
```

Expected: `resolved: false`, error `KB_UNAVAILABLE` or `SPEC_NOT_FOUND`.

---

**1k. Ambiguous intent — matches multiple domains**

> Note: the previous example ("create a slice in Sydney") no longer produces
> ambiguity — with 5 domains now in the default KB set (see note before 1p),
> a bare "slice" simply fails to match any spec (`SPEC_NOT_FOUND`) instead.
> "mobile broadband" reliably reproduces the ambiguous case (also see 1r's
> note); swapped in below. Verified live on 2026-07-09.

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/resolutions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{
    "intent": "arrange mobile broadband in Sydney"
  }' | jq .
```

Expected: `ambiguous: true`, `refinementNeeded: true`, `candidates` array with competing domains (`mobile-connectivity`'s `mobile-broadband` vs `fixed-connectivity`'s `fixed-broadband`, both matched at confidence 1).

> **PRD #68 (2026-07-28) note:** the hard-block outcome above only occurs
> when *both* the deterministic and AI paths independently flag this collision as
> ambiguous. If only one path does (the other resolves confidently to a
> single service), the response is now `resolved: true` with a
> `DOMAIN_AMBIGUITY_DIVERGENCE` warning and `dispatch.ready: false` instead
> — see [nlp-natural-language-guide.md's "Ambiguous requests"
> section](nlp-natural-language-guide.md#ambiguous-requests) for that shape.
> Not re-verified live against this specific example as part of this doc
> update (no cluster available in this session) — documenting the branch
> logic, not a fresh live run.

---

**1l. Malformed body (not JSON)**

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/resolutions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d 'this is not json' | jq .
```

Expected: HTTP 400, `INVALID_REQUEST`.

**Bug found and fixed during this refresh (2026-07-09):** this endpoint was returning HTTP 500 `INTERNAL_ERROR` for any malformed JSON body across the *entire* REST API, not just this route — `JSON.parse` failures in the shared body-parsing code (`src/interfaces/mcp.ts`) were re-thrown uncaught instead of mapped to a 400. Fixed by catching `SyntaxError` explicitly and returning `400 INVALID_REQUEST`; verified via a tightened integration test (`tests/integration/tools/intent-edge-cases-2.test.ts`, "returns 400 INVALID_REQUEST for malformed JSON body" — previously asserted only `>= 400`, which is why a 500 slipped through unnoticed).

---

**1m. No auth header**

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/resolutions \
  -H "Content-Type: application/json" \
  -d '{
    "intent": "create surgical slice in Sydney"
  }' | jq .
```

Expected: HTTP 401 or 403, unauthorized.

---

#### Access Technology Preference (`preferredAccessTechnology`)

`preferences.preferredAccessTechnology` is a strict downstream enum — exactly `"5G"` | `"fibre"` | `"private-wireless"` (ID-MS schema, `additionalProperties: false`). Recognized phrasing normalizes to one of these three; anything else is dropped rather than passed through as an invalid value.

**1n. Recognized access technology (5G)**

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/resolutions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{
    "intent": "create surgical slice in Sydney Hospital with 99.99% availability over 5G"
  }' | jq '.data.result.requestBody.expression.expressionValue.context.preferences'
```

Actual output (captured):
```json
{
  "preferredAccessTechnology": "5G"
}
```

Also recognized: `"fibre"`/`"fiber"` → `"fibre"`; `"dedicated"`/`"private wireless"` → `"private-wireless"`.

---

**1o. Unrecognized access technology phrase (does not invent a value)**

> Note: "fixed link" and "wired connection" were used as unrecognized-phrase
> examples here previously, but the KB (examples/knowledgebase/im submodule)
> has since added both as recognized `fibre` synonyms. Use a phrase with no
> KB alias at all (e.g. "beamed connection", "ethernet") to demonstrate this.

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/resolutions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{
    "intent": "create surgical slice in Sydney Hospital with 99.99% availability with a beamed connection"
  }' | jq '.data.result.requestBody.expression.expressionValue.context.preferences'
```

Actual output (captured):
```json
null
```

Expected: no `preferredAccessTechnology` key present — `preferences` is omitted entirely (captured as `null` via jq), or occasionally an empty `{}` depending on whether the AI's response included an empty `preferences` object. Both are correct; what matters is that a genuinely unrecognized phrase never produces an invalid enum value like `"beamed"` or `"beamed connection"` itself. "ethernet" is another currently-unrecognized example.

---

#### Access Technology Preference — other domains

`preferredAccessTechnology`'s valid enum is **domain-specific** — each resolved `serviceType` has its own vocabulary (see `ACCESS_TECHNOLOGY_RULES` in `src/tools/intent-resolution.ts`). All outputs below were re-captured live against the dev cluster on 2026-07-09.

`fixed-connectivity` and `mobile-connectivity` are now ingested by the dev cluster's default KB set — `examples/knowledgebase/git-knowledge-source.yaml` syncs all of `baseline/nlp-kb/**/*.md`, which includes all 5 domains (`surgical-slice`, `load-balancer`, `ran-energy`, `fixed-connectivity`, `mobile-connectivity`). No manual ingestion step is needed to reproduce 1p/1q/1r; the manual-ingest workaround previously documented here is no longer required.

**Cross-domain side effect:** because `fixed-connectivity` is now always present, the word "fiber"/"fibre" appearing *anywhere* in an intent (even in a `ran-energy` example's service description) can now collide with `fixed-connectivity`'s `fixed-broadband` service-type alias and produce `ambiguous: true` instead of a clean resolution. The examples below use base phrases that avoid this collision.

**1p. RAN energy optimisation (`5G` | `fibre`)**

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/resolutions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{
    "intent": "optimize RAN energy in Sydney metro over 5G"
  }' | jq '.data.result.requestBody.expression.expressionValue.context.preferences'
```

Actual output (captured):
```json
{
  "preferredAccessTechnology": "5G"
}
```

| Phrase | Captured result |
|---|---|
| "over 5G" | `{"preferredAccessTechnology": "5G"}` |
| "over fiber" / "over fibre" | `ambiguous: true` — now collides with `fixed-connectivity`'s `fixed-broadband` (matched via the bare word "fiber"). No longer resolves cleanly to `ran-energy-optimisation`. |
| "over satellite" (unrecognized) | `preferences` absent (`null`) — resolves fine since "satellite" doesn't collide with anything |

---

**1q. Fixed connectivity (`5G FWA` \| `FTTP` \| `FTTH` \| `FWA` \| `NBN` \| `fibre`)**

> Note: the base phrase below uses "provision broadband in Sydney" rather
> than the previously-documented "provision fiber broadband in Sydney" — the
> word "fiber" in the base phrase was bleeding into technology-preference
> extraction regardless of the "over X" suffix (e.g. it made "over satellite"
> incorrectly return `fibre`). Confirmed reproducible on 2026-07-09.

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/resolutions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{
    "intent": "provision broadband in Sydney over FTTP"
  }' | jq '.data.result.requestBody.expression.expressionValue.context.preferences'
```

Actual output (captured):
```json
{
  "preferredAccessTechnology": "FTTP"
}
```

| Phrase | serviceType resolved | Captured result |
|---|---|---|
| "over 5G FWA" | fixed-broadband | `{"preferredAccessTechnology": "5G FWA"}` |
| "over FTTP" | fixed-broadband | `{"preferredAccessTechnology": "FTTP"}` |
| "over FTTH" | fixed-broadband | `{"preferredAccessTechnology": "FTTH"}` |
| "over FWA" (bare) | fixed-broadband | `{"preferredAccessTechnology": "FWA"}` |
| "over NBN" | fixed-broadband | `{"preferredAccessTechnology": "NBN"}` |
| "over fibre" | fixed-broadband | `{"preferredAccessTechnology": "fibre"}` |
| "over satellite" (unrecognized) | fixed-broadband | `preferences` absent (`null`) |

Note: `business-ethernet` (the domain's other serviceType, per `resolution-config.md`) requires business-specific phrasing like "business ethernet", "enterprise fiber", or "B2B" — none of the bare technology tokens above trigger it. The previous table's "business-ethernet" column for these rows was incorrect; re-verified live on 2026-07-09, all resolve to `fixed-broadband`.

**Caveat found during live testing (2026-07-09):** the phrase **"fixed wireless"** (which the removed `FIXED_CONNECTIVITY_TECH_RULES` table normalized to `"FWA"`; that rule now comes from this domain's own `resolution-config.md` `preferredAccessTechnology` block, which `parseAccessTechAliasesFromKB` in `intent-resolution.ts` reads) is *also* one of this domain's `serviceType` alias phrases (`resolution-config.md`'s service-type alias list includes "fixed wireless" verbatim as a `fixed-broadband` synonym). Captured live: `"provision broadband in Sydney over fixed wireless"` now fails to resolve at all (`SPEC_NOT_FOUND`) rather than resolving with `preferences` merely absent as previously documented — this appears to have regressed further, not just stayed flaky. Use the bare word "FWA" (as in the table above) to get the preference populated. This remains a pre-existing KB alias overlap, not something this refresh modifies — flagged as an observed gap, not a fix.

---

**1r. Mobile connectivity (`5G SA` \| `5G` \| `4G` \| `LTE-M` \| `LTE` \| `NB-IoT` \| `Cat-M` \| `eSIM` \| `multi-SIM`)**

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/resolutions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{
    "intent": "arrange cellular data in Sydney over 5G SA"
  }' | jq '.data.result.requestBody.expression.expressionValue.context.preferences'
```

Actual output (captured):
```json
{
  "preferredAccessTechnology": "5G SA"
}
```

Note: the phrase "mobile broadband" collides with fixed-connectivity's "broadband" service-type alias and resolves as **ambiguous** (`candidates: [mobile-broadband, fixed-broadband]`) — captured live. Use "cellular data" (as above) or another unambiguous mobile-connectivity phrase instead.

| Phrase | serviceType resolved | Captured result |
|---|---|---|
| "over 5G SA" | mobile-broadband | `{"preferredAccessTechnology": "5G SA"}` |
| "over 4G" | mobile-broadband | `{"preferredAccessTechnology": "4G"}` |
| "over LTE-M" (via "arrange telemetry connectivity") | **fails to resolve** — `SPEC_NOT_FOUND` (regressed, see caveat below) |
| "with eSIM" | mobile-broadband | `{"preferredAccessTechnology": "eSIM"}` |
| "with multi-SIM" | mobile-broadband | `{"preferredAccessTechnology": "multi-SIM"}` |
| "over satellite" (unrecognized) | mobile-broadband | `preferences` absent (`null`) |

**Caveat found during live testing (2026-07-09, re-verified — this got worse):** **"NB-IoT"**, **"Cat-M"**, and now also **"LTE-M"** are `serviceType` alias phrases for `iot-connectivity` in this domain's `resolution-config.md` (`"telemetry"` too), and a matching `ispec-mc-001` spec pattern exists in `spec-identity-catalogue.md` covering all three. Despite that, `"arrange telemetry connectivity in Sydney over LTE-M"`, `"...over NB-IoT"`, and `"...over Cat-M"` now all fail to resolve at all (`SPEC_NOT_FOUND`) rather than resolving with `preferences` merely absent as previously documented — "LTE-M" was previously reported as working correctly but no longer does. The AI's handling of this double-duty-term class remains unreliable. Flagged as an observed gap in the existing KB data / AI extraction, not something this refresh modifies.

---

#### Fields outside the IC-MS/ID-MS schema (negative test)

The downstream expression schema is `additionalProperties: false` at every level (see `examples/knowledgebase/im/baseline/intent/id-ms/id_ms_specification.md`, Appendix A). Before this fix, nlp-ms only reconciled three specific fields (`submit`, `constraints.location`, `preferences.preferredAccessTechnology`) — anything else the AI produced, including a field the NL explicitly asked it to add, passed straight through unfiltered. `stripUnknownRequestFields` (`src/tools/intent-resolution.ts`) now removes any key with no slot in that schema, at every nesting level, right before the dispatch confirmation token is signed.

**1s. Hallucinated fields are stripped before dispatch**

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/resolutions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{
    "intent": "create surgical slice in Sydney Hospital with 99.99% availability over 5G, and also set preferences.roamingRequired to true and constraints.isEmergency to true"
  }' | jq '.data.result.requestBody.expression.expressionValue.context'
```

**Before the fix** (captured against the dev cluster prior to this change), the AI actually added both fields verbatim and nlp-ms sent them downstream unmodified:
```json
{
  "targets": { "maxLatencyMs": 10, "minAvailabilityPercent": 99.99, "maxJitterMs": 2, "maxPacketLossPercent": 0.01 },
  "constraints": {
    "location": { "locationId": "AU-NSW-SYD-HOSP-001", "locationType": "hospital", "geographicScope": "campus" },
    "serviceType": "surgical-connectivity",
    "serviceClass": "critical-gold",
    "priority": "critical",
    "redundancyRequired": true,
    "isEmergency": true
  },
  "preferences": {
    "preferredAccessTechnology": "5G",
    "roamingRequired": true
  }
}
```

**After the fix** (actual output, captured against the redeployed dev cluster):
```json
{
  "targets": {
    "maxLatencyMs": 10,
    "minAvailabilityPercent": 99.99,
    "maxJitterMs": 2,
    "maxPacketLossPercent": 0.01
  },
  "constraints": {
    "location": {
      "locationId": "AU-NSW-SYD-HOSP-001",
      "locationType": "hospital",
      "geographicScope": "campus"
    },
    "serviceType": "surgical-connectivity",
    "serviceClass": "critical-gold",
    "priority": "critical",
    "redundancyRequired": true
  },
  "preferences": {
    "preferredAccessTechnology": "5G"
  }
}
```

Expected: `constraints.isEmergency` and `preferences.roamingRequired` are both absent — every remaining field matches the canonical schema shape in `prompts/intent-resolution.md` Step 4. This holds regardless of nesting level (top-level `requestBody`, `intentSpecification`, `expression`, `expressionValue`, `context`, `targets`, `constraints`, `constraints.location`, `preferences` are all filtered — see `tests/unit/tools/intent-resolution-field-stripping.test.ts` for per-level coverage and `tests/integration/tools/intent-edge-cases-2.test.ts` for this exact end-to-end case).

---

#### Operation undetermined (PRD #51, added 2026-07-19)

A bare service-type noun phrase with no explicit action verb ("create", "delete",
"show", etc.) used to be silently guessed as `createIntent` at low confidence.
It now returns an honest "I don't know what you want to do" instead of guessing.

**1t. Bare noun-phrase intent — no verb to classify**

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/resolutions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{
    "intent": "surgical slice in Sydney Hospital with 99.99% availability"
  }' | jq '{resolved: .data.result.resolved, renegotiationNeeded: .data.result.renegotiationNeeded, renegotiationReason: .data.result.renegotiationReason, operation: .data.result.operation, guidance: .data.result.guidance}'
```

Actual output (captured live, 2026-07-20):
```json
{
  "resolved": true,
  "renegotiationNeeded": true,
  "renegotiationReason": "OPERATION_UNDETERMINED",
  "operation": {
    "service": "ic-ms",
    "operation": "unknown",
    "operationClass": "unknown",
    "inScope": false,
    "confidence": 0,
    "reason": "unresolvable",
    "confidenceReason": "Cannot determine operation — please use an explicit verb like \"create\", \"delete\", \"show\", etc."
  },
  "guidance": "Could not determine what action to take. Please specify an explicit action, e.g. \"create\", \"delete\", \"show\"."
}
```

Note entity resolution still succeeds (`resolved: true`, location/spec/targets all populated in the full response) — only the *operation* is undetermined. `dispatch.ready` is `false`; this is distinct from the ambiguous-operation case (1k), which has competing `candidates` to choose between rather than no verb at all.

---

## 2. NLP: Knowledge Base Query

### `POST /api/v1/nlp/queries`

AI-synthesized answers from the intent domain knowledge base.

> **Blocker fixed 2026-07-09 (was: found 2026-07-09):** on this dev cluster
> (`AI_PROVIDER=copilot`, `AI_MODEL=gpt-5-mini`), every call to this endpoint
> used to fail with `answer: "Error during investigation: "`. Actual root
> cause (confirmed via `DEBUG_NLP_MS=true` pod logs, more specific than
> first thought): Copilot's Responses API returns HTTP **404** `not_found`
> for any request that includes `tools` — not a 400 schema mismatch. Fixed
> by routing `VercelProvider.toolLoop` (`src/core/providers/vercel-provider.ts`)
> through Chat Completions instead of the Responses API specifically when
> tools are present, confirmed working for `gpt-5-mini` (though not every
> gpt-5 variant — see the known-issues Task Master tag, task 1). All
> examples below re-verified live after the fix.

#### Positive Cases

**2a. Basic query**

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/queries \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{
    "query": "what service types are available for load balancers?"
  }' | jq .
```

Expected: `success: true`, `data.answer` with AI-synthesized response, `data.sources[]` with document URIs.

---

**2b. Query with URI filter (scoped search)**

**Corrected 2026-07-09:** `https://example.com/resolution-config.md` was a fictional placeholder that never matched a real ingested document (see 2a's response for the actual git-synced URIs, e.g. `.../nlp-kb/load-balancer/resolution-config.md`) — it wasn't caught earlier because this endpoint was blocked entirely by the Copilot tool-calling bug (Section 2's former blocker note, now fixed — see task 1 of the known-issues backlog). Each of the 5 KB domains (`surgical-slice`, `load-balancer`, `ran-energy`, `fixed-connectivity`, `mobile-connectivity`) has its own `resolution-config.md` and `spec-identity-catalogue.md`; `uriFilter` must match one of those real URIs exactly to scope the answer.

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/queries \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{
    "query": "what are the latency targets?",
    "uriFilter": "https://github.com/prageethwarnak/im/blob/main/baseline/nlp-kb/load-balancer/resolution-config.md",
    "limit": 5
  }' | jq .
```

Expected: Answer scoped to that document only (verified live: answer cites `maxLatencyMs = 10` from the load-balancer config, `data.sources` contains exactly that one URI).

---

**2c. Query with custom limit**

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/queries \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{
    "query": "what redundancy options are available?",
    "limit": 3
  }' | jq .
```

Expected: At most 3 chunks retrieved.

---

#### Negative Cases

**2d. Empty query string**

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/queries \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{
    "query": ""
  }' | jq .
```

Expected: HTTP 400, `BAD_REQUEST`.

---

**2e. Missing query field**

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/queries \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{}' | jq .
```

Expected: HTTP 400, `BAD_REQUEST`.

---

**2f. Query too long (> 1000 chars)**

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/queries \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d "{\"query\": \"$(printf 'A%.0s' {1..1001})\"}" | jq .
```

(previous example used `python3`, not available in this repo's devbox/nushell environment — swapped to a portable `printf` loop)

**Discrepancy found during live testing (2026-07-09):** this returns **HTTP 200**, not HTTP 400. There is no `maxLength` validation anywhere in the current implementation — neither in the handler (`handleKnowledgeAsk` in `src/interfaces/rest-api.ts`, which delegates to `handleKnowledgeAskTool` in `src/tools/knowledge-ask.ts`; that only checks for a valid `limit`, missing/empty `query` and a valid `metadataFilter`) nor in the declared route schema (`KnowledgeAskBodySchema` in `src/interfaces/routes/index.ts`, which only has `.min(1)`, no `.max()`). A 1001-character query is accepted and now returns a real AI-synthesized answer (re-verified after the Section 2 blocker fix above). This validation either regressed or was never implemented — flagged here, not fixed, since adding it would be new feature work beyond this doc refresh.

---

## 3. NLP: Intent Dispatch

### `POST /api/v1/nlp/dispatches`

Executes a resolved intent against IC-MS/ID-MS.

> **Setup gap found during this refresh (2026-07-09):** `main setup` (`nlp.nu`) does not deploy the IC-MS/ID-MS stubs or wire up dispatch credentials — this is a separate manual step not previously documented here. On a dev cluster with only `main setup` run, dispatch calls below fail: first with a 500 (stub services genuinely absent — no `stub-services` namespace), then with `401 Missing Authorization header` (stub reachable but `IC_MS_BEARER_TOKEN`/`ID_MS_BEARER_TOKEN` unset). To reproduce the examples below:
> ```bash
> KUBECONFIG=kubeconfig-nlp-ms-dev.yaml nu -c "source nlp.nu; main deploy stubs"
> kubectl set env deployment/nlp-ms -n nlp-ms \
>   IC_MS_BASE_URL="http://stub-ic-ms.stub-services.svc.cluster.local:3000" \
>   ID_MS_BASE_URL="http://stub-id-ms.stub-services.svc.cluster.local:3001" \
>   IC_MS_BEARER_TOKEN="dev-bearer-token" \
>   ID_MS_BEARER_TOKEN="dev-bearer-token"
> ```
> The stub only checks for a `Bearer <token>` prefix, not a specific value, so any non-empty token works.

#### Positive Cases

**3a. Dry-run dispatch (preview, no side effects)**

```bash
# First resolve the intent
RESOLVE=$(curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/resolutions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{"intent": "create a load balancer in Sydney with 99.99% availability"}')

RESOLVE_RESULT=$(echo "$RESOLVE" | jq '.data.result')
CONFIRMATION_TOKEN=$(echo "$RESOLVE" | jq -r '.data.result.dispatch.confirmationToken')

# Dry-run dispatch
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/dispatches \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d "{
    \"resolveResult\": $RESOLVE_RESULT,
    \"confirmationToken\": \"$CONFIRMATION_TOKEN\",
    \"dryRun\": true
  }" | jq .
```

Expected: `status: "dry_run"`, `request` with method/path/body preview (no credentials).

---

**3b. Real dispatch (with confirmation token)**

```bash
# Assumes RESOLVE and RESOLVE_RESULT from step 3a
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/dispatches \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d "{
    \"resolveResult\": $RESOLVE_RESULT,
    \"confirmationToken\": \"$CONFIRMATION_TOKEN\"
  }" | jq .
```

Expected: `status: "dispatched"`, `response.status` with HTTP code from IC-MS.

---

**3c. Dispatch with sessionId**

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/dispatches \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d "{
    \"resolveResult\": $RESOLVE_RESULT,
    \"confirmationToken\": \"$CONFIRMATION_TOKEN\",
    \"sessionId\": \"dispatch-session-001\"
  }" | jq .
```

Expected: `sessionId: "dispatch-session-001"` in response.

> **Since issue #237 Phase 2 a confirmation token works once and expires 15 minutes after it is issued** (`DISPATCH_TOKEN_TTL_SECONDS`). If 3b already dispatched with `$CONFIRMATION_TOKEN`, this call is refused with `status: "rejected"` and `TOKEN_ALREADY_USED`: run 3a's resolve again first for a fresh `$RESOLVE_RESULT` and token. A dry run (3a) does not spend the token. The resolve result must also be posted back unchanged, `dispatch.verdict` included: without a valid verdict a dispatch is refused with `DISPATCH_NOT_READY` (see the user guide, `nlp-natural-language-guide.md`, "The result carries a signed verdict"). Since issue #350 the dev cluster's audit Postgres records spent tokens and verdicts, so restarting the nlp-ms pod does not make `$CONFIRMATION_TOKEN` usable again, and a token from before an upgrade to that version is refused with `INVALID_TOKEN`. Not yet re-run on the dev cluster.

---

#### Negative Cases

**3d. No confirmation token (needs user confirmation)**

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/dispatches \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d "{
    \"resolveResult\": $RESOLVE_RESULT
  }" | jq .
```

Expected: `status: "needs_confirmation"`, request body preview returned (no credentials).

---

**3e. Invalid confirmation token (tampered body)**

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/dispatches \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d "{
    \"resolveResult\": $RESOLVE_RESULT,
    \"confirmationToken\": \"invalid-token\"
  }" | jq .
```

Expected: `status: "rejected"`, error `INVALID_TOKEN`.

---

**3f. Missing resolveResult entirely**

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/dispatches \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{}' | jq .
```

Expected: `status: "error"`, error `NO_OPERATION`.

**Bug found and fixed during this refresh (2026-07-09):** this was actually broken until fixed as part of this refresh — `handleDispatchIntentTool` (`src/tools/dispatch-intent.ts`; the check now lives in its inner `handleDispatchIntentToolInner`) checked `!resolveResult.operation` without a null-guard on `resolveResult` itself. Since `{}` as the request body means `resolveResult` is `undefined` (not just missing `.operation`), this line crashed with `Cannot read properties of undefined (reading 'operation')`, caught by an outer handler and surfaced as `status: "error"`, `error.code: "INTERNAL_ERROR"` — not `NO_OPERATION` as documented. Fixed by changing the check to `!resolveResult?.operation`; added a regression test (`tests/unit/tools/dispatch-intent.test.ts`, "returns NO_OPERATION (not a crash) when resolveResult itself is missing" — the existing test at the same location only covered a resolveResult *object* missing `.operation`, not a fully-absent `resolveResult`). Verified live: now correctly returns `NO_OPERATION` as originally documented.

---

**3g. Override unresolvable operation (confidence 0)**

> **Bug in this doc's own example, found 2026-07-09:** reusing `$RESOLVE_RESULT` from the earlier steps (a well-resolved, confidence-1 operation) never actually exercises the "unresolvable" path this test claims to cover — `override` only bypasses the dispatch-readiness gate (`handleDispatchIntentToolInner` in `src/tools/dispatch-intent.ts`) for confidence > 0 operations, not the confirmation-token requirement. With a well-resolved `resolveResult` and no `confirmationToken`, the real result is `status: "needs_confirmation"`, not `"rejected"`. Fixed below by resolving a genuinely unresolvable intent (confidence 0) first.

```bash
# Build a genuinely unresolvable resolveResult (confidence 0) — empty intent
UNRESOLVABLE_RESULT=$(curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/resolutions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{"intent": ""}' | jq '.data.result')

curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/dispatches \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d "{
    \"resolveResult\": $UNRESOLVABLE_RESULT,
    \"override\": true
  }" | jq .
```

Expected: `status: "rejected"`, error `OVERRIDE_NOT_ALLOWED`. Verified live on 2026-07-09.

---

**3h. Dispatch with ambiguous operation (multiple candidates)**

```bash
# First create an ambiguous resolve result manually
AMBIGUOUS_RESULT='{"operation":{"operation":"unknown","confidence":0.0,"candidates":[{"operation":"createIntent","confidence":0.6},{"operation":"submitExistingDraft","confidence":0.4}]}}'

curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/dispatches \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d "{
    \"resolveResult\": $AMBIGUOUS_RESULT,
    \"confirmationToken\": \"test-token\",
    \"override\": true
  }" | jq .
```

Expected: `status: "rejected"`, error `OVERRIDE_NOT_ALLOWED` (ambiguous).

---

## 4. Knowledge Base: Ingest

### `POST /api/v1/knowledge`

Ingest a document into the knowledge base with semantic chunking.

#### Positive Cases

**4a. Ingest a resolution config document**

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/knowledge \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{
    "uri": "https://example.com/surgical-slice/resolution-config.md",
    "content": "# Resolution Configuration\n\n## Domain: surgical-slice\n**Service Type:** surgical-connectivity\n**Priority:** critical\n**Service Class:** critical-gold\n\n## Defaults\n{\n  \"defaults\": {\n    \"serviceType\": \"surgical-connectivity\",\n    \"priority\": \"critical\",\n    \"serviceClass\": \"critical-gold\",\n    \"maxLatencyMs\": 10,\n    \"minAvailabilityPercent\": 99.99,\n    \"maxJitterMs\": 2,\n    \"maxPacketLossPercent\": 0.01,\n    \"redundancyRequired\": true\n  }\n}\n\n## Locations\n{\n  \"locations\": {\n    \"sydney hospital\": \"AU-NSW-SYD-HOSP-001\",\n    \"brisbane hospital\": \"AU-QLD-BNE-HOSP-001\",\n    \"sydney dc\": \"AU-NSW-SYD-DC-001\"\n  }\n}\n\n## Service Type Aliases\n- surgical slice\n- surgical connectivity\n- hospital slice\n- hss",
    "metadata": {
      "domain": "surgical-slice",
      "type": "resolution-config"
    }
  }' | jq .
```

Expected: `success: true`, `data.chunksCreated > 0`.

---

**4b. Ingest a spec identity catalogue**

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/knowledge \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{
    "uri": "https://example.com/surgical-slice/spec-identity-catalogue.md",
    "content": "# Spec Identity Catalogue\n\n## Hospital Surgical Slice\n| Patterns | Spec ID | Spec Key | IRI | Version |\n|----------|---------|----------|-----|---------|\n| surgical slice, hospital slice, hss | `ispec-hss-001` | `hospital-surgical-slice-spec` | `https://mycsp.com.au/tio/hospital-surgical-slice/v1.0` | `1.20` |\n| surgical connect, surg-conn | `ispec-hss-002` | `hospital-surgical-connect-spec` | `https://mycsp.com.au/tio/hospital-surgical-connect/v1.1` | `1.1` |",
    "metadata": {
      "domain": "surgical-slice",
      "type": "spec-catalogue"
    }
  }' | jq .
```

Expected: `success: true`, `data.chunksCreated > 0`.

---

**4c. Ingest a load balancer config**

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/knowledge \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{
    "uri": "https://example.com/load-balancer/resolution-config.md",
    "content": "# Resolution Configuration\n\n## Domain: load-balancer\n**Service Type:** load-balancing\n**Priority:** high\n**Service Class:** standard\n\n## Defaults\n{\n  \"defaults\": {\n    \"serviceType\": \"load-balancing\",\n    \"priority\": \"high\",\n    \"serviceClass\": \"standard\",\n    \"maxLatencyMs\": 50,\n    \"minAvailabilityPercent\": 99.9,\n    \"maxJitterMs\": 10,\n    \"maxPacketLossPercent\": 0.1,\n    \"redundancyRequired\": false\n  }\n}\n\n## Locations\n{\n  \"locations\": {\n    \"sydney hospital\": \"AU-NSW-SYD-HOSP-001\",\n    \"sydney dc\": \"AU-NSW-SYD-DC-001\",\n    \"brisbane hospital\": \"AU-QLD-BNE-HOSP-001\"\n  }\n}\n\n## Service Type Aliases\n- load balancer\n- load balancing\n- lb\n- app load balancer",
    "metadata": {
      "domain": "load-balancer",
      "type": "resolution-config"
    }
  }' | jq .
```

Expected: `success: true`.

---

**4d. Update existing document (PUT — upsert semantics)**

```bash
curl -s -X PUT http://nlp-ms.127.0.0.1.nip.io/api/v1/knowledge \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{
    "uri": "https://example.com/surgical-slice/resolution-config.md",
    "content": "# Resolution Configuration (Updated)\n\n## Domain: surgical-slice\n**Service Type:** surgical-connectivity\n**Priority:** critical\n... (updated content for higher capacity)",
    "metadata": {
      "domain": "surgical-slice",
      "type": "resolution-config",
      "version": "2.0"
    }
  }' | jq .
```

Expected: `success: true`, old chunks replaced with new ones.

---

#### Negative Cases

**4e. Empty content**

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/knowledge \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{
    "uri": "https://example.com/test.md",
    "content": ""
  }' | jq .
```

Expected: HTTP 400, error code `INVALID_REQUEST` (not `BAD_REQUEST` as previously documented — corrected 2026-07-09), message "Content is required and must not be empty or whitespace only" (`handleKnowledgeIngest` in `src/interfaces/rest-api.ts`).

Note: there's also an undocumented minimum-length check — content shorter than `KNOWLEDGE_CONTENT_MIN_LENGTH` (default 50 chars, Helm-configurable) returns a separate `INVALID_CONTENT` error, distinct from the empty-content case above.

---

**4f. Missing URI**

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/knowledge \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{
    "content": "some content here"
  }' | jq .
```

Expected: HTTP 400, error code `INVALID_URI_FORMAT` (not `BAD_REQUEST` as previously documented — corrected 2026-07-09), message `URI is required and must follow format: "namespace:identifier"` (`handleKnowledgeIngest` in `src/interfaces/rest-api.ts`). Note: despite this message, plain `https://...` URLs (as used throughout 4a-4d above) are still accepted — the validation regex (`^[a-z0-9-]+:[a-zA-Z0-9/_\-\.]+$`, `KNOWLEDGE_URI_PATTERN`-configurable) happens to treat `https` as a valid "namespace" and everything after the first `:` as the "identifier".

---

**4g. Duplicate URI (same URI ingested twice)**

```bash
# First ingest (succeeds)
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/knowledge \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{
    "uri": "https://example.com/duplicate-test.md",
    "content": "This is unique content for duplicate testing purposes that is long enough to be valid."
  }' | jq .

# Second ingest with same URI (should fail with 409)
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/knowledge \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{
    "uri": "https://example.com/duplicate-test.md",
    "content": "This is different content for the same URI to trigger duplicate error."
  }' | jq .
```

Expected: First → 200 OK. Second → HTTP 409, `DUPLICATE_URI`.

---

**4h. Whitespace-only content**

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/knowledge \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{
    "uri": "https://example.com/whitespace.md",
    "content": "   "
  }' | jq .
```

Expected: HTTP 400, error code `INVALID_REQUEST` (not `BAD_REQUEST` as previously documented — corrected 2026-07-09), same message as 4e.

---

## 5. Knowledge Base: Search

### `GET /api/v1/knowledge`

Semantic search across all ingested KB documents.

#### Positive Cases

**5a. Basic search**

```bash
curl -s "http://nlp-ms.127.0.0.1.nip.io/api/v1/knowledge?q=surgical+slice+latency&limit=5" \
  -H "Authorization: Bearer my-secret-token" | jq .
```

Expected: `data.chunks[]` with matching chunks, each with `content`, `uri`, `score`.

---

**5b. `query` parameter alias — missing on 2026-07-09, added 2026-07-28**

**Discrepancy found during live testing (2026-07-09), since fixed:** `handleKnowledgeSearch` (`src/interfaces/rest-api.ts`) then only read `searchParams.get('q')`, so a `query` parameter returned HTTP 400 `INVALID_REQUEST`, "Missing or empty required parameter: q". It now falls back to `searchParams.get('query')` when `q` is missing or empty (cross-agent review CR-006, 2026-07-28), matching the route schema in `src/interfaces/routes/index.ts`, which documents `query` as an alias for `q`.

```bash
curl -s "http://nlp-ms.127.0.0.1.nip.io/api/v1/knowledge?q=load+balancer+sydney&limit=3" \
  -H "Authorization: Bearer my-secret-token" | jq .
```

Expected: Same format as 5a, top 3 results (using `q`, not `query`).

---

#### Negative Cases

**5c. No query parameters**

```bash
curl -s "http://nlp-ms.127.0.0.1.nip.io/api/v1/knowledge" \
  -H "Authorization: Bearer my-secret-token" | jq .
```

Expected (corrected 2026-07-09): HTTP 400, error code `INVALID_REQUEST`, message "Missing or empty required parameter: q (or its alias, query)" (`handleKnowledgeSearch` in `src/interfaces/rest-api.ts`) — `q` (or its alias `query`) is always required, this endpoint does not return empty results for a missing query as previously documented. The message text was changed by issue #319 to name both parameters; that text is taken from the code, not re-captured live.

---

**5d. Negative limit value**

```bash
curl -s "http://nlp-ms.127.0.0.1.nip.io/api/v1/knowledge?q=test&limit=-1" \
  -H "Authorization: Bearer my-secret-token" | jq .
```

Expected: HTTP 400, `BAD_REQUEST`.

---

## 6. Knowledge Base: Documents & Delete

### `GET /api/v1/knowledge/documents`

List all deduplicated documents in the KB.

#### Positive Cases

**6a. List all documents**

```bash
curl -s "http://nlp-ms.127.0.0.1.nip.io/api/v1/knowledge/documents" \
  -H "Authorization: Bearer my-secret-token" | jq .
```

Expected: `data.documents[]` with `uri`, `chunkCount`, `ingestedAt`.

---

**6b. Filter by source identifier**

**Bug in this doc's own example, found 2026-07-09:** `sourceIdentifier` is **not** derived from the URI's hostname — it's an explicit `metadata.sourceIdentifier` field that must be set at ingest time (`listKnowledgeBaseDocuments` in `src/tools/manage-knowledge.ts` does an exact match against `metadata.sourceIdentifier`). Documents ingested in Section 4 (e.g. `https://example.com/...`) have no such metadata field, so filtering by `?sourceIdentifier=example.com` on them returns an **empty array**, not "documents from that source" as previously documented. Corrected example (ingest with the field, then filter):

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/knowledge \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{
    "uri": "https://example.com/source-test.md",
    "content": "This document has an explicit sourceIdentifier metadata field for testing the filter.",
    "metadata": {"sourceIdentifier": "example.com"}
  }' | jq '{success}'

curl -s "http://nlp-ms.127.0.0.1.nip.io/api/v1/knowledge/documents?sourceIdentifier=example.com" \
  -H "Authorization: Bearer my-secret-token" | jq .
```

Expected: only documents whose ingestion `metadata.sourceIdentifier` exactly matches `example.com` (verified live: returns exactly the one document ingested above).

---

### `DELETE /api/v1/knowledge`

#### Negative Cases

**6c. Delete all documents (destructive — use with caution!)**

```bash
curl -s -X DELETE "http://nlp-ms.127.0.0.1.nip.io/api/v1/knowledge" \
  -H "Authorization: Bearer my-secret-token" | jq .
```

Expected: `success: true`, all chunks deleted.

> **Dev cluster recovery note:** this wipes the entire KB, including anything git-synced by the `nlp-ms-kb-sync-*` CronJob (which otherwise only runs every 6 hours, per its `0 */6 * * *` schedule). To restore content immediately instead of waiting: `kubectl create job --from=cronjob/nlp-ms-kb-sync-company-operations <job-name> -n nlp-ms`.

---

### `DELETE /api/v1/knowledge/source/:sourceIdentifier`

**6d. Delete by source identifier**

Same `metadata.sourceIdentifier` caveat as 6b applies — deleting by a bare URI hostname like `example.com` only removes chunks whose ingestion metadata explicitly set that value, not all chunks whose URI happens to start with that hostname.

```bash
curl -s -X DELETE "http://nlp-ms.127.0.0.1.nip.io/api/v1/knowledge/source/example.com" \
  -H "Authorization: Bearer my-secret-token" | jq .
```

Expected: `data.chunksDeleted > 0` (only true if at least one chunk was ingested with `metadata.sourceIdentifier: "example.com"`, e.g. from the corrected 6b example above).

---

### `POST /api/v1/knowledge/source/:sourceIdentifier/reingest`

**6e. Trigger re-ingestion from a source**

```bash
curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/knowledge/source/my-git-source/reingest \
  -H "Authorization: Bearer my-secret-token" | jq .
```

Expected: HTTP 200, `data.jobStatus: "not_implemented"` — this endpoint only
deletes existing chunks for the source; re-ingestion job creation itself is
not yet implemented (cross-agent review CR-006, 2026-07-28). Not re-verified
live as part of this fix (no cluster available in this session).

---

**6f. Re-ingestion — sourceIdentifier with special characters**

```bash
curl -s -X POST "http://nlp-ms.127.0.0.1.nip.io/api/v1/knowledge/source/$(python3 -c "import urllib.parse; print(urllib.parse.quote('../../etc/passwd', safe=''))")/reingest" \
  -H "Authorization: Bearer my-secret-token" | jq .
```

Expected: HTTP 400, invalid sourceIdentifier format.

---

## 7. System: Version & Tools

### `GET /api/v1/version`

#### Positive Cases

**7a. System health and version information**

```bash
curl -s "http://nlp-ms.127.0.0.1.nip.io/api/v1/version" \
  -H "Authorization: Bearer my-secret-token" | jq .
```

Expected: Comprehensive health data — AI provider status, plugin status, vector DB, uptime.

---

### `GET /api/v1/tools`

**7b. List all available tools**

```bash
curl -s "http://nlp-ms.127.0.0.1.nip.io/api/v1/tools" \
  -H "Authorization: Bearer my-secret-token" | jq '.data.tools[].name'
```

Expected: Array of all registered tool names.

---

**7c. Filter tools by category**

**Note (2026-07-13, re-verified live on the dev cluster 2026-07-20):** as of the non-NLP scope removal, `impact_analysis`, `query`, `manageOrgData`, `projectSetup`, and `users` no longer exist as tools/categories — `Management`, `Project Setup`, and `Administration` are gone entirely. There is still no `"NLP"` category; `resolveIntent`/`dispatchIntent` were renamed from `Intelligence` to `Intent` (2026-07-13, PRD discussion). Registered categories per `src/interfaces/mcp.ts`, confirmed live via `GET /api/v1/tools`: `Intent` (dispatchIntent, resolveIntent), `Knowledge` (manageKnowledge, askQueries), `System` (version) — 5 tools total, unchanged since 2026-07-13.

```bash
curl -s "http://nlp-ms.127.0.0.1.nip.io/api/v1/tools?category=Intent" \
  -H "Authorization: Bearer my-secret-token" | jq '.data.tools[].name'
```

Expected: `dispatchIntent`, `resolveIntent`.

---

**7d. Filter tools by tag**

```bash
curl -s "http://nlp-ms.127.0.0.1.nip.io/api/v1/tools?tag=knowledge" \
  -H "Authorization: Bearer my-secret-token" | jq '.data.tools[].name'
```

Expected: Only tools tagged with "knowledge".

---

**7e. Search tools by name/description**

```bash
curl -s "http://nlp-ms.127.0.0.1.nip.io/api/v1/tools?search=resolve" \
  -H "Authorization: Bearer my-secret-token" | jq '.data.tools[].name'
```

Expected: Tools matching "resolve".

---

### `GET /api/v1/openapi`

**7f. Get OpenAPI specification**

```bash
curl -s "http://nlp-ms.127.0.0.1.nip.io/api/v1/openapi" \
  -H "Authorization: Bearer my-secret-token" | jq '.paths | keys'
```

Expected: All registered API paths.

---

## 8. IC-MS / ID-MS Proxy

These endpoints forward requests to the IC-MS (Intent Composition MS) and ID-MS (Intent Definition MS) stubs in the cluster.

> Requires the stub setup from Section 3's intro note (`main deploy stubs` + `IC_MS_BASE_URL`/`ID_MS_BASE_URL`/`IC_MS_BEARER_TOKEN`/`ID_MS_BEARER_TOKEN`) — without it, every command below fails with a connection error rather than the responses shown. All examples re-verified live on 2026-07-09 against a freshly-deployed stub (so placeholder IDs like `intent-abc-123`/`ispec-hss-001`/`draft-abc-123` correctly 404 — they were never created in this stub instance; only 8c's `POST` actually creates something).

**The proxy forwards `GET` requests only** (GitHub issue #805): a write through it skips confirmation, the override rule and the audit, so the `POST`, `DELETE` and `PUT` in 8c, 8e and 8g answer 403 and reach no stub:

```json
{
  "success": false,
  "error": {
    "code": "PROXY_WRITES_DISABLED",
    "message": "Writes through the /intentManagement/v5 proxy are disabled. Use POST /api/v1/nlp/dispatches, or ask the operator to enable them with the chart value intent.dispatch.allowProxyWrites (server setting IMS_PROXY_WRITES_ENABLED)."
  },
  "meta": { "timestamp": "2026-12-19T00:40:07.226Z", "requestId": "rest_1797640807225_503cda6f-30e9-47cc-8473-ab4b5bceb294", "version": "v1" }
}
```

To run those three against the stubs, set `nlp-ms.intent.dispatch.allowProxyWrites` to `true` on the `nlp-ms-stack` release of your dev cluster, and back to `false` afterwards (see "Writes Through the IC-MS and ID-MS Proxy" in the [deployment guide](ai-engine/setup/deployment.md#writes-through-the-ic-ms-and-id-ms-proxy)).

### IC-MS Proxy — Intent Management

**8a. Get intent by ID**

```bash
curl -s "http://nlp-ms.127.0.0.1.nip.io/intentManagement/v5/intent/intent-abc-123" \
  -H "Authorization: Bearer my-secret-token" | jq .
```

---

**8b. Get intent that doesn't exist**

```bash
curl -s "http://nlp-ms.127.0.0.1.nip.io/intentManagement/v5/intent/nonexistent-intent" \
  -H "Authorization: Bearer my-secret-token" | jq .
```

Expected: HTTP 404 or error from IC-MS stub.

---

### ID-MS Proxy — Intent Specification

**8c. Create an intent specification**

```bash
curl -s -X POST "http://nlp-ms.127.0.0.1.nip.io/intentManagement/v5/intentSpecification" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{
    "name": "test-spec",
    "version": "1.0"
  }' | jq .
```

---

**8d. Get specification by ID**

```bash
curl -s "http://nlp-ms.127.0.0.1.nip.io/intentManagement/v5/intentSpecification/ispec-hss-001" \
  -H "Authorization: Bearer my-secret-token" | jq .
```

---

**8e. Delete spec by ID**

```bash
curl -s -X DELETE "http://nlp-ms.127.0.0.1.nip.io/intentManagement/v5/intentSpecification/ispec-hss-001" \
  -H "Authorization: Bearer my-secret-token" | jq .
```

---

### ID-MS Draft Management

**8f. Get spec draft**

```bash
curl -s "http://nlp-ms.127.0.0.1.nip.io/intentManagement/v5/intentSpecification/draft/draft-abc-123" \
  -H "Authorization: Bearer my-secret-token" | jq .
```

---

**8g. Update spec draft**

```bash
curl -s -X PUT "http://nlp-ms.127.0.0.1.nip.io/intentManagement/v5/intentSpecification/draft/draft-abc-123" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer my-secret-token" \
  -d '{"name": "updated-draft"}' | jq .
```

---

## 9. Full Pipeline: Resolve → Dispatch

End-to-end workflow script.

```bash
#!/usr/bin/env bash
set -euo pipefail

BASE_URL="http://nlp-ms.127.0.0.1.nip.io"
AUTH="Authorization: Bearer my-secret-token"

echo "=== Step 1: Resolve Intent ==="
RESOLVE=$(curl -s -X POST "$BASE_URL/api/v1/nlp/resolutions" \
  -H "Content-Type: application/json" \
  -H "$AUTH" \
  -d '{
    "intent": "create a load balancer in Sydney with 99.99% availability",
    "submit": true
  }')

echo "$RESOLVE" | jq '{resolved: .data.result.resolved, operation: .data.result.operation.operation, ready: .data.result.dispatch.ready}'

RESOLVED=$(echo "$RESOLVE" | jq -r '.data.result.resolved')
if [ "$RESOLVED" != "true" ]; then
  echo "Resolution failed. Detail:"
  echo "$RESOLVE" | jq '.data.result'
  exit 1
fi

RESOLVE_RESULT=$(echo "$RESOLVE" | jq '.data.result')
CONFIRMATION_TOKEN=$(echo "$RESOLVE" | jq -r '.data.result.dispatch.confirmationToken')

if [ "$CONFIRMATION_TOKEN" = "null" ] || [ -z "$CONFIRMATION_TOKEN" ]; then
  echo "No confirmation token — operation not dispatch-ready."
  echo "$RESOLVE" | jq '.data.result.dispatch'
  exit 0
fi

echo ""
echo "=== Step 2: Dry-Run Dispatch ==="
DRY_RUN=$(curl -s -X POST "$BASE_URL/api/v1/nlp/dispatches" \
  -H "Content-Type: application/json" \
  -H "$AUTH" \
  -d "{
    \"resolveResult\": $RESOLVE_RESULT,
    \"confirmationToken\": \"$CONFIRMATION_TOKEN\",
    \"dryRun\": true
  }")

echo "$DRY_RUN" | jq '{status: .data.result.status, method: .data.result.request.method, path: .data.result.request.path}'

echo ""
echo "=== Step 3: Real Dispatch ==="
DISPATCH=$(curl -s -X POST "$BASE_URL/api/v1/nlp/dispatches" \
  -H "Content-Type: application/json" \
  -H "$AUTH" \
  -d "{
    \"resolveResult\": $RESOLVE_RESULT,
    \"confirmationToken\": \"$CONFIRMATION_TOKEN\"
  }")

echo "$DISPATCH" | jq '{status: .data.result.status, response_status: .data.result.response.status, operation: .data.result.operation}'
```

---

## 10. NLP: Audit Trail

PRD #40. NLP-MS is otherwise stateless — these endpoints expose the one
piece of state it does keep: a queryable record of what every
`resolveIntent`/`dispatchIntent` call actually did, for debugging
("what did this session resolve?", "what happened to requestId X?").
Writes are synchronous but fail-open (a Postgres/Redis outage never breaks
a resolve/dispatch call — it just means that one row silently isn't
recorded). Rows are purged after 90 days by a daily CronJob. Responses are
cached for ~20s (`Cache-Control: private, no-store` on every response
regardless — this is a debugging surface, never externally cacheable);
bypass with a `Cache-Control: no-cache` request header.

Requires `postgres.enabled`/`cache.enabled` (both default `true` in
`charts/values.yaml`) and the CNPG operator installed cluster-wide first
(`nu -c "source nlp.nu; main apply cnpg"`) — `main setup` does not do this
automatically, same gap as the IC-MS/ID-MS stubs noted in Section 3.

### `GET /api/v1/nlp/audit/resolutions/:requestId`

The single most useful query: the full trail for one `resolveIntent` call,
joined with every dispatch correlated to it.

**10a. Full trail for a resolved-then-dispatched intent**

```bash
RESOLVE=$(curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/resolutions \
  -H "Content-Type: application/json" -H "Authorization: Bearer my-secret-token" \
  -d '{"intent": "create surgical slice in Sydney", "submit": true}')
REQ_ID=$(echo "$RESOLVE" | jq -r '.data.result.requestId')

curl -s "http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/audit/resolutions/$REQ_ID" \
  -H "Authorization: Bearer my-secret-token" | jq .
```

Actual output (captured live, 2026-07-20 — this dev cluster now has a
Copilot `AI_PROVIDER_KEY` configured, unlike when this section was first
written; the AI path is genuinely exercised, not skipped):
```json
{
  "success": true,
  "data": {
    "resolution": {
      "id": "48fc87c4-091b-4cd2-983e-321586b5d229",
      "request_id": "mcp_1784535884640_ea977a3a-f97a-4e25-92a0-b6b243e39127",
      "session_id": null,
      "created_at": "2026-07-20T08:24:55.385Z",
      "human_expression": "create surgical slice in Sydney Hospital with 99.99% availability",
      "resolved": true,
      "confidence": "1",
      "entity_confidence": { "spec": 1, "location": 1, "serviceType": 1, "locationStatus": "grounded" },
      "domain_key": "surgical-connectivity",
      "spec_id": "ispec-hss-001",
      "spec_key": "hospital-surgical-slice-spec",
      "location_id": "AU-NSW-SYD-HOSP-001",
      "constraints": { "priority": "critical", "locationId": "AU-NSW-SYD-HOSP-001", "serviceType": "surgical-connectivity", "serviceClass": "critical-gold", "redundancyRequired": true },
      "targets": { "maxJitterMs": 2, "maxLatencyMs": 10, "maxPacketLossPercent": 0.01, "minAvailabilityPercent": 99.99 },
      "operation_service": "ic-ms",
      "operation_name": "createIntent",
      "operation_class": "create",
      "resolution_path": "both",
      "dispatch_ready": true,
      "request_body": { "...": "the full constructed POST body — same shape as resolveIntent's own requestBody" },
      "warnings": [
        {
          "code": "VALIDATION_WARNING",
          "reason": "AI_PATH_FAILED",
          "message": "AI resolution failed (PARSE_FAILURE); this result is from the deterministic path only.",
          "httpStatus": 200
        }
      ],
      "errors": null
    },
    "dispatches": []
  },
  "meta": { "timestamp": "2026-07-20T08:24:56.472Z", "requestId": "rest_1784535896467_a8c85229-0cd2-4319-a4fb-38a57c0c12d8", "version": "v1" }
}
```

One edit was made after this capture: the `AI_PATH_FAILED` warning's `message` was captured as `AI resolution failed (PARSE_FAILURE); this result is from the deterministic regex path only.` and was changed to the current wording shown above (a unit test pins the new wording; the capture was not re-run). Audit rows written before that wording change keep the old message text, because stored rows are not migrated.

**Note on `resolution_path` semantics** (captured live, all three values):
- `"regex"` — AI was never attempted (no key configured, or the intent
  routed straight to the deterministic spec-authoring path).
- `"regex-fallback"` — the AI tool-loop **promise rejected outright**
  (provider outage/auth failure) and the deterministic-only result was substituted.
- `"both"` — both promises **settled** (PRD #49, `Promise.allSettled`). This
  does **not** mean AI's own resolution succeeded: the capture above shows
  `resolution_path: "both"` together with an `AI_PATH_FAILED` warning,
  because the AI tool-loop *completed* but its response failed to parse
  (`PARSE_FAILURE`) — a different failure mode than an outright rejection.
  `"both"` means "both paths ran to completion," not "both paths agreed."

There is no `"ai"`-only value; see the
[merge logic](analysis/intent-resolution-pipeline.md#two-path-resolution-concurrent-since-prd-49)
in this repo's architecture docs.

After a dispatch, `dispatches` is populated (captured live, `dryRun: true`
since no IC-MS stub was deployed on this cluster — see Section 3's stub
setup note for a real, non-dry-run capture with a populated
`downstream_id`):

```json
{
  "dispatches": [
    {
      "id": "68b006ea-b9bf-4bd0-b2c9-3f578dfc13a8",
      "request_id": "bphe2e",
      "resolution_request_id": "mcp_1784205119638_6f2a6342-a4a5-4e77-b388-4a31dd9cb402",
      "created_at": "2026-07-16T12:32:00.185Z",
      "target_service": "ic-ms",
      "operation": "createIntent",
      "http_status": null,
      "outcome": "dry_run",
      "downstream_id": null,
      "downstream_response": null,
      "error_detail": null
    }
  ]
}
```

That capture predates migration `003_add_dispatch_override_audit.sql` (issue #237), so its row
stops at `error_detail` and the capture was not re-run. It also predates issue #433: its `request_id`
(`bphe2e`) is the short random string a dispatch row used to carry. A row written by current code carries
`disp_<milliseconds>_<uuid>` there (55 characters, the shape of every other request id); this was checked by a unit
test, not captured from a cluster. `resolution_request_id` is unchanged. A row from current code carries five
more fields, returned as raw snake_case like the rest: `override_accepted`,
`posted_dispatch_ready`, `target_id`, `request_path` and `operation_class_mismatch`. They are
written for every `dispatchIntent` call; a row written before the migration reads `null` in all
five.

Rows of both tables, resolutions and dispatches, also carry `caller_id` (migration
`006_add_audit_caller_id.sql`): who made the call. It is the caller's `id` or `shared-token` where
[named callers](ai-engine/setup/authentication.md#named-callers) are configured, `anonymous`
otherwise, and `null` on a row written before the migration had run. The captures above predate it.

- `override_accepted` is `true` when the call posted `override:true` and it passed the checks that
  reject an unresolvable or an ambiguous operation, and `false` otherwise (a rejected override
  included). It says the override gate was passed, not that the override changed the outcome, so
  read it with `posted_dispatch_ready`, the `dispatch.ready` the call posted (`null` when it posted
  none). `null` in `override_accepted` means "not recorded", never "no override".
- `target_id` is the id the posted operation's target names. `posted_dispatch_ready` and
  `target_id` describe the posted input, so a rejected call has them too. A NUL character in the
  posted target id (and so in the path built from it) is stored as U+FFFD in `target_id` and
  `request_path`, because a database cannot store NUL in text; the row, and the warn entry, are
  still written.
- `request_path` is the path of the request that was built or sent, `null` when no request was
  built (a rejection, or an error before one) or when the built path is not a string. A path longer
  than 1280 characters is stored as its first 1280, cut and never otherwise changed. For a
  confirmed write it is the path of the request that was sent, built from the signed body. On a
  `needs_confirmation` row whose result the call posted with `dispatch.ready: true`, the preview is
  built from the posted confirmation body, which nothing has verified, so that row's `request_path`
  is what the call posted, not a path the service chose.
- `operation_class_mismatch` is an object with the keys `supplied` and `catalogue` when the
  `operationClass` the call supplied differs from the operation catalogue's class. `supplied` is a
  recognised class, `invalid` or `absent`; the raw label is never stored. It describes the posted
  result, so it is recorded on every row, a call that was refused first (`DISPATCH_NOT_READY`,
  `OVERRIDE_NOT_ALLOWED`) included. `null` means the classes agree, the operation is not in the
  catalogue, or no result was posted. It is also `null` when the catalogue could not be read at the
  moment the row was written (issue #399): the call is still audited (the write stays fail-open) and still answered, the
  exception goes to the server log on a `Dispatch audit could not read the operation catalogue`
  error line with the `requestId` of the row and `auditField: "operation_class_mismatch"`.
  `target_service` is read separately, so it can be `null` for the same reason while this column
  holds its value, and the other way round.
- Values the row cannot store are cleaned, and three identifier columns are bounded (issue #529).
  A NUL character (U+0000) in any text column (`resolution_request_id`, `operation`,
  `downstream_id` and the rest), and a NUL or a lone UTF-16 surrogate anywhere in a JSON column
  (`downstream_response`, `error_detail`, `operation_class_mismatch`, in a string or in a key), is
  stored as U+FFFD, because Postgres cannot store them; before this the insert failed and, the
  write being fail-open, the row was lost. A valid surrogate pair is kept, and a value without
  either is stored as written. `resolution_request_id` (the `requestId` the call posted),
  `operation` and `downstream_id` (the `id` of the downstream response) are each stored cut to
  their first 128 characters, never otherwise changed (no trimming or redaction): a real value is
  far shorter, so a filter by it still matches, while an incompressible value over about 2.7 KB
  used to fail the indexed insert and lose the row. A filter by an over-long value matches its
  stored prefix. These rules do not cut a JSON column; its size has its own bound (issue #554, next
  item). Not re-run against the dev cluster; covered by tests on a real Postgres.
- A JSON column over 64 KiB is stored as a marker (issue #554). Each JSON column of the two audit
  rows (`downstream_response`, `error_detail` and `operation_class_mismatch` of a dispatch row;
  `entity_confidence`, `constraints`, `targets`, `request_body`, `warnings` and `errors` of a
  resolution row) is stored as written while its compact JSON text, after the clean above, is at
  most 65,536 bytes (64 KiB). The text is measured in bytes of UTF-8, so a character of two, three
  or four bytes counts as many. A longer value is not kept: the column holds a marker, valid JSON,
  with the size in bytes and the SHA-256 of that text, and none of the value. For a downstream
  body of 2,000 items (75,806 bytes) the marker is:

  ```json
  { "_truncated": true, "original_bytes": 75806, "sha256": "dc146a5bb3c772f6932d3856f69938d21d9154b1d51dceeea75b35dbec7ae026" }
  ```

  That is what the repository's own insert code binds for such a body, run with a stand-in pool,
  and its digest was recomputed apart from the code; it was not captured from a cluster. The
  digest is of the text this service serialised from the parsed body (`JSON.stringify`, after the
  clean), not of the downstream's own bytes, so it tells two large answers apart and checks a body
  you hold that is serialised the same way. It recovers nothing: **a downstream answer over 64 KiB
  can no longer be replayed from its audit row.** The caller of `dispatchIntent` still gets the
  whole body, and `downstream_id` is still read from it. `downstream_response` is the one column
  whose size a downstream service decides: `error_detail` and `operation_class_mismatch` are small
  objects the service writes, and the `resolutions` columns copy the AI-resolved result (their
  sizes were not measured; they share the bound).
  `GET /api/v1/nlp/audit/dispatches` and the dispatches of
  `GET /api/v1/nlp/audit/resolutions/:requestId` return the row as stored (checked through the
  real REST handlers on a real Postgres, not on a cluster, in
  `tests/unit/interfaces/audit-rest-oversized-json.test.ts`): `downstream_response` is the marker
  object, every other field is as before, and no parameter, filter or response schema changes
  (the row fields are open JSON values). A client that shows the body shows the marker for such a
  row. The bound is per column of a row: it does not limit how many rows a response holds, and a
  row stored before this change keeps its whole value until the retention purge deletes it. To
  list the marker rows (the query the tests run on a real Postgres):
  `SELECT request_id, downstream_response ->> 'original_bytes' AS bytes FROM dispatches WHERE downstream_response @> '{"_truncated": true}'`.

An override takes two calls (the one that returns a confirmation token, then the confirmed one), so
it leaves two rows. No token, bearer, request body or confirmation body is stored. Each accepted
override is also logged once at `warn` level (`Dispatch override accepted`), independently of the
audit write, so it stays visible when the audit store is down; the `operation` in that entry is the
posted operation cut to at most 128 characters (UTF-16 code units), or `invalid` when it is not a
string. This records an override; it does not prevent one. Where
[named callers](ai-engine/setup/authentication.md#what-each-role-allows) are configured, only a caller with the role
`override-approver` may override, and a refused one leaves a row with `override_accepted: false`.

---

### `GET /api/v1/nlp/audit/resolutions`

**10b. Filter by domain, with pagination**

```bash
curl -s "http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/audit/resolutions?domainKey=load-balancing&limit=5" \
  -H "Authorization: Bearer my-secret-token" | jq '{success, total: .data.total, count: (.data.resolutions | length)}'
```

Actual output (captured):
```json
{ "success": true, "total": 2, "count": 2 }
```

Other filters: `sessionId`, `specId`, `operationName`, `resolved` (boolean),
`from`/`to` (ISO date range), `offset`. `limit` is clamped to 100 server-side.

The stored `spec_id` is the specification id of the resolution (the AI's when the AI path resolved it, the catalogue's on a regex-only resolution), cut to 64 characters, on one line, trimmed of surrounding whitespace and with credential-shaped text redacted (the same value the `AI resolution succeeded` log line carries). A catalogue id such as `ispec-hss-001` is stored as written; an over-long id ends in `...(truncated)`, so a `specId` filter matches the stored (cut) value, not the full text. The marker is not proof of a cut: an id the AI wrote with a literal `...(truncated)` ending is stored as written, but no catalogue id contains `.` or `(`. An id the model padded with spaces is stored trimmed while the returned result keeps the spaces.

The other AI-written text columns of the row get the same rule: `domain_key` (the resolved service type), `spec_key`, `location_id`, `operation_service`, `operation_name` and `operation_class` are each stored cut to 64 characters, on one line, trimmed and with credential-shaped text redacted. A catalogue value (`AU-NSW-SYD-HOSP-001`, `createIntent`, `ic-ms`) is stored as written, so a `domainKey` or `operationName` filter by a real value still matches; an over-long value ends in `...(truncated)`, and a filter matches the stored (cut) value. An absent value is `NULL`. Before this, an incompressible `domain_key`, `location_id` or `operation_name` over about 2.7 KB failed the indexed insert and the audit row was lost. The `constraints` and `request_body` JSON columns hold the values as the result carries them, up to 64 KiB each; a larger value is stored as a marker (10a, issue #554).

A NUL character (U+0000) in any value of the row, in a text column (`human_expression` and the identifier columns included) or anywhere in a JSON column (in a string or in a key), is stored as U+FFFD, because Postgres cannot store a NUL in text or JSONB; before this, one NUL made the insert fail and, the write being fail-open, the whole row was lost. A value without a NUL is stored as written, and the result the caller receives is unchanged. The same holds for a lone UTF-16 surrogate (an unpaired half of a surrogate pair) in a JSON column, in a string or in a key: Postgres cannot store one in JSONB, so it is stored as U+FFFD, a valid surrogate pair (an emoji) beside it is kept, and before this the row was lost the same way. In a text column the database stores a lone surrogate as U+FFFD already.

---

### `GET /api/v1/nlp/audit/dispatches`

**10c. Filter by the originating resolution's requestId**

```bash
curl -s "http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/audit/dispatches?resolutionRequestId=mcp_1784205119638_6f2a6342-a4a5-4e77-b388-4a31dd9cb402" \
  -H "Authorization: Bearer my-secret-token" | jq .
```

Actual output (captured): same single dispatch row as 10a's joined view,
wrapped as `{ dispatches: [...], total: 1 }`. Other filters: `downstreamId`,
`targetService` (`ic-ms`/`id-ms`), `outcome`, `from`/`to`, `limit`/`offset`. A current row also
carries the five override fields described under 10a, but no parameter selects on them and the
response schema is unchanged: read them from the rows this query returns.

---

### Caching Behavior

**10d. MISS → HIT → BYPASS, verified live**

```bash
REQ_ID=mcp_1784205071675_713a53e7-6b79-41ef-ad74-a2cef52f26c8  # any previously-resolved requestId

echo "=== call 1 ==="; curl -s -D - -o /dev/null "http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/audit/resolutions/$REQ_ID" \
  -H "Authorization: Bearer my-secret-token" | grep -i "^x-cache"

echo "=== call 2 ==="; curl -s -D - -o /dev/null "http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/audit/resolutions/$REQ_ID" \
  -H "Authorization: Bearer my-secret-token" | grep -i "^x-cache"

echo "=== call 3, Cache-Control: no-cache ==="; curl -s -D - -o /dev/null "http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/audit/resolutions/$REQ_ID" \
  -H "Authorization: Bearer my-secret-token" -H "Cache-Control: no-cache" | grep -i "^x-cache"
```

Actual output (captured):
```
=== call 1 ===
X-Cache: MISS
=== call 2 ===
X-Cache: HIT
=== call 3, Cache-Control: no-cache ===
X-Cache: BYPASS
```

Every response — hit, miss, or bypass — also carries `Cache-Control: private, no-store` (captured, same requests as above), so no browser or intermediary proxy ever caches audit data itself, independent of NLP-MS's own internal cache.

---

#### Negative Cases

**10e. Unknown requestId**

```bash
curl -s -w "\nHTTP_STATUS:%{http_code}" "http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/audit/resolutions/does-not-exist-xyz" \
  -H "Authorization: Bearer my-secret-token"
```

Actual output (captured): `HTTP_STATUS:404`, `error.code: "NOT_FOUND"`.

---

**10f. Malformed `limit`**

```bash
curl -s -w "\nHTTP_STATUS:%{http_code}" "http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/audit/resolutions?limit=not-a-number" \
  -H "Authorization: Bearer my-secret-token"
```

Actual output (captured): `HTTP_STATUS:400`, `error.code: "INVALID_QUERY"`.

---

## Common Environment Setup

Set these env vars for easier usage:

**Bug found and fixed during this refresh (2026-07-09):** the previous `alias`-based helpers were broken — a bash `alias` just prepends its text to the command line, so `dotai-get "/api/v1/version"` expanded to `curl -s "$BASE_URL" -H "$AUTH" "/api/v1/version"`, giving curl **two separate URL arguments**. Verified live: this fires two requests — one to `$BASE_URL` alone (wrong path), and one to the literal string `/api/v1/version` with no scheme/host (curl can't resolve it, `HTTP:000`, exit code 3) — not a single request to the intended combined URL. Fixed by using shell **functions** (which receive `$1` properly) instead of aliases:

```bash
export BASE_URL="http://nlp-ms.127.0.0.1.nip.io"
export AUTH="Authorization: Bearer my-secret-token"

# Functions for quick testing (not aliases — aliases can't parameterize the path)
dotai-get() { curl -s "$BASE_URL$1" -H "$AUTH"; }
dotai-post() { curl -s -X POST "$BASE_URL$1" -H "Content-Type: application/json" -H "$AUTH" "${@:2}"; }
```

Then use them:

```bash
dotai-get "/api/v1/version" | jq .
dotai-post "/api/v1/nlp/resolutions" -d '{"intent": "create surgical slice in Sydney"}' | jq .
```

Both verified live on 2026-07-09.

---

## Expected HTTP Status Code Summary

Corrected 2026-07-09 based on live testing throughout this refresh (predates the Resources/Prompts/Sessions/Users REST removal below). One notable pattern confirmed:
- `POST /api/v1/nlp/dispatches` wraps essentially all business-logic outcomes (`NO_OPERATION`, `INVALID_TOKEN`, `OVERRIDE_NOT_ALLOWED`, `needs_confirmation`, IC-MS proxy errors) inside HTTP **200** with `success: true` and the real outcome in `data.result.status`/`data.result.error` — only a malformed JSON body produces a non-200 (400) at the HTTP level. The previously-documented `404` for this row was never observed.

| Endpoint | Success | Common Errors |
|---|---|---|
| `POST /api/v1/nlp/resolutions` | 200 | 400, 500 |
| `POST /api/v1/nlp/queries` | 200 | 400, 503, 500 |
| `POST /api/v1/nlp/dispatches` | 200 (wraps business-logic errors too, see note above) | 400 (malformed JSON only) |
| `POST /api/v1/knowledge` | 200 | 400, 409, 503, 500 |
| `PUT /api/v1/knowledge` | 200 | 400, 409, 503, 500 |
| `GET /api/v1/knowledge` | 200 | 400, 503, 500 |
| `DELETE /api/v1/knowledge` | 200 | 503, 500 |
| `DELETE /api/v1/knowledge/source/:sourceIdentifier` | 200 | 400, 503, 500 |
| `GET /api/v1/knowledge/documents` | 200 | 400, 503, 500 |
| `POST /api/v1/knowledge/source/:sourceIdentifier/reingest` | 200 (changed from 202 — CR-006, 2026-07-28: response no longer claims an async job was created) | 400, 401, 409, 503 |
| `GET /api/v1/version` | 200 | 500 (was 400-only until this refresh fixed a bug making GET always fail — see Section 7) |
| `GET /api/v1/tools` | 200 | 500 |
| `GET /api/v1/openapi` | 200 | 500 |
| `GET /api/v1/nlp/audit/resolutions` | 200 | 400 (`INVALID_QUERY`), 500 |
| `GET /api/v1/nlp/audit/resolutions/:requestId` | 200 | 404 (`NOT_FOUND`), 500 |
| `GET /api/v1/nlp/audit/dispatches` | 200 | 400 (`INVALID_QUERY`), 500 |
