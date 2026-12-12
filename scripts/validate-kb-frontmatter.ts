import { existsSync, readFileSync, readdirSync } from 'fs';
import { basename, dirname, join, resolve } from 'path';
import {
  Frontmatter,
  VALID_TYPES,
  ValidType,
  extractFrontmatter,
  splitFrontmatter,
  validateFrontmatter,
} from '../src/core/frontmatter';

export type { Frontmatter, ValidType };
export { VALID_TYPES, extractFrontmatter, splitFrontmatter, validateFrontmatter };

export interface MarkdownLink {
  text: string;
  target: string;
}

const LINK_RE = /\[([^\]]+)\]\(([^)]+)\)/g;

export function extractMarkdownLinks(content: string): MarkdownLink[] {
  const links: MarkdownLink[] = [];
  let match: RegExpExecArray | null;
  LINK_RE.lastIndex = 0;
  while ((match = LINK_RE.exec(content)) !== null) {
    const [, text, target] = match;
    if (!/^https?:\/\//.test(target)) {
      links.push({ text, target });
    }
  }
  return links;
}

export function validateFile(filePath: string): string[] {
  const content = readFileSync(filePath, 'utf-8');
  const frontmatter = extractFrontmatter(content);

  if (!frontmatter) {
    return [`Missing frontmatter: ${filePath}`];
  }

  const errors = validateFrontmatter(frontmatter).map((message) => `${message}: ${filePath}`);

  const fileDir = dirname(filePath);
  for (const link of extractMarkdownLinks(content)) {
    const resolvedPath = resolve(fileDir, link.target);
    if (!existsSync(resolvedPath)) {
      errors.push(`Broken link in ${filePath}: [${link.text}](${link.target}) -> ${resolvedPath} does not exist`);
    }
  }

  return errors;
}

export function findMarkdownFiles(rootDir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    const entryPath = join(rootDir, entry.name);
    if (entry.isDirectory()) {
      files.push(...findMarkdownFiles(entryPath));
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      files.push(entryPath);
    }
  }
  return files;
}

export function isExcludedFromValidation(filePath: string): boolean {
  // README.md is documentation about the directory, not an OKF concept file.
  return basename(filePath) === 'README.md';
}

function main(): void {
  const kbRoot = resolve(__dirname, '..', 'examples/knowledgebase/im/baseline/nlp-kb');
  const files = findMarkdownFiles(kbRoot).filter((file) => !isExcludedFromValidation(file));
  const allErrors = files.flatMap((file) => validateFile(file));

  if (allErrors.length > 0) {
    console.error('Validation errors:');
    for (const err of allErrors) console.error(`  - ${err}`);
    process.exit(1);
  } else {
    console.log(`All nlp-kb files validated (${files.length} files, 0 errors)`);
    process.exit(0);
  }
}

if (require.main === module) {
  main();
}
