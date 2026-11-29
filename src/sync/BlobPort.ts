// src/sync/BlobPort.ts
// The engine's only door to the attachment store.
//
// Like every other port here, this exists so the engine runs headless: `FakeBlobs`
// in `fakes.ts` is an in-memory content-addressed store implementing exactly this
// surface, and `ObsidianBlobPort` is the same surface over HTTP. Nothing in this
// file may import `obsidian`.
//
// The three failure shapes differ on purpose, and getting one wrong is a
// data-loss bug rather than a cosmetic one:
//
//  * `has` throws on transport failure. It must never answer `false` for "I could
//    not ask", because a definite `false` at deletion time means rescue and a
//    `true` means the bytes are safe to trash locally. Collapsing the two is how a
//    flaky network deletes somebody's file.
//  * `put` returns false for a refusal the user has to be told about (too large,
//    no room, the digest did not match), with `lastError` carrying which, and
//    throws for transport, which the publish ladder retries on its persisted
//    backoff. A refusal that threw would be retried for ever; a transport failure
//    that returned false would be reported to the user as a permanent refusal.
//  * `get` returns null for every failure, and verifies the digest before
//    returning anything. An incomplete or unverifiable fetch is a no-op, never a
//    partial write.
//
// The typed errors below exist for the same reason: collapsing them into one type
// is how "the network was down" becomes "the file was deleted".

/** What `GET /blob/<ws>/limits` answers. `freeBytes` is null when unlimited. */
export interface BlobLimits {
  maxFileBytes: number;
  freeBytes: number | null;
}

export interface BlobPresence {
  present: boolean;
  /** Present only when `present` is true. */
  bytes?: number;
}

export interface BlobPort {
  /**
   * HEAD. Throws on transport failure; never answers false for "I could not
   * ask". Never answered from a cache: it is both the dedup probe before an
   * upload and the confirmation before a local deletion.
   */
  has(sha256: string): Promise<BlobPresence>;

  /**
   * Chunked, resumable PATCH. Returns false for a refusal the user must be told
   * about (413/507/422) with `lastError` carrying it; throws for transport, which
   * the publish ladder retries. Resolves true only on a stored, verified object.
   */
  put(
    sha256: string,
    data: Uint8Array,
    onProgress?: (sent: number, total: number) => void,
  ): Promise<boolean>;

  /**
   * Resumable, Range-based GET, digest-verified before returning. Null on any
   * failure: an incomplete fetch is a no-op, never a partial write.
   */
  get(
    sha256: string,
    expectBytes: number,
    signal?: AbortSignal,
    onProgress?: (received: number, total: number) => void,
  ): Promise<Uint8Array | null>;

  /** Server ceilings, fetched once per session and re-fetched after a 413/507. */
  limits(): Promise<BlobLimits>;

  /** Why the most recent refusal or null answer happened. */
  readonly lastError: unknown;
}

/** 413 — the object is over the server's per-file cap. */
export class BlobTooLarge extends Error {}

/** 507 — the store has no room. The node stays unpublished and the entry retries. */
export class BlobQuotaExceeded extends Error {}

/** 422, or a failed local verify: what arrived is not what the name says. */
export class BlobDigestMismatch extends Error {}

/** 404 — the only error that is about the bytes, and even it is never a delete. */
export class BlobUnavailable extends Error {}

/** 503 — the server is at its transfer cap. Retry after the interval it named. */
export class BlobBusy extends Error {
  constructor(message: string, readonly retryAfterSeconds: number | null = null) {
    super(message);
  }
}

/** Everything else: a socket, a proxy, a 500, a truncated response. */
export class BlobTransport extends Error {
  /** `status` is the HTTP answer, when an answer is what was wrong. */
  constructor(message: string, readonly status: number | null = null) {
    super(message);
  }
}

/** No HTTP answer came back at all. */
export class BlobUnreachable extends BlobTransport {}

/** Why a transfer failed, as the end of a sentence the user reads. */
export function blobFailureReason(err: unknown): string {
  if (err instanceof BlobTooLarge) return 'it is over the server\'s limit';
  if (err instanceof BlobQuotaExceeded) return 'the server has no room left';
  if (err instanceof BlobDigestMismatch) return 'the server could not verify the bytes';
  if (err instanceof BlobUnavailable) return 'the server does not hold it';
  if (err instanceof BlobBusy) return 'the server is busy';
  if (err instanceof BlobUnreachable) return 'the server could not be reached';
  if (err instanceof BlobTransport) {
    if (err.status === 401 || err.status === 403) return 'the server refused the key';
    return err.status === null
      ? 'the server sent an answer that makes no sense'
      : `the server answered HTTP ${err.status}`;
  }
  return err instanceof Error ? err.message : String(err);
}
