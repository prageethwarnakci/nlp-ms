/**
 * Readers for the kubectl and helm calls a dev deploy script made, as RECORDING_STUBs recorded them
 * (tests/unit/ci/_helpers/bash-function.ts). Shared by the tests that run a whole deploy script with stub tools:
 * scripts/deploy-dev-complete.sh (deploy-dev-complete-embeddings.test.ts, GitHub issue #302) and scripts/nlp-ms.nu
 * (nlp-ms-nu-embeddings.test.ts, GitHub issue #329).
 */

import { expect } from 'vitest';

/** The nlp-ms-secrets keys both deploy scripts write whatever the embeddings path. */
export const NON_EMBEDDINGS_SECRET_KEYS = [
  'git-token',
  'auth-token',
  'anthropic-api-key',
  'ai-provider-key',
  'dispatch-token-secret',
  'ic-ms-bearer-token',
  'id-ms-bearer-token',
  // the two agentic-tools plugin credentials (GitHub #619): Secret entries of both dev scripts, never chart values
  'plugin-server-token',
  'plugin-worker-token',
];

/**
 * The entries of the one `kubectl create ... nlp-ms-secrets` call, by key: its `--from-literal=<key>=<value>`
 * arguments, and the lines of a `--from-env-file=<path>` it was given (which the recording stub reads and records as
 * `--from-env-file-entry=<key>=<value>`, see RECORDING_STUB).
 */
export function secretLiterals(calls: string[][]): Record<string, string> {
  const create = calls.filter(
    ([tool, ...args]) =>
      tool === 'kubectl' &&
      args.includes('create') &&
      args.includes('nlp-ms-secrets')
  );
  expect(create).toHaveLength(1);
  const prefixes = ['--from-literal=', '--from-env-file-entry='];
  return Object.fromEntries(
    create[0].flatMap(arg => {
      const prefix = prefixes.find(p => arg.startsWith(p));
      if (!prefix) return [];
      const entry = arg.slice(prefix.length);
      const eq = entry.indexOf('=');
      return [[entry.slice(0, eq), entry.slice(eq + 1)]];
    })
  );
}

/**
 * The real arguments of every kubectl call, flattened: where a secret value must never appear (it would show in `ps`
 * and /proc/<pid>/cmdline). Not the `--from-env-file-entry=` lines the recording stub adds after a
 * `--from-env-file=<path>` argument: those are what the stub read from the file, not part of kubectl's argv.
 */
export function kubectlArguments(calls: string[][]): string[] {
  return calls
    .filter(([tool]) => tool === 'kubectl')
    .flatMap(([, ...args]) => args)
    .filter(arg => !arg.startsWith('--from-env-file-entry='));
}

/** The arguments of the one `helm upgrade --install <release>` call. */
export function helmUpgradeArgs(calls: string[][], release: string): string[] {
  const upgrades = calls.filter(
    ([tool, ...args]) =>
      tool === 'helm' && args[0] === 'upgrade' && args.includes(release)
  );
  expect(upgrades).toHaveLength(1);
  return upgrades[0].slice(1);
}
