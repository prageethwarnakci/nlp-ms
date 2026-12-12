/**
 * Unit guard: `.env.example` (GitHub issue #329 item 6).
 *
 * The file was deleted in 20d3161c and `.gitignore` ignores `.env*`, so nothing documented the variables a local
 * `.env` needs. It is restored, minimal: the AI provider variables, OPENAI_API_KEY and the EMBEDDINGS_* fallback
 * EmbeddingService uses when OPENAI_API_KEY is empty. It holds no value at all, only empty assignments and comments, so a
 * copy that is sourced before it is filled in sets nothing that could be mistaken for a key, and no real value can be
 * committed in it unnoticed.
 */

import { describe, expect, test } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

const REPO_ROOT = path.join(__dirname, '../../..');
const ENV_EXAMPLE = path.join(REPO_ROOT, '.env.example');
const VARIABLES = [
  'AI_PROVIDER',
  'AI_MODEL',
  'AI_PROVIDER_KEY',
  'AI_PROVIDER_BASE_URL',
  'OPENAI_API_KEY',
  'EMBEDDINGS_API_KEY',
  'EMBEDDINGS_BASE_URL',
];

const gitIgnores = (file: string): boolean =>
  spawnSync('git', ['check-ignore', '--quiet', '--no-index', file], { cwd: REPO_ROOT }).status === 0;

const lines = (): string[] => fs.readFileSync(ENV_EXAMPLE, 'utf-8').split('\n');

describe('.env.example', () => {
  test('is not git-ignored, while .env and other .env* files still are', () => {
    expect(gitIgnores('.env.example')).toBe(false);
    expect(gitIgnores('.env')).toBe(true);
    expect(gitIgnores('.env.local')).toBe(true);
    expect(gitIgnores('.env.example.bak')).toBe(true);
  });

  test('assigns exactly the AI provider, OpenAI and embeddings-fallback variables, each once and empty', () => {
    const assignments = lines().filter(line => line.trim() && !line.trim().startsWith('#'));

    expect(assignments).toEqual(VARIABLES.map(name => `export ${name}=`));
  });

  test('every comment is free of anything that looks like a key', () => {
    const comments = lines().filter(line => line.trim().startsWith('#'));

    expect(comments.length).toBeGreaterThan(0);
    for (const comment of comments) {
      expect(comment).not.toMatch(/\b(sk-[A-Za-z0-9_-]{6,}|gh[opusr]_[A-Za-z0-9]{6,}|github_pat_[A-Za-z0-9_]{6,}|AKIA[A-Z0-9]{8,})/);
    }
  });

  test('sources in bash and sets each variable to an empty string', () => {
    const result = spawnSync(
      'bash',
      ['-c', `set -eu\nsource .env.example\nfor v in ${VARIABLES.join(' ')}; do printf '%s=[%s]\\n' "$v" "\${!v}"; done`],
      { cwd: REPO_ROOT, encoding: 'utf-8', env: { PATH: process.env.PATH ?? '', HOME: path.join(REPO_ROOT, 'tmp') } }
    );

    expect(result.stderr).toBe('');
    expect(result.stdout).toBe(VARIABLES.map(name => `${name}=[]\n`).join(''));
  });
});
