/**
 * Unit Tests: Generic Session Manager
 *
 * CR-009 coverage gap: src/core/generic-session-manager.ts had no unit test file.
 *
 * Exercises the real file-backed CRUD surface against a throwaway temp
 * directory pointed at by NLP_MS_SESSION_DIR, plus the swallow-and-return-null
 * error paths (corrupt session file, unknown session id, unreadable sessions
 * directory) that would otherwise fail silently in production.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { GenericSessionManager } from '../../../src/core/generic-session-manager';

interface TestData {
  step?: string;
  count?: number;
  optional?: string;
}

describe('GenericSessionManager', () => {
  const originalEnv = process.env;
  let tmpDir: string;
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    process.env = { ...originalEnv };
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nlp-ms-generic-session-'));
    process.env.NLP_MS_SESSION_DIR = tmpDir;
    // The manager logs recoverable failures via console.error; keep the test
    // output clean while still asserting the calls happened.
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
    process.env = originalEnv;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const sessionsPathFor = (prefix: string) => path.join(tmpDir, `${prefix}-sessions`);

  describe('Positive Cases', () => {
    test('should create the prefixed sessions directory on construction', () => {
      new GenericSessionManager<TestData>('proj');

      expect(fs.existsSync(sessionsPathFor('proj'))).toBe(true);
    });

    test('should reuse an existing sessions directory without clobbering it', () => {
      const first = new GenericSessionManager<TestData>('proj');
      const session = first.createSession({ step: 'one' });

      const second = new GenericSessionManager<TestData>('proj');

      expect(second.getSession(session.sessionId)?.data).toEqual({ step: 'one' });
    });

    test('should create a session with a prefixed id and matching timestamps', () => {
      const manager = new GenericSessionManager<TestData>('pattern');

      const session = manager.createSession({ step: 'start' });

      expect(session.sessionId).toMatch(/^pattern-\d+-[0-9a-f]{8}$/);
      expect(session.data).toEqual({ step: 'start' });
      expect(session.createdAt).toBe(session.updatedAt);
      expect(new Date(session.createdAt).toString()).not.toBe('Invalid Date');
    });

    test('should default to an empty data object when none is supplied', () => {
      const manager = new GenericSessionManager<TestData>('proj');

      expect(manager.createSession().data).toEqual({});
    });

    test('should persist a created session to disk as JSON', () => {
      const manager = new GenericSessionManager<TestData>('proj');
      const session = manager.createSession({ step: 'persisted' });

      const file = path.join(sessionsPathFor('proj'), `${session.sessionId}.json`);
      expect(fs.existsSync(file)).toBe(true);
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(session);
    });

    test('should generate unique session ids across calls', () => {
      const manager = new GenericSessionManager<TestData>('proj');

      const ids = new Set([
        manager.createSession().sessionId,
        manager.createSession().sessionId,
        manager.createSession().sessionId,
      ]);

      expect(ids.size).toBe(3);
    });

    test('should round-trip a session through getSession', () => {
      const manager = new GenericSessionManager<TestData>('proj');
      const created = manager.createSession({ step: 'one', count: 1 });

      expect(manager.getSession(created.sessionId)).toEqual(created);
    });

    test('updateSession should merge new data into existing data', () => {
      const manager = new GenericSessionManager<TestData>('proj');
      const created = manager.createSession({ step: 'one', count: 1 });

      const updated = manager.updateSession(created.sessionId, { count: 2 });

      expect(updated?.data).toEqual({ step: 'one', count: 2 });
      expect(manager.getSession(created.sessionId)?.data).toEqual({ step: 'one', count: 2 });
    });

    test('updateSession should refresh updatedAt but preserve createdAt', async () => {
      const manager = new GenericSessionManager<TestData>('proj');
      const created = manager.createSession({ step: 'one' });

      await new Promise((resolve) => setTimeout(resolve, 5));
      const updated = manager.updateSession(created.sessionId, { count: 1 })!;

      expect(updated.createdAt).toBe(created.createdAt);
      expect(new Date(updated.updatedAt).getTime()).toBeGreaterThanOrEqual(
        new Date(created.updatedAt).getTime()
      );
    });

    test('replaceSession should discard prior data entirely', () => {
      const manager = new GenericSessionManager<TestData>('proj');
      const created = manager.createSession({ step: 'one', count: 1 });

      const replaced = manager.replaceSession(created.sessionId, { step: 'two' });

      expect(replaced?.data).toEqual({ step: 'two' });
      expect(manager.getSession(created.sessionId)?.data).toEqual({ step: 'two' });
    });

    test('deleteSession should remove the file and report success', () => {
      const manager = new GenericSessionManager<TestData>('proj');
      const created = manager.createSession({ step: 'one' });

      expect(manager.deleteSession(created.sessionId)).toBe(true);
      expect(manager.getSession(created.sessionId)).toBeNull();
    });

    test('listSessions should return created session ids', () => {
      const manager = new GenericSessionManager<TestData>('proj');
      const a = manager.createSession({ step: 'a' });
      const b = manager.createSession({ step: 'b' });

      expect(manager.listSessions().sort()).toEqual([a.sessionId, b.sessionId].sort());
    });

    test('listSessions should ignore non-JSON files in the sessions directory', () => {
      const manager = new GenericSessionManager<TestData>('proj');
      const created = manager.createSession({ step: 'a' });
      fs.writeFileSync(path.join(sessionsPathFor('proj'), 'README.txt'), 'not a session');

      expect(manager.listSessions()).toEqual([created.sessionId]);
    });

    test('clearAllSessions should remove every session file but keep the directory', () => {
      const manager = new GenericSessionManager<TestData>('proj');
      manager.createSession({ step: 'a' });
      manager.createSession({ step: 'b' });
      fs.writeFileSync(path.join(sessionsPathFor('proj'), 'keep.txt'), 'not a session');

      manager.clearAllSessions();

      expect(manager.listSessions()).toEqual([]);
      expect(fs.existsSync(path.join(sessionsPathFor('proj'), 'keep.txt'))).toBe(true);
    });

    test('should isolate sessions between managers with different prefixes', () => {
      const proj = new GenericSessionManager<TestData>('proj');
      const pattern = new GenericSessionManager<TestData>('pattern');
      const projSession = proj.createSession({ step: 'proj' });

      expect(pattern.listSessions()).toEqual([]);
      expect(pattern.getSession(projSession.sessionId)).toBeNull();
    });

    test('should serialize undefined values as null rather than dropping them (PRD #320)', () => {
      const manager = new GenericSessionManager<TestData>('proj');

      const created = manager.createSession({ step: 'one', optional: undefined });

      const raw = JSON.parse(
        fs.readFileSync(
          path.join(sessionsPathFor('proj'), `${created.sessionId}.json`),
          'utf8'
        )
      );
      expect('optional' in raw.data).toBe(true);
      expect(raw.data.optional).toBeNull();
    });
  });

  describe('Negative Cases', () => {
    test('should throw when NLP_MS_SESSION_DIR is not configured', () => {
      delete process.env.NLP_MS_SESSION_DIR;

      expect(() => new GenericSessionManager<TestData>('proj')).toThrow(
        'Session directory must be specified via NLP_MS_SESSION_DIR environment variable'
      );
    });

    test('should throw when NLP_MS_SESSION_DIR points at a missing directory', () => {
      process.env.NLP_MS_SESSION_DIR = path.join(tmpDir, 'missing');

      expect(() => new GenericSessionManager<TestData>('proj')).toThrow(
        /Session directory does not exist/
      );
    });

    test('getSession should return null for an unknown session id', () => {
      const manager = new GenericSessionManager<TestData>('proj');

      expect(manager.getSession('proj-does-not-exist')).toBeNull();
    });

    test('getSession should return null and log when the file contains invalid JSON', () => {
      const manager = new GenericSessionManager<TestData>('proj');
      const corruptId = 'proj-1700000000000-deadbeef';
      fs.writeFileSync(
        path.join(sessionsPathFor('proj'), `${corruptId}.json`),
        '{ not valid json'
      );

      expect(manager.getSession(corruptId)).toBeNull();
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        `Failed to load session ${corruptId}:`,
        expect.any(Error)
      );
    });

    test('updateSession should return null for an unknown session id', () => {
      const manager = new GenericSessionManager<TestData>('proj');

      expect(manager.updateSession('proj-missing', { count: 1 })).toBeNull();
    });

    test('replaceSession should return null for an unknown session id', () => {
      const manager = new GenericSessionManager<TestData>('proj');

      expect(manager.replaceSession('proj-missing', { step: 'x' })).toBeNull();
    });

    test('deleteSession should return false for an unknown session id', () => {
      const manager = new GenericSessionManager<TestData>('proj');

      expect(manager.deleteSession('proj-missing')).toBe(false);
    });

    test('deleteSession should return false and log when unlink fails', () => {
      const manager = new GenericSessionManager<TestData>('proj');
      // A directory named like a session file passes the existsSync guard but
      // makes unlinkSync fail (EPERM/EISDIR) — the real error branch.
      const wedgedId = 'proj-1700000000000-cafebabe';
      fs.mkdirSync(path.join(sessionsPathFor('proj'), `${wedgedId}.json`));

      expect(manager.deleteSession(wedgedId)).toBe(false);
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        `Failed to delete session ${wedgedId}:`,
        expect.any(Error)
      );
    });

    test('listSessions should return an empty array when the directory disappears', () => {
      const manager = new GenericSessionManager<TestData>('proj');
      manager.createSession({ step: 'one' });
      fs.rmSync(sessionsPathFor('proj'), { recursive: true, force: true });

      expect(manager.listSessions()).toEqual([]);
    });

    test('clearAllSessions should not throw when the directory disappears', () => {
      const manager = new GenericSessionManager<TestData>('proj');
      manager.createSession({ step: 'one' });
      fs.rmSync(sessionsPathFor('proj'), { recursive: true, force: true });

      expect(() => manager.clearAllSessions()).not.toThrow();
    });
  });
});
