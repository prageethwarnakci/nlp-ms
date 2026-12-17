/**
 * The bash a probe pod runs to say whether a TCP port answers (tests/integration/infrastructure/qdrant-network-policy.test.ts).
 * It is apart from that test so that its logic is tested without a cluster (tests/unit/ci/integration-port-probe.test.ts).
 */

export type Reach = 'open' | 'blocked';

/** Attempts per port, and the failures in a row that make a port blocked. A dropped connection costs 3 s, so about 60 s. */
export const ATTEMPTS = 15;
export const FAILURES_FOR_BLOCKED = 4;

/** The command that succeeds when host:port accepts a TCP connection within 3 s. */
export const connectCommand = (host: string, port: string): string => `timeout 3 bash -c 'exec 3<>/dev/tcp/${host}/${port}' 2>/dev/null`;

/**
 * Connect to host:port and print `port <port> <result>`. A port expected open is tried until it connects. A port expected
 * blocked is tried until four attempts in a row have failed, so one failure is not taken for the policy, and a connection
 * let through while the network plugin is still programming the pod (kindnetd) starts the count again. Attempts that run out
 * on a failure without four in a row print `unstable`, which neither expectation accepts.
 */
export function portProbeScript(host: string, port: string, expected: Reach): string {
  return `
failed=0
for attempt in $(seq 1 ${ATTEMPTS}); do
  if ${connectCommand(host, port)}; then got=open; failed=0; else got=blocked; failed=$((failed + 1)); fi
  if [ ${expected} = open ]; then [ $got = open ] && break; else [ $failed -ge ${FAILURES_FOR_BLOCKED} ] && break; fi
  sleep 1
done
${expected === 'blocked' ? `if [ $got = blocked ] && [ $failed -lt ${FAILURES_FOR_BLOCKED} ]; then got=unstable; fi\n` : ''}echo "port ${port} $got"`;
}
