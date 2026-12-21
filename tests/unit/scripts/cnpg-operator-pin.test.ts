/**
 * Unit Test: the CloudNativePG operator's Helm chart is installed at one exact version at all three sites (GitHub issue #664)
 *
 * scripts/cnpg.nu, scripts/deploy-dev-complete.sh and tests/integration/infrastructure/run-integration-tests.sh each run
 * `helm upgrade --install cnpg cloudnative-pg --repo https://cloudnative-pg.github.io/charts ...`. Without `--version`
 * Helm takes the newest chart each time, and the operator's default Postgres image (the audit Postgres of this chart,
 * because postgres.imageName is empty) changes with it. Each call now carries `--version <MAJOR.MINOR.PATCH>`.
 *
 * This test reads the three files as text. readCnpgPin finds the call, takes the call's own lines (bash: up to the
 * first line that does not continue with a `\`; nushell: up to the closing `)`), splits them into arguments the way
 * the shell would (scanCall: comments dropped, quotes removed, nothing after a `;`, `|` or `&`), and reads `--version`
 * from those arguments, so the `--version 3.10.0` of the Kyverno install a few lines below in the runner, or one that
 * only a comment or a quoted value contains, is never taken for the operator's. It fails closed: no call, two calls, no
 * `--version`, two of them, no value after it, a range or a word instead of an exact version, or a call that never
 * ends is an error that names the file and the line. The fixture cases below pin that, so the real-file cases are
 * known to fail when they should. No version is written in this file: a bump changes the three sites and this test
 * only checks that they agree.
 */

import { describe, expect, test } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

const REPO_ROOT = path.join(__dirname, '../../..');

type Flavor = 'bash' | 'nu';

interface CnpgPin {
  version: string;
  /** 1-based line of the `helm upgrade --install cnpg` call. */
  line: number;
}

// The install is a line that STARTS (after indentation) with `helm upgrade --install cnpg`, the release name being a whole
// argument: followed by whitespace, a `\` continuation or the end of the line, never by `-` or a word character. So an
// `echo "helm upgrade --install cnpg ..."`, a log message or a comment is not the call, and neither is `cnpg-alt`, another
// release: without this the test could read the version of a line that installs nothing, and pass with the install gone.
const INSTALL_CALL = /^\s*helm\s+upgrade\s+--install\s+cnpg(?=\s|\\|$)/;
const EXACT_VERSION = /^\d+\.\d+\.\d+$/;
const CALL_NAME = '`helm upgrade --install cnpg`';

interface ScannedCall {
  /** The call's arguments, split as the shell would split them: comments dropped, quotes removed. */
  args: string[];
  /** Index of the call's last line. */
  end: number;
}

/**
 * Reads the call that starts at lines[start] the way its shell does, and gives its arguments and the index of its
 * last line, or undefined when it never ends (a bash line left on a `\`, a nushell call without its closing `)`, a
 * quote never closed). Only what is typed there counts, so text that merely contains `--version` is not an argument:
 *   - a `#` that starts a word, outside quotes, is a comment to the end of the line (and a `\` in it continues nothing);
 *   - '...' and "..." make one argument, `\"` and `\\` are escapes inside "...", and the quotes are not part of it;
 *   - a `;`, `|` or `&` outside quotes ends the command, so what follows it on the line is another command;
 *   - bash: a `\` at the end of a line continues the call, a `\` elsewhere escapes the next character, and the call
 *     ends at the first line that does not continue;
 *   - nushell: one argument per line, no continuation, and the call ends at the first line that starts with `)`.
 * Not handled, and read as plain words: command substitution (`$(...)`, backticks), heredocs, nushell raw strings.
 */
function scanCall(lines: string[], start: number, flavor: Flavor): ScannedCall | undefined {
  const args: string[] = [];
  let word: string | undefined; // the argument being read, '' once a quote opened it, so `""` is an argument
  let quote: string | undefined;
  let stopped = false; // a `;`, `|` or `&` ended the command: the rest of the line belongs to another one
  const add = (text: string) => {
    word = (word ?? '') + text;
  };
  const endWord = () => {
    if (word !== undefined && !stopped) args.push(word);
    word = undefined;
  };

  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    if (flavor === 'nu' && quote === undefined && line.trim().startsWith(')')) {
      endWord();
      return { args, end: i };
    }
    let continued = false;
    for (let j = 0; j < line.length; j++) {
      const c = line[j];
      const lastChar = j === line.length - 1;
      if (quote === "'") {
        if (c === "'") quote = undefined;
        else add(c);
      } else if (quote === '"') {
        if (c === '"') quote = undefined;
        else if (c === '\\' && lastChar && flavor === 'bash') continued = true;
        else if (c === '\\' && (line[j + 1] === '"' || line[j + 1] === '\\')) add(line[++j]);
        else add(c);
      } else if (c === '\\' && flavor === 'bash') {
        if (lastChar) continued = true;
        else add(line[++j]);
      } else if (c === '"' || c === "'") {
        quote = c;
        add('');
      } else if (c === '#' && word === undefined) {
        break;
      } else if (/\s/.test(c)) {
        endWord();
      } else if (c === ';' || c === '|' || (c === '&' && flavor === 'bash' && !/[<>]/.test(line[j - 1] ?? ''))) {
        endWord();
        stopped = true;
      } else {
        add(c);
      }
    }
    if (quote !== undefined) {
      if (!continued) add('\n');
    } else if (flavor === 'nu') {
      endWord();
    } else if (!continued) {
      endWord();
      return { args, end: i };
    }
  }
  return undefined;
}

function readCnpgPin(label: string, text: string, flavor: Flavor): CnpgPin {
  const lines = text.split(/\r?\n/);
  const starts = lines.flatMap((l, i) => (INSTALL_CALL.test(l) ? [i] : []));
  if (starts.length === 0) throw new Error(`${label}: no ${CALL_NAME} call found`);
  if (starts.length > 1) {
    throw new Error(`${label}: ${starts.length} ${CALL_NAME} calls found (lines ${starts.map((i) => i + 1).join(', ')}), expected exactly one`);
  }
  const start = starts[0];
  const call = scanCall(lines, start, flavor);
  if (call === undefined) {
    throw new Error(`${label}:${start + 1}: the ${CALL_NAME} call has no end (${flavor === 'nu' ? 'a closing `)`' : 'a line without a trailing `\\`'}, or a quote is never closed)`);
  }

  const flagAt = call.args.flatMap((a, i) => (a === '--version' || a.startsWith('--version=') ? [i] : []));
  if (flagAt.length === 0) {
    throw new Error(`${label}:${start + 1}: no --version in the ${CALL_NAME} call (lines ${start + 1}-${call.end + 1}), so Helm installs the newest chart`);
  }
  if (flagAt.length > 1) throw new Error(`${label}:${start + 1}: more than one --version in the ${CALL_NAME} call`);
  const flag = call.args[flagAt[0]];
  const version = flag === '--version' ? call.args[flagAt[0] + 1] : flag.slice('--version='.length);
  if (version === undefined || version === '' || version.startsWith('-')) {
    throw new Error(`${label}:${start + 1}: --version has no value in the ${CALL_NAME} call (it is the last argument, empty or followed by another flag), so Helm installs the newest chart`);
  }
  if (!EXACT_VERSION.test(version)) {
    throw new Error(`${label}:${start + 1}: --version ${version} is not an exact MAJOR.MINOR.PATCH, so it can resolve to another chart`);
  }
  return { version, line: start + 1 };
}

const CNPG_REPO = 'https://cloudnative-pg.github.io/charts';

/** The call as deploy-dev-complete.sh and the runner write it, with `versionLines` where `--version` goes. */
const bashCall = (...versionLines: string[]) =>
  [
    'helm upgrade --install cnpg cloudnative-pg \\',
    `  --repo ${CNPG_REPO} \\`,
    ...versionLines,
    '  --namespace cnpg-system --create-namespace --wait --timeout=300s || {',
    '  exit 1',
    '}',
  ].join('\n');

/** The call as scripts/cnpg.nu writes it: inside parentheses, no continuation characters. */
const nuCall = (...versionLines: string[]) =>
  [
    'def "main apply cnpg" [] {',
    '    (',
    '        helm upgrade --install cnpg cloudnative-pg',
    `            --repo ${CNPG_REPO}`,
    ...versionLines,
    '            --namespace cnpg-system --create-namespace --wait',
    '    )',
    '}',
  ].join('\n');

/** The lines of a fixture, joined. */
const L = (...lines: string[]) => lines.join('\n');
const BASH_HEAD = 'helm upgrade --install cnpg cloudnative-pg \\';
const BASH_REPO = `  --repo ${CNPG_REPO} \\`;

/** `text` with `pad` in front of every line, as the runner indents the call inside its `if`. */
const indented = (text: string, pad: string) =>
  text
    .split('\n')
    .map((l) => pad + l)
    .join('\n');

const OTHER_RELEASE_CALL = 'helm upgrade --install cnpg-alt cloudnative-pg --version 0.30.0';

/** The same install written for another Helm release name, or quoted in a message: neither is the operator's install. */
const NOT_THE_CALL = [
  ['bash: echoed in double quotes', 'bash', 'echo "helm upgrade --install cnpg cloudnative-pg --version 0.30.0"'],
  ['bash: echoed in single quotes', 'bash', "echo 'helm upgrade --install cnpg cloudnative-pg --version 0.30.0'"],
  ['bash: inside a log_info message', 'bash', 'log_info "Running: helm upgrade --install cnpg cloudnative-pg --version 0.30.0"'],
  ['nu: printed in a string', 'nu', 'print "helm upgrade --install cnpg cloudnative-pg --version 0.30.0"'],
  ['bash: run by another command', 'bash', 'time helm upgrade --install cnpg cloudnative-pg --version 0.30.0'],
  ['bash: release cnpg-alt', 'bash', OTHER_RELEASE_CALL],
  ['bash: release cnpgx', 'bash', 'helm upgrade --install cnpgx cloudnative-pg --version 0.30.0'],
  ['bash: release cnpg_alt', 'bash', 'helm upgrade --install cnpg_alt cloudnative-pg --version 0.30.0'],
  ['bash: release cnpg-alt, continued over lines', 'bash', bashCall('  --version 0.30.0 \\').replace('install cnpg ', 'install cnpg-alt ')],
  ['nu: release cnpg-alt', 'nu', nuCall('            --version "0.30.0"').replace('install cnpg ', 'install cnpg-alt ')],
] as const;

/** Another chart's pinned install, the shape of the Kyverno call a few lines below the operator's in the runner. */
const KYVERNO_CALL = [
  'helm upgrade --install kyverno kyverno/kyverno \\',
  '  --version 3.8.2 \\',
  '  --namespace kyverno --create-namespace \\',
  '  --timeout=300s',
].join('\n');

describe('readCnpgPin: the exact version of the `helm upgrade --install cnpg` call (GitHub issue #664)', () => {
  test.each([
    ['bash, bare version', 'bash', bashCall('  --version 0.30.0 \\'), '0.30.0', 1],
    ['bash, double-quoted', 'bash', bashCall('  --version "0.30.0" \\'), '0.30.0', 1],
    ['bash, single-quoted', 'bash', bashCall("  --version '0.30.0' \\"), '0.30.0', 1],
    ['bash, --version=0.30.0', 'bash', bashCall('  --version=0.30.0 \\'), '0.30.0', 1],
    ['bash, value on the next continuation line', 'bash', bashCall('  --version \\', '  0.30.0 \\'), '0.30.0', 1],
    ['bash, several digits per part', 'bash', bashCall('  --version 10.20.130 \\'), '10.20.130', 1],
    ['bash, the call has a Kyverno install below it', 'bash', `${bashCall('  --version 0.30.0 \\')}\n${KYVERNO_CALL}`, '0.30.0', 1],
    ['bash, the call has a Kyverno install above it', 'bash', `${KYVERNO_CALL}\n${bashCall('  --version 0.30.0 \\')}`, '0.30.0', 5],
    ['nu, quoted version', 'nu', nuCall('            --version "0.30.0"'), '0.30.0', 3],
    ['nu, bare version', 'nu', nuCall('            --version 0.30.0'), '0.30.0', 3],
    ['nu, --version=0.30.0', 'nu', nuCall('            --version=0.30.0'), '0.30.0', 3],
    ['bash, indented as in the runner', 'bash', indented(bashCall('  --version 0.30.0 \\'), '    '), '0.30.0', 1],
    ['bash, indented with a tab', 'bash', indented(bashCall('  --version 0.30.0 \\'), '\t'), '0.30.0', 1],
    ['bash, a backslash right after the release name', 'bash', ['helm upgrade --install cnpg\\', '  cloudnative-pg \\', '  --version 0.30.0 \\', '  --namespace cnpg-system'].join('\n'), '0.30.0', 1],
    ['nu, the release name ends the line', 'nu', ['(', '    helm upgrade --install cnpg', '        cloudnative-pg', '        --version "0.30.0"', ')'].join('\n'), '0.30.0', 2],
    ['bash, an echoed copy of the call above the real one is not a second call', 'bash', `echo "helm upgrade --install cnpg cloudnative-pg --version 0.29.2"\n${bashCall('  --version 0.30.0 \\')}`, '0.30.0', 2],
    ['bash, a cnpg-alt install above the real call is not a second call', 'bash', `${OTHER_RELEASE_CALL}\n${bashCall('  --version 0.30.0 \\')}`, '0.30.0', 2],
  ] as const)('%s gives its version and the line of the call', (_name, flavor, text, version, line) => {
    expect(readCnpgPin('fixture', text, flavor)).toEqual({ version, line });
  });

  test.each(
    ['^0.30', '~0.30.0', '>=0.30', '0.30.x', '0.x', '*', 'latest', '0.30.0-rc1', '0.30', '0.30.0+build', 'v0.30.0', '$CNPG_VERSION', '0.30.0.1']
      .flatMap((version) => (['bash', 'nu'] as const).map((flavor) => [flavor, version] as const))
  )('%s: --version %s is refused as not an exact MAJOR.MINOR.PATCH', (flavor, version) => {
    const text = flavor === 'bash' ? bashCall(`  --version ${version} \\`) : nuCall(`            --version ${version}`);
    expect(() => readCnpgPin('fixture', text, flavor)).toThrow(/fixture:\d+: --version \S+ is not an exact MAJOR\.MINOR\.PATCH/);
  });

  test.each(NOT_THE_CALL)('%s is not the install: no call found', (_name, flavor, text) => {
    expect(() => readCnpgPin('fixture', text, flavor)).toThrow(/fixture: no .* call found/);
  });

  test.each([
    ['bash: no --version', 'bash', bashCall(), /fixture:1: no --version in the .* call \(lines 1-3\)/],
    ['nu: no --version', 'nu', nuCall(), /fixture:3: no --version in the .* call \(lines 3-6\)/],
    ['bash: only a later command (Kyverno) has a --version', 'bash', `${bashCall()}\n${KYVERNO_CALL}`, /fixture:1: no --version/],
    ['bash: only an earlier command (Kyverno) has a --version', 'bash', `${KYVERNO_CALL}\n${bashCall()}`, /fixture:5: no --version/],
    ['nu: only a later command (Kyverno) has a --version', 'nu', `${nuCall()}\n${KYVERNO_CALL}`, /fixture:3: no --version/],
    ['bash: no call at all', 'bash', 'echo nothing to see here\n', /fixture: no .* call found/],
    ['nu: no call at all', 'nu', 'def main [] {}\n', /fixture: no .* call found/],
    ['bash: the call is only mentioned in a comment', 'bash', '# helm upgrade --install cnpg cloudnative-pg --version 0.30.0\n', /fixture: no .* call found/],
    ['bash: two calls', 'bash', `${bashCall('  --version 0.30.0 \\')}\n${bashCall('  --version 0.30.0 \\')}`, /fixture: 2 .* calls found \(lines 1, 7\)/],
    ['nu: two calls', 'nu', `${nuCall('            --version "0.30.0"')}\n${nuCall('            --version "0.30.0"')}`, /fixture: 2 .* calls found/],
    ['bash: two --version flags', 'bash', bashCall('  --version 0.30.0 \\', '  --version 0.29.2 \\'), /fixture:1: more than one --version/],
    ['bash: the call ends the file on a `\\`', 'bash', 'helm upgrade --install cnpg cloudnative-pg \\', /fixture:1: .* has no end/],
    ['nu: the closing `)` is missing', 'nu', '(\n    helm upgrade --install cnpg cloudnative-pg --version "0.30.0"\n', /fixture:2: .* has no end/],
  ] as const)('%s is an error that names the file and the line', (_name, flavor, text, message) => {
    expect(() => readCnpgPin('fixture', text, flavor)).toThrow(message);
  });

  // ---- The flag is read from the call's arguments, as a shell would split them (review CR-002) ----
  // Text that merely contains `--version` (a comment, a quoted value, a later command on the line) is not the flag.

  test.each([
    ['bash: only a trailing comment holds --version', 'bash', L(BASH_HEAD, BASH_REPO, '  --namespace cnpg-system --wait # --version 0.30.0'), /fixture:1: no --version .* \(lines 1-3\)/],
    ['nu: only a trailing comment holds --version', 'nu', nuCall('            --timeout 5m # --version 0.30.0'), /fixture:3: no --version/],
    ['nu: only a comment line inside the call holds --version', 'nu', nuCall('            # --version 0.30.0'), /fixture:3: no --version/],
    ['bash: a comment line ends the command, so the flag below it is not part of the call', 'bash', L(BASH_HEAD, '  # pinned below', '  --version 0.30.0'), /fixture:1: no --version .* \(lines 1-2\)/],
    ['bash: a comment line that names a version also ends the command', 'bash', L(BASH_HEAD, '  # --version 0.30.0', '  --namespace cnpg-system'), /fixture:1: no --version .* \(lines 1-2\)/],
    ['bash: a comment that ends in a backslash does not continue the call into the next command', 'bash', L('helm upgrade --install cnpg cloudnative-pg --wait # not continued \\', KYVERNO_CALL), /fixture:1: no --version .* \(lines 1-1\)/],
    ['bash: --version only inside a double-quoted value', 'bash', L(BASH_HEAD, '  --description "pin --version 9.9.9" \\', '  --namespace cnpg-system'), /fixture:1: no --version/],
    ['bash: --version only inside a single-quoted value', 'bash', L(BASH_HEAD, "  --description 'pin --version 9.9.9' \\", '  --namespace cnpg-system'), /fixture:1: no --version/],
    ['nu: --version only inside a quoted value', 'nu', nuCall('            --description "pin --version 9.9.9"'), /fixture:3: no --version/],
    ['bash: --version after an escaped quote inside a double-quoted value', 'bash', L(BASH_HEAD, '  --description "say \\"hi\\" --version 9.9.9" \\', '  --namespace cnpg-system'), /fixture:1: no --version/],
    ['nu: --version after an escaped quote inside a double-quoted value', 'nu', nuCall('            --description "say \\"hi\\" --version 9.9.9"'), /fixture:3: no --version/],
    ['bash: --version only inside a word with escaped spaces', 'bash', L(BASH_HEAD, '  --description pin\\ --version\\ 9.9.9 \\', '  --namespace cnpg-system'), /fixture:1: no --version/],
    ['bash: only a flag that begins with --version', 'bash', L(BASH_HEAD, '  --versions 9.9.9 \\', '  --namespace cnpg-system'), /fixture:1: no --version/],
    ...[';', '&&', '||', '|'].map((op) => [`bash: --version only after a \`${op}\` on the call's last line`, 'bash', L(BASH_HEAD, BASH_REPO, `  --namespace cnpg-system --wait ${op} echo --version 9.9.9`), /fixture:1: no --version/] as const),
    ...[';', '|'].map((op) => [`nu: --version only after a \`${op}\``, 'nu', nuCall(`            --wait ${op} echo --version 9.9.9`), /fixture:3: no --version/] as const),
    ['bash: the call is followed on its last line by another helm install with a --version', 'bash', L(BASH_HEAD, BASH_REPO, '  --namespace cnpg-system || helm upgrade --install kyverno kyverno/kyverno --version 3.8.2'), /fixture:1: no --version/],
  ] as const)('%s is no --version', (_name, flavor, text, message) => {
    expect(() => readCnpgPin('fixture', text, flavor)).toThrow(message);
  });

  test.each([
    ['bash: --version is the last argument', 'bash', 'helm upgrade --install cnpg cloudnative-pg --version', 1],
    ['bash: --version is followed by another flag', 'bash', 'helm upgrade --install cnpg cloudnative-pg --version --namespace cnpg-system', 1],
    ['bash: --version is followed by another flag on the next line', 'bash', L(BASH_HEAD, '  --version \\', '  --namespace cnpg-system'), 1],
    ['bash: only a comment follows --version', 'bash', L(BASH_HEAD, '  --namespace cnpg-system --version # 0.30.0'), 1],
    ['bash: --version is an empty string', 'bash', L(BASH_HEAD, '  --version "" \\', '  --namespace cnpg-system'), 1],
    ['bash: --version= is empty', 'bash', L(BASH_HEAD, '  --version= \\', '  --namespace cnpg-system'), 1],
    ['nu: --version is followed by another flag', 'nu', nuCall('            --version'), 3],
    ['nu: --version is the last argument', 'nu', L('(', '    helm upgrade --install cnpg cloudnative-pg --version', ')'), 2],
  ] as const)('%s: no version value', (_name, flavor, text, line) => {
    expect(() => readCnpgPin('fixture', text, flavor)).toThrow(new RegExp(`fixture:${line}: --version has no value`));
  });

  test.each([
    ['bash: a comment after the version names an older one', 'bash', L(BASH_HEAD, '  --version 0.30.0 \\', '  --namespace cnpg-system --wait # was --version 0.29.2'), '0.30.0', 1],
    ['bash: a comment on a one-line call', 'bash', 'helm upgrade --install cnpg cloudnative-pg --version 0.30.0 # pinned', '0.30.0', 1],
    ['nu: a comment after the version names an older one', 'nu', nuCall('            --version "0.30.0" # was --version 0.29.2'), '0.30.0', 3],
    ['nu: a comment line above the version names an older one', 'nu', nuCall('            # was --version 0.29.2', '            --version "0.30.0"'), '0.30.0', 3],
    ['bash: another flag has a quoted value with --version in it', 'bash', L(BASH_HEAD, '  --description "pin --version 9.9.9" \\', '  --version 0.30.0 \\', '  --namespace cnpg-system'), '0.30.0', 1],
    ['nu: another flag has a quoted value with --version in it', 'nu', nuCall("            --description 'pin --version 9.9.9'", '            --version "0.30.0"'), '0.30.0', 3],
    ['bash: a # inside single quotes is not a comment', 'bash', L(BASH_HEAD, "  --set 'note=a #b' \\", '  --version 0.30.0 \\', '  --namespace cnpg-system'), '0.30.0', 1],
    ['bash: a # inside double quotes is not a comment', 'bash', L(BASH_HEAD, '  --set "note=a #b" \\', '  --version 0.30.0 \\', '  --namespace cnpg-system'), '0.30.0', 1],
    ['nu: a # inside quotes is not a comment', 'nu', nuCall("            --set 'note=a #b'", '            --version "0.30.0"'), '0.30.0', 3],
    ['bash: a # inside a word is not a comment', 'bash', L(BASH_HEAD, '  --set note=a#b --version 0.30.0 \\', '  --namespace cnpg-system'), '0.30.0', 1],
    ['bash: a quoted value over two lines', 'bash', L('helm upgrade --install cnpg cloudnative-pg --description "a', 'b --version 9.9.9" \\', '  --version 0.30.0'), '0.30.0', 1],
    ['bash: --version="0.30.0"', 'bash', L(BASH_HEAD, '  --version="0.30.0" \\', '  --namespace cnpg-system'), '0.30.0', 1],
    ['nu: --version and its value on separate lines', 'nu', nuCall('            --version', '            "0.30.0"'), '0.30.0', 3],
  ] as const)('%s gives its version', (_name, flavor, text, version, line) => {
    expect(readCnpgPin('fixture', text, flavor)).toEqual({ version, line });
  });

  test.each([
    ['bash: a quote is never closed', 'bash', 'helm upgrade --install cnpg cloudnative-pg --description "oops --version 0.30.0', 1],
    ['nu: a quote is never closed', 'nu', L('(', '    helm upgrade --install cnpg cloudnative-pg --version "0.30.0" --description "oops', ')'), 2],
  ] as const)('%s: the call has no end', (_name, flavor, text, line) => {
    expect(() => readCnpgPin('fixture', text, flavor)).toThrow(new RegExp(`fixture:${line}: .* has no end`));
  });
});

const SITES = [
  { file: 'scripts/cnpg.nu', flavor: 'nu' },
  { file: 'scripts/deploy-dev-complete.sh', flavor: 'bash' },
  { file: 'tests/integration/infrastructure/run-integration-tests.sh', flavor: 'bash' },
] as const;

function readSite(site: (typeof SITES)[number]): CnpgPin {
  return readCnpgPin(site.file, fs.readFileSync(path.join(REPO_ROOT, site.file), 'utf-8'), site.flavor);
}

describe('the CloudNativePG operator install sites pin one exact chart version (GitHub issue #664)', () => {
  test.each(SITES)('$file has exactly one install call and it carries an exact --version', (site) => {
    expect(readSite(site)).toMatchObject({ version: expect.stringMatching(EXACT_VERSION) });
  });

  test('the three sites install the same version', () => {
    const bySite = SITES.map((site) => `${site.file}: ${readSite(site).version}`);
    const versions = new Set(bySite.map((entry) => entry.split(': ')[1]));
    expect(versions.size, `the sites disagree: ${bySite.join(', ')}`).toBe(1);
  });
});
