/**
 * Guard for GitHub issue #713: a doc under docs/ links to a path the CI mirror leaves out.
 *
 * CI runs only in the public mirror (docs/dev/ci-mirror.md), and the mirror does not receive the paths in
 * scripts/mirror-rules/exclude.txt. A link from docs/ to one of them resolves here and goes nowhere there. When it
 * names a heading (`SECURITY.md#...`) the mirror's "docs/ link only to headings that exist" test fails
 * (doc-code-paths.test.ts); any other such link is a dead link in the public copy. PR #650 found the first one only
 * after a mirror run, because no local test knew the path was left out.
 *
 * This test finds it before the push. "Left out" is answered by the matcher in ../ci/_helpers/mirror-exclude-rules.ts,
 * which mirror-rules-real-tree.test.ts checks against what the real script leaves out of the real tree, so this test
 * and the mirror agree on what is excluded.
 *
 * It reads links the way doc-code-paths.test.ts does: outside fenced code, and a link written in inline code still
 * counts, because the mirror's check counts it too. The fix for a hit is the one PR #650 used: name the file without
 * linking it, or take the path off the exclude list.
 *
 * The scan of the real docs is skipped in the mirror itself, which has no scripts/mirror-rules/ (the rules are not
 * published). The fixture tests run everywhere.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join, posix, relative, sep } from 'path';
import { excludeRuleFor, readExcludeRules } from '../ci/_helpers/mirror-exclude-rules';
import { MIRROR_REPO } from '../ci/_helpers/workflow-conditions';
import { linesOutsideFences, markdownFiles } from './_helpers/markdown';

const REPO_ROOT = join(__dirname, '..', '..', '..');
const DOCS_DIR = join(REPO_ROOT, 'docs');
const IN_THE_MIRROR = process.env.GITHUB_REPOSITORY === MIRROR_REPO;

interface ExcludedLink {
  /** The doc that holds the link, as a path from the repository root. */
  doc: string;
  /** The link's target as written, anchor and all. */
  link: string;
  /** The path from the repository root that the target resolves to. */
  path: string;
  /** The line of exclude.txt that leaves that path out. */
  rule: string;
}

/** The most lines a reference definition is read over: its label may run over line ends, and its target may start on the line after the colon. */
const DEFINITION_MAX_LINES = 5;

/**
 * The target of every markdown link in a doc outside fenced code, as written, in order of appearance: inline links and
 * images (`[text](target "title")`, `![alt](target)`, `[text](<target>)`) and reference definitions (`[label]: target`,
 * not a footnote). A definition is matched over the lines from its first up to the next blank line, at most
 * DEFINITION_MAX_LINES, as CommonMark lets a label run over a line end and a target start on the line after the colon.
 * It may sit in a blockquote or a list item, so the quote and list markers and any indentation in front of each line are
 * skipped.
 *
 * This errs towards reporting, on purpose, where telling the two apart would take a Markdown parser (a new dependency)
 * or tracking block containers: a definition counts whether or not a reference uses it (that would take the whole
 * reference-link grammar: shortcut and collapsed references, folded labels), and one indented four spaces counts
 * although at the top level that is a code block and inside a list item a paragraph. A missed link is the failure this
 * test exists to stop; a false hit is one rename. Not read: a link target on the line after `](`, which the mirror's
 * heading check does not read either, and HTML (`<a href>`; none in docs/). Targets with a scheme are kept here and
 * dropped when resolved.
 */
function linkTargets(markdown: string): string[] {
  const inline = /\]\(\s*(<[^>\n]*>|[^)\s]*)/g;
  const container = /^(?:[ \t]*(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t])))*[ \t]*/;
  const definition = /^\[(?!\^)(?:[^\]\\]|\\.)+\]:\s*(<[^>\n]*>|\S+)/;
  const lines = linesOutsideFences(markdown);
  const bare = lines.map((line) => line.slice(container.exec(line)?.[0].length ?? 0));
  const targets: string[] = [];
  lines.forEach((line, index) => {
    if (bare[index].startsWith('[')) {
      const paragraph: string[] = [];
      for (let next = index; next < bare.length && next < index + DEFINITION_MAX_LINES && bare[next].trim() !== ''; next++) {
        paragraph.push(bare[next]);
      }
      const defined = definition.exec(paragraph.join('\n'));
      if (defined) targets.push(defined[1]);
    }
    for (const match of line.matchAll(inline)) targets.push(match[1]);
  });
  return targets;
}

/**
 * The path from the repository root that a link in `doc` points at, or null when it points at no path of this
 * repository: an in-page anchor, a URL with a scheme (`https:`, `mailto:`) or without one (`//host/x`), or a path that
 * climbs out of the repository. The anchor and query are dropped, `%20` and the like are decoded, and a target that
 * starts with `/` is read from the repository root, as GitHub does.
 */
function repoPathOf(doc: string, target: string): string | null {
  const bare = target.replace(/^<(.*)>$/, '$1').split(/[?#]/)[0];
  if (bare === '' || /^(?:[A-Za-z][A-Za-z\d+.-]*:|\/\/)/.test(bare)) return null;
  let decoded = bare;
  try {
    decoded = decodeURIComponent(bare);
  } catch {
    // Not valid percent-encoding: read it as written.
  }
  const resolved = decoded.startsWith('/')
    ? posix.normalize(decoded.slice(1))
    : posix.normalize(posix.join(posix.dirname(doc), decoded));
  return resolved === '..' || resolved.startsWith('../') ? null : resolved;
}

/**
 * The links in a doc whose target the mirror leaves out, in order of appearance. A link to a directory counts as a link
 * into it, with or without a trailing slash. A doc the mirror does not receive is not scanned: nobody reads its links
 * there.
 */
function excludedLinks(doc: string, markdown: string, rules: readonly string[]): ExcludedLink[] {
  if (excludeRuleFor(doc, rules) !== undefined) return [];
  const found: ExcludedLink[] = [];
  for (const link of linkTargets(markdown)) {
    const path = repoPathOf(doc, link);
    if (path === null) continue;
    const rule = excludeRuleFor(path, rules) ?? excludeRuleFor(path.endsWith('/') ? path : `${path}/`, rules);
    if (rule !== undefined) found.push({ doc, link, path, rule });
  }
  return found;
}

/** One line per hit: the doc, the link, the path it resolves to and the rule that leaves it out. */
function describeHit({ doc, link, path, rule }: ExcludedLink): string {
  return `${doc} links to "${link}", which is ${path}; the CI mirror leaves it out (rule "${rule}" in scripts/mirror-rules/exclude.txt)`;
}

describe('excludedLinks (fixtures, not the real docs)', () => {
  const rules = ['.claude/', 'SECURITY.md', 'assets/', 'docs/dev/gitlab-export.md', 'scripts/mirror-rules/'];

  describe('Positive Cases', () => {
    it('reports the link PR #650 added: a heading of an excluded file, naming the doc, the link, the path and the rule', () => {
      const doc = 'docs/ai-engine/setup/deployment.md';
      const link = '../../../SECURITY.md#the-agentic-tools-plugin-trust-model';
      const text = `See [the trust model](${link}) for the limits.`;

      const hits = excludedLinks(doc, text, rules);

      expect(hits).toEqual([{ doc, link, path: 'SECURITY.md', rule: 'SECURITY.md' }]);
      expect(describeHit(hits[0])).toBe(
        `${doc} links to "${link}", which is SECURITY.md; the CI mirror leaves it out (rule "SECURITY.md" in scripts/mirror-rules/exclude.txt)`,
      );
    });

    it('reports a link to an excluded file with no anchor, which the mirror would also show as a dead link', () => {
      expect(excludedLinks('docs/security.md', 'See [policy](../SECURITY.md).', rules)).toEqual([
        { doc: 'docs/security.md', link: '../SECURITY.md', path: 'SECURITY.md', rule: 'SECURITY.md' },
      ]);
    });

    it('reports a link to an excluded file that lives inside docs/', () => {
      expect(excludedLinks('docs/dev/ci-mirror.md', 'See [GitLab](gitlab-export.md#intro).', rules)).toEqual([
        { doc: 'docs/dev/ci-mirror.md', link: 'gitlab-export.md#intro', path: 'docs/dev/gitlab-export.md', rule: 'docs/dev/gitlab-export.md' },
      ]);
    });

    it('reports a link into an excluded directory, at any depth, and one to the directory itself with or without a slash', () => {
      const text = ['[a](../../.claude/settings.json)', '[b](../../scripts/mirror-rules/nested/x.txt)', '[c](../../assets)', '[d](../../assets/)'].join('\n');

      expect(excludedLinks('docs/dev/a.md', text, rules).map(({ path, rule }) => [path, rule])).toEqual([
        ['.claude/settings.json', '.claude/'],
        ['scripts/mirror-rules/nested/x.txt', 'scripts/mirror-rules/'],
        ['assets', 'assets/'],
        ['assets/', 'assets/'],
      ]);
    });

    it('reports a link written from the repository root with a leading slash', () => {
      expect(excludedLinks('docs/dev/a.md', '[x](/SECURITY.md#top)', rules).map(({ path }) => path)).toEqual(['SECURITY.md']);
    });

    it('reports an image, a reference definition, an angle-bracket target, a target with a title and a percent-encoded one', () => {
      const text = [
        '![logo](../assets/logo.png)',
        '[ref]: ../SECURITY.md "the policy"',
        '[x](<../SECURITY.md#a>)',
        '[y](../SECURITY.md "title")',
        '[z](../%53ECURITY.md)',
      ].join('\n');

      expect(excludedLinks('docs/a.md', text, rules).map(({ link }) => link)).toEqual([
        '../assets/logo.png',
        '../SECURITY.md',
        '<../SECURITY.md#a>',
        '../SECURITY.md',
        '../%53ECURITY.md',
      ]);
    });

    it('reports a reference definition whose destination is on the next line, as CommonMark allows', () => {
      const text = ['See [policy] for the limits.', '', '[policy]:', '    ../SECURITY.md#top "the policy"', '', '[other]:', '<../assets/a.png>'].join('\n');

      expect(excludedLinks('docs/a.md', text, rules).map(({ link }) => link)).toEqual(['../SECURITY.md#top', '<../assets/a.png>']);
    });

    it('reports a reference definition inside a blockquote or a list item, on the same line or the next, at any depth', () => {
      const text = [
        '> [a]: ../SECURITY.md#one',
        '> See [a].',
        '',
        '> [b]:',
        '> ../SECURITY.md#two',
        '',
        '> > [c]: ../assets/c.png',
        '',
        '- [d]: ../SECURITY.md#three',
        '1. [e]:',
        '   ../SECURITY.md#four',
        '  * [f]: ../.claude/f.md',
      ].join('\n');

      expect(excludedLinks('docs/a.md', text, rules).map(({ link }) => link)).toEqual([
        '../SECURITY.md#one',
        '../SECURITY.md#two',
        '../assets/c.png',
        '../SECURITY.md#three',
        '../SECURITY.md#four',
        '../.claude/f.md',
      ]);
    });

    it('reports a reference definition indented under a list item, with or without a marker, as in a list item\'s second paragraph', () => {
      const text = ['- Item', '', '    [policy]: ../SECURITY.md#top', '', '    See [policy].', '', '2. Item', '', '      [other]:', '      ../assets/a.png'].join('\n');

      expect(excludedLinks('docs/a.md', text, rules).map(({ link }) => link)).toEqual(['../SECURITY.md#top', '../assets/a.png']);
    });

    it('reports a definition in an indented code block too: indentation alone cannot tell it from a list item\'s paragraph without tracking containers, and one rename fixes the false hit', () => {
      const text = ['    [code]: ../SECURITY.md', '', '    - [policy]: ../assets/a.png'].join('\n');

      expect(excludedLinks('docs/a.md', text, rules).map(({ link }) => link)).toEqual(['../SECURITY.md', '../assets/a.png']);
    });

    it('reports a reference definition whose label runs over a line end, with the destination on the same line or the next', () => {
      const text = ['[security', 'policy]: ../SECURITY.md#top', '', 'See [security policy].', '', '> [long', '> label]:', '> ../assets/a.png'].join('\n');

      expect(excludedLinks('docs/a.md', text, rules).map(({ link }) => link)).toEqual(['../SECURITY.md#top', '../assets/a.png']);
    });

    it('reports a reference definition that no reference uses: it still names a file the public copy lacks, and telling use from non-use needs the whole reference-link grammar', () => {
      expect(excludedLinks('docs/a.md', '[unused]: ../SECURITY.md', rules).map(({ path }) => path)).toEqual(['SECURITY.md']);
    });

    it('reports every hit, in order of appearance, one per link', () => {
      const text = '[one](../SECURITY.md#a) text [two](../.claude/x.md)\n[three](../SECURITY.md#a)';

      expect(excludedLinks('docs/a.md', text, rules).map(({ path }) => path)).toEqual(['SECURITY.md', '.claude/x.md', 'SECURITY.md']);
    });

    it('reports a link written in inline code, because the mirror\'s heading check reads it as a link too', () => {
      expect(excludedLinks('docs/a.md', 'Write `[x](../SECURITY.md#top)` here.', rules)).toHaveLength(1);
    });

    it('reports a link outside a fence that follows a closed fence', () => {
      const text = ['```', '[in fence](../SECURITY.md)', '```', '[after](../SECURITY.md)'].join('\n');

      expect(excludedLinks('docs/a.md', text, rules).map(({ link }) => link)).toEqual(['../SECURITY.md']);
    });
  });

  describe('Negative Cases', () => {
    it('does not report a link to a path the mirror receives, in docs/ or elsewhere', () => {
      const text = [
        '[a](other.md#heading)',
        '[b](../../README.md)',
        '[c](../../src/core/a.ts)',
        '[d](../../scripts/mirror-to-ci-repo.sh)',
        '[e](/docs/dev/ci-mirror.md)',
        '[f](../)',
      ].join('\n');

      expect(excludedLinks('docs/dev/a.md', text, rules)).toEqual([]);
    });

    it('does not report a path that only starts like an excluded one', () => {
      const text = '[a](../SECURITY.md.bak) [b](../SECURITY.md-notes.md) [c](../scripts/mirror-rules-extra/x.md) [d](../.claude-notes/x.md) [e](../security.md)';

      expect(excludedLinks('docs/a.md', text, rules)).toEqual([]);
    });

    it('does not report an external URL, with or without a scheme, even when it names an excluded file', () => {
      const text = [
        '[a](https://github.com/example/repo/blob/main/SECURITY.md#top)',
        '[b](http://example.com/assets/x.png)',
        '[c](mailto:security@example.com)',
        '[d](//example.com/SECURITY.md)',
        '[ref]: https://example.com/SECURITY.md',
      ].join('\n');

      expect(excludedLinks('docs/a.md', text, rules)).toEqual([]);
    });

    it('does not report an in-page anchor, even one that is named like an excluded file', () => {
      expect(excludedLinks('docs/a.md', '[a](#heading) [b](#SECURITY.md) [c]()', rules)).toEqual([]);
    });

    it('does not report text that names an excluded file without linking it (the fix PR #650 used)', () => {
      const text = 'The limits are in `SECURITY.md` (the section on the plugin trust model), and in assets/ too.';

      expect(excludedLinks('docs/a.md', text, rules)).toEqual([]);
    });

    it('does not report a link inside fenced code, or a footnote that only looks like a definition', () => {
      const text = ['```markdown', 'See [example](../SECURITY.md#top).', '[ref]: ../SECURITY.md', '```', '[^1]: SECURITY.md is not a link'].join('\n');

      expect(excludedLinks('docs/a.md', text, rules)).toEqual([]);
    });

    it('does not read a label with nothing after it as a definition, nor the line below a footnote label', () => {
      const text = ['[policy]:', '', '../SECURITY.md', '', '[^1]:', '../SECURITY.md'].join('\n');

      expect(excludedLinks('docs/a.md', text, rules)).toEqual([]);
    });

    it('does not read a footnote in a blockquote, or a label that a quote breaks off from its destination, as a definition', () => {
      const text = ['> [^1]: ../SECURITY.md', '', '> [policy]:', '>', '> ../SECURITY.md'].join('\n');

      expect(excludedLinks('docs/a.md', text, rules)).toEqual([]);
    });

    it('does not join a label or a destination across a blank line, which ends a paragraph', () => {
      const text = ['[security', '', 'policy]: ../SECURITY.md', '', '[other]:', '', '../SECURITY.md'].join('\n');

      expect(excludedLinks('docs/a.md', text, rules)).toEqual([]);
    });

    it('does not read an inline link, or a bracketed word, at the start of a line as a definition', () => {
      const text = ['[policy](../README.md) is in', ']: ../SECURITY.md', '', '[word] ../SECURITY.md'].join('\n');

      expect(excludedLinks('docs/a.md', text, rules)).toEqual([]);
    });

    it('does not report a link that climbs out of the repository, which is no path of it', () => {
      expect(excludedLinks('docs/a.md', '[x](../../SECURITY.md) [y](../../../../SECURITY.md)', rules)).toEqual([]);
    });

    it('does not scan a doc the mirror does not receive: its links are read nowhere', () => {
      const text = '[a](../../SECURITY.md#top) [b](../../.claude/x.md)';

      expect(excludedLinks('docs/dev/gitlab-export.md', text, rules)).toEqual([]);
      expect(excludedLinks('docs/dev/other.md', text, rules)).toHaveLength(2);
    });

    it('reports nothing when no path is excluded', () => {
      expect(excludedLinks('docs/a.md', '[x](../SECURITY.md#top) [y](../assets/z.png)', [])).toEqual([]);
    });

    it('keeps a target that is not valid percent-encoding as written instead of throwing', () => {
      expect(excludedLinks('docs/a.md', '[x](../100%.md) [y](../SECURITY.md%)', rules)).toEqual([]);
    });
  });
});

describe.skipIf(IN_THE_MIRROR)('docs/ link only to paths the CI mirror receives', () => {
  const docs = markdownFiles(DOCS_DIR).map((path) => relative(REPO_ROOT, path).split(sep).join(posix.sep));
  let rules: string[] = [];

  beforeAll(() => {
    rules = readExcludeRules(REPO_ROOT);
  });

  it('reads the real exclude rules and some docs with links (the scan is not empty)', () => {
    const links = docs.flatMap((doc) => linkTargets(readFileSync(join(REPO_ROOT, doc), 'utf8')));

    expect(rules.length).toBeGreaterThan(0);
    expect(docs.length).toBeGreaterThan(10);
    expect(links.length).toBeGreaterThan(100);
  });

  it.each(docs)('%s', (doc) => {
    const hits = excludedLinks(doc, readFileSync(join(REPO_ROOT, doc), 'utf8'), rules).map(describeHit);

    expect(
      hits,
      `${doc} links into a path the CI mirror leaves out. There the link goes nowhere, and a heading link fails the mirror's doc-code-paths test. ` +
        'Name the file without linking it (as PR #650 did), or take the path off scripts/mirror-rules/exclude.txt.',
    ).toEqual([]);
  });
});
