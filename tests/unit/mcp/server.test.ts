/**
 * Unit Tests: MCP server entrypoint logic
 *
 * CR-009 coverage gap: src/mcp/server.ts had zero unit test coverage because
 * importing it registered global `uncaughtException`/`unhandledRejection`
 * handlers and unconditionally called `main()`, hijacking the test runner's
 * process. `openspec/changes/archive/2026-08-06-make-mcp-server-testable/design.md` (D1) resolves
 * this by moving the testable logic into `src/mcp/server-main.ts`, which this
 * file targets instead. `server.ts` itself is reduced to a thin entrypoint
 * covered by the integration suite, not here.
 *
 * `fs` is mocked with pass-through defaults (same pattern as
 * `tests/unit/core/session-utils.test.ts`) so the write-probe failure branch
 * can be triggered deterministically regardless of whether the test process
 * runs as root.
 */

import { describe, test, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import * as os from 'os';
import * as path from 'path';

const h = vi.hoisted(() => ({
  /** When set, fs.writeFileSync throws this instead of writing. */
  writeError: null as Error | null,
}));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    writeFileSync: ((...args: Parameters<typeof actual.writeFileSync>) => {
      if (h.writeError) throw h.writeError;
      return actual.writeFileSync(...args);
    }) as typeof actual.writeFileSync,
  };
});

describe('mcp/server-main', () => {
  describe('Positive Cases', () => {
    test('importing the module registers no global process handlers and starts nothing', async () => {
      const uncaughtBefore = process.listenerCount('uncaughtException');
      const unhandledBefore = process.listenerCount('unhandledRejection');
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);

      const mod = await import('../../../src/mcp/server-main');

      expect(process.listenerCount('uncaughtException')).toBe(uncaughtBefore);
      expect(process.listenerCount('unhandledRejection')).toBe(unhandledBefore);
      expect(exitSpy).not.toHaveBeenCalled();
      expect(typeof mod.main).toBe('function');
      expect(typeof mod.validateSessionDirectoryOrExit).toBe('function');

      exitSpy.mockRestore();
    });
  });

  describe('validateSessionDirectoryOrExit', () => {
    let tmpDir: string;
    let tmpFile: string;
    let exitSpy: ReturnType<typeof vi.spyOn>;
    let stderrSpy: MockInstance<typeof process.stderr.write>;

    beforeEach(async () => {
      const fs = await import('fs');
      h.writeError = null;
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlp-ms-mcp-server-'));
      tmpFile = path.join(tmpDir, 'not-a-directory.txt');
      fs.writeFileSync(tmpFile, 'file, not dir');

      exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
      stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    });

    afterEach(async () => {
      const fs = await import('fs');
      fs.rmSync(tmpDir, { recursive: true, force: true });
      exitSpy.mockRestore();
      stderrSpy.mockRestore();
    });

    function stderrText(): string {
      return stderrSpy.mock.calls.map((c) => String(c[0])).join('');
    }

    describe('Positive Cases', () => {
      test('accepts an existing writable directory and does not exit', async () => {
        const { validateSessionDirectoryOrExit } = await import('../../../src/mcp/server-main');

        validateSessionDirectoryOrExit(tmpDir);

        expect(exitSpy).not.toHaveBeenCalled();
        expect(stderrText()).toContain(`Session directory validated: ${tmpDir}`);
      });
    });

    describe('Negative Cases', () => {
      test('exits with FATAL/Solution when the directory does not exist', async () => {
        const { validateSessionDirectoryOrExit } = await import('../../../src/mcp/server-main');
        const missing = path.join(tmpDir, 'does', 'not', 'exist');

        validateSessionDirectoryOrExit(missing);

        expect(exitSpy).toHaveBeenCalledWith(1);
        expect(stderrText()).toContain(`FATAL: Session directory does not exist: ${missing}`);
        expect(stderrText()).toContain('Solution: Create the directory or update NLP_MS_SESSION_DIR');
      });

      test('exits with FATAL/Solution when the path is a file rather than a directory', async () => {
        const { validateSessionDirectoryOrExit } = await import('../../../src/mcp/server-main');

        validateSessionDirectoryOrExit(tmpFile);

        expect(exitSpy).toHaveBeenCalledWith(1);
        expect(stderrText()).toContain(`FATAL: Session directory path is not a directory: ${tmpFile}`);
        expect(stderrText()).toContain('Solution: Use a valid directory path in NLP_MS_SESSION_DIR');
      });

      test('exits with FATAL/Solution when the directory is not writable', async () => {
        h.writeError = new Error('EACCES: permission denied, open');
        const { validateSessionDirectoryOrExit } = await import('../../../src/mcp/server-main');

        validateSessionDirectoryOrExit(tmpDir);

        expect(exitSpy).toHaveBeenCalledWith(1);
        expect(stderrText()).toContain(`FATAL: Session directory is not writable: ${tmpDir}`);
        expect(stderrText()).toContain('Solution: Fix directory permissions or use a different directory');
      });
    });
  });
});
