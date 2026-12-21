/**
 * Unit Test: the port probe of the NetworkPolicy cluster test (GitHub issue #725)
 *
 * tests/integration/helpers/port-probe.ts builds the bash a probe pod runs to say whether a port of the chart's Qdrant is
 * open or blocked. A "blocked" that the probe did not earn makes the cluster test pass with no policy in force, so the
 * script is run here in bash against a `timeout` that answers each connection attempt from a list, and a `sleep` that does
 * nothing. No network and no cluster is touched.
 */

import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { portProbeScript, type Reach } from '../../integration/helpers/port-probe';
import { createSuiteDir, removeSuiteDir, writeExecutable } from './_helpers/bash-function';

const BASE_DIR = path.join(__dirname, '../../../tmp', 'integration-port-probe-test');
const OPEN = '0';
const DROPPED = '1';

let suiteDir: string;
let run = 0;

beforeAll(() => {
  suiteDir = createSuiteDir(BASE_DIR);
  // Each call takes the first line of $ANSWERS as its exit status; the last line answers every later call.
  writeExecutable(
    path.join(suiteDir, 'timeout'),
    `#!/usr/bin/env bash
read -r status < "$ANSWERS"
[ "$(wc -l < "$ANSWERS")" -gt 1 ] && sed -i 1d "$ANSWERS"
echo x >> "$ANSWERS.calls"
exit "$status"
`
  );
  writeExecutable(path.join(suiteDir, 'sleep'), '#!/usr/bin/env bash\nexit 0\n');
});

afterAll(() => removeSuiteDir(suiteDir, BASE_DIR));

/** What the script prints, and how many connections it attempted, when the attempts answer as listed. */
function probe(answers: string[], expected: Reach): { line: string; attempts: number } {
  const file = path.join(suiteDir, `answers-${run++}`);
  fs.writeFileSync(file, `${answers.join('\n')}\n`);
  const line = execFileSync('bash', ['-c', portProbeScript('qdrant.example', '6333', expected)], {
    encoding: 'utf-8',
    env: { PATH: `${suiteDir}:${process.env.PATH}`, ANSWERS: file },
  }).trim();
  return { line, attempts: fs.readFileSync(`${file}.calls`, 'utf-8').split('\n').filter(Boolean).length };
}

const times = (n: number, answer: string): string[] => Array<string>(n).fill(answer);

describe('the port probe of the NetworkPolicy cluster test (#725)', () => {
  test.each<[string, Reach, string[], string, number]>([
    ['a port that never answers', 'blocked', [DROPPED], 'blocked', 4],
    ['one failure, then a port that answers', 'blocked', [DROPPED, OPEN], 'open', 15],
    ['a connection let through before the policy is programmed', 'blocked', [OPEN, OPEN, DROPPED], 'blocked', 6],
    ['a port that answers every third time', 'blocked', times(5, 'x').flatMap(() => [DROPPED, DROPPED, OPEN]), 'open', 15],
    [
      'a port that answers on the second to last attempt and fails on the last',
      'blocked',
      [...times(4, 'x').flatMap(() => [DROPPED, DROPPED, OPEN]), DROPPED, OPEN, DROPPED],
      'unstable',
      15,
    ],
    ['an open port', 'open', [OPEN], 'open', 1],
    ['a port that answers after three failures', 'open', [DROPPED, DROPPED, DROPPED, OPEN], 'open', 4],
    ['a port that never answers', 'open', [DROPPED], 'blocked', 15],
  ])('%s, expected %s', (_name, expected, answers, result, attempts) => {
    expect(probe(answers, expected)).toEqual({ line: `port 6333 ${result}`, attempts });
  });

  test('a connection that succeeds once in fifteen never counts as blocked unless four failures follow it', () => {
    for (let at = 0; at < 15; at++) {
      // Failures before `at` are kept under four by a success every third attempt.
      const before = [...Array(at)].map((_, i) => (i % 3 === 2 ? OPEN : DROPPED));
      const { line } = probe([...before, OPEN, ...times(14 - at, DROPPED), DROPPED], 'blocked');

      const after = 14 - at;
      expect({ at, line }).toEqual({ at, line: `port 6333 ${after >= 4 ? 'blocked' : after === 0 ? 'open' : 'unstable'}` });
    }
  });
});
