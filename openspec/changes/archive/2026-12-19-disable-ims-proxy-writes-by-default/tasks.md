## 1. Tests first

- [x] 1.1 Unit tests: every write route refused by default with nothing sent upstream, override cases, spellings, switch on, GETs
- [x] 1.2 Unit tests: chart render, default and turned on
- [x] 1.3 Integration: a local server with no switch refuses the writes and the stubs receive none; GETs work

## 2. Implementation

- [x] 2.1 The gate in `handleProxyToIms` and the route descriptions
- [x] 2.2 Chart value and env
- [x] 2.3 Test cluster only: the runner sets the chart value

## 3. Docs

- [x] 3.1 `values.yaml` comment, deployment guide, dev-cluster commands, deployment analysis
- [x] 3.2 `changelog.d/805-proxy-writes-off-by-default.breaking.md`
