## ADDED Requirements

### Requirement: Spent nonces are shared by every replica and survive a restart
When the server's spent-nonce store mode is `postgres` (a Postgres audit database is configured: `SPENT_NONCE_STORE=postgres`,
or any `POSTGRES_*` setting is set; amended by OpenSpec change `make-spent-nonce-store-mode-explicit`), each spend of a token
nonce and a verdict nonce SHALL be recorded in that database. The spend SHALL be atomic and unique across every server
process that uses the database:
- of two or more concurrent spends of one nonce, from one process or several, exactly one SHALL succeed;
- every other spend SHALL be refused with `TOKEN_ALREADY_USED` or `VERDICT_ALREADY_USED`, as a spend in one process is
  refused today.

A refused spend SHALL record nothing, so the token is refused first, then the verdict, and a refusal over the verdict
does not spend the token. A spent nonce SHALL stay spent after any server process restarts.

A spent nonce SHALL be kept at least until its token or verdict has expired, plus the maximum configurable lifetime
(86400 s), plus the allowed clock skew. A later increase of `DISPATCH_TOKEN_TTL_SECONDS`, or a replica's clock ahead of
another's, therefore cannot make a spent nonce spendable again. Expired entries SHALL be removed in runs of bounded work
that do not depend on dispatch traffic. A run that leaves expired entries behind SHALL log a warning.

The deployment documentation SHALL require one rotation procedure, both after any loss of recorded spends and on every
rollback to a version without the shared store:
1. stop every server pod, and keep the desired replica count at zero until the pods are started again;
2. deploy the target version with a new `DISPATCH_TOKEN_SECRET` value, never through a bare `helm rollback`, which
   restores the old value;
3. make any data change;
4. check that the Secret holds the new value, then start the pods;
5. verify that every pod's process environment holds the new value before dispatches resume.

For a target whose chart cannot render zero replicas, the documentation SHALL instead require that the Secret hold the
new value, and that this be checked, before the target is deployed. Traffic SHALL be taken away from the release before
that deployment and stay away until step 5 passes. It SHALL offer no waiting-period alternative. A running pod keeps the secret value it started with.

#### Scenario: A token spent before a restart
- **WHEN** a confirmed write is dispatched with its token, the server pod is restarted, and the same token is posted again
  within its lifetime
- **THEN** the call is refused with `TOKEN_ALREADY_USED`, and the request is sent once

#### Scenario: A verdict spent before a restart
- **WHEN** a confirmed write is dispatched, the server pod is restarted, and the same result is posted without its token and
  confirmation body to get a new token
- **THEN** the call is refused with `VERDICT_ALREADY_USED`, and no token is issued

#### Scenario: Two concurrent spends of one nonce
- **WHEN** two spends of the same token nonce run at the same time against the shared store
- **THEN** exactly one succeeds, and the other is refused with `TOKEN_ALREADY_USED`

#### Scenario: A refusal over the verdict leaves the token unspent
- **WHEN** a spend is refused because its verdict nonce is already spent
- **THEN** the token nonce is not recorded as spent

#### Scenario: A spent nonce outlives a raised lifetime
- **WHEN** a nonce was spent with its token lifetime at 900 s, and a token for it is checked later under a lifetime raised to
  86400 s
- **THEN** the nonce is still recorded as spent until 86400 s plus the clock-skew allowance after its original expiry

### Requirement: A store failure refuses the write and sends nothing
When the shared store is configured but cannot record or check a spend (unreachable, timed out, the table missing, or any
other database error), `dispatchIntent` SHALL fail closed:
- a real write SHALL be refused with `status: "error"` and error code `SPENT_NONCE_STORE_UNAVAILABLE`, and the outbound
  request SHALL NOT be sent;
- the check that guards a bootstrap token SHALL fail the same way, and no token SHALL be issued;
- a read, a dry run and a `needs_confirmation` preview that issues no token SHALL be unaffected, because they spend
  nothing.

A store operation SHALL end, as refused, no later than its deadline (3 s), measured from its start, whatever the network
or the database does. A spend whose commit has not been confirmed by its deadline SHALL be treated as refused, even if it
commits later. After the deadline, the operation SHALL issue no further statement and SHALL report no other outcome.

The refusal SHALL be written to the dispatch audit row like any other refusal. No log line and no audit row SHALL carry a
token, a nonce, a verdict, or a database error's message or detail. Store errors SHALL be logged only as an SQLSTATE code
and a fixed reason.

#### Scenario: The store is unreachable
- **WHEN** `POSTGRES_HOST` points at a database that does not answer, and a confirmed write is posted with a valid token
- **THEN** the call returns `status: "error"` with `SPENT_NONCE_STORE_UNAVAILABLE`, nothing is sent, and the response
  carries no request

#### Scenario: A read while the store is down
- **WHEN** the store is unreachable and a read is dispatched
- **THEN** the read is sent and answered as before

#### Scenario: A spend blocked past its deadline
- **WHEN** a spend waits on a key held by another open transaction for longer than its deadline
- **THEN** the store operation ends within its deadline, the write is refused with `SPENT_NONCE_STORE_UNAVAILABLE`, and
  nothing is sent

#### Scenario: A commit confirmed after the deadline
- **WHEN** a spend's commit is confirmed only after its deadline has passed
- **THEN** the write stays refused, and nothing is sent

#### Scenario: A store error that quotes a nonce
- **WHEN** the store fails with an error whose message and detail contain the nonce and the token
- **THEN** neither appears in any log line or in the audit row

### Requirement: Tokens and verdicts from a version with a per-process store are refused
The confirmation token's and the verdict's format version and MAC domain SHALL differ from those of every version that kept
spent nonces in process memory only. A token or verdict issued by such a version SHALL NOT verify:
- the token SHALL be refused with `INVALID_TOKEN`;
- the verdict SHALL read as invalid, so its result is not ready and gets no bootstrap token.

A spend recorded only in an earlier version's process memory can therefore never be followed by a second dispatch on this
version.

#### Scenario: A token issued before the upgrade
- **WHEN** a token in the previous format, with a valid MAC under the previous domain, is posted to this version
- **THEN** the call is refused with `INVALID_TOKEN`, and nothing is sent

#### Scenario: A result resolved before the upgrade
- **WHEN** a result whose verdict is in the previous format is posted without a token
- **THEN** no bootstrap token is issued, and the call is refused as not ready

### Requirement: A server without a shared store keeps single use per process and says so
When no Postgres audit database is configured (no `POSTGRES_*` setting set, or `SPENT_NONCE_STORE=memory`; amended by OpenSpec
change `make-spent-nonce-store-mode-explicit`, which also makes a partial configuration fail closed), spent nonces SHALL be kept in the server
process's memory, with the same atomic spend within that process and the same retention bound. The server SHALL log one
warning, the first time the store is used, saying that single use then holds per process only. The deployment
documentation SHALL say that such a server must run as a single replica, and that a restart forgets the spent nonces.

#### Scenario: No Postgres configured
- **WHEN** `POSTGRES_HOST` is unset and a confirmed write is dispatched twice with one token
- **THEN** the first call dispatches, the second is refused with `TOKEN_ALREADY_USED`, and one warning names the per-process
  store
