/**
 * Dispatch Intent Tool: `override: true` needs the role `override-approver` in per-caller mode (GitHub issue #405, OpenSpec
 * change add-per-caller-authentication; capability dispatch-override-authorization).
 *
 * Every call goes through handleDispatchIntentTool inside a request context that holds the caller, with `fetch` stubbed and
 * `auditDispatch` mocked: the row it is handed is what the audit records.
 */

import { describe, test, expect, vi } from 'vitest';
import type { Logger } from '../../../src/core/error-handling';
import { handleDispatchIntentTool, type DispatchIntentResult } from '../../../src/tools/dispatch-intent';
import type { IntentResolutionResult } from '../../../src/tools/intent-resolution';
import { auditDispatch } from '../../../src/db/audit-repository';
import { requestContext, type UserIdentity } from '../../../src/interfaces/request-context';
import { TWO_SERVICE_ENV, fetchMock, mockLogger, postedSignedResult, useDispatchHarness } from './helpers/dispatch-intent-harness';

vi.mock('../../../src/db/audit-repository', () => ({
  auditDispatch: vi.fn(async () => undefined),
}));

useDispatchHarness(TWO_SERVICE_ENV);

const caller = (userId: string, roles: string[]): UserIdentity => ({ userId, groups: [], source: 'token', roles });
const ALICE = caller('alice', ['override-approver']);
const BOB = caller('bob', []);
/** Every other role is not enough. */
const CAROL = caller('carol', ['knowledge-writer', 'proxy-writer']);

/** A createIntent withheld for a hold an override lifts, or a ready one, signed as resolveIntent signs it. */
const held = (): IntentResolutionResult => postedSignedResult('createIntent', undefined, { ready: false }, { name: 'n' });
const ready = (): IntentResolutionResult => postedSignedResult('createIntent', undefined, undefined, { name: 'n' });

interface Extra {
  override?: boolean;
  dryRun?: boolean;
  confirmationToken?: string;
}

function dispatchAs(identity: UserIdentity | undefined, resolveResult: IntentResolutionResult, extra: Extra = {}): Promise<DispatchIntentResult> {
  return requestContext.run({ identity }, () =>
    handleDispatchIntentTool(null, mockLogger as unknown as Logger, { resolveResult, ...extra })
  );
}

type Row = Record<string, unknown>;
const lastRow = (): Row => vi.mocked(auditDispatch).mock.calls.at(-1)![0] as unknown as Row;

const REFUSED = {
  status: 'rejected',
  error: { code: 'OVERRIDE_NOT_ALLOWED', message: expect.stringContaining('override-approver') },
};

/** The confirmation token an approver's override call returns for `result`. */
async function approversToken(result: IntentResolutionResult): Promise<string> {
  const answer = await dispatchAs(ALICE, result, { override: true });
  expect(answer).toMatchObject({ status: 'needs_confirmation', confirmationToken: expect.any(String) });
  return answer.confirmationToken as string;
}

describe('a caller without override-approver is refused', () => {
  test.each<{ name: string; identity: UserIdentity; result: () => IntentResolutionResult; extra: Extra }>([
    { name: 'a held result', identity: BOB, result: held, extra: {} },
    { name: 'a result that was already ready', identity: BOB, result: ready, extra: {} },
    { name: 'a dry run', identity: BOB, result: held, extra: { dryRun: true } },
    { name: 'a caller with the other two roles', identity: CAROL, result: held, extra: {} },
  ])('$name: nothing is sent, no token is issued, and the row names the caller', async ({ identity, result, extra }) => {
    const answer = await dispatchAs(identity, result(), { override: true, ...extra });

    expect(answer).toMatchObject(REFUSED);
    expect(answer).not.toHaveProperty('confirmationToken');
    expect(answer).not.toHaveProperty('request');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(lastRow()).toMatchObject({ override_accepted: false, caller_id: identity.userId, outcome: 'rejected' });
    expect(mockLogger.warn).toHaveBeenCalledWith(
      'Override rejected: the caller lacks the role',
      expect.objectContaining({ caller: identity.userId, role: 'override-approver' })
    );
    expect(mockLogger.warn).not.toHaveBeenCalledWith('Dispatch override accepted', expect.anything());
  });

  test("with an approver's token it is refused, and the token is not spent", async () => {
    const result = held();
    const confirmationToken = await approversToken(result);

    expect(await dispatchAs(BOB, result, { override: true, confirmationToken })).toMatchObject(REFUSED);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(lastRow()).toMatchObject({ override_accepted: false, caller_id: 'bob' });
    expect(await dispatchAs(ALICE, result, { override: true, confirmationToken })).toMatchObject({ status: 'dispatched' });
  });

  test("an approver's token without override does not lift the hold, and nothing is spent", async () => {
    const result = held();
    const confirmationToken = await approversToken(result);

    expect(await dispatchAs(BOB, result, { confirmationToken })).toMatchObject({ error: { code: 'DISPATCH_NOT_READY' } });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await dispatchAs(ALICE, result, { override: true, confirmationToken })).toMatchObject({ status: 'dispatched' });
  });

  test('without override the role is not needed', async () => {
    const result = ready();
    const preview = await dispatchAs(BOB, result, { dryRun: true });

    expect(preview).toMatchObject({ status: 'dry_run' });
    expect(lastRow()).toMatchObject({ override_accepted: false, caller_id: 'bob' });
  });
});

describe('a caller with override-approver', () => {
  test('overrides and confirms: sent once, and both rows name the caller with the override accepted', async () => {
    const result = held();
    const confirmationToken = await approversToken(result);
    expect(lastRow()).toMatchObject({ override_accepted: true, caller_id: 'alice' });

    expect(await dispatchAs(ALICE, result, { override: true, confirmationToken })).toMatchObject({ status: 'dispatched' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(lastRow()).toMatchObject({ override_accepted: true, caller_id: 'alice', outcome: 'dispatched' });
    expect(mockLogger.warn).toHaveBeenCalledWith('Dispatch override accepted', expect.objectContaining({ callerId: 'alice' }));
  });

  test('is subject to the other override rules unchanged', async () => {
    const result = held();
    result.operation!.confidence = 0;

    expect(await dispatchAs(ALICE, result, { override: true })).toMatchObject({
      status: 'rejected',
      error: { code: 'OVERRIDE_NOT_ALLOWED', message: expect.stringContaining('unresolvable') },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('outside per-caller mode no role is asked for', () => {
  test.each<{ name: string; identity: UserIdentity | undefined; callerId: string }>([
    { name: 'the single token', identity: { userId: 'anonymous', groups: [], source: 'token' }, callerId: 'anonymous' },
    { name: 'authentication switched off', identity: undefined, callerId: 'anonymous' },
  ])('$name overrides as before', async ({ identity, callerId }) => {
    const answer = await dispatchAs(identity, held(), { override: true });

    expect(answer).toMatchObject({ status: 'needs_confirmation', confirmationToken: expect.any(String) });
    expect(lastRow()).toMatchObject({ override_accepted: true, caller_id: callerId });
  });
});
