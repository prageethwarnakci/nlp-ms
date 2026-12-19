/**
 * Guard for issue #316: code, tests, changelog fragments and docs that cite an OpenSpec change folder cite one that
 * exists.
 *
 * A comment such as "see the change's design.md Decision 3" names the change by its folder under `openspec/changes/`.
 * When a merged change is archived, its folder moves to `openspec/changes/archive/<date>-<name>/` and the old path
 * sends a reader nowhere. This test fails on such a path, so it is corrected when the change is archived. It checks
 * folders only: it does not check that a cited file, decision or section inside the folder exists.
 *
 * Scanned: every file under `src/`, `packages/agentic-tools/src/`, `tests/`, `changelog.d/` and `docs/`, except the
 * release history `docs/CHANGELOG.md` (see `RELEASE_HISTORY`). The pure helpers are self-tested on synthetic text, with
 * the path prefix assembled at run time so that this file does not itself cite a folder.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'fs';
import { join, relative, sep } from 'path';

const REPO_ROOT = join(__dirname, '..', '..', '..');
const CHANGES_DIR = 'openspec/changes';
const SCANNED_ROOTS = ['src', 'packages/agentic-tools/src', 'tests', 'changelog.d', 'docs'];

/**
 * Not scanned: `docs/CHANGELOG.md` is the release history towncrier writes from `changelog.d/` fragments
 * (`pyproject.toml`). A released note keeps the path its change had when it was released, so archiving that change
 * later must not force an edit to the history.
 */
const RELEASE_HISTORY: ReadonlySet<string> = new Set(['docs/CHANGELOG.md']);

/** The prefix every cited folder starts with, assembled so this file's own fixtures are not read as citations. */
const PREFIX = `${CHANGES_DIR}/`;

/**
 * Every change folder a text cites, as a path under `openspec/changes/` (`<name>` or `archive/<date>-<name>`), with the
 * 1-based line it is on, in order of appearance. A folder name is the whole run of lowercase letters, digits and
 * hyphens, so a placeholder such as `<name>` is not a citation and a file inside the folder (`.../design.md`) is not
 * part of it. A run that ends in a hyphen before a glob or a placeholder (`archive/2026-12-03-*`) is a pattern, not a
 * folder; one that ends in a hyphen anywhere else (a name broken across a line) is kept, so it is reported.
 */
function citedChangeFolders(text: string): Array<{ line: number; folder: string }> {
  const citation = /openspec\/changes\/((?:archive\/)?[a-z0-9][a-z0-9-]*)(?![a-z0-9-])/g;
  return [...text.matchAll(citation)]
    .filter((match) => !(match[1].endsWith('-') && /[*<{]/.test(text.charAt((match.index ?? 0) + match[0].length))))
    .map((match) => ({ line: text.slice(0, match.index ?? 0).split('\n').length, folder: match[1] }));
}

/** Each citation in a file's text whose folder does not exist, as `file:line openspec/changes/<folder>`. */
function missingChangeFolders(file: string, text: string, exists: (folder: string) => boolean): string[] {
  return citedChangeFolders(text)
    .filter(({ folder }) => !exists(folder))
    .map(({ line, folder }) => `${file}:${line} ${PREFIX}${folder}`);
}

const folderExists = (folder: string): boolean => existsSync(join(REPO_ROOT, CHANGES_DIR, folder));

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) return [];
    const path = join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(path) : entry.isFile() ? [path] : [];
  });
}

const scannedFiles = SCANNED_ROOTS.flatMap((root) => filesUnder(join(REPO_ROOT, root)))
  .map((path) => relative(REPO_ROOT, path).split(sep).join('/'))
  .filter((file) => !RELEASE_HISTORY.has(file))
  .map((file) => ({ file, text: readFileSync(join(REPO_ROOT, file), 'utf8') }));

describe('citedChangeFolders', () => {
  it('finds an active change, an archived change and a folder whose file continues on the next line', () => {
    const text = [
      `// see ${PREFIX}add-a-thing/design.md Decision 3`,
      ` * Spec: ${PREFIX}archive/2026-12-03-fix-a-thing (capability some-capability)`,
      ` * (${PREFIX}archive/2026-09-10-move-a-thing/`,
      ' * design.md)',
    ].join('\n');

    expect(citedChangeFolders(text)).toEqual([
      { line: 1, folder: 'add-a-thing' },
      { line: 2, folder: 'archive/2026-12-03-fix-a-thing' },
      { line: 3, folder: 'archive/2026-09-10-move-a-thing' },
    ]);
  });

  it('does not read a placeholder as a folder', () => {
    const text = `Changes live at ${PREFIX}<name>/ and, once merged, ${PREFIX}archive/<date>-<name>/.`;

    expect(citedChangeFolders(text).map(({ folder }) => folder)).toEqual(['archive']);
  });

  it('does not read a glob or a placeholder that ends a name as a folder', () => {
    const text = `Archived as ${PREFIX}archive/2026-12-03-* and ${PREFIX}archive/2026-12-04-<name>, or ${PREFIX}okf-{a,b}.`;

    expect(citedChangeFolders(text)).toEqual([]);
  });

  it('keeps a name that is broken across a line, so the broken path is reported', () => {
    const text = [`// ${PREFIX}fix-a-`, '// thing/design.md'].join('\n');

    expect(citedChangeFolders(text)).toEqual([{ line: 1, folder: 'fix-a-' }]);
  });

  it('finds nothing in text that cites no change', () => {
    expect(citedChangeFolders('openspec/specs/dispatch-confirmation-gate/spec.md and changes/x')).toEqual([]);
  });
});

describe('missingChangeFolders', () => {
  const existing = new Set(['archive', 'add-a-thing', 'archive/2026-12-03-fix-a-thing']);
  const exists = (folder: string): boolean => existing.has(folder);

  it('reports a change folder that was moved to the archive, with its file and line', () => {
    const text = ['// first line', `// see ${PREFIX}fix-a-thing/design.md`].join('\n');

    expect(missingChangeFolders('src/a.ts', text, exists)).toEqual([`src/a.ts:2 ${PREFIX}fix-a-thing`]);
  });

  it('reports an archive path whose date or name is wrong', () => {
    const text = `see ${PREFIX}archive/2026-12-04-fix-a-thing`;

    expect(missingChangeFolders('tests/b.test.ts', text, exists)).toEqual([
      `tests/b.test.ts:1 ${PREFIX}archive/2026-12-04-fix-a-thing`,
    ]);
  });

  it('accepts an active change, an archived change and the archive itself', () => {
    const text = `${PREFIX}add-a-thing ${PREFIX}archive/2026-12-03-fix-a-thing ${PREFIX}archive/<date>-<name>`;

    expect(missingChangeFolders('changelog.d/c.doc.md', text, exists)).toEqual([]);
  });
});

describe('OpenSpec change folders cited in src/, packages/agentic-tools/src/, tests/, changelog.d/ and docs/', () => {
  it('scans every root, and the roots cite at least one change folder', () => {
    for (const root of SCANNED_ROOTS) {
      expect(scannedFiles.some(({ file }) => file.startsWith(`${root}/`)), root).toBe(true);
    }
    expect(scannedFiles.flatMap(({ text }) => citedChangeFolders(text)).length).toBeGreaterThan(0);
  });

  it('skips only the release history, which exists', () => {
    for (const file of RELEASE_HISTORY) {
      expect(existsSync(join(REPO_ROOT, file)), file).toBe(true);
      expect(scannedFiles.some((scanned) => scanned.file === file), file).toBe(false);
    }
    expect(scannedFiles.some(({ file }) => file.startsWith('docs/') && file.endsWith('.md'))).toBe(true);
  });

  it('cites only change folders that exist (an archived change is under openspec/changes/archive/<date>-<name>/)', () => {
    const missing = scannedFiles.flatMap(({ file, text }) => missingChangeFolders(file, text, folderExists));

    expect(missing).toEqual([]);
  });
});
