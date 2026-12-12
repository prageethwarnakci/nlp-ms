/**
 * Errors whose `name` is hostile (GitHub issue #520): a name is writable, so a log line that carries it has to bound it.
 * Written out here, not read from the production code.
 */
import { MAX_LOGGED_ERROR_NAME_LENGTH } from '../../../../src/core/unexpected-error';

export const NAME_CREDENTIAL = 'CREDENTIAL-520';

/** An Error whose name is long, multi-line and credential-shaped (a URL with user info, a `token=` pair). */
export function longCredentialNamedError(message = 'boom'): Error {
  const error = new Error(message);
  error.name = `Evil https://user:${NAME_CREDENTIAL}@host.example/x token=${NAME_CREDENTIAL}\nforged line ${'N'.repeat(1000)}`;
  return error;
}

/** An Error whose `name` getter throws. */
export function throwingNameError(message = 'boom'): Error {
  const error = new Error(message);
  Object.defineProperty(error, 'name', {
    get: () => {
      throw new Error('name getter');
    },
  });
  return error;
}

/** The logged name is cut, on one line, free of the credential, and still starts with what was readable. */
export function isBoundedHostileName(name: unknown): boolean {
  return (
    typeof name === 'string' &&
    name.length <= MAX_LOGGED_ERROR_NAME_LENGTH &&
    !/[\r\n]/.test(name) &&
    !name.includes(NAME_CREDENTIAL) &&
    !name.includes('user:') &&
    name.startsWith('Evil')
  );
}
