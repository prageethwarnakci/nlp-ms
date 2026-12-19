## ADDED Requirements

### Requirement: A flood of bootstrap checks cannot take every spent-nonce connection
The Postgres spent-nonce store SHALL limit the check that runs before a bootstrap confirmation token is issued (`isVerdictSpent`): at most two checks (the pool size minus two, and at least one) SHALL hold a connection or wait for one at once, at most eight further checks SHALL wait for a turn under the store's end-to-end deadline, and any check beyond those SHALL be refused at once without touching the pool. A refused check SHALL be refused as any store failure at the check is: `status: "error"` with `SPENT_NONCE_STORE_UNAVAILABLE`, no token and no request, and the warn line SHALL carry `reason: "busy"`. A spend SHALL NOT pass through this limit, so a spend SHALL always find a connection that checks do not hold. A check SHALL keep its slot until its request for a connection has ended (its connection is given back, its request failed, or the pool's checkout timeout ended it), though it is answered at its own deadline, so the requests that checks leave in the pool's queue are bounded by the same limit; a connection served to a check after its deadline SHALL go back to the pool at once, unused. A check that waits for a slot past its deadline SHALL leave the queue and be refused as a deadline, and a slot SHALL NOT be lost for good to a pool that never settles a request. The in-memory store SHALL be unaffected.

#### Scenario: A flood of checks does not make a spend fail
- **WHEN** many callers post one ready verdict again and again without a token, and a caller confirms a write with a valid token meanwhile
- **THEN** the confirmed write is spent and sent within the store deadline, and some of the flooding checks are refused with `SPENT_NONCE_STORE_UNAVAILABLE`

#### Scenario: A check over the limit is refused at once
- **WHEN** more checks arrive at one moment than the in-flight and waiting limits allow
- **THEN** each surplus check is refused at once, without waiting for a connection, with no token, and every other check is answered

#### Scenario: A flood of checks cannot queue for a held pool
- **WHEN** the pool's connections are all held by long statements and many callers keep posting one ready verdict without a token, each check reaching its deadline before the pool's checkout timeout
- **THEN** the pool never has more check requests waiting for a connection than the in-flight limit, and a spend made when the connections are given back is spent

#### Scenario: A stuck check frees its slot when its request ends
- **WHEN** checks wait for connections that are served late, and their deadline passes first
- **THEN** each is answered with the deadline error at its deadline and keeps its slot until its request has ended, a check that waits for a slot past its deadline rejects with the deadline error and leaves the queue, the connection served late goes back to the pool unused, and checks made afterwards are answered
