/**
 * Guard for issue #307: a doc under docs/ that names a file under src/ or tests/ names one that exists.
 *
 * Docs cite code by path and by symbol name (not by line number, which drifts). A renamed, moved or deleted file
 * leaves a citation that sends a reader nowhere; this test fails on it, so the doc is corrected in the same change
 * that moves the file. It checks paths only: it does not check that a cited function or constant exists, or that a
 * claim is still true.
 *
 * Guard for issue #396 too: a link from a doc under docs/ to a heading (`doc.md#anchor`, or `#anchor` in the same doc)
 * names a heading that exists, so renaming a heading breaks the test instead of the link. And each topic that
 * docs/dev/dev-environment.md and docs/troubleshooting.md used to carry in two drifting copies is written in one of
 * them only, with the other linking to it.
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'fs';
import { join, posix, relative, sep } from 'path';

const REPO_ROOT = join(__dirname, '..', '..', '..');
const DOCS_DIR = join(REPO_ROOT, 'docs');

/** Docs that record history: a path there may name a file as it was then. */
const HISTORICAL_DOCS: ReadonlySet<string> = new Set(['docs/CHANGELOG.md']);

/**
 * Deleted files that a current doc names on purpose, by doc, each with the reason. An entry allows the path in its own
 * doc only, so a new citation of the same file in another doc still fails. A test below fails on an entry whose file
 * exists again or that its doc no longer names, so the list cannot keep an entry it no longer needs.
 */
const REMOVED_PATHS_BY_DOC: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'docs/analysis/plugin-boundary.md': {
    'src/core/internal-tools.ts': 'deleted by PRD #55 (#56); the doc records it as the dead code it found',
  },
  'docs/analysis/risks-and-recommendations.md': {
    'src/core/internal-tools.ts': 'deleted by PRD #55 (#56); the doc records the finding as resolved',
  },
};

/**
 * Every `src/...` or `tests/...` file a markdown doc names, as a path from the repository root, in order of appearance,
 * duplicates kept. Two forms:
 * - a path written from the repository root, with or without a leading `./`: a run of letters, digits and `_ . / -`
 *   that ends in an extension and is not part of a longer path (`dist/src/x.ts`, `../src/x.ts`, `@scope/src/x.ts`);
 *   a glob or a placeholder (`*`, `<`, `{`) ends the run before an extension, so it is not a path;
 * - the target of a relative markdown link, resolved against the doc's own folder, when it lands under src/ or tests/.
 *   A link target is read only this way, never as a path from the root.
 */
function citedCodePaths(markdown: string, docPath: string): string[] {
  const rootRelative = /(?<![\w./@-]|\]\()(?:\.\/)?((?:src|tests)\/[\w./-]*[\w-]\.[A-Za-z]+)(?![\w./-]*[\w-])/g;
  const linkTarget = /\]\((?!\w+:|#)([^)\s#]+)[^)]*\)/g;
  const found: Array<{ index: number; path: string }> = [];
  for (const match of markdown.matchAll(rootRelative)) found.push({ index: match.index ?? 0, path: match[1] });
  for (const match of markdown.matchAll(linkTarget)) {
    const path = posix.normalize(posix.join(posix.dirname(docPath), match[1]));
    if (/^(?:src|tests)\//.test(path)) found.push({ index: match.index ?? 0, path });
  }
  return found.sort((a, b) => a.index - b.index).map((entry) => entry.path);
}

/** The distinct `src/` and `tests/` paths a doc names that do not exist, minus the deleted files that doc may name. */
function missingCodePaths(doc: string, markdown: string, exists: (path: string) => boolean): string[] {
  const allowed = REMOVED_PATHS_BY_DOC[doc] ?? {};
  return [...new Set(citedCodePaths(markdown, doc))]
    .filter((path) => !(path in allowed))
    .filter((path) => !exists(path));
}

const existsInRepo = (path: string): boolean => existsSync(join(REPO_ROOT, path));

/** GitHub's anchor for a heading's text: lower case, punctuation and symbols dropped (`_` and `-` kept), spaces as `-`. */
function headingAnchor(text: string): string {
  return text.trim().toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '').replace(/ /g, '-');
}

/**
 * A doc's lines outside fenced code. A fence opens with three or more backticks or tildes (up to three spaces in, after
 * any blockquote `>` markers) and closes on a line of the same character, at least as long, so a shorter fence inside
 * it stays code. A fence opened inside a blockquote also closes where that blockquote ends.
 */
function linesOutsideFences(markdown: string): string[] {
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

/**
 * The anchors of a doc's headings outside fenced code. A repeated anchor gets the next `-1`, `-2`, ... that no heading
 * has taken yet, as GitHub's slugger does.
 */
function headingAnchors(markdown: string): Set<string> {
  const anchors = new Set<string>();
  const repeats = new Map<string, number>();
  for (const line of linesOutsideFences(markdown)) {
    const heading = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (!heading) continue;
    const base = headingAnchor(heading[1]);
    let anchor = base;
    while (anchors.has(anchor)) {
      const next = (repeats.get(base) ?? 0) + 1;
      repeats.set(base, next);
      anchor = `${base}-${next}`;
    }
    anchors.add(anchor);
  }
  return anchors;
}

/**
 * Every link to a heading in a markdown file (`[text](other.md#anchor)`, or `[text](#anchor)` for the doc itself)
 * outside fenced code, as the target's path from the repository root and the anchor, in order of appearance. Links
 * with a scheme are skipped.
 */
function headingLinks(markdown: string, docPath: string): Array<{ doc: string; anchor: string }> {
  const link = /\]\((?!\w+:)([^)\s#]*)#([^)\s]+)\)/g;
  return [...linesOutsideFences(markdown).join('\n').matchAll(link)]
    .map((match) => ({
      doc: match[1] === '' ? docPath : posix.normalize(posix.join(posix.dirname(docPath), match[1])),
      anchor: match[2],
    }))
    .filter((target) => target.doc.endsWith('.md'));
}

/** The heading links in a doc that name a file that does not exist or a heading that file does not have. */
function brokenHeadingLinks(doc: string, markdown: string, read: (path: string) => string | null): string[] {
  return headingLinks(markdown, doc)
    .filter(({ doc: target, anchor }) => {
      const text = read(target);
      return text === null || !headingAnchors(text).has(anchor);
    })
    .map(({ doc: target, anchor }) => `${target}#${anchor}`);
}

const readInRepo = (path: string): string | null =>
  existsInRepo(path) ? readFileSync(join(REPO_ROOT, path), 'utf8') : null;

const DEV_ENVIRONMENT = 'docs/dev/dev-environment.md';
const TROUBLESHOOTING = 'docs/troubleshooting.md';

/**
 * The topics GitHub issue #396 found in both docs, each with the doc that keeps it and a line that only a copy of it
 * would write. Environment tables, deployment steps, configuration rules and curl commands live in dev-environment.md;
 * troubleshooting entries (symptom, cause, fix) live in troubleshooting.md.
 */
const SINGLE_HOME_TOPICS: ReadonlyArray<{ topic: string; home: string; marker: string }> = [
  {
    topic: 'the NLP curl commands',
    home: DEV_ENVIRONMENT,
    marker: 'curl -s -X POST http://nlp-ms.127.0.0.1.nip.io/api/v1/nlp/resolutions',
  },
  { topic: 'deploying the dev cluster', home: DEV_ENVIRONMENT, marker: 'npm run dev:deploy -- --kubeconfig ~/.kube/config' },
  {
    topic: 'rebuilding the local image',
    home: DEV_ENVIRONMENT,
    marker: 'docker build --file Dockerfile --tag nlp-ms-dev-local:latest .',
  },
  { topic: 'the AI provider variables and their precedence', home: DEV_ENVIRONMENT, marker: 'export AI_PROVIDER=' },
  { topic: 'a stale AI_PROVIDER_KEY in CI', home: TROUBLESHOOTING, marker: 'gh run rerun <run-id> --failed' },
  { topic: 'switching CI to deepseek', home: TROUBLESHOOTING, marker: 'sync_variable "AI_PROVIDER_BASE_URL"' },
  { topic: 'nlp-ms-secrets pruned by Helm', home: TROUBLESHOOTING, marker: 'helm uninstall nlp-ms-stack' },
];

function markdownFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return markdownFiles(path);
    return entry.name.endsWith('.md') ? [path] : [];
  });
}

describe('citedCodePaths', () => {
  it('finds a path written from the repository root, in backticks and in prose', () => {
    const text = [
      'See `src/tools/intent-resolution.ts` `applyLocationGate`, and tests/integration/helpers/run.sh too.',
      'Dataset src/evaluation/datasets/operation-classification.jsonl.',
    ].join('\n');

    expect(citedCodePaths(text, 'docs/analysis/a.md')).toEqual([
      'src/tools/intent-resolution.ts',
      'tests/integration/helpers/run.sh',
      'src/evaluation/datasets/operation-classification.jsonl',
    ]);
  });

  it('resolves a relative link against the doc\'s folder and keeps it only when it lands under src/ or tests/', () => {
    const text = [
      'See [the stub](../../tests/integration/README.md#deterministic-ai-provider-stub)',
      'and [the tool](../../src/tools/dispatch-intent.ts "title").',
      'Not code: [guide](../nlp-natural-language-guide.md), [web](https://example.com/src/x.ts), [here](#src),',
      'and [a sibling](../src/x.ts), which from docs/analysis/ lands in docs/src/.',
    ].join('\n');

    expect(citedCodePaths(text, 'docs/analysis/a.md')).toEqual([
      'tests/integration/README.md',
      'src/tools/dispatch-intent.ts',
    ]);
    expect(citedCodePaths('[the tool](../src/tools/dispatch-intent.ts)', 'docs/a.md')).toEqual(['src/tools/dispatch-intent.ts']);
  });

  it('finds a path written from the repository root with a leading ./ and drops the ./', () => {
    const text = 'Run ./tests/integration/infrastructure/run-integration-tests.sh, or see `./src/core/a.ts`.';

    expect(citedCodePaths(text, 'docs/dev/a.md')).toEqual([
      'tests/integration/infrastructure/run-integration-tests.sh',
      'src/core/a.ts',
    ]);
  });

  it('reads a link target only as a link, resolved against the doc\'s folder, not as a path from the root', () => {
    expect(citedCodePaths('[x](./src/a.ts) and [y](tests/b.ts)', 'docs/a.md')).toEqual([]);
    expect(citedCodePaths('[x](./src/a.ts)', 'a.md')).toEqual(['src/a.ts']);
  });

  it('keeps a path that ends a sentence or is followed by a line number', () => {
    expect(citedCodePaths('It lives in src/core/a.ts. Then (src/core/b.ts:42), src/core/c.ts;', 'docs/a.md')).toEqual([
      'src/core/a.ts',
      'src/core/b.ts',
      'src/core/c.ts',
    ]);
  });

  it('ignores directories, globs, placeholders and paths that only contain src/ or tests/', () => {
    const text = [
      'All of `src/tools/` and tests/unit/**/*.test.ts.',
      'A new file: src/tools/<name>.ts or tests/integration/tools/{feature}.test.ts.',
      'Built output: dist/src/server.js, ../src/x.ts, @scope/src/y.ts, mysrc/z.ts, packages/agentic-tools/src/index.ts.',
    ].join('\n');

    expect(citedCodePaths(text, 'docs/a.md')).toEqual([]);
  });
});

describe('missingCodePaths', () => {
  const gone = 'src/core/internal-tools.ts';
  const exists = (path: string): boolean => path !== gone;

  it('allows a deleted file only in a doc listed for it', () => {
    expect(missingCodePaths('docs/analysis/plugin-boundary.md', `See \`${gone}\`.`, exists)).toEqual([]);
    expect(missingCodePaths('docs/analysis/other.md', `See \`${gone}\`.`, exists)).toEqual([gone]);
  });

  it('reports each missing path once, and no path that exists', () => {
    const text = `\`${gone}\`, \`src/core/a.ts\` and \`${gone}\` again.`;
    expect(missingCodePaths('docs/a.md', text, exists)).toEqual([gone]);
  });
});

describe('docs/ cite only src/ and tests/ files that exist', () => {
  const docs = markdownFiles(DOCS_DIR)
    .map((path) => relative(REPO_ROOT, path).split(sep).join(posix.sep))
    .filter((doc) => !HISTORICAL_DOCS.has(doc));

  it('reads some docs that cite code (the scan is not empty)', () => {
    const cited = docs.flatMap((doc) => citedCodePaths(readFileSync(join(REPO_ROOT, doc), 'utf8'), doc));
    expect(docs.length).toBeGreaterThan(10);
    expect(cited.length).toBeGreaterThan(50);
  });

  it.each(docs)('%s', (doc) => {
    const missing = missingCodePaths(doc, readFileSync(join(REPO_ROOT, doc), 'utf8'), existsInRepo);

    expect(missing, `${doc} cites files that do not exist; correct the path or the claim`).toEqual([]);
  });

  const allowedRemovals = Object.entries(REMOVED_PATHS_BY_DOC).flatMap(([doc, paths]) =>
    Object.keys(paths).map((path) => [doc, path]),
  );

  it.each(allowedRemovals)('%s may name %s only while the file is gone and the doc still names it', (doc, path) => {
    expect(existsInRepo(path), `${path} exists again; drop its REMOVED_PATHS_BY_DOC entry`).toBe(false);
    expect(citedCodePaths(readFileSync(join(REPO_ROOT, doc), 'utf8'), doc)).toContain(path);
  });
});

describe('headingAnchors', () => {
  it('gives GitHub\'s anchor for each heading: code marks and punctuation dropped, `_` and `-` kept', () => {
    const text = [
      '# Troubleshooting',
      '### Embeddings without `OPENAI_API_KEY` (GitHub issue #302)',
      '## A degraded capability status in `version`',
      '### kind load fails: Docker/kind containerd v4 incompatibility',
      '## ✅ Done — twice',
    ].join('\n');

    expect([...headingAnchors(text)]).toEqual([
      'troubleshooting',
      'embeddings-without-openai_api_key-github-issue-302',
      'a-degraded-capability-status-in-version',
      'kind-load-fails-dockerkind-containerd-v4-incompatibility',
      '-done--twice',
    ]);
  });

  it('numbers a repeated heading and ignores a # line inside fenced code', () => {
    const text = ['## Fix', '```bash', '# Set required env vars', '```', '## Fix'].join('\n');

    expect([...headingAnchors(text)]).toEqual(['fix', 'fix-1']);
  });

  it('skips a suffix another heading already took, as GitHub does', () => {
    expect([...headingAnchors(['## Fix', '## Fix-1', '## Fix'].join('\n'))]).toEqual(['fix', 'fix-1', 'fix-2']);
  });

  it('closes a fence only with its own marker, at least as long, so a fence inside a longer one stays code', () => {
    const text = ['````markdown', '```bash', '# Not a heading', '```', '# Still not', '````', '## After'].join('\n');

    expect([...headingAnchors(text)]).toEqual(['after']);
    expect([...headingAnchors(['~~~', '```', '# In tilde fence', '~~~', '## Out'].join('\n'))]).toEqual(['out']);
  });
});

describe('brokenHeadingLinks', () => {
  const docs: Record<string, string> = {
    'docs/troubleshooting.md': '# Troubleshooting\n### Known Patterns\n',
    'docs/dev/dev-environment.md': '# Dev\n## Dev Cluster Deployment\n',
  };
  const read = (path: string): string | null => docs[path] ?? null;

  it('resolves a link against the doc\'s folder and finds its heading', () => {
    const text = 'See [patterns](../troubleshooting.md#known-patterns) and [deploy](#dev-cluster-deployment).';

    expect(brokenHeadingLinks('docs/dev/dev-environment.md', text, read)).toEqual([]);
  });

  it('reports a heading the target does not have, and a target that does not exist', () => {
    const text = '[a](../troubleshooting.md#nlp-curl-commands), [b](../gone.md#x), [c](https://e.com/a.md#y), [d](../x.ts#L1)';

    expect(brokenHeadingLinks('docs/dev/dev-environment.md', text, read)).toEqual([
      'docs/troubleshooting.md#nlp-curl-commands',
      'docs/gone.md#x',
    ]);
  });

  it('ignores a link inside fenced code, which is an example, not a link', () => {
    const text = ['```markdown', 'See [example](missing.md#anchor).', '```', '[real](#nope)'].join('\n');

    expect(brokenHeadingLinks('docs/dev/dev-environment.md', text, read)).toEqual(['docs/dev/dev-environment.md#nope']);
  });

  it('ignores a link inside a fence in a blockquote, closed by its marker or by the end of the blockquote', () => {
    const closed = ['> ```markdown', '> [example](missing.md#anchor)', '> ```', '[real](#nope)'].join('\n');
    const unclosed = ['> ```', '> [example](missing.md#anchor)', '', '[real](#nope)'].join('\n');

    expect(brokenHeadingLinks('docs/dev/dev-environment.md', closed, read)).toEqual(['docs/dev/dev-environment.md#nope']);
    expect(brokenHeadingLinks('docs/dev/dev-environment.md', unclosed, read)).toEqual([
      'docs/dev/dev-environment.md#nope',
    ]);
  });
});

describe('docs/ link only to headings that exist', () => {
  const docs = markdownFiles(DOCS_DIR)
    .map((path) => relative(REPO_ROOT, path).split(sep).join(posix.sep))
    .filter((doc) => !HISTORICAL_DOCS.has(doc));

  it.each(docs)('%s', (doc) => {
    const broken = brokenHeadingLinks(doc, readFileSync(join(REPO_ROOT, doc), 'utf8'), readInRepo);

    expect(broken, `${doc} links to headings that do not exist; correct the link or the heading`).toEqual([]);
  });
});

describe(`each topic of GitHub issue #396 lives in one of ${DEV_ENVIRONMENT} and ${TROUBLESHOOTING}`, () => {
  const linkTo: Readonly<Record<string, string>> = {
    [DEV_ENVIRONMENT]: '](dev/dev-environment.md',
    [TROUBLESHOOTING]: '](../troubleshooting.md',
  };

  it.each(SINGLE_HOME_TOPICS)('$topic: in $home only, and the other doc links there', ({ home, marker }) => {
    const other = home === DEV_ENVIRONMENT ? TROUBLESHOOTING : DEV_ENVIRONMENT;
    const otherText = readFileSync(join(REPO_ROOT, other), 'utf8');

    expect(readFileSync(join(REPO_ROOT, home), 'utf8')).toContain(marker);
    expect(otherText, `${other} writes a copy of this topic; link to ${home} instead`).not.toContain(marker);
    expect(otherText).toContain(linkTo[home]);
  });
});
