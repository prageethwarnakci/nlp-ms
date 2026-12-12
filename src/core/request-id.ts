/**
 * Request ids (GitHub issue #406, OpenSpec change lift-single-replica-guard, design D1).
 *
 * Every request id is `<prefix>_<milliseconds>_<uuid>`. The last segment used to be a per-process counter, which restarts at
 * 1 in each process: two server replicas minted the same id in the same millisecond, and the id is what a dispatch's audit
 * row, a knowledge-ingestion Job and a client's log line are correlated by. A random UUID needs no state shared with any
 * other process, and no input a process may not have (a pod name, a host name).
 *
 * The prefix and the millisecond are kept, so ids still sort by time and say which interface minted them (`mcp`, `rest`,
 * `req`) or which call (`disp`, a dispatchIntent call: the id of its `dispatches` audit row, GitHub issue #433). The longest
 * id, `rest_` or `disp_` + 13 digits + `_` + 36 characters of UUID, is 55 characters, inside the 63 of a Kubernetes label
 * value, which the knowledge-ingestion Job carries the id as. A prefix of more than four characters breaks that bound: a
 * `dispatch` id would be 59. A 14-digit millisecond count does not occur before the year 2286.
 */

import { randomUUID } from 'node:crypto';

/**
 * Mint a request id: `<prefix>_<milliseconds since the epoch>_<uuid v4>`.
 *
 * @param prefix Which interface or call mints the id: `mcp`, `rest`, `req` or `disp`. At most four characters, to keep the id
 *   at 55.
 */
export function generateRequestId(prefix: string): string {
  return `${prefix}_${Date.now()}_${randomUUID()}`;
}
