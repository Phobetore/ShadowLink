// src/sync/FetchPolicy.ts
// Which attachments this device downloads, and which it does not — and, at the
// bottom, which it will offer to the store.
//
// The two live together so the asymmetry between them is visible as two type
// signatures: the server's acceptance ceiling is a parameter of the publish side
// and is absent from `FetchLimits`, because acceptance governs writing and memory
// governs both directions.
//
// Its own module because two callers have to reach the same answer:
// `Reconciler.materializeBlob` decides what the pass fetches, and
// `Bootstrap.classify` tells the user, before they agree to anything, how many
// attachments will arrive and how many will not. Two copies of the rule would
// diverge silently: a modal that promises 412 files and a pass that fetches 40
// both "work".
//
// Two gates, not one. 4,000 files of one megabyte each pass any per-file check
// and still eat a data plan, so there is a persisted per-file approval threshold
// and a per-session budget that is deliberately not persisted: the first is a
// statement about a file, the second about an afternoon on a phone tether.
//
// No `obsidian` import, no node builtins.

/**
 * What the policy says about one attachment.
 *
 *  - `yes`            fetch it.
 *  - `tooLarge`       this device cannot hold it in memory at all. Hard, per
 *                     device, and not something approval can lift.
 *  - `needsApproval`  over the auto-fetch ceiling: persisted as `fetchDeferred`,
 *                     so the user can ask for it later and the UI can offer to.
 *  - `sessionBudget`  this session has fetched enough unattended. Not persisted,
 *                     and retried from zero next session.
 */
export type FetchVerdict = 'yes' | 'tooLarge' | 'needsApproval' | 'sessionBudget';

export interface FetchLimits {
  /**
   * The per-device cap on any whole-file allocation. `createBinary` takes a whole
   * buffer, `requestUrl` buffers a whole response and Web Crypto has no
   * incremental digest, so this is a fact about the device rather than a policy.
   */
  memoryCapBytes: number;
  /** The largest attachment this device fetches without being asked. */
  autofetchMaxBytes: number;
  /** How many bytes one session may fetch unattended, across every attachment. */
  sessionBudgetBytes: number;
}

/**
 * The fetch decision, on one attachment's byte count.
 *
 * The memory cap is tested before the approval, so `tooLarge` outranks
 * everything: an approval is a statement about wanting the file, never about
 * having the memory for it. An inbound file above the cap is refused before any
 * request is made, because the alternative is a phone that dies holding half of
 * a 200 MB video the user just tapped "Download" on.
 *
 * Every comparison is `>`, so a file exactly at a ceiling is allowed.
 */
export function fetchVerdict(
  bytes: number,
  limits: FetchLimits,
  approved: boolean,
  spentThisSession: number,
): FetchVerdict {
  if (bytes > limits.memoryCapBytes) return 'tooLarge';
  if (approved) return 'yes';
  if (bytes > limits.autofetchMaxBytes) return 'needsApproval';
  if (spentThisSession + bytes > limits.sessionBudgetBytes) return 'sessionBudget';
  return 'yes';
}

/**
 * Which ceiling refused a publish, and what that ceiling was.
 *
 * The two arms have different remedies — "shrink it" against "ask whoever runs
 * the server to raise `MAX_FILE_SIZE_MB`" — so the caller is told which one bound
 * the bytes rather than re-deriving it.
 */
export type PublishRefusal = { refused: 'device' | 'server'; cap: number };

/**
 * The two sequential size checks before a publish, on settled bytes.
 *
 * The server's per-file ceiling is a parameter here and absent from
 * `FetchLimits`. Acceptance is a policy about writing — the operator edits
 * `MAX_FILE_SIZE_MB` and restarts, and every client learns the new number lazily,
 * once, and only if it publishes an attachment — so it gates exactly one
 * decision, whether to offer bytes to the store. The memory cap is a fact about
 * the device: synchronous, knowable offline, constant for the life of the
 * process, and it gates every whole-file allocation in both directions. A `min()`
 * of the two would type the policy as the fact, and the fact is what decides
 * whether a downloaded attachment can be bound, proven, resurrected or kept.
 *
 * The device arm is tested first, so a phone never needs the network, or a
 * `/limits` round trip, to learn it cannot hold a file.
 *
 * `serverCap === null` skips the server arm. An unknown ceiling is never a small
 * one: treating "I could not ask" as "no" would tombstone a publishable file
 * because the network blinked, and no later pass undoes that.
 *
 * Every comparison is `>`, exactly as in `fetchVerdict`.
 */
export function publishVerdict(
  bytes: number,
  deviceCap: number,
  serverCap: number | null,
): 'ok' | PublishRefusal {
  if (bytes > deviceCap) return { refused: 'device', cap: deviceCap };
  if (serverCap !== null && bytes > serverCap) return { refused: 'server', cap: serverCap };
  return 'ok';
}
