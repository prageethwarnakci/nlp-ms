/**
 * Unit Tests: Session Directory Utilities
 *
 * CR-009 coverage gap: src/core/session-utils.ts had no unit test file.
 *
 * Covers the real branches of getSessionDirectory / validateSessionDirectory /
 * getAndValidateSessionDirectory, including the four distinct error paths in
 * validateSessionDirectory's catch block (missing dir, not-a-directory, EACCES,
 * write failure, and the generic fallback).
 *
 * `fs` is mocked with pass-through defaults so the permission/IO failure
 * branches can be triggered deterministically — chmod-based tests would behave
 * differently depending on whether the test process runs as root.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import * as os from 'os';
import * as path from 'path';

const h = vi.hoisted(() => ({
  /** When set, fs.readdirSync throws this instead of reading. */
  readdirError: null as Error | null,
  /** When set, fs.writeFileSync throws this instead of writing. */
  writeError: null as Error | null,
  /** Paths passed to fs.writeFileSync / fs.unlinkSync, for write-probe assertions. */
  written: [] as string[],
  unlinked: [] as string[],
}));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    readdirSync: ((...args: Parameters<typeof actual.readdirSync>) => {
      if (h.readdirError) throw h.readdirError;
      return actual.readdirSync(...args);
    }) as typeof actual.readdirSync,
    writeFileSync: ((...args: Parameters<typeof actual.writeFileSync>) => {
      if (h.writeError) throw h.writeError;
      h.written.push(String(args[0]));
      return actual.writeFileSync(...args);
    }) as typeof actual.writeFileSync,
    unlinkSync: ((...args: Parameters<typeof actual.unlinkSync>) => {
      h.unlinked.push(String(args[0]));
      return actual.unlinkSync(...args);
    }) as typeof actual.unlinkSync,
  };
});

// Imported after vi.mock so the module under test picks up the mocked fs.
const {
  getSessionDirectory,
  validateSessionDirectory,
  getAndValidateSessionDirectory,
} = await import('../../../src/core/session-utils');

const fs = await import('fs');

describe('session-utils', () => {
  const originalEnv = process.env;
  let tmpDir: string;
  let tmpFile: string;

  beforeEach(() => {
    process.env = { ...originalEnv };
    h.readdirError = null;
    h.writeError = null;
    h.written = [];
    h.unlinked = [];

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlp-ms-session-utils-'));
    tmpFile = path.join(tmpDir, 'not-a-directory.txt');
    fs.writeFileSync(tmpFile, 'file, not dir');
    h.written = [];
  });

  afterEach(() => {
    process.env = originalEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('getSessionDirectory', () => {
    describe('Positive Cases', () => {
      test('should return the configured NLP_MS_SESSION_DIR value', () => {
        process.env.NLP_MS_SESSION_DIR = tmpDir;

        expect(getSessionDirectory()).toBe(tmpDir);
      });

      test('should return a relative path unchanged (resolution is deferred)', () => {
        process.env.NLP_MS_SESSION_DIR = './tmp/sessions';

        expect(getSessionDirectory()).toBe('./tmp/sessions');
      });
    });

    describe('Negative Cases', () => {
      test('should throw when NLP_MS_SESSION_DIR is unset', () => {
        delete process.env.NLP_MS_SESSION_DIR;

        expect(() => getSessionDirectory()).toThrow(
          'Session directory must be specified via NLP_MS_SESSION_DIR environment variable'
        );
      });

      test('should throw when NLP_MS_SESSION_DIR is an empty string', () => {
        process.env.NLP_MS_SESSION_DIR = '';

        expect(() => getSessionDirectory()).toThrow(
          'Session directory must be specified via NLP_MS_SESSION_DIR environment variable'
        );
      });
    });
  });

  describe('validateSessionDirectory', () => {
    describe('Positive Cases', () => {
      test('should accept an existing readable directory', () => {
        expect(() => validateSessionDirectory(tmpDir)).not.toThrow();
      });

      test('should accept a writable directory when requireWrite is true', () => {
        expect(() => validateSessionDirectory(tmpDir, true)).not.toThrow();
      });

      test('should clean up its write probe file when requireWrite is true', () => {
        validateSessionDirectory(tmpDir, true);

        const probe = h.written.find((p) => p.includes('.write-test-'));
        expect(probe).toBeDefined();
        expect(h.unlinked).toContain(probe);
        expect(
          fs.readdirSync(tmpDir).filter((f) => f.startsWith('.write-test-'))
        ).toHaveLength(0);
      });

      test('should not perform a write probe when requireWrite is false', () => {
        validateSessionDirectory(tmpDir, false);

        expect(h.written.filter((p) => p.includes('.write-test-'))).toHaveLength(0);
      });
    });

    describe('Negative Cases', () => {
      test('should throw when the directory does not exist', () => {
        const missing = path.join(tmpDir, 'does', 'not', 'exist');

        expect(() => validateSessionDirectory(missing)).toThrow(
          `Session directory does not exist: ${missing}`
        );
      });

      test('should throw when the path is a file rather than a directory', () => {
        expect(() => validateSessionDirectory(tmpFile)).toThrow(
          `Session directory path is not a directory: ${tmpFile}`
        );
      });

      test('should throw an "not accessible" error when reading hits EACCES', () => {
        h.readdirError = new Error('EACCES: permission denied, scandir');

        expect(() => validateSessionDirectory(tmpDir)).toThrow(
          `Session directory is not accessible: ${tmpDir}. Check permissions.`
        );
      });

      test('should preserve the underlying error as `cause` on EACCES', () => {
        const underlying = new Error('EACCES: permission denied, scandir');
        h.readdirError = underlying;

        try {
          validateSessionDirectory(tmpDir);
          throw new Error('expected validateSessionDirectory to throw');
        } catch (err) {
          expect((err as Error).cause).toBe(underlying);
        }
      });

      test('should throw a "not writable" error when the write probe fails', () => {
        h.writeError = new Error('EROFS: read-only file system, open');

        expect(() => validateSessionDirectory(tmpDir, true)).toThrow(
          /Session directory is not writable: .*EROFS: read-only file system/
        );
      });

      test('should fall back to a generic validation error for non-EACCES read failures', () => {
        h.readdirError = new Error('EMFILE: too many open files, scandir');

        expect(() => validateSessionDirectory(tmpDir, false)).toThrow(
          /Session directory validation failed: .*EMFILE: too many open files/
        );
      });

      test('should fall back to a generic validation error for a non-Error throw', () => {
        h.readdirError = 'string failure' as unknown as Error;

        expect(() => validateSessionDirectory(tmpDir, false)).toThrow(
          /Session directory validation failed: .*string failure/
        );
      });
    });
  });

  describe('getAndValidateSessionDirectory', () => {
    describe('Positive Cases', () => {
      test('should return the validated directory from the environment', () => {
        process.env.NLP_MS_SESSION_DIR = tmpDir;

        expect(getAndValidateSessionDirectory()).toBe(tmpDir);
      });

      test('should validate write access when requireWrite is true', () => {
        process.env.NLP_MS_SESSION_DIR = tmpDir;

        expect(getAndValidateSessionDirectory(true)).toBe(tmpDir);
        expect(h.written.some((p) => p.includes('.write-test-'))).toBe(true);
      });
    });

    describe('Negative Cases', () => {
      test('should propagate the missing-env-var error', () => {
        delete process.env.NLP_MS_SESSION_DIR;

        expect(() => getAndValidateSessionDirectory()).toThrow(
          'Session directory must be specified via NLP_MS_SESSION_DIR environment variable'
        );
      });

      test('should propagate the directory-does-not-exist error', () => {
        const missing = path.join(tmpDir, 'nope');
        process.env.NLP_MS_SESSION_DIR = missing;

        expect(() => getAndValidateSessionDirectory()).toThrow(
          `Session directory does not exist: ${missing}`
        );
      });

      test('should propagate the not-writable error when requireWrite is true', () => {
        process.env.NLP_MS_SESSION_DIR = tmpDir;
        h.writeError = new Error('EACCES: permission denied, open');

        expect(() => getAndValidateSessionDirectory(true)).toThrow(
          /Session directory is not accessible/
        );
      });
    });
  });
});
