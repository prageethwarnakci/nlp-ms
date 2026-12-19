## 1. Tests first

- [x] 1.1 Unit tests: the three states over HTTP (REST, MCP, proxy, public routes, body not read), the switch's spellings, the
      start-up lines
- [x] 1.2 Unit tests: chart render of `auth.enabled`, its refusals, and what `values.yaml` and `NOTES.txt` say
- [x] 1.3 Unit tests: `start-local-server.sh` and `nlp.nu apply nlp-ms` refusals
- [x] 1.4 Integration: releases of the chart in a namespace of their own for the three states

## 2. Implementation

- [x] 2.1 `bearer-auth.ts`, `mcp.ts`: the states, the refusal and the start-up line
- [x] 2.2 Chart value, env, NOTES
- [x] 2.3 Dev scripts, compose file, benchmark script
- [x] 2.4 Test harness: unit helper and unit files set the switch

## 3. Docs

- [x] 3.1 Authentication and deployment guides, README, SECURITY, troubleshooting, dev environment, analysis documents
- [x] 3.2 `changelog.d/806-require-server-authentication.breaking.md`
