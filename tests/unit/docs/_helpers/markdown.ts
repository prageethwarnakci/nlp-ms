/**
 * Shared helper for the tests/unit/docs tests that read a markdown doc's links and headings (GitHub issues #396 and
 * #713). Moved out of doc-code-paths.test.ts unchanged, so the tests that read links agree on what is fenced code and on
 * which files are the docs.
 */
import { readdirSync } from 'fs';
import { join } from 'path';

/** Every `.md` file under `dir`, at any depth, as an absolute path. */
export function markdownFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return markdownFiles(path);
    return entry.name.endsWith('.md') ? [path] : [];
  });
}

/**
 * A doc's lines outside fenced code. A fence opens with three or more backticks or tildes (up to three spaces in, after
 * any blockquote `>` markers) and closes on a line of the same character, at least as long, so a shorter fence inside
 * it stays code. A fence opened inside a blockquote also closes where that blockquote ends.
 */
export function linesOutsideFences(markdown: string): string[] {
  const outside: string[] = [];
  let fence: { char: string; length: number; quoteDepth: number } | null = null;
  for (const line of markdown.split('\n')) {
    const quote = /^(?: {0,3}> ?)*/.exec(line)?.[0] ?? '';
    const quoteDepth = (quote.match(/>/g) ?? []).length;
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.slice(quote.length));
    if (fence !== null && quoteDepth < fence.quoteDepth) fence = null;
    if (fence === null && marker) {
      fence = { char: marker[1][0], length: marker[1].length, quoteDepth };
    } else if (fence !== null) {
      const closes = marker && marker[1][0] === fence.char && marker[1].length >= fence.length && !marker[2].trim();
      if (closes) fence = null;
    } else {
      outside.push(line);
    }
  }
  return outside;
}
