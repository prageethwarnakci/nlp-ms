/**
 * The write guard of knowledge-base lifecycle flips (GitHub issue #263, OpenSpec change
 * make-kb-lifecycle-flips-conditional, design D1 to D3).
 *
 * `rollback`, the ingest cutover and the cutover reconciler flip chunks between `active` and
 * `retired` from a plan made on a read of the uri. They read the uri with the plugin's write guard
 * (`vector_query { guard: uri }`), which answers with a token, and write each flip with that token
 * (`vector_store { guard: { key, token } }`). The plugin stores a guarded write only while its token
 * is still the uri's current one, and then gives the uri a new token, so a flip planned from a state
 * that another lifecycle operation has since changed is refused instead of written.
 *
 * Dependency-free, so the ingest core, the `manageKnowledge` tool and the reconciler share these
 * types without importing each other.
 */

/** A guard key and its current token. `setChunksLifecycleState` replaces `token` after each guarded write it makes. */
export interface LifecycleGuard {
  key: string;
  token: string;
}

/**
 * How many times `rollback` and the ingest cutover read the uri again after a refused write before
 * they give up (the bound of the #255 version claim, `MAX_VERSION_CLAIM_ATTEMPTS`).
 */
export const MAX_LIFECYCLE_ATTEMPTS = 5;

/**
 * The plugin refused a guarded write: another lifecycle operation wrote the uri after the read the
 * write was planned from. Nothing was written. The caller reads the uri again or stops.
 */
export class LifecycleWriteConflictError extends Error {
  constructor(
    public readonly chunkId: string,
    public readonly key: string
  ) {
    super(`The lifecycle write of chunk ${chunkId} was refused: the uri was written by another lifecycle operation after it was read`);
    this.name = 'LifecycleWriteConflictError';
  }
}

/**
 * The plugin answered a guarded write without saying whether it stored it: it does not know the
 * guard (a plugin older than the server), so the write WAS made, unconditionally, as every flip was
 * before the guard existed.
 */
export class LifecycleGuardUnsupportedError extends Error {
  constructor(public readonly chunkId: string) {
    super(
      `The agentic-tools plugin stored chunk ${chunkId} without honoring the lifecycle write guard: ` +
        'the plugin is older than the server. Deploy the plugin first.'
    );
    this.name = 'LifecycleGuardUnsupportedError';
  }
}

/**
 * A chunk to be set `active` no longer exists: it was deleted after the read the flip was planned
 * from (GitHub issue #278). Nothing was written for it, and nothing was created. The version being
 * activated is not whole any more, so the caller reads the uri again.
 */
export class LifecycleChunkMissingError extends Error {
  constructor(public readonly chunkId: string) {
    super(`Chunk ${chunkId} no longer exists: it was deleted after the read the lifecycle write was planned from`);
    this.name = 'LifecycleChunkMissingError';
  }
}

/**
 * The plugin does not have the payload-only update (`vector_update_payload` answered `UNKNOWN_TOOL`):
 * it is older than the server. Nothing was written: the only lifecycle write such a plugin has is an
 * upsert, which can recreate a chunk deleted after the read (GitHub issue #278), so none is made.
 */
export class LifecyclePayloadUpdateUnsupportedError extends Error {
  constructor(public readonly chunkId: string) {
    super(`The agentic-tools plugin cannot update chunk ${chunkId} without the risk of recreating it: the plugin is older than the server. Deploy the plugin first.`);
    this.name = 'LifecyclePayloadUpdateUnsupportedError';
  }
}

/** The message of a lifecycle operation that writes nothing against a plugin without the payload-only update. */
export const PAYLOAD_UPDATE_UNSUPPORTED_MESSAGE =
  'The agentic-tools plugin cannot update a knowledge-base chunk without the risk of recreating a deleted one (it is older than the server); deploy the plugin first';

/** The message of a lifecycle operation that will not run, or not guard, against a plugin that cannot guard. */
export const UNGUARDED_PLUGIN_MESSAGE =
  'The agentic-tools plugin cannot guard knowledge-base lifecycle writes (it is older than the server); deploy the plugin first';
