/**
 * Unit Tests: Prompt file loader (CR-009 group 6.2)
 *
 * loadPromptFile is the generic YAML-frontmatter Markdown loader reused by
 * src/core/providers/host-provider.ts. Tests write real files to a temp dir and
 * run the real loader — fs is the boundary being exercised, not something to
 * fake, and the hand-rolled frontmatter parser's edge cases are the point.
 */

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadPromptFile } from '../../../src/tools/prompts';

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'prompts-test-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** Write a prompt file and return its path. */
function writePrompt(name: string, contents: string): string {
  const filePath = path.join(tmpDir, name);
  fs.writeFileSync(filePath, contents, 'utf8');
  return filePath;
}

describe('loadPromptFile — valid files', () => {
  test('parses name, description and the trimmed body', () => {
    const file = writePrompt(
      'basic.md',
      ['---', 'name: resolve-intent', 'description: Resolve a natural-language intent', '---', '', 'Do the thing.', ''].join('\n')
    );

    expect(loadPromptFile(file)).toEqual({
      name: 'resolve-intent',
      description: 'Resolve a natural-language intent',
      content: 'Do the thing.',
      arguments: undefined,
      source: 'built-in',
    });
  });

  test('defaults source to built-in and honours an explicit user source', () => {
    const file = writePrompt(
      'sourced.md',
      ['---', 'name: n', 'description: d', '---', 'body'].join('\n')
    );

    expect(loadPromptFile(file).source).toBe('built-in');
    expect(loadPromptFile(file, 'user').source).toBe('user');
  });

  test('strips surrounding double and single quotes from scalar values', () => {
    const file = writePrompt(
      'quoted.md',
      ['---', 'name: "quoted-name"', "description: 'quoted description'", '---', 'body'].join('\n')
    );

    const prompt = loadPromptFile(file);
    expect(prompt.name).toBe('quoted-name');
    expect(prompt.description).toBe('quoted description');
  });

  test('keeps a colon inside a value (only the first colon splits key from value)', () => {
    const file = writePrompt(
      'colon.md',
      ['---', 'name: n', 'description: Usage: run it like this', '---', 'body'].join('\n')
    );

    expect(loadPromptFile(file).description).toBe('Usage: run it like this');
  });

  test('carries an optional category through as extra metadata', () => {
    const file = writePrompt(
      'category.md',
      ['---', 'name: n', 'description: d', 'category: intent', '---', 'body'].join('\n')
    );

    // category is parsed into the metadata bag, but the returned Prompt only
    // surfaces name/description/content/arguments/source.
    const prompt = loadPromptFile(file);
    expect(prompt.name).toBe('n');
    expect(prompt).not.toHaveProperty('category');
  });

  test('preserves internal blank lines and markdown structure in the body', () => {
    const body = '# Heading\n\nParagraph one.\n\n- item\n- item';
    const file = writePrompt(
      'body.md',
      ['---', 'name: n', 'description: d', '---', '', body, '  '].join('\n')
    );

    expect(loadPromptFile(file).content).toBe(body);
  });

  test('accepts an empty body (frontmatter-only file)', () => {
    const file = writePrompt('empty-body.md', ['---', 'name: n', 'description: d', '---', ''].join('\n'));

    expect(loadPromptFile(file).content).toBe('');
  });

  test('ignores a stray line with no colon in the frontmatter', () => {
    const file = writePrompt(
      'stray.md',
      ['---', 'name: n', 'this line has no colon', 'description: d', '---', 'body'].join('\n')
    );

    expect(loadPromptFile(file).name).toBe('n');
    expect(loadPromptFile(file).description).toBe('d');
  });

  test('a body containing a --- separator does not truncate the content (lazy frontmatter match)', () => {
    const file = writePrompt(
      'hr.md',
      ['---', 'name: n', 'description: d', '---', 'before', '---', 'after'].join('\n')
    );

    expect(loadPromptFile(file).content).toBe('before\n---\nafter');
  });
});

describe('loadPromptFile — defaultName fallback', () => {
  test('uses defaultName when the frontmatter has no name (skill-folder case)', () => {
    const file = writePrompt('no-name.md', ['---', 'description: d', '---', 'body'].join('\n'));

    expect(loadPromptFile(file, 'built-in', 'folder-derived-name').name).toBe('folder-derived-name');
  });

  test('frontmatter name wins over defaultName', () => {
    const file = writePrompt(
      'has-name.md',
      ['---', 'name: explicit', 'description: d', '---', 'body'].join('\n')
    );

    expect(loadPromptFile(file, 'built-in', 'folder-derived-name').name).toBe('explicit');
  });

  test('an empty defaultName does not rescue a missing name', () => {
    const file = writePrompt('no-name-2.md', ['---', 'description: d', '---', 'body'].join('\n'));

    expect(() => loadPromptFile(file, 'built-in', '')).toThrow(/Missing required metadata/);
  });
});

describe('loadPromptFile — arguments array', () => {
  test('parses single-line array items', () => {
    const file = writePrompt(
      'args-inline.md',
      ['---', 'name: n', 'description: d', 'arguments:', '  - name: intent', '  - name: submit', '---', 'body'].join('\n')
    );

    expect(loadPromptFile(file).arguments).toEqual([{ name: 'intent' }, { name: 'submit' }]);
  });

  test('parses multi-line array items with description and required', () => {
    const file = writePrompt(
      'args-multiline.md',
      [
        '---',
        'name: n',
        'description: d',
        'arguments:',
        '  - name: intent',
        '    description: The natural-language intent',
        '    required: true',
        '  - name: submit',
        '    description: Submit immediately',
        '    required: false',
        '---',
        'body',
      ].join('\n')
    );

    expect(loadPromptFile(file).arguments).toEqual([
      { name: 'intent', description: 'The natural-language intent', required: true },
      { name: 'submit', description: 'Submit immediately', required: false },
    ]);
  });

  test('parses `required` case-insensitively, and anything not "true" is false', () => {
    const file = writePrompt(
      'args-required.md',
      [
        '---',
        'name: n',
        'description: d',
        'arguments:',
        '  - name: a',
        '    required: TRUE',
        '  - name: b',
        '    required: yes',
        '---',
        'body',
      ].join('\n')
    );

    const args = loadPromptFile(file).arguments!;
    expect(args[0].required).toBe(true);
    expect(args[1].required).toBe(false);
  });

  test('strips quotes from argument values', () => {
    const file = writePrompt(
      'args-quoted.md',
      [
        '---',
        'name: n',
        'description: d',
        'arguments:',
        '  - name: "intent"',
        "    description: 'quoted arg description'",
        '---',
        'body',
      ].join('\n')
    );

    expect(loadPromptFile(file).arguments).toEqual([
      { name: 'intent', description: 'quoted arg description' },
    ]);
  });

  test('drops an array item that never yields a name', () => {
    const file = writePrompt(
      'args-nameless.md',
      [
        '---',
        'name: n',
        'description: d',
        'arguments:',
        '  - description: no name on this one',
        '  - name: kept',
        '---',
        'body',
      ].join('\n')
    );

    expect(loadPromptFile(file).arguments).toEqual([{ name: 'kept' }]);
  });

  test('leaves arguments undefined when the array is present but empty', () => {
    const file = writePrompt(
      'args-empty.md',
      ['---', 'name: n', 'description: d', 'arguments:', '---', 'body'].join('\n')
    );

    expect(loadPromptFile(file).arguments).toBeUndefined();
  });

  test('an inline `arguments: value` is discarded rather than treated as metadata', () => {
    // Only a bare `arguments:` opens the array parser; the simple key-value
    // branch explicitly refuses to write an `arguments` key.
    const file = writePrompt(
      'args-inline-scalar.md',
      ['---', 'name: n', 'description: d', 'arguments: not-an-array', '---', 'body'].join('\n')
    );

    expect(loadPromptFile(file).arguments).toBeUndefined();
  });

  test('a continuation line indented fewer than four spaces ends the item', () => {
    const file = writePrompt(
      'args-shallow.md',
      [
        '---',
        'name: n',
        'description: d',
        'arguments:',
        '  - name: a',
        '   description: only three spaces — not a continuation',
        '---',
        'body',
      ].join('\n')
    );

    expect(loadPromptFile(file).arguments).toEqual([{ name: 'a' }]);
  });
});

describe('loadPromptFile — failure paths', () => {
  test('throws a wrapped error naming the file when it does not exist', () => {
    const missing = path.join(tmpDir, 'nope.md');

    expect(() => loadPromptFile(missing)).toThrow(new RegExp(`Failed to load prompt file ${missing.replace(/\\/g, '\\\\')}`));
    expect(() => loadPromptFile(missing)).toThrow(/ENOENT/);
  });

  test('preserves the original error as `cause`', () => {
    const missing = path.join(tmpDir, 'nope.md');

    try {
      loadPromptFile(missing);
      expect.unreachable('loadPromptFile should have thrown');
    } catch (error) {
      expect((error as Error).cause).toBeInstanceOf(Error);
      expect(((error as Error).cause as NodeJS.ErrnoException).code).toBe('ENOENT');
    }
  });

  test('throws when the file has no YAML frontmatter at all', () => {
    const file = writePrompt('no-frontmatter.md', '# Just a markdown file\n');

    expect(() => loadPromptFile(file)).toThrow(/Invalid prompt file format: missing YAML frontmatter/);
  });

  test('throws when the frontmatter is not closed', () => {
    const file = writePrompt('unclosed.md', ['---', 'name: n', 'description: d', 'body without a closing fence'].join('\n'));

    expect(() => loadPromptFile(file)).toThrow(/missing YAML frontmatter/);
  });

  test('throws when the opening fence is not the first line', () => {
    const file = writePrompt(
      'late-fence.md',
      ['', '---', 'name: n', 'description: d', '---', 'body'].join('\n')
    );

    expect(() => loadPromptFile(file)).toThrow(/missing YAML frontmatter/);
  });

  test('throws when name is missing and no defaultName is supplied', () => {
    const file = writePrompt('no-name.md', ['---', 'description: d', '---', 'body'].join('\n'));

    expect(() => loadPromptFile(file)).toThrow(/Missing required metadata/);
    expect(() => loadPromptFile(file)).toThrow(/name, description/);
  });

  test('throws when description is missing', () => {
    const file = writePrompt('no-desc.md', ['---', 'name: n', '---', 'body'].join('\n'));

    expect(() => loadPromptFile(file)).toThrow(/Missing required metadata/);
  });

  test('throws when a key is present but its value is empty', () => {
    // `description:` with nothing after it fails the `(.+)` value match, so the
    // key is never recorded — an empty description is rejected, not accepted.
    const file = writePrompt('empty-value.md', ['---', 'name: n', 'description:', '---', 'body'].join('\n'));

    expect(() => loadPromptFile(file)).toThrow(/Missing required metadata/);
  });

  test('throws when the file uses CRLF line endings', () => {
    // The frontmatter regex is anchored on bare \n. A Windows-authored prompt
    // file is rejected loudly rather than silently parsed as bodyless content.
    const file = writePrompt(
      'crlf.md',
      ['---', 'name: n', 'description: d', '---', 'body'].join('\r\n')
    );

    expect(() => loadPromptFile(file)).toThrow(/missing YAML frontmatter/);
  });

  test('throws when handed a directory instead of a file', () => {
    expect(() => loadPromptFile(tmpDir)).toThrow(/Failed to load prompt file/);
  });
});
