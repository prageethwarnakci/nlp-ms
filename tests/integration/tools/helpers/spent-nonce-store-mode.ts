/**
 * What the integration tests read from a running nlp-ms server pod about its spent-nonce store mode (GitHub issue #421,
 * OpenSpec change make-spent-nonce-store-mode-explicit, tasks 4.1 and 4.2).
 *
 * The chart sets `SPENT_NONCE_STORE=postgres` on the server container when it configures Postgres. Two things are checked
 * through a pod, and neither dumps the pod's environment (it holds credentials):
 *   - `readServerEnvVar` asks the server container's own `node` for ONE variable by name, so what comes back is what the
 *     server process sees, with extraEnv and valueFrom already applied.
 *   - `probeSpendWithBlankPostgresHost` runs a throwaway `node` process in the pod (a separate process from the server, so
 *     the server, its pool and the shared deployment are untouched) that blanks `POSTGRES_HOST` in its own environment and
 *     tries to spend. It prints only the choice, an error name and an error message, never a variable's value, and it never
 *     reaches the database, because the pool is built from the environment and refuses before it connects.
 */

/** The server container of the chart's Deployment. */
export const SERVER_CONTAINER_NAME = 'mcp-server';

/** Where the image keeps the compiled server (Dockerfile: `npm install -g` of the package). */
const SERVER_PACKAGE_DIST = '/usr/local/lib/node_modules/@prageethw/nlp-ms/dist';

const PROBE_MARKER = '@@SPENT_NONCE_PROBE@@';

/** `kubectl` in the nlp-ms namespace of the test cluster, as each test file defines it: stdout, or a thrown error. */
export type Kubectl = (args: string[], timeoutMs?: number) => string;

/**
 * The value of one environment variable of the server process in `pod`, or `undefined` when it is not set there. One
 * variable by name only: the environment as a whole is never read or printed.
 */
export function readServerEnvVar(kubectl: Kubectl, pod: string, name: string): string | undefined {
  if (!/^[A-Z][A-Z0-9_]*$/.test(name)) {
    throw new Error(`readServerEnvVar reads one variable by name; ${JSON.stringify(name)} is not an environment variable name`);
  }
  const script = `const v = process.env[${JSON.stringify(name)}]; process.stdout.write(v === undefined ? '' : 'set:' + v);`;
  const output = kubectl(['exec', `pod/${pod}`, '-c', SERVER_CONTAINER_NAME, '--', 'node', '-e', script], 60_000);
  return output.startsWith('set:') ? output.slice('set:'.length) : undefined;
}

/** What `probeSpendWithBlankPostgresHost` reports. */
export interface BlankHostSpendProbe {
  /** The store mode the throwaway process chose from its environment (resolveSpentNonceStoreChoice). */
  choice: { mode: string; source: string };
  /** The outcome of spending a fresh token nonce. */
  spend: { rejected: boolean; name?: string; message?: string };
  /** The outcome of asking whether a verdict nonce was spent (the question a bootstrap token needs answered). */
  verdictSpent: { rejected: boolean; name?: string; message?: string };
}

/**
 * Run a throwaway node process in `pod` with `POSTGRES_HOST` set to empty in its own environment (the rest as the server has it),
 * and report how its spent-nonce store answers. Nothing is written: with the Postgres store selected and a setting missing, the
 * store's pool getter throws before a connection is made, and that is what is shown. Run it only with the store mode
 * `postgres` in the pod's environment; in any other mode it would show a different thing, and `choice` says which it was.
 */
export function probeSpendWithBlankPostgresHost(kubectl: Kubectl, pod: string): BlankHostSpendProbe {
  const script = `
    process.env.POSTGRES_HOST = '';
    const tokens = require(${JSON.stringify(`${SERVER_PACKAGE_DIST}/tools/confirmation-tokens.js`)});
    const settle = async (operation) => {
      try {
        await operation();
        return { rejected: false };
      } catch (error) {
        return { rejected: true, name: error && error.name, message: String(error && error.message) };
      }
    };
    (async () => {
      const nonce = 'blank-host-probe-' + Date.now();
      const choice = tokens.resolveSpentNonceStoreChoice();
      const spend = await settle(() => tokens.spendConfirmationAndVerdict({ nonce, expiresAt: Date.now() + 60000 }, undefined));
      const verdictSpent = await settle(() => tokens.isVerdictSpent({ nonce: nonce + '-verdict' }));
      process.stdout.write('\\n${PROBE_MARKER}' + JSON.stringify({ choice, spend, verdictSpent }) + '${PROBE_MARKER}\\n');
      process.exit(0);
    })();
  `;
  const output = kubectl(['exec', `pod/${pod}`, '-c', SERVER_CONTAINER_NAME, '--', 'node', '-e', script], 90_000);
  const start = output.indexOf(PROBE_MARKER);
  const end = output.lastIndexOf(PROBE_MARKER);
  if (start === -1 || end === start) {
    throw new Error(`The blank-host probe in ${pod} printed no result between its markers (${output.length} characters of output)`);
  }
  return JSON.parse(output.slice(start + PROBE_MARKER.length, end)) as BlankHostSpendProbe;
}
