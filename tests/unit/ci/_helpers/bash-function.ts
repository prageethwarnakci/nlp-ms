/**
 * Helpers for unit tests that run real shell code (never a copy of it) in bash with stub tools first on PATH:
 * one bash function of a script (pod-log-capture.test.ts, kb-ingest-job-log-capture.test.ts), or a whole script
 * whose cluster calls a recording stub answers (tests/unit/scripts/deploy-dev-complete-embeddings.test.ts).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

/** Write `content` to `file` and make it executable by its owner only (a test stub needs no more). */
export function writeExecutable(file: string, content: string): void {
  fs.writeFileSync(file, content);
  fs.chmodSync(file, 0o700);
}

/** A fresh directory for one run of a test file, under `baseDir` (a folder of the git-ignored tmp/). */
export function createSuiteDir(baseDir: string): string {
  fs.mkdirSync(baseDir, { recursive: true });
  return fs.mkdtempSync(path.join(baseDir, 'run-'));
}

/** Remove a createSuiteDir directory, then `baseDir` too unless another run still has its directory there. */
export function removeSuiteDir(suiteDir: string, baseDir: string): void {
  fs.rmSync(suiteDir, { recursive: true, force: true });
  try {
    fs.rmdirSync(baseDir);
  } catch {
    // another run's directory is still there
  }
}

/** Separates the tool's name and its arguments in a line a RECORDING_STUB writes. */
const STUB_CALL_SEPARATOR = '\u001f';

/**
 * A stub of a command-line tool that does nothing but record how it was called. Each call appends one line to the
 * file named by $STUB_CALLS: the name it was called by, then each argument, separated by U+001F (so an argument
 * must hold neither that character nor a newline). The line is written with one printf, so two stubs running at
 * once (both ends of `kubectl create ... | kubectl apply -f -`) do not interleave their lines. It reads and discards
 * its stdin when an argument is `-` (`kubectl apply -f -`), prints nothing and exits 0. For an argument
 * `--from-env-file=<path>` (a values file the script hands over through process substitution, so that the values stay
 * out of its argv) it reads the file at once and records each line right after that argument as
 * `--from-env-file-entry=<line>`.
 */
export const RECORDING_STUB = `#!/usr/bin/env bash
line="\${0##*/}"
for a in "$@"; do
  line+=$'\\037'"$a"
  case "$a" in
    --from-env-file=*)
      while IFS= read -r entry || [ -n "$entry" ]; do line+=$'\\037--from-env-file-entry='"$entry"; done 2>/dev/null < "\${a#--from-env-file=}"
      ;;
  esac
done
printf '%s\\n' "$line" >> "$STUB_CALLS"
for a in "$@"; do if [ "$a" = - ]; then cat > /dev/null; break; fi; done
exit 0
`;

/** The calls RECORDING_STUBs wrote to `file`, in order, each as [name, ...arguments]; none if there is no file. */
export function readStubCalls(file: string): string[][] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf-8')
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split(STUB_CALL_SEPARATOR));
}

/**
 * The text of `name() { ... }` in `source`: from its first line, defined at column 0, to the first line after it
 * that is a closing brace alone at column 0. `scriptPath` only names the script in the error messages.
 */
export function extractBashFunction(source: string, name: string, scriptPath = 'the script'): string {
  const lines = source.split('\n');
  const first = lines.findIndex((line) => line.startsWith(`${name}() {`));
  if (first < 0) {
    throw new Error(`bash function ${name}() is not defined at column 0 of ${scriptPath}`);
  }
  const last = lines.findIndex((line, i) => i > first && line === '}');
  if (last < 0) {
    throw new Error(`the closing brace of ${name}() is not alone at column 0 of ${scriptPath}`);
  }
  return lines.slice(first, last + 1).join('\n');
}
