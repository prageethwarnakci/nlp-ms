import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  extractFrontmatter,
  extractMarkdownLinks,
  validateFile,
  validateFrontmatter,
  findMarkdownFiles,
  isExcludedFromValidation,
  splitFrontmatter,
} from '../../../scripts/validate-kb-frontmatter.js';

describe('validate-kb-frontmatter', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'kb-validate-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  describe('extractFrontmatter', () => {
    it('parses a valid frontmatter block', () => {
      const content = [
        '---',
        'type: intent-resolution-config',
        'title: Example',
        '---',
        '',
        '# Example',
      ].join('\n');

      expect(extractFrontmatter(content)).toEqual({
        type: 'intent-resolution-config',
        title: 'Example',
      });
    });

    it('returns null when there is no frontmatter block', () => {
      expect(extractFrontmatter('# Example\n\nNo frontmatter here.')).toBeNull();
    });
  });

  describe('splitFrontmatter', () => {
    it('splits a leading frontmatter block from the body, parsing the frontmatter and stripping exactly the newline that ends the closing delimiter line', () => {
      // Only the single newline immediately after the closing "---" is stripped -- a
      // blank separator line between the delimiter and the body (as used throughout
      // this repo's KB fixtures) is preserved as a leading blank line in `body`.
      const content = ['---', 'type: reference', 'title: Example', '---', '', '# Example', '', 'Body text.'].join('\n');

      expect(splitFrontmatter(content)).toEqual({
        frontmatter: { type: 'reference', title: 'Example' },
        body: '\n# Example\n\nBody text.',
      });
    });

    it('strips the sole trailing newline with no leftover blank line when the body starts immediately after the delimiter', () => {
      const content = ['---', 'type: reference', 'title: Example', '---', 'Body text.'].join('\n');

      expect(splitFrontmatter(content)).toEqual({
        frontmatter: { type: 'reference', title: 'Example' },
        body: 'Body text.',
      });
    });

    it('returns { frontmatter: null, body: content } unchanged when there is no frontmatter block', () => {
      const content = '# Example\n\nNo frontmatter here.';

      expect(splitFrontmatter(content)).toEqual({
        frontmatter: null,
        body: content,
      });
    });

    it('throws a controlled FrontmatterParseError (not the raw YAMLParseError) on malformed YAML, and never leaks source content', () => {
      // Unclosed flow sequence in the frontmatter block -- throws yaml.YAMLParseError
      // from parseYaml(), which would otherwise source-prettify and echo the
      // offending line (here standing in for what could be a sensitive value).
      const content = ['---', 'password: "SUPER_SECRET_VALUE', '---', 'body'].join('\n');

      let thrown: unknown;
      try {
        splitFrontmatter(content);
        expect.fail('splitFrontmatter should have thrown on malformed YAML');
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).name).toBe('FrontmatterParseError');
      expect((thrown as Error).message).not.toMatch(/YAMLParseError/i);
      expect((thrown as Error).message).not.toContain('SUPER_SECRET_VALUE');
    });
  });

  describe('extractMarkdownLinks', () => {
    it('extracts relative links and ignores external http(s) links', () => {
      const content = [
        'See [sibling](./other.md) and [registry](../location-registry.md).',
        'Also see [external](https://example.com/docs).',
      ].join('\n');

      expect(extractMarkdownLinks(content)).toEqual([
        { text: 'sibling', target: './other.md' },
        { text: 'registry', target: '../location-registry.md' },
      ]);
    });
  });

  describe('validateFile — positive case', () => {
    it('returns no errors for a valid resolution-config.md with a resolving link', () => {
      const domainDir = join(root, 'load-balancer');
      mkdirSync(domainDir);
      writeFileSync(join(root, 'location-registry.md'), '---\ntype: location-registry\n---\n# Location Registry\n');
      const filePath = join(domainDir, 'resolution-config.md');
      writeFileSync(
        filePath,
        [
          '---',
          'type: intent-resolution-config',
          'title: Load Balancer Intent Resolution Configuration',
          'description: Resolves load balancer intents.',
          'tags: [load-balancer, resolution]',
          'timestamp: 2026-07-17',
          'domain: load-balancer',
          'scope: internal',
          'service: [load-balancer]',
          '---',
          '',
          '# Load Balancer Intent Resolution Configuration',
          '',
          'See [location-registry.md](../location-registry.md) for locations.',
        ].join('\n'),
      );

      expect(validateFile(filePath)).toEqual([]);
    });
  });

  describe('validateFile — index.md (kb-index type)', () => {
    it('accepts type: kb-index with no errors', () => {
      const domainDir = join(root, 'load-balancer');
      mkdirSync(domainDir);
      writeFileSync(join(domainDir, 'resolution-config.md'), '# placeholder\n');
      const filePath = join(domainDir, 'index.md');
      writeFileSync(
        filePath,
        [
          '---',
          'type: kb-index',
          'title: Load Balancer Domain Index',
          'description: Navigation index for the load-balancer domain.',
          'tags: [load-balancer, index, navigation]',
          'timestamp: 2026-07-17',
          'domain: load-balancer',
          'scope: internal',
          '---',
          '',
          '# Load Balancer Domain Index',
          '',
          '- [resolution-config.md](./resolution-config.md)',
        ].join('\n'),
      );

      expect(validateFile(filePath)).toEqual([]);
    });
  });

  describe('validateFile — negative cases', () => {
    it('fails when frontmatter is missing entirely', () => {
      const filePath = join(root, 'no-frontmatter.md');
      writeFileSync(filePath, '# No Frontmatter\n\nJust content.\n');

      const errors = validateFile(filePath);

      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatch(/missing frontmatter/i);
    });

    it('fails when the type field is empty', () => {
      const filePath = join(root, 'empty-type.md');
      writeFileSync(filePath, '---\ntype: ""\ntitle: X\ndescription: Y\ntags: [a]\ntimestamp: 2026-07-17\ndomain: x\n---\n# X\n');

      const errors = validateFile(filePath);

      expect(errors.some((e) => /missing or empty 'type'/i.test(e))).toBe(true);
    });

    it('fails when the type value is not in the allowed set', () => {
      const filePath = join(root, 'bad-type.md');
      writeFileSync(
        filePath,
        '---\ntype: not-a-real-type\ntitle: X\ndescription: Y\ntags: [a]\ntimestamp: 2026-07-17\ndomain: x\n---\n# X\n',
      );

      const errors = validateFile(filePath);

      expect(errors.some((e) => /invalid 'type' value/i.test(e))).toBe(true);
    });

    it('fails on a broken internal link', () => {
      const filePath = join(root, 'broken-link.md');
      writeFileSync(
        filePath,
        [
          '---',
          'type: intent-spec-catalogue',
          'title: X',
          'description: Y',
          'tags: [a]',
          'timestamp: 2026-07-17',
          'domain: x',
          '---',
          '',
          '# X',
          '',
          'See [does not exist](./nonexistent.md).',
        ].join('\n'),
      );

      const errors = validateFile(filePath);

      expect(errors.some((e) => /broken link/i.test(e) && e.includes('nonexistent.md'))).toBe(true);
    });

    it('fails when location-registry.md has a domain other than shared', () => {
      const filePath = join(root, 'location-registry.md');
      writeFileSync(
        filePath,
        '---\ntype: location-registry\ntitle: Location Registry\ndescription: Locations.\ntags: [location]\ntimestamp: 2026-07-17\ndomain: load-balancer\n---\n# Location Registry\n',
      );

      const errors = validateFile(filePath);

      expect(errors.some((e) => /location-registry\.md must have domain: shared/i.test(e))).toBe(true);
    });

    it('passes when location-registry.md has domain: shared', () => {
      const filePath = join(root, 'location-registry.md');
      writeFileSync(
        filePath,
        '---\ntype: location-registry\ntitle: Location Registry\ndescription: Locations.\ntags: [location]\ntimestamp: 2026-07-17\ndomain: shared\nscope: internal\n---\n# Location Registry\n',
      );

      expect(validateFile(filePath)).toEqual([]);
    });

    it('fails when a standard field (e.g. title) is missing', () => {
      const filePath = join(root, 'missing-title.md');
      writeFileSync(
        filePath,
        '---\ntype: intent-resolution-config\ndescription: Y\ntags: [a]\ntimestamp: 2026-07-17\ndomain: x\nscope: internal\nservice: [x]\n---\n# X\n',
      );

      const errors = validateFile(filePath);

      expect(errors.some((e) => /missing 'title'/i.test(e))).toBe(true);
    });
  });

  describe('validateFrontmatter — OKF schema extension (PRD #108 Milestone 2)', () => {
    const baseResolutionConfig: import('../../../scripts/validate-kb-frontmatter.js').Frontmatter = {
      type: 'intent-resolution-config',
      title: 'X',
      description: 'Y',
      tags: ['a'],
      timestamp: '2026-07-17',
      domain: 'x',
      scope: 'internal',
      service: ['surgical-connectivity'],
    };

    describe('type', () => {
      it('rejects type: [unexpected] (an array) with a controlled error, not a raw TypeError (CR-005)', () => {
        const errors = validateFrontmatter({ ...baseResolutionConfig, type: ['unexpected'] } as any);

        expect(errors.some((e) => /invalid 'type' value/i.test(e))).toBe(true);
      });

      it('rejects type: {foo: bar} (an object) with a controlled error, not a raw TypeError (CR-005)', () => {
        const errors = validateFrontmatter({ ...baseResolutionConfig, type: { foo: 'bar' } } as any);

        expect(errors.some((e) => /invalid 'type' value/i.test(e))).toBe(true);
      });
    });

    describe('scope', () => {
      it('rejects a document with no scope field', () => {
        const { scope, ...rest } = baseResolutionConfig;
        const errors = validateFrontmatter(rest);

        expect(errors.some((e) => /missing.*'scope'/i.test(e))).toBe(true);
      });

      it('accepts a document with a valid scope value', () => {
        const errors = validateFrontmatter({ ...baseResolutionConfig, scope: 'internal' });

        expect(errors.some((e) => /scope/i.test(e))).toBe(false);
      });

      it('rejects a document with an unrecognized scope value, without leaking it in the message (CR-004)', () => {
        const errors = validateFrontmatter({ ...baseResolutionConfig, scope: 'secret' } as any);

        expect(errors.some((e) => /scope/i.test(e))).toBe(true);
        expect(errors.some((e) => e.includes('secret'))).toBe(false);
      });

      it('does not leak a sensitive-looking invalid scope value into the returned errors (CR-004)', () => {
        const sentinel = 'sk-fake-secret-12345';
        const errors = validateFrontmatter({ ...baseResolutionConfig, scope: sentinel } as any);

        expect(errors.some((e) => /scope/i.test(e))).toBe(true);
        expect(errors.some((e) => e.includes(sentinel))).toBe(false);
      });
    });

    describe('service', () => {
      it('rejects an intent-resolution-config document with no service field', () => {
        const { service, ...rest } = baseResolutionConfig;
        const errors = validateFrontmatter(rest);

        expect(errors.some((e) => /missing.*'service'/i.test(e))).toBe(true);
      });

      it('accepts an intent-resolution-config document with a non-empty service array', () => {
        const errors = validateFrontmatter({ ...baseResolutionConfig, service: ['surgical-connectivity'] });

        expect(errors.some((e) => /service/i.test(e))).toBe(false);
      });

      it('accepts a non-resolution-config document with no service field', () => {
        const { service, ...rest } = baseResolutionConfig;
        const errors = validateFrontmatter({ ...rest, type: 'location-registry', domain: 'shared' });

        expect(errors.some((e) => /service/i.test(e))).toBe(false);
      });

      it('rejects a service array containing a non-string entry (CR-002)', () => {
        const errors = validateFrontmatter({ ...baseResolutionConfig, service: [42] } as any);

        expect(errors.some((e) => /service/i.test(e))).toBe(true);
      });

      it('rejects a service array containing an empty string entry (CR-002)', () => {
        const errors = validateFrontmatter({ ...baseResolutionConfig, service: [''] });

        expect(errors.some((e) => /service/i.test(e))).toBe(true);
      });

      it('rejects a service array containing a whitespace-only string entry (CR-002)', () => {
        const errors = validateFrontmatter({ ...baseResolutionConfig, service: ['  '] });

        expect(errors.some((e) => /service/i.test(e))).toBe(true);
      });

      it('rejects service: {x: 1} (an object, not an array) on a non-resolution-config document (audit finding: service shape must be validated regardless of type)', () => {
        const { service, ...rest } = baseResolutionConfig;
        const errors = validateFrontmatter({ ...rest, type: 'kb-index', service: { x: 1 } } as any);

        expect(errors.some((e) => /invalid 'service' value/i.test(e))).toBe(true);
      });

      it('rejects a non-resolution-config document whose service array contains a non-string entry', () => {
        const { service, ...rest } = baseResolutionConfig;
        const errors = validateFrontmatter({ ...rest, type: 'kb-index', service: [42] } as any);

        expect(errors.some((e) => /invalid 'service' value/i.test(e))).toBe(true);
      });

      it('rejects a non-resolution-config document whose service array is empty', () => {
        const { service, ...rest } = baseResolutionConfig;
        const errors = validateFrontmatter({ ...rest, type: 'kb-index', service: [] });

        expect(errors.some((e) => /invalid 'service' value/i.test(e))).toBe(true);
      });
    });

    describe('domain (audit finding: shape must be validated regardless of type)', () => {
      it('accepts a document with no domain field', () => {
        const { domain, ...rest } = baseResolutionConfig;
        const errors = validateFrontmatter(rest);

        expect(errors.some((e) => /'domain'/i.test(e))).toBe(false);
      });

      it('accepts a document with a non-empty string domain', () => {
        const errors = validateFrontmatter({ ...baseResolutionConfig, domain: 'load-balancer' });

        expect(errors.some((e) => /'domain'/i.test(e))).toBe(false);
      });

      it('rejects domain: {x: 1} (an object) with a controlled error, even for a type that does not otherwise validate domain', () => {
        const errors = validateFrontmatter({ ...baseResolutionConfig, type: 'kb-index', domain: { x: 1 } } as any);

        expect(errors.some((e) => /invalid 'domain' value/i.test(e))).toBe(true);
      });

      it('rejects an empty string domain with a controlled error', () => {
        const errors = validateFrontmatter({ ...baseResolutionConfig, domain: '' });

        expect(errors.some((e) => /invalid 'domain' value/i.test(e))).toBe(true);
      });
    });

    describe('trust-level', () => {
      it('treats a document with no trust-level as valid (defaults to authoritative)', () => {
        const errors = validateFrontmatter(baseResolutionConfig);

        expect(errors.some((e) => /trust-level/i.test(e))).toBe(false);
      });

      it('accepts an explicit valid trust-level', () => {
        const errors = validateFrontmatter({ ...baseResolutionConfig, 'trust-level': 'draft' });

        expect(errors.some((e) => /trust-level/i.test(e))).toBe(false);
      });

      it('rejects an invalid trust-level value, without leaking it in the message (CR-004)', () => {
        const errors = validateFrontmatter({ ...baseResolutionConfig, 'trust-level': 'experimental' } as any);

        expect(errors.some((e) => /trust-level/i.test(e))).toBe(true);
        expect(errors.some((e) => e.includes('experimental'))).toBe(false);
      });
    });

    describe('lifecycle-state', () => {
      it('treats a document with no lifecycle-state as valid (defaults to active)', () => {
        const errors = validateFrontmatter(baseResolutionConfig);

        expect(errors.some((e) => /lifecycle-state/i.test(e))).toBe(false);
      });

      it('rejects an invalid lifecycle-state value, without leaking it in the message (CR-004)', () => {
        const errors = validateFrontmatter({ ...baseResolutionConfig, 'lifecycle-state': 'archived' } as any);

        expect(errors.some((e) => /lifecycle-state/i.test(e))).toBe(true);
        expect(errors.some((e) => e.includes('archived'))).toBe(false);
      });
    });

    describe('constraints', () => {
      it('accepts a document with no constraints field', () => {
        const errors = validateFrontmatter(baseResolutionConfig);

        expect(errors.some((e) => /constraints/i.test(e))).toBe(false);
      });

      it('accepts a document with a valid numeric constraint', () => {
        const errors = validateFrontmatter({ ...baseResolutionConfig, constraints: { availability: 0.99999 } });

        expect(errors.some((e) => /constraints/i.test(e))).toBe(false);
      });

      it('rejects a non-numeric constraint sub-field without naming it in the message (CR-004)', () => {
        const errors = validateFrontmatter({ ...baseResolutionConfig, constraints: { availability: 'high' } } as any);

        expect(errors.some((e) => /invalid 'constraints' entry/i.test(e))).toBe(true);
        expect(errors.some((e) => e.includes('availability'))).toBe(false);
      });

      it('rejects a negative constraint sub-field without naming it in the message (CR-004)', () => {
        const errors = validateFrontmatter({ ...baseResolutionConfig, constraints: { latencyMs: -5 } });

        expect(errors.some((e) => /invalid 'constraints' entry/i.test(e))).toBe(true);
        expect(errors.some((e) => e.includes('latencyMs'))).toBe(false);
      });

      it('rejects Infinity as a constraint sub-field without naming it in the message (CR-004)', () => {
        const errors = validateFrontmatter({ ...baseResolutionConfig, constraints: { latencyMs: Infinity } });

        expect(errors.some((e) => /invalid 'constraints' entry/i.test(e))).toBe(true);
        expect(errors.some((e) => e.includes('latencyMs'))).toBe(false);
      });

      it('rejects a YAML .inf literal as a constraint sub-field (CR-001)', () => {
        const frontmatter = extractFrontmatter(
          '---\ntype: intent-resolution-config\ntitle: X\ndescription: Y\ntags: [a]\ntimestamp: 2026-07-17\ndomain: x\nscope: internal\nservice: [x]\nconstraints:\n  latencyMs: .inf\n---\n# X\n'
        )!;
        const errors = validateFrontmatter(frontmatter);

        expect(errors.some((e) => /invalid 'constraints' entry/i.test(e))).toBe(true);
      });

      it('rejects a YAML -.inf literal as a constraint sub-field (CR-001)', () => {
        const frontmatter = extractFrontmatter(
          '---\ntype: intent-resolution-config\ntitle: X\ndescription: Y\ntags: [a]\ntimestamp: 2026-07-17\ndomain: x\nscope: internal\nservice: [x]\nconstraints:\n  latencyMs: -.inf\n---\n# X\n'
        )!;
        const errors = validateFrontmatter(frontmatter);

        expect(errors.some((e) => /invalid 'constraints' entry/i.test(e))).toBe(true);
      });

      it('rejects a numeric-overflow literal (1e999999) as a constraint sub-field (CR-001)', () => {
        const frontmatter = extractFrontmatter(
          '---\ntype: intent-resolution-config\ntitle: X\ndescription: Y\ntags: [a]\ntimestamp: 2026-07-17\ndomain: x\nscope: internal\nservice: [x]\nconstraints:\n  latencyMs: 1e999999\n---\n# X\n'
        )!;
        const errors = validateFrontmatter(frontmatter);

        expect(errors.some((e) => /invalid 'constraints' entry/i.test(e))).toBe(true);
      });

      it('does not leak a sensitive-looking constraint KEY name into the returned errors (CR-004)', () => {
        const sentinel = 'sk-fake-secret-99';
        const errors = validateFrontmatter({
          ...baseResolutionConfig,
          constraints: { [sentinel]: -1 } as any,
        });

        expect(errors.some((e) => /invalid 'constraints' entry/i.test(e))).toBe(true);
        expect(errors.some((e) => e.includes(sentinel))).toBe(false);
      });

      it('rejects constraints: null with a controlled error naming constraints (CR-002)', () => {
        const errors = validateFrontmatter({ ...baseResolutionConfig, constraints: null as any });

        expect(errors.some((e) => /'constraints'/i.test(e))).toBe(true);
      });

      it('rejects constraints: [] (an array) with a controlled error naming constraints (CR-002)', () => {
        const errors = validateFrontmatter({ ...baseResolutionConfig, constraints: [] as any });

        expect(errors.some((e) => /'constraints'/i.test(e))).toBe(true);
      });

      it('rejects constraints: "scalar" with a controlled error naming constraints (CR-002)', () => {
        const errors = validateFrontmatter({ ...baseResolutionConfig, constraints: 'scalar' as any });

        expect(errors.some((e) => /'constraints'/i.test(e))).toBe(true);
      });
    });

    describe('okf-version', () => {
      it('accepts a document with no okf-version field', () => {
        const errors = validateFrontmatter(baseResolutionConfig);

        expect(errors.some((e) => /okf-version/i.test(e))).toBe(false);
      });

      it('accepts a document with a well-formed okf-version', () => {
        const errors = validateFrontmatter({ ...baseResolutionConfig, 'okf-version': '1.1' });

        expect(errors.some((e) => /okf-version/i.test(e))).toBe(false);
      });

      it('rejects a malformed okf-version value, without leaking it in the message (CR-004)', () => {
        const errors = validateFrontmatter({ ...baseResolutionConfig, 'okf-version': 'v1' });

        expect(errors.some((e) => /okf-version/i.test(e))).toBe(true);
        expect(errors.some((e) => e.includes('v1'))).toBe(false);
      });

      it('rejects an unquoted numeric okf-version (YAML coerces 1.1 to a number, not a string) (CR-002)', () => {
        const errors = validateFrontmatter({ ...baseResolutionConfig, 'okf-version': 1.1 } as any);

        expect(errors.some((e) => /okf-version/i.test(e))).toBe(true);
      });

      it('rejects an unquoted integer okf-version (YAML coerces 1 to a number, not a string) (CR-002)', () => {
        const errors = validateFrontmatter({ ...baseResolutionConfig, 'okf-version': 1 } as any);

        expect(errors.some((e) => /okf-version/i.test(e))).toBe(true);
      });
    });
  });

  describe('findMarkdownFiles', () => {
    it('recursively finds all .md files under a root', () => {
      mkdirSync(join(root, 'a', 'b'), { recursive: true });
      writeFileSync(join(root, 'top.md'), '# Top\n');
      writeFileSync(join(root, 'a', 'mid.md'), '# Mid\n');
      writeFileSync(join(root, 'a', 'b', 'deep.md'), '# Deep\n');
      writeFileSync(join(root, 'a', 'not-markdown.txt'), 'ignore me\n');

      const files = findMarkdownFiles(root).sort();

      expect(files).toEqual(
        [join(root, 'a', 'b', 'deep.md'), join(root, 'a', 'mid.md'), join(root, 'top.md')].sort(),
      );
    });
  });

  describe('isExcludedFromValidation', () => {
    it('excludes README.md (documentation, not an OKF concept file)', () => {
      expect(isExcludedFromValidation(join(root, 'README.md'))).toBe(true);
      expect(isExcludedFromValidation(join(root, 'load-balancer', 'README.md'))).toBe(true);
    });

    it('does not exclude other markdown files, including index.md', () => {
      expect(isExcludedFromValidation(join(root, 'index.md'))).toBe(false);
      expect(isExcludedFromValidation(join(root, 'resolution-config.md'))).toBe(false);
    });
  });
});
