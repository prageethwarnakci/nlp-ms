Fixed a regression from the read/destructive location-gate bypass (commit
12e5ebae): a bare `getIntent` classification with no explicit target id and
no domain-plural signal (e.g. "what is the weather in London today") no
longer blindly resolves as a confident, dispatchable read — it now falls
through to the same confidence-floor check every other intent gets. Also
fixed the AI/regex merge treating a same-class read/destructive naming
difference (e.g. `getIntent` vs `listIntents`) as a dispatch-gating
`OPERATION_DIVERGENCE`, and the location-grounding check gating dispatch for
any read/destructive intent that merely mentions a location, both of which
made legitimate reads incorrectly non-dispatchable.
