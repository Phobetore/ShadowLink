// src/sync/Reconciler.ts
// Tree change -> vault mutation, plus `ensureDirs` and the staging journal.
//
// This module creates, moves and writes the user's real notes, so two rules
// govern everything below.
//
// First: it does not apply deltas. Every pass recomputes the desired state from
// the whole tree (`deriveTree`), observes the disk (`DiskIndex`), and converges
// the difference. Collision suffixes and cascade escapes are functions of the
// whole live set, so a per-event patch would drift from a rebuild and nothing
// would notice. The replay and shuffled-order tests in Reconciler.test.ts lock
// that down.
//
// Second: nothing here may turn an error, an absence or an ambiguity into a
// deletion. A missing file, an unresolvable node, an unreadable folder and a
// content doc that would not sync are all no-ops. Every per-item filesystem
// call runs inside `guarded`, so one EPERM, one antivirus lock or one over-long
// path is contained to that item and the pass carries on.
//
// Deletions (step 4) and publication (steps 6-7) are injected collaborators with
// no-op defaults; this module computes the inputs they need and hands them over.
//
// No `obsidian` import, no node builtins.

import {
  PUBLISH_BACKOFF_MS, RECOVERED_DIR, STAGING_DIR,
} from '../tree/constants.ts';
import { DIR_SENTINEL, deriveTree } from '../tree/TreeIndex.ts';
import type { NodeFields } from '../tree/types.ts';
import {
  assertInsideShare, extOf, fallbackForkName, fold, forkName, hashOf, hashOfBytes, isLive,
  nodeKindOf, relPath, replaceVerdict, splitRel, validateRel, type BlobRef,
} from '../tree/paths.ts';
import { BlobUnavailable, blobFailureReason, type BlobPort } from './BlobPort.ts';
import type { DeviceState } from './DeviceState.ts';
import { fetchVerdict, type FetchLimits } from './FetchPolicy.ts';
import { DiskIndex } from './DiskIndex.ts';
import type { DocPort } from './DocPort.ts';
import type { Tickets } from './Tickets.ts';
import type { Kind, VaultPort } from './VaultPort.ts';

// ============================================================ public surface

export type ReconcileCause = 'remote' | 'sync' | 'bootstrap' | 'retry';

/** One contained per-item failure. Retryable ones carry a `RetryLater`. */
export interface ReconcileFailure {
  key: string;
  err: unknown;
}

export interface ReconcileDiagnostics {
  /** Node ids whose content was never published, so never materialized. */
  pending: string[];
  /** Node ids rejected by `validateRel`: skipped entirely, never deleted. */
  invalid: string[];
  /** Literal paths held by a file a dead node used to own. Reported, never touched. */
  deletedButPresent: string[];
  /**
   * Attachment nodes this device will not hold in memory. Not a failure: the
   * node stays live, valid, published and unmaterialized here, which is the
   * correct state; the alternative is a phone that dies on every pass.
   */
  tooLarge: string[];
  /**
   * The subset of `tooLarge` refused on the way in: a fetch the cap turned down
   * before the request was made.
   *
   * Its own channel because `tooLarge` has three writers and only this one means
   * "the bytes are not on this disk"; `hashWithBudget` and `adoptBlob` fire for a
   * file that is there and complete. Usually nothing is at the path; the narrower
   * case is a replacement held back with an older version still in place.
   * Neither has a remedy on this device: the cap is tested before an approval is
   * consulted, so a download button offered for one of these could only fail.
   */
  fetchTooLarge: string[];
  /**
   * The other subset of `tooLarge`: a local file this device cannot hash.
   *
   * Written by step 2.5's re-hash and by `adoptBlob`, for a file that is on this
   * disk and complete. No verdict is reached, so an edit to that file is never
   * noticed and never published. The remedy is a device with more memory, so it
   * is a passive line and never a notice.
   *
   * The only channel carrying a size, and it is the local file's rather than the
   * tree's: a 200 MB local recording under a node whose published version is
   * 2 MB is exactly the shape this fires for.
   */
  localTooLarge: Array<{ id: string; bytes: number }>;
  /**
   * Attachment nodes the fetch policy has not cleared yet.
   *
   * Usually there is nothing on disk for them: no file, placeholder, stub or
   * sidecar. The narrower case is a node whose replacement was held back, with
   * an older version still at the path. Both mean this version has not been
   * downloaded, and both take the same remedy.
   */
  deferred: string[];
  /**
   * Attachment nodes whose bytes the store no longer holds.
   *
   * Not `deferred` (a decision this device can take back) and not `tooLarge` (a
   * fact about this device): this is a fact about the workspace, such as a
   * self-hoster running the orphan sweeper with a short TTL or a volume losing a
   * file, and nothing done on this device can resolve it.
   *
   * Not a `failure` either: a failure means "ask again", and asking again for
   * bytes the store has answered 404 for is a retry loop with no end. The fetch
   * is a no-op, nothing is written or deleted, and this channel is how the user
   * is told.
   */
  unavailable: string[];
  /**
   * Attachment nodes whose local bytes this pass ran out of re-hash budget for.
   * Separate from `deferred`: the file is on disk and complete, and only this
   * device's question about it is unanswered, so folding the two together would
   * report a downloaded attachment as missing.
   */
  rehashDeferred: string[];
}

/**
 * One attachment this device decided not to fetch, with everything the UI needs
 * to talk about it and to offer to fetch it.
 *
 * `path` is where the node wants to live, the only handle an unresolved embed
 * can be matched against: there is nothing on disk to look at.
 */
export interface DeferredAttachment {
  id: string;
  path: string;
  sha256: string;
  bytes: number;
}

export interface ReconcileResult {
  /** False when the pass refused: read-only, share missing, or a mount mismatch. */
  ran: boolean;
  refusedReason?: string;
  failures: ReconcileFailure[];
  diagnostics: ReconcileDiagnostics;
}

/**
 * Everything step 4 needs, computed by the pass that calls it.
 *
 * It is handed the pass's own live structures on purpose: a deletion must be
 * decided against the same disk view the rest of the pass mutated, and anything
 * it removes must land in `removedThisPass` so step 6 cannot republish it in the
 * same pass that deleted it.
 */
export interface DeletionContext {
  cause: ReconcileCause;
  /** Valid nodes that are currently dead: nodeId -> fields (`xa`/`xb`/`xh` included). */
  deadNodes: Map<string, NodeFields>;
  /**
   * fold(vaultPath) of every dead node's plain path. A dead node has no derived
   * path, so a file that materialized at a collision suffix is not in here; use
   * `deadNodes` + `state.materialized` for that (as step 6 does).
   */
  deadFold: Set<string>;
  /** fold(vaultPath) -> nodeId, or DIR_SENTINEL for a folder. Live nodes only. */
  wantAtFold: Map<string, string>;
  /** nodeId -> the literal path it currently occupies on disk. */
  have: Map<string, string>;
  /**
   * nodeId -> the parsed `b` of every live, valid, published `'b'` node, from the
   * same derivation as `desired`.
   *
   * Membership here is the kind test for the whole pass, so `materialize` and
   * `adopt` cannot disagree about what a node is. `adopt` reading an attachment
   * as a note would decode a PNG to lossy UTF-8, decide it differs from the
   * shared copy, and exile the user's real file.
   *
   * Step 4 is handed it so a deletion is decided against the pass's own
   * derivation. It reads a dead node's own reference from `f.b`, because a dead
   * node is absent from here by construction; a node in both is the derivation
   * contradicting itself, and an ambiguity is never a deletion.
   */
  blobRefs: Map<string, BlobRef>;
  disk: DiskIndex;
  failures: ReconcileFailure[];
  /** fold(path) of everything this pass removed. Feeds step 6's exclusion list. */
  removedThisPass: Set<string>;
  vault: VaultPort;
  /** The attachment store. Step 4 asks it whether bytes are still retrievable. */
  blobs: BlobPort;
  docs: DocPort;
  state: DeviceState;
  tickets: Tickets;
  shareRoot: string;
  notice: (msg: string) => void;
  now: () => number;
  /** Per-item error containment. Never let a filesystem call escape unguarded. */
  guarded: (key: string, fn: () => Promise<void>) => Promise<void>;
  /** Forget a node's disk binding. A local bookkeeping change, never a tree write. */
  unbind: (id: string) => void;
}

export interface ReconcilerDeps {
  vault: VaultPort;
  docs: DocPort;
  /** The attachment store. Only `'b'` nodes ever reach it. */
  blobs: BlobPort;
  state: DeviceState;
  tickets: Tickets;
  shareRoot: string;
  /** Snapshot of the tree, injected so the reconciler never owns the Y.Doc. */
  entries: () => Array<[string, NodeFields]>;
  /**
   * Node ids the user has not yet answered the "stop sharing this?" dialog for,
   * read fresh on every pass. `VaultWatcher.pendingDecision` is the
   * implementation; the default is an empty set.
   *
   * A node in here is treated exactly like an invalid node: reported, and
   * otherwise not created, moved, materialized or deleted. Without it, a pass
   * firing while the modal is open would re-materialize the file the user just
   * dragged out of the shared folder, putting it back where they took it from.
   */
  pendingDecision?: () => ReadonlySet<string>;
  /** Step 4. Default: a no-op. */
  applyDeletions?: (ctx: DeletionContext) => Promise<void>;
  /** Steps 6-7. Default: a no-op. */
  publishUntracked?: (paths: string[]) => Promise<void>;
  notice?: (msg: string) => void;
  now?: () => number;
  /**
   * The largest attachment this device will hold in memory. A plain number, so
   * nothing here has to know what platform it is running on.
   */
  memoryCapBytes: () => number;
  /**
   * How many bytes step 2.5 may re-hash in one pass. Injected like the memory
   * cap: the number is a platform fact, not an engine one.
   */
  rehashBudgetBytes: () => number;
  /**
   * The per-file auto-fetch ceiling. Above it an attachment is deferred and the
   * deferral is persisted, so the user can ask for the file later.
   */
  autofetchMaxBytes: () => number;
  /**
   * How many bytes this session fetches unattended, across every attachment. A
   * per-file ceiling alone is not enough: 4,000 files of one megabyte each pass
   * every per-file check and still eat a data plan.
   */
  sessionBudgetBytes: () => number;
  /**
   * Paths the modify handler has flagged since the last pass, folded, and taken
   * (not copied): the pass owns the set it is given.
   *
   * They bypass the re-hash budget, because they are the one change the user is
   * waiting on. `VaultWatcher.takeDirtyPaths` is the implementation; the default
   * is an empty set, which costs nothing but a slower first hash.
   */
  takeDirtyPaths?: () => ReadonlySet<string>;
  /**
   * This device's copy of an attachment differs from the tree, and the tree still
   * names what this device last confirmed, so the difference is ours and
   * unpublished. `PublishQueue.requeue` is the implementation.
   *
   * Injected rather than a `PublishQueue` dependency, like `publishUntracked`:
   * the reconciler is a pure driver over a tree snapshot, and holding the queue
   * would let a pass publish from inside the loop that decides what to publish.
   */
  requeuePublish?: (nodeId: string, intent: string) => void;
  /**
   * This device's display name, which appears inside the name of a forked file.
   * Display only, and optional: with none, the fork keeps the hash and drops the
   * name rather than inventing one.
   */
  displayName?: string;
}

/**
 * A per-item failure that is expected to succeed later: the content doc had not
 * synced yet. Distinguished from a hard error so the retry policy can back off
 * rather than surface it as a defect.
 */
export class RetryLater extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RetryLater';
  }
}

// ============================================================ internals

/** Shared default for `pendingDecision`, so the common case allocates nothing. */
const EMPTY_SET: ReadonlySet<string> = new Set<string>();

/** The pass's own working set. `DeletionContext` is the subset step 4 is given. */
interface PassContext extends DeletionContext {
  /** nodeId -> where a live, valid, seeded file node wants to be. Files only. */
  desired: Map<string, { path: string; kind: Kind }>;
  /** nodeId -> where a live file node that is not published yet will be. */
  pendingPath: Map<string, string>;
  /** Vault paths of every folder the tree implies, shallowest first. */
  folderPaths: string[];
  /** Vault paths of dead directory nodes, deepest first. */
  deadFolderPaths: string[];
  /**
   * Directories under the share that this pass moved a file OUT of, ancestors
   * included. Step 5's other sweep candidates.
   */
  vacatedDirs: Set<string>;
  /** fold(state.materialized[id]) for every currently-dead id, collision suffix included. */
  deadMaterializedFold: Set<string>;
  /** fold(literal path) -> nodeId, the inverse of `have`. */
  boundAtFold: Map<string, string>;
  /**
   * fold(path) of every file the modify handler flagged since the last pass.
   *
   * Taken once per pass, so a save that lands mid-pass is answered by the next
   * one rather than half-answered by this one.
   */
  dirtyPaths: ReadonlySet<string>;
  /**
   * Node ids this pass refused to fetch on policy grounds: the auto-fetch ceiling
   * or the session budget, never the memory cap.
   *
   * It keeps `state.fetchDeferred` from only growing: an id absent from here when
   * the pass ends was fetched, adopted, or is no longer known, and a record for it
   * would make the status bar count files the user downloaded last week.
   */
  deferredByPolicy: Set<string>;
  diagnostics: ReconcileDiagnostics;
  bind: (id: string, path: string) => void;
}

/**
 * What one pass may still spend on re-hashing.
 *
 * `spent` exists so the first hash of a pass is always permitted, however large
 * the file: a share whose smallest attachment is bigger than the whole budget
 * would otherwise defer the same node on every pass, for ever.
 */
interface RehashBudget {
  remaining: number;
  spent: number;
}

function dirOf(path: string): string {
  const i = path.lastIndexOf('/');
  return i === -1 ? '' : path.slice(0, i);
}

function baseOf(path: string): string {
  const i = path.lastIndexOf('/');
  return i === -1 ? path : path.slice(i + 1);
}

function depthOf(path: string): number {
  return path.split('/').length;
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function byDepthAsc(a: string, b: string): number {
  return depthOf(a) - depthOf(b) || cmp(a, b);
}

function byDepthDesc(a: string, b: string): number {
  return depthOf(b) - depthOf(a) || cmp(a, b);
}

/** Compare and hash on normalized line endings; never write the result to disk. */
function normLF(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

/** Filesystem-safe wall-clock stamp for a stashed copy's name. */
function stampOf(ms: number): string {
  return new Date(ms).toISOString().replace(/:/g, '-').replace(/\.\d+Z$/, '');
}

/**
 * Rewrite a record with its keys in ASCII order.
 *
 * Device state is persisted as JSON, and `JSON.stringify` preserves insertion
 * order, so without this two runs that did the same work in a different order
 * would produce byte-different state files. The reconciler tests assert on the
 * serialized bytes because that is what a restart reads back.
 */
function sortRecord<T>(record: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const key of Object.keys(record).sort(cmp)) out[key] = record[key];
  return out;
}

// ============================================================ Reconciler

export class Reconciler {
  private readonly deps: ReconcilerDeps;
  private readonly shareRoot: string;
  private readonly now: () => number;
  private readonly notice: (msg: string) => void;

  private running = false;
  private dirty = false;
  /**
   * Why the vault is not being mutated, and whether the next pass re-derives it.
   *
   * `recheck: true` marks a verdict this reconciler reached itself from evidence
   * it can read again: the share root was missing, the mount looked wrong. Those
   * are re-diagnosed at the top of every pass rather than remembered, so a client
   * whose cause has cleared (the folder came back, the watcher bound a file) does
   * not stay paused for the rest of the session with nothing able to clear it.
   *
   * `recheck: false` is a pause somebody else imposed: a newer schema, a
   * cancelled first sync, a share root whose parent vanished. The pass cannot
   * re-derive those, so it refuses without touching the vault.
   */
  private paused: { reason: string; recheck: boolean } | null = null;
  /** The reason the user has already been shown, so a re-diagnosis is not a fresh popup. */
  private announced: string | null = null;
  /**
   * Did the pass before this one contain any failure at all?
   *
   * Feeds the mount guard. A pass whose fetches threw `RetryLater` bound nothing
   * because a content doc had not synced yet, not because the share root points
   * somewhere else. Reading "nothing is bound" as a wrong mount on the next pass
   * would turn an expected, transient condition into a session-long read-only.
   */
  private lastPassFailed = false;
  /** Why each fetch of the running pass failed. A definite 404 has its own bucket. */
  private fetchFailures: unknown[] = [];
  /** The same for the last pass to finish, so the bar does not flicker during the next. */
  private lastFetchFailures: unknown[] = [];
  /**
   * Per object, a download that failed is not asked for again before `nextAt`, on
   * the publish ladder's rungs: a failure that lasts would otherwise cost the whole
   * object on every pass. In memory, so a restart asks at once.
   */
  private readonly fetchBackoff =
    new Map<string, { attempts: number; nextAt: number; why: unknown }>();
  /** Why the last `fetchBlob` came back empty, whether it asked or the ladder held it. */
  private lastFetchError: unknown = null;
  /**
   * fold() of every directory that was already under the share when this session
   * ran its first pass, and null until that pass has run.
   *
   * Step 5 removes an empty directory the tree does not claim, which is what
   * converges a folder rename (one `d` is rewritten per descendant; nothing
   * relocates the directory, so the old one is left standing on every peer). A
   * folder the user made before ShadowLink first ran here is exempt: it has no
   * `create` event to replay and step 6 offers only files to the publisher, so
   * no node will ever claim it, and an unclaimed folder is a gap in what gets
   * shared, never a licence to remove the user's directory. Anything that
   * appears later came from a node, rode in with a rename, or was created by the
   * user, whose `create` mints a node that claims it.
   *
   * A dead folder node and a directory this pass itself emptied are not exempt:
   * both are positive evidence about that directory, not an absence of it.
   */
  private preexistingDirs: Set<string> | null = null;
  /**
   * The session fetch budget, spent. Not persisted, and kept on the reconciler
   * rather than in device state: it describes this run of the plugin, so a
   * restart starts it at zero and the share picks up where the last session
   * stopped.
   */
  private sessionFetchedBytes = 0;
  /**
   * A local hash is computed once per change, not once per pass.
   *
   * `contentHash` cannot be this record: it is the base, what this device
   * confirmed is simultaneously on disk and named by the tree, and it must not
   * advance until a publish confirms. One record doing both jobs would flip
   * `replaceVerdict` from `republish` to `fork` and rename the user's file.
   *
   * So a second, weaker record: what this session last computed for a file,
   * trusted on the same `(len, mtime)` oracle the staleness check uses. Without
   * it, a node that cannot converge re-reads and re-hashes its whole file on
   * every pass for as long as the condition lasts: a publish refused by the
   * server's ceiling, a publish waiting out a backoff rung, a publish deferred by
   * the open-in-leaf check, an `adoptBlob` whose incoming version is over the
   * auto-fetch ceiling. None of them is an error.
   *
   * In memory only, never persisted or exported: a restart re-derives everything
   * from the disk and the tree, and the cache's window is strictly shorter than
   * the one `contentHash` already trusts.
   *
   * It substitutes for the hash and never for the verdict. Every caller runs the
   * same code path with the same `local`, and nothing returns early on a hit:
   * `replaceVerdict(local, ref, base)` takes the incoming reference as an input,
   * so a hit that skipped it would strand this device on its own version for
   * ever. It may change what a pass costs, never what a pass writes.
   */
  private localHashes = new Map<string, { len: number; mtime: number; sha256: string }>();
  /**
   * What the last completed pass decided not to fetch.
   *
   * The status bar, the download commands and the markdown post-processor read
   * it outside a pass, which is why it is kept here rather than only returned in
   * `ReconcileResult`.
   */
  private lastDeferred: DeferredAttachment[] = [];
  /**
   * What the last completed pass refused to fetch because of the memory cap, and
   * what it could not fetch because the store no longer holds it, kept for the
   * same reason as `lastDeferred`.
   *
   * Separate lists, because each surface has to say something different:
   * `lastDeferred` is the only one with a remedy on this device, so it is the
   * only one a Download button belongs to. The cap is tested before an approval
   * is consulted, and an unavailable object has been answered 404 for, so a
   * button offered for either could only fail.
   */
  private lastTooLarge: DeferredAttachment[] = [];
  private lastUnavailable: DeferredAttachment[] = [];
  /**
   * Files that are on this disk and that this device cannot hash. `bytes` is
   * what the disk reported, not what the tree names.
   */
  private lastUncheckable: DeferredAttachment[] = [];

  constructor(deps: ReconcilerDeps) {
    this.deps = deps;
    // A trailing slash would make every `startsWith(root + '/')` containment
    // check in assertInsideShare fail closed against perfectly legal paths.
    this.shareRoot = deps.shareRoot.replace(/\/+$/, '');
    this.now = deps.now ?? (() => Date.now());
    this.notice = deps.notice ?? (() => undefined);
  }

  get reconciling(): boolean {
    return this.running;
  }

  get readOnly(): boolean {
    return this.paused !== null;
  }

  /** Why the vault is not being mutated, for the persistent status indicator. */
  get readOnlyReason(): string | null {
    return this.paused?.reason ?? null;
  }

  /**
   * The session fetch budget spent so far. Read by `Bootstrap` so the first-sync
   * modal's counts describe the pass that is about to run.
   */
  get fetchedThisSession(): number {
    return this.sessionFetchedBytes;
  }

  /** What to tell the user about attachments the last pass could not download, or null. */
  get fetchFailure(): string | null {
    if (this.lastFetchFailures.length === 0) return null;
    return `${this.lastFetchFailures.length} attachment(s) could not be downloaded: `
      + `${blobFailureReason(this.lastFetchFailures[0])}. Still trying.`;
  }

  /**
   * Every attachment the last completed pass decided not to fetch.
   *
   * The status bar reads it to say "Synced · 12 attachments available" instead of
   * a bare "Synced", which on a share whose bytes only one peer holds is a lie.
   */
  get deferredAttachments(): readonly DeferredAttachment[] {
    return this.lastDeferred;
  }

  /**
   * Every attachment the last completed pass refused to fetch because it is
   * larger than this device will load.
   *
   * Not folded into `deferredAttachments`: this bucket has no remedy here,
   * because `fetchVerdict` tests the cap before it consults an approval, so a
   * download button for it could never work.
   */
  get tooLargeAttachments(): readonly DeferredAttachment[] {
    return this.lastTooLarge;
  }

  /**
   * Every attachment whose local file this device cannot hash.
   *
   * The file is on this disk and complete; what is missing is this device's
   * ability to look at it, so a change made here cannot be detected and would not
   * be shared. There is nothing to download, so no download command may offer to.
   *
   * `bytes` is the size on this disk, so it can be compared against the cap the
   * surface names. The tree's number describes a different version of the file.
   */
  get uncheckableAttachments(): readonly DeferredAttachment[] {
    return this.lastUncheckable;
  }

  /**
   * Every attachment the workspace store has definitely answered that it no
   * longer holds.
   *
   * Nothing done on this device can lift it, so its wording has to send the user
   * to a person rather than to a command.
   */
  get unavailableAttachments(): readonly DeferredAttachment[] {
    return this.lastUnavailable;
  }

  /**
   * Stop mutating the vault. Imposed from outside, so no pass may re-diagnose it
   * away; only `clearReadOnly` (a genuine reconnect, or a plugin reload) lifts it.
   */
  enterReadOnly(reason: string): void {
    if (this.paused !== null && !this.paused.recheck) return;   // the first imposed reason wins
    this.setPaused(reason, false);
  }

  /**
   * Resume after a genuine reconnect.
   *
   * Nothing is asserted about the vault here: the next pass re-runs the share
   * root and mount checks from scratch and pauses again if either still holds,
   * before it has mutated anything. Read-only is recoverable without being
   * lifted on faith.
   */
  clearReadOnly(): void {
    this.paused = null;
    this.announced = null;
  }

  private setPaused(reason: string, recheck: boolean): void {
    this.paused = { reason, recheck };
    if (this.announced === reason) return;                      // re-diagnosis, not news
    this.announced = reason;
    this.notice(reason);
  }

  /**
   * Single-flight. A call arriving while a pass is running marks the pass dirty
   * and is refused; the running pass then re-runs once so the caller's change is
   * not lost. Timer-free: debouncing is not done here.
   */
  async reconcile(cause: ReconcileCause): Promise<ReconcileResult> {
    if (this.running) {
      this.dirty = true;
      return refused('a reconcile pass is already running');
    }
    let result = await this.runPass(cause);
    while (this.dirty) {
      this.dirty = false;
      result = await this.runPass('retry');
    }
    return result;
  }

  // ---------------------------------------------------------- the pass

  private async runPass(cause: ReconcileCause): Promise<ReconcileResult> {
    // A verdict this reconciler reached itself is dropped here and re-derived
    // below. Both re-derivations run before anything is mutated, so the worst a
    // stale pause costs is one `vault.exists` and one `vault.list`.
    if (this.paused?.recheck === true) this.paused = null;
    if (this.paused !== null) return refused(this.paused.reason);

    // A share root that is not there is a wrong mount or a moved folder, and
    // never evidence that the user deleted everything in it.
    if (!(await this.exists(this.shareRoot))) {
      const reason = 'The shared folder no longer exists. Sync is paused.';
      this.setPaused(reason, true);
      return refused(reason);
    }

    this.running = true;
    this.fetchFailures = [];
    const failures: ReconcileFailure[] = [];
    const diagnostics: ReconcileDiagnostics = {
      pending: [], invalid: [], deletedButPresent: [], tooLarge: [], deferred: [],
      unavailable: [], rehashDeferred: [], fetchTooLarge: [], localTooLarge: [],
    };
    // Stays null until bindings have been observed, so a refusal partway through
    // cannot let the `finally` block rebuild `materialized` from an empty map.
    let ctx: PassContext | null = null;

    try {
      const disk = DiskIndex.build(this.deps.vault, this.shareRoot);
      if (this.preexistingDirs === null) {
        this.preexistingDirs = new Set(disk.dirsUnderShare().map(fold));
      }
      const draft = this.describeDesiredState(disk, failures, diagnostics, cause);

      // Mount sanity: the tree wants files, the share holds files, and not one
      // of them is a file we put there. That shape means the
      // share root points somewhere else, not that the vault is empty.
      const mismatch = this.mountMismatch(disk, draft.desired.size, cause);
      if (mismatch !== null) {
        this.setPaused(mismatch, true);
        return refused(mismatch);
      }
      // Past both guards: the vault is about to be mutated, so whatever the user
      // was last told is stale and a future pause is news again.
      this.announced = null;

      await this.recoverStaging(draft);          // step 0
      this.observeBindings(draft);
      ctx = draft;

      await this.ensureFolders(ctx);             // step 1
      await this.applyMoves(ctx);                // step 2 (+ unstageAll)
      await this.reconcileBlobBytes(ctx);        // step 2.5
      await this.materialize(ctx);               // step 3
      await this.runDeletions(ctx);              // step 4 — injected collaborator
      await this.sweepEmptyFolders(ctx);         // step 5
      await this.publish(ctx);                   // steps 6-7 — injected collaborator

      return { ran: true, failures, diagnostics };
    } finally {
      // Whatever happened above, leave nothing armed, record what is actually
      // on disk, and never stay wedged.
      try {
        this.deps.tickets.clearArmed();
        this.absorbCollaboratorBindings(ctx);
        this.recordDeferredAttachments(ctx);
        this.rebuildDeviceStateFromObserved(ctx);
        await this.persist();
      } finally {
        this.lastPassFailed = failures.length > 0;
        this.lastFetchFailures = this.fetchFailures;
        this.running = false;
      }
    }
  }

  // ---------------------------------------------------------- desired + observed state

  /**
   * The desired state, with share-relative paths lifted to vault paths by
   * `vaultPathOf`.
   *
   * `wantAtFold` and the dead-node maps are rebuilt from real paths rather than
   * re-keyed from `deriveTree`'s already-folded output. Two reasons: prefixing a
   * folded string assumes `fold` distributes over concatenation, which
   * context-sensitive lowercasing does not guarantee; and finding a dead node's
   * file at a collision suffix needs the dead nodes' ids, which a set of folded
   * paths cannot give back.
   */
  private describeDesiredState(
    disk: DiskIndex,
    failures: ReconcileFailure[],
    diagnostics: ReconcileDiagnostics,
    cause: ReconcileCause,
  ): PassContext {
    // A node awaiting the unshare answer is withheld from the derivation
    // entirely, as `deriveTree` does with an invalid one: no derived path, no
    // implied folder, no slot, no tombstone. Filtering here rather than at each
    // of the four mutation sites makes "exactly like an invalid node" true by
    // construction.
    const frozen = this.deps.pendingDecision?.() ?? EMPTY_SET;
    const entries: Array<[string, NodeFields]> = [];
    const withheld: string[] = [];
    for (const entry of this.deps.entries()) {
      if (frozen.has(entry[0])) withheld.push(entry[0]);
      else entries.push(entry);
    }
    const derived = deriveTree(entries);

    const desired = new Map<string, { path: string; kind: Kind }>();
    const wantAtFold = new Map<string, string>();
    for (const [id, rel] of derived.files) {
      const path = this.vaultPathOf(rel);
      // The disk kind, `'f'` for a note and an attachment alike: `DiskIndex`
      // speaks the disk's vocabulary. Which of the two a node is, is `blobRefs`.
      desired.set(id, { path, kind: 'f' });
      wantAtFold.set(fold(path), id);
    }
    const pendingPath = new Map<string, string>();
    for (const id of derived.pending) {
      const rel = derived.derivedPath.get(id);
      if (rel !== undefined) pendingPath.set(id, this.vaultPathOf(rel));
    }
    const folderPaths: string[] = [];
    for (const rel of derived.folders) folderPaths.push(this.vaultPathOf(rel));
    // Folders claim their fold last, matching deriveTree: a directory outranks a
    // file at the same folded path, because directories carry no content.
    for (const path of folderPaths) wantAtFold.set(fold(path), DIR_SENTINEL);
    folderPaths.sort(byDepthAsc);

    const deadNodes = new Map<string, NodeFields>();
    const deadFold = new Set<string>();
    for (const [id, f] of entries) {
      if (!validateRel(f.d, f.n, f.k)) continue;       // invalid: never acted on at all
      if (isLive(f)) continue;
      deadNodes.set(id, f);
      deadFold.add(fold(this.vaultPathOf(relPath(f))));
    }

    const deadFolderPaths: string[] = [];
    for (const rel of derived.deadFolders) deadFolderPaths.push(this.vaultPathOf(rel));
    deadFolderPaths.sort(byDepthDesc);

    diagnostics.pending = [...derived.pending];
    // Withheld ids join `invalid` rather than getting a channel of their own: the
    // user-visible meaning is identical ("this node was skipped, nothing was
    // touched"), and adding a field would be a public surface change.
    diagnostics.invalid = [...derived.invalid, ...withheld].sort(cmp);

    const have = new Map<string, string>();
    const boundAtFold = new Map<string, string>();
    const removedThisPass = new Set<string>();

    const ctx: PassContext = {
      cause,
      deadNodes,
      deadFold,
      deadMaterializedFold: new Set<string>(),
      wantAtFold,
      have,
      boundAtFold,
      disk,
      failures,
      removedThisPass,
      vault: this.deps.vault,
      blobs: this.deps.blobs,
      docs: this.deps.docs,
      state: this.deps.state,
      tickets: this.deps.tickets,
      shareRoot: this.shareRoot,
      notice: this.notice,
      now: this.now,
      desired,
      pendingPath,
      blobRefs: derived.blobs,
      // Taken, not read: the watcher hands the set over and starts a fresh one, so
      // a save that lands while this pass runs is answered by the next pass rather
      // than silently absorbed by this one after its hashing was decided.
      dirtyPaths: this.deps.takeDirtyPaths?.() ?? EMPTY_SET,
      deferredByPolicy: new Set<string>(),
      folderPaths,
      deadFolderPaths,
      vacatedDirs: new Set<string>(),
      diagnostics,
      guarded: (key, fn) => this.guarded(failures, key, fn),
      bind: (id, path) => this.bindPath(ctx, id, path),
      unbind: (id) => this.unbindPath(ctx, id),
    };
    return ctx;
  }

  /** Node paths are share-relative; the disk is not. */
  private vaultPathOf(rel: string): string {
    return `${this.shareRoot}/${rel}`;
  }

  /**
   * The mount guard: the tree wants files, the share already holds files, and not
   * one of them is a file this device put there.
   *
   * "Holds files" counts files only. `disk.size()` also counts the share root and
   * every folder, including those step 1 creates from the tree, so an ordinary
   * sequence (a folder node arrives, then the file that lives in it) would trip a
   * guard measured on `size()` and wedge the client in read-only on its first
   * real change.
   *
   * Every clause below is about what was observed, and a failed pass observed
   * nothing it can be held to: `adopt` and `materialize` throw `RetryLater` when
   * a content doc has not synced, which is expected and transient, and they bind
   * nothing when they do. "Nothing is bound" after such a pass is a report about
   * the network, not about the mount.
   */
  private mountMismatch(disk: DiskIndex, desiredCount: number, cause: ReconcileCause): string | null {
    if (cause === 'bootstrap') return null;
    if (this.lastPassFailed) return null;                  // a failure is evidence of nothing
    if (desiredCount === 0) return null;
    if (disk.filesUnderShare().length === 0) return null;
    for (const path of Object.values(this.deps.state.data.materialized)) {
      if (disk.hasFold(path)) return null;                 // something is bound: the mount is fine
    }
    return "Local layout does not match ShadowLink's records. Re-run first sync.";
  }

  /**
   * A binding whose file is missing is dropped from the working set, never
   * turned into a deletion. Step 3 re-materializes it in this same pass.
   */
  private observeBindings(ctx: PassContext): void {
    for (const [id, path] of Object.entries(this.deps.state.data.materialized)) {
      const literal = ctx.disk.literal(path);
      if (literal === undefined) continue;
      ctx.have.set(id, literal);
      ctx.boundAtFold.set(fold(literal), id);
    }
    // Where a dead node's file actually sits, which its plain derived path does
    // not reveal once a collision suffix was applied.
    for (const id of ctx.deadNodes.keys()) {
      const path = this.deps.state.data.materialized[id];
      if (path !== undefined) ctx.deadMaterializedFold.add(fold(path));
    }
  }

  // ---------------------------------------------------------- step 0 / staging

  /** Step 0 of every pass: replay whatever an interrupted swap left behind. */
  private async recoverStaging(ctx: PassContext): Promise<void> {
    await this.drainStaging(ctx);
  }

  /** End of step 2: place everything the fixpoint loop parked in staging. */
  private async unstageAll(ctx: PassContext): Promise<void> {
    await this.drainStaging(ctx);
  }

  /**
   * Journal-driven, so it is identical whether the entries were written by this
   * pass or by a process that died before finishing one.
   */
  private async drainStaging(ctx: PassContext): Promise<void> {
    const ids = Object.keys(this.deps.state.data.staging).sort(cmp);
    for (const id of ids) {
      const entry = this.deps.state.data.staging[id];
      if (entry === undefined) continue;
      await this.guarded(ctx.failures, `staging:${id}`, async () => {
        const stagePath = `${STAGING_DIR}/${id}${extOf(entry.from)}`;
        // Staging lives outside the share, so the share-scoped DiskIndex cannot
        // see it. Ask the adapter directly.
        if (!(await this.exists(stagePath))) {
          delete this.deps.state.data.staging[id];         // nothing parked: a stale journal line
          return;
        }
        const target = ctx.desired.get(id)?.path ?? entry.to;
        const placeable = target !== undefined
          && target !== ''
          && assertInsideShare(this.shareRoot, target)
          && !ctx.disk.hasFold(target);
        if (placeable) {
          await this.ensureDirs(ctx, dirOf(target));
          this.deps.tickets.arm('rename', stagePath, target);
          await this.deps.vault.rename(stagePath, target);
          ctx.disk.add(target, 'f');
          this.bindPath(ctx, id, target);
        } else {
          // The slot the file was heading for is gone or occupied. Park it
          // somewhere visible rather than holding it hostage in staging.
          const rescue = await this.uniquify(`${RECOVERED_DIR}/${baseOf(entry.from)}`);
          await this.ensureReservedDir(RECOVERED_DIR);
          this.deps.tickets.arm('rename', stagePath, rescue);
          await this.deps.vault.rename(stagePath, rescue);
          this.unbindPath(ctx, id);
          this.notice(`Recovered "${baseOf(entry.from)}" from an interrupted move.`);
        }
        delete this.deps.state.data.staging[id];
      });
    }
  }

  /**
   * Move a file out of the way through the visible staging folder.
   *
   * The journal is flushed before the rename, so the only crash window leaves a
   * file the user can see plus a journal line the next pass replays — never a
   * file that exists nowhere. If the rename then fails, the next pass finds no
   * staged file and drops the line.
   */
  private async stageOut(ctx: PassContext, id: string, from: string): Promise<void> {
    const target = ctx.desired.get(id)?.path;
    const stagePath = `${STAGING_DIR}/${id}${extOf(from)}`;
    this.deps.state.data.staging[id] = { from, to: target ?? from, at: this.now() };
    await this.deps.state.flush();
    await this.ensureReservedDir(STAGING_DIR);
    this.deps.tickets.arm('rename', from, stagePath);
    await this.deps.vault.rename(from, stagePath);
    ctx.disk.remove(from);          // staging is outside the share; it leaves the index entirely
    this.unbindPath(ctx, id);
    this.vacate(ctx, from);
  }

  /**
   * Note every directory between `from`'s parent and the share root as a step 5
   * sweep candidate.
   *
   * `applyMoves` relocates files, never directories (a folder rename arrives as
   * one `d` rewrite per descendant), and step 1 creates the folder they move
   * into, so the directory they came from is left standing, with a node that is
   * alive under its new name and therefore never a dead-folder candidate.
   *
   * This outranks `preexistingDirs` because it is positive evidence: this pass
   * watched the last file leave, so the tree has moved on from that folder.
   */
  private vacate(ctx: PassContext, from: string): void {
    const rootFold = fold(this.shareRoot);
    for (let dir = dirOf(from); dir !== ''; dir = dirOf(dir)) {
      const key = fold(dir);
      if (key === rootFold) return;                       // the share root is not a node
      if (!key.startsWith(`${rootFold}/`)) return;        // staging / recovered: not ours to sweep
      ctx.vacatedDirs.add(dir);
    }
  }

  // ---------------------------------------------------------- step 1

  /**
   * Walks from the share root down, skipping what the folded index already
   * holds, and arms a ticket before every `createFolder`.
   *
   * Without the ticket every implicitly-created folder fires an unguarded
   * `create` on every client, each of which mints its own folder node, and the
   * workspace accumulates permanent duplicates.
   */
  private async ensureDirs(ctx: PassContext, dirPath: string): Promise<void> {
    if (dirPath === '' || fold(dirPath) === fold(this.shareRoot)) return;
    if (!assertInsideShare(this.shareRoot, dirPath)) {
      throw new Error(`ensureDirs: path is outside the share: ${dirPath}`);
    }
    const segs = dirPath.split('/');
    const rootDepth = depthOf(this.shareRoot);
    for (let i = rootDepth + 1; i <= segs.length; i++) {
      const p = segs.slice(0, i).join('/');
      if (ctx.disk.hasFold(p)) continue;                     // folded, never `vault.exists`
      this.deps.tickets.arm('create', p);
      await this.deps.vault.createFolder(p);
      ctx.disk.add(p, 'd');
    }
  }

  /** Shallowest first (`folderPaths` is sorted by depth). Dir nodes do not imply their ancestors. */
  private async ensureFolders(ctx: PassContext): Promise<void> {
    for (const path of ctx.folderPaths) {
      await this.guarded(ctx.failures, `folder:${path}`, () => this.ensureDirs(ctx, path));
    }
  }

  // ---------------------------------------------------------- step 2

  /**
   * Move every bound node that is not where the tree wants it, as a fixpoint.
   *
   * A destination occupied by a different node is skipped and retried next round.
   * When a whole round makes no progress the remainder is a genuine swap or
   * rotation, so the lowest nodeId is staged out to break it. A case-only rename
   * always routes through staging, because a folding filesystem refuses to rename
   * a path onto itself.
   *
   * Only files move here. `deriveTree` assigns a derived path to file nodes only;
   * a folder is converged by creating the path the tree asks for (step 1) and
   * sweeping the dead one when it is empty (step 5), never by relocating a
   * directory out from under files that are being moved in the same pass. A
   * folder rename therefore arrives as one move per descendant, one per `d`
   * rewrite.
   *
   * Renaming is safe while a note is open (Obsidian keeps the same TFile and the
   * same leaf), so there is no `isOpenInLeaf` check here. The open-leaf rule
   * governs writes to a file's bytes (adopt, materialize), not relocation.
   */
  private async applyMoves(ctx: PassContext): Promise<void> {
    let queue: string[] = [];
    for (const [id, from] of ctx.have) {
      const want = this.destination(ctx, id);
      if (want === undefined) continue;
      if (from !== want) queue.push(id);
    }
    queue.sort((a, b) => byDepthAsc(ctx.have.get(a)!, ctx.have.get(b)!) || cmp(a, b));

    while (queue.length > 0) {
      let progress = false;
      for (const id of [...queue]) {
        const from = ctx.have.get(id);
        const to = this.destination(ctx, id);
        if (from === undefined || to === undefined) {
          queue = queue.filter((q) => q !== id);
          continue;
        }
        const occupant = ctx.disk.literal(to);
        if (occupant !== undefined && fold(occupant) !== fold(from)) continue;   // blocked; retry
        const caseOnly = fold(from) === fold(to) && from !== to;

        await this.guarded(ctx.failures, `move:${id}`, async () => {
          if (caseOnly) {
            await this.stageOut(ctx, id, from);
            return;
          }
          if (!assertInsideShare(this.shareRoot, to)) {
            throw new Error(`move: destination is outside the share: ${to}`);
          }
          await this.ensureDirs(ctx, dirOf(to));
          this.deps.tickets.arm('rename', from, to);
          await this.deps.vault.rename(from, to);
          ctx.disk.move(from, to);
          this.bindPath(ctx, id, to);
          this.vacate(ctx, from);
        });
        // Dropped from the queue whether or not it succeeded: a failure is
        // recorded and retried on the next pass, never spun on inside this one.
        queue = queue.filter((q) => q !== id);
        progress = true;
      }

      if (!progress) {
        // Never a file that is not published yet: with its slot still taken it
        // would go out and come back on every pass.
        const victim = queue.filter((id) => ctx.desired.has(id)).sort(cmp)[0];
        if (victim === undefined) break;
        const from = ctx.have.get(victim);
        if (from !== undefined) {
          await this.guarded(ctx.failures, `stage:${victim}`, () => this.stageOut(ctx, victim, from));
        }
        queue = queue.filter((q) => q !== victim);
      }
    }

    await this.unstageAll(ctx);
  }

  /**
   * Where a bound file belongs, or undefined when it stays where it is.
   *
   * A file this device has not published yet belongs nowhere, with one exception:
   * a published node wants the path it sits on. It moves to its own suffixed path
   * then. Left there, it would be taken for a stray file and set aside, while its
   * node stayed bound to the path and published the other node's text as its own.
   * While it is open in an editor it stays, and so does the published node.
   */
  private destination(ctx: PassContext, id: string): string | undefined {
    const want = ctx.desired.get(id);
    if (want !== undefined) return want.path;
    const from = ctx.have.get(id);
    if (from === undefined || !ctx.wantAtFold.has(fold(from))) return undefined;
    if (this.deps.vault.isOpenInLeaf(from)) return undefined;
    return ctx.pendingPath.get(id);
  }

  // ---------------------------------------------------------- step 2.5

  /**
   * Make each bound attachment's bytes and the tree agree.
   *
   * It runs after the moves and before materialize, over every bound, live,
   * published `'b'` node, sorted by id, and it is a full recompute, never a
   * delta: the verdict is a function of three hashes that are all re-read every
   * pass, so a missed event, a crash and a restart all converge to the same
   * answer as an uninterrupted run.
   *
   * It stays affordable on a three-gigabyte share because `b` rides in the tree,
   * which is already synced: "is my copy current?" is one `stat` per attachment
   * and a hash only when the recorded size and mtime disagree with the disk.
   * Nothing here opens a room, and nothing touches the network unless a verdict
   * says bytes have to move.
   *
   * `blobRefs` is the kind test for the whole pass (derived once, from the same
   * derivation as `desired`), so this loop never re-asks what a node is.
   */
  private async reconcileBlobBytes(ctx: PassContext): Promise<void> {
    // The hash memo, swept once per pass so it cannot grow without bound over a
    // long session. Pruned to `blobRefs` and never to `have`: `have` excludes
    // every unbound node, which is the `adoptBlob` case the memo exists for, and
    // pruning to it would evict the entry on the pass that wrote it.
    for (const id of this.localHashes.keys()) {
      if (!ctx.blobRefs.has(id)) this.localHashes.delete(id);
    }

    const budget: RehashBudget = { remaining: this.deps.rehashBudgetBytes(), spent: 0 };

    for (const id of [...ctx.blobRefs.keys()].sort(cmp)) {
      const ref = ctx.blobRefs.get(id)!;
      const path = ctx.have.get(id);
      // Not bound here: nothing on this disk is this node's copy yet, so there is
      // nothing to compare. Step 3 adopts the file at its path or materializes it.
      if (path === undefined) continue;

      await this.guarded(ctx.failures, `bytes:${id}`, async () => {
        // Null is a definite not-found: the file went away between `list()` and
        // now, and step 3 re-materializes it. A `stat` that could not look
        // rejects, and leaves through `guarded` with no verdict reached at all.
        const st = await this.deps.vault.stat(path);
        if (st === null) return;

        const base = this.deps.state.data.contentHash[id];
        // The staleness oracle, and both clauses are load-bearing. Size alone
        // misses every same-size edit; without the mtime clause a recorded hash is
        // trusted for ever, so an edit made while Obsidian was closed is invisible.
        // A base with no mtime at all (the post-write `stat` did not answer) is not
        // trusted either: this device confirmed a hash but never confirmed when.
        const fresh = base !== undefined
          && base.mtime !== undefined
          && base.mtime === st.mtime
          && base.len === st.bytes;
        const local = fresh
          ? base.sha256
          : await this.hashWithBudget(ctx, id, path, st, budget);
        // Refused by the cap or the budget. Never "assume converged": the point
        // of refusing is that this device does not know what is on disk.
        if (local === null) return;

        switch (replaceVerdict(local, ref, base?.sha256)) {
          case 'converged':
            // What was confirmed, and when. Recording it is what makes every
            // later pass one `stat`.
            this.recordBlobHash(id, local, st.bytes, st.mtime);
            return;
          case 'republish':
            // The difference is ours and unpublished. The base is not advanced:
            // it names what is simultaneously on disk and in the tree, and the
            // tree does not name these bytes until the publish confirms.
            this.deps.requeuePublish?.(id, local);
            return;
          case 'replace':
            await this.cleanReplace(ctx, id, path, ref, st);
            return;
          default:
            await this.forkAndTake(ctx, id, path, local, ref, st);
        }
      });
    }
  }

  /**
   * Hash a file, or refuse; a refusal is never an answer about its content.
   *
   * Two ceilings, for two different failures. The memory cap is about this
   * device: hashing needs the whole file in memory, and a phone that reads a
   * 200 MB video to answer a question it could have skipped simply dies. The
   * per-pass budget is about this pass: a cold share has no recorded mtimes, so
   * without it the first pass hashes everything at once and the plugin appears to
   * hang on launch.
   *
   * A path the modify handler flagged bypasses the budget but not the cap: the
   * user just saved that file, and answering "not this pass" for the one change
   * they made is the wrong trade. The charge is still taken, so one huge save
   * cannot also drag the rest of the share through the same pass.
   *
   * Memo, then cap, then budget, then read. A memo hit allocates nothing, so
   * neither ceiling has anything to refuse: both exist to stop this device
   * holding a whole file in memory, and a remembered hash never does. On a miss
   * the read feeds the memo.
   */
  private async hashWithBudget(
    ctx: PassContext,
    id: string,
    path: string,
    st: { bytes: number; mtime: number },
    budget: RehashBudget,
  ): Promise<string | null> {
    const memo = this.memoHit(id, st);
    if (memo !== null) return memo;
    if (st.bytes > this.deps.memoryCapBytes()) {
      ctx.diagnostics.tooLarge.push(id);
      // ...and again in the channel that means "the file is here".
      ctx.diagnostics.localTooLarge.push({ id, bytes: st.bytes });
      return null;
    }
    const urgent = ctx.dirtyPaths.has(fold(path));
    // `spent > 0` keeps the first hash of every pass permitted (see `RehashBudget`).
    if (!urgent && budget.spent > 0 && st.bytes > budget.remaining) {
      ctx.diagnostics.rehashDeferred.push(id);
      return null;
    }
    budget.spent += st.bytes;
    budget.remaining -= st.bytes;
    const sha256 = await hashOfBytes(await this.deps.vault.readBinary(path));
    this.memoPut(id, st, sha256);
    return sha256;
  }


  /**
   * What this session already computed for this node's file, or null.
   *
   * The same oracle as the staleness check, both clauses included. A miss is "I
   * do not know", never "it is unchanged"; a hit may skip only the read and the
   * digest.
   */
  private memoHit(id: string, st: { bytes: number; mtime: number }): string | null {
    const m = this.localHashes.get(id);
    return m !== undefined && m.len === st.bytes && m.mtime === st.mtime ? m.sha256 : null;
  }

  /** Remember a hash this session computed, against the file it was computed from. */
  private memoPut(id: string, st: { bytes: number; mtime: number }, sha256: string): void {
    this.localHashes.set(id, { len: st.bytes, mtime: st.mtime, sha256 });
  }

  // ---------------------------------------------------------- step 3

  /**
   * Materialize every desired file that is not already bound, content first.
   *
   * The bytes are fetched before anything touches the disk, and a doc that did
   * not genuinely sync creates nothing at all. A zero-byte file on the canonical
   * path is worse than no file, because it looks correct and gets deleted by
   * hand.
   */
  private async materialize(ctx: PassContext): Promise<void> {
    for (const id of this.materializeOrder(ctx)) {
      const path = ctx.desired.get(id)!.path;
      if (ctx.have.has(id)) continue;
      if (ctx.disk.hasFold(path)) {
        // A file of ours that is not published yet and could not make room.
        const holder = ctx.boundAtFold.get(fold(path));
        if (holder !== undefined && ctx.pendingPath.has(holder)) continue;
        await this.adopt(ctx, id, ctx.disk.literal(path)!);       // the literal casing on disk
        continue;
      }
      // The kind branch, before anything opens a room or reads a file. A `'b'`
      // node's content lives in the store, not in a content doc, and opening one
      // for it would wait out the sync timeout on a room that will never hold
      // anything — once per attachment, on every pass.
      const ref = ctx.blobRefs.get(id);
      if (ref !== undefined) {
        await this.guarded(
          ctx.failures, `materialize:${id}`, () => this.materializeBlob(ctx, id, path, ref),
        );
        continue;
      }
      await this.guarded(ctx.failures, `materialize:${id}`, async () => {
        const opened = await this.deps.docs.openHeadless(`n_${id}`);
        try {
          if (!opened.synced) throw new RetryLater(`content doc n_${id} did not sync`);
          if (!assertInsideShare(this.shareRoot, path)) {
            throw new Error(`materialize: path is outside the share: ${path}`);
          }
          await this.ensureDirs(ctx, dirOf(path));
          this.deps.tickets.arm('create', path);
          await this.deps.vault.create(path, opened.text);        // one write, never a stub
          ctx.disk.add(path, 'f');
          this.bindPath(ctx, id, path);
          await this.recordHash(id, opened.text);                 // only after the write returned
        } finally {
          this.deps.docs.close(opened.handle);
        }
      });
    }
  }

  /**
   * The order step 3 works in: notes first by id, then attachments by ascending
   * byte count.
   *
   * A session budget has to stop somewhere, and where it stops must be a decision
   * rather than an accident of 22 random nodeId characters: sorting by size makes
   * the cutoff identical on every device that sees the same tree, and fits the
   * most files in a given allowance. Ties break on the id, so the order is total.
   *
   * Notes lead because they cost the blob budget nothing, and because the pass
   * that materializes a note is the pass the user is waiting on. Nothing else
   * depends on the order: `deriveTree` gives every node its own path, so no two
   * items in this loop can contend for one slot.
   */
  private materializeOrder(ctx: PassContext): string[] {
    return [...ctx.desired.keys()].sort((a, b) => {
      const ra = ctx.blobRefs.get(a);
      const rb = ctx.blobRefs.get(b);
      if (ra === undefined && rb === undefined) return cmp(a, b);
      if (ra === undefined) return -1;
      if (rb === undefined) return 1;
      return ra.bytes - rb.bytes || cmp(a, b);
    });
  }

  /**
   * An attachment arrives: fetch, verify what arrived, then one write.
   *
   * The same discipline as the markdown path, for the same reason (a file that
   * exists but holds the wrong bytes looks correct, so the user deletes it by
   * hand), and stricter in two ways. The bytes are checked twice, once inside
   * `BlobPort.get` and once below, so both ends verify independently. And nothing
   * is written on a failure: a fetch that did not complete is a `RetryLater`,
   * never a stub, never a zero-byte file, and never a delete.
   */
  private async materializeBlob(
    ctx: PassContext,
    id: string,
    path: string,
    ref: BlobRef,
  ): Promise<void> {
    // Refused before the request is made: `get` buffers the whole object, so a
    // device that discovers the problem afterwards has already paid for it. The
    // node stays live, valid, published and unmaterialized here, and a refusal
    // writes nothing at all: no stub, no sidecar, no zero-byte placeholder.
    if (!this.mayFetch(ctx, id, ref)) return;

    const bytes = await this.fetchBlob(ref);
    // `get` never throws and answers null for every failure there is. None of
    // them is evidence about the user's disk, but a definite 404 is evidence
    // about the store, and that one is reported rather than retried for ever.
    if (bytes === null) {
      if (this.reportUnavailable(ctx, id)) return;
      throw new RetryLater(`blob ${ref.sha256} did not fetch`);
    }
    // The second of two independent checks; it costs one hash of bytes that are
    // already in memory.
    if (await hashOfBytes(bytes) !== ref.sha256) {
      throw new Error(`materialize: ${path} did not match its digest`);
    }
    if (!assertInsideShare(this.shareRoot, path)) {
      throw new Error(`materialize: path is outside the share: ${path}`);
    }

    await this.ensureDirs(ctx, dirOf(path));
    // Both tickets, before the write. `create` suppresses the echo the watcher
    // would otherwise read as the user adding a file; `modify` the one
    // `onModify` would read as the user editing it, which for a `'b'` node means
    // requeueing a publish of the bytes we have just fetched.
    this.deps.tickets.arm('create', path);
    this.deps.tickets.arm('modify', path);
    await this.deps.vault.createBinary(path, bytes);              // one write, never a stub
    ctx.disk.add(path, 'f');
    this.bindPath(ctx, id, path);
    // The base is recorded only once the write has returned, with the mtime that
    // write produced, so the next pass can decide "is my copy current?" with one
    // `stat` instead of re-hashing the file.
    const st = await this.deps.vault.stat(path);
    this.recordBlobHash(id, ref.sha256, ref.bytes, st?.mtime);
  }

  /**
   * The fetch policy, at the one place every fetch goes through.
   *
   * Materialize, clean replace and fork all ask it before any request is made,
   * because `get` buffers the whole object and a device that discovers the
   * problem afterwards has already paid for it.
   *
   * The three refusals are three different user-actionable states, and each is
   * recorded differently:
   *
   *  - `tooLarge` is a fact about this device. Reported, never persisted: it is
   *    re-derived for free from a reference that is already in the tree, and
   *    persisting it would mean re-showing a dismissed notice on every launch.
   *  - `needsApproval` is a decision about this file, so it is persisted: that
   *    record is what lets the download button in a note know the attachment
   *    exists, and how big it is, with no pass running.
   *  - `sessionBudget` is a statement about this session, so it is written
   *    nowhere at all and the next session starts from zero.
   */
  private mayFetch(ctx: PassContext, id: string, ref: BlobRef): boolean {
    const verdict = fetchVerdict(
      ref.bytes,
      this.fetchLimits(),
      this.deps.state.data.fetchApproved[id] === true,
      this.sessionFetchedBytes,
    );
    switch (verdict) {
      case 'yes':
        return true;
      case 'tooLarge':
        ctx.diagnostics.tooLarge.push(id);
        // ...and again in the narrow channel, because this is the writer that
        // means the bytes are not on the disk. The other two `tooLarge` sites
        // describe a local file the device merely cannot hash, and a user surface
        // that could not tell them apart would call a downloaded attachment
        // missing.
        ctx.diagnostics.fetchTooLarge.push(id);
        return false;
      case 'needsApproval':
        ctx.diagnostics.deferred.push(id);
        ctx.deferredByPolicy.add(id);
        this.recordDeferral(id, ref);
        return false;
      default:
        ctx.diagnostics.deferred.push(id);
        // The session budget writes no record. The id still joins
        // `deferredByPolicy` so that an earlier record is not dropped by this
        // pass: leaving a record alone is not writing one.
        ctx.deferredByPolicy.add(id);
        return false;
    }
  }

  /**
   * Fetch an attachment's bytes and charge the session budget for them.
   *
   * The charge is on a completed fetch, never on an attempt. `get` answers null
   * for every failure there is, so a flaky link would otherwise burn the whole
   * session allowance retrying one file.
   */
  private async fetchBlob(ref: BlobRef): Promise<Uint8Array | null> {
    const held = this.fetchBackoff.get(ref.sha256);
    if (held !== undefined && held.nextAt > this.now()) {
      this.lastFetchError = held.why;
      this.fetchFailures.push(held.why);
      return null;
    }
    const bytes = await this.deps.blobs.get(ref.sha256, ref.bytes);
    if (bytes === null) {
      const why = this.deps.blobs.lastError;
      this.lastFetchError = why;
      if (why instanceof BlobUnavailable) {
        this.fetchBackoff.delete(ref.sha256);
      } else {
        this.fetchFailures.push(why);
        const attempts = (held?.attempts ?? 0) + 1;
        const step = PUBLISH_BACKOFF_MS[Math.min(attempts, PUBLISH_BACKOFF_MS.length) - 1];
        this.fetchBackoff.set(ref.sha256, { attempts, nextAt: this.now() + step, why });
      }
      return null;
    }
    this.fetchBackoff.delete(ref.sha256);
    this.sessionFetchedBytes += bytes.length;
    return bytes;
  }

  /** Make every download that is backing off due at the next pass, its count kept. */
  retryFetchesNow(): void {
    for (const entry of this.fetchBackoff.values()) entry.nextAt = 0;
  }

  /**
   * Did the fetch fail because the store has definitely answered that it does not
   * hold those bytes?
   *
   * `get` answers null for a socket that closed, a proxy that lied, a truncated
   * body and a 404 alike, and only the last of those is a statement about the
   * object. Reporting the others as "the bytes are gone" would tell the user
   * their attachment is lost every time the network hiccups, so anything that is
   * not a definite `BlobUnavailable` stays a `RetryLater`, and the next pass asks
   * again.
   *
   * @returns true when the caller should stop, having reported it.
   */
  private reportUnavailable(ctx: PassContext, id: string): boolean {
    if (!(this.lastFetchError instanceof BlobUnavailable)) return false;
    ctx.diagnostics.unavailable.push(id);
    return true;
  }

  /**
   * Write the deferral only when its value changes.
   *
   * `DeviceState.flush()` serializes the whole state object, so an unconditional
   * per-pass write of ~1,100 records turns persistence into a multi-megabyte write
   * every couple of seconds — on a phone, on battery, for a map that did not move.
   */
  private recordDeferral(id: string, ref: BlobRef): void {
    const current = this.deps.state.data.fetchDeferred[id];
    if (current !== undefined && current.sha256 === ref.sha256 && current.bytes === ref.bytes) {
      return;
    }
    this.deps.state.data.fetchDeferred[id] = { sha256: ref.sha256, bytes: ref.bytes };
    this.deps.state.schedulePersist();
  }

  /**
   * Close the pass's account with `fetchDeferred`, and remember what the UI has
   * to say about it.
   *
   * Every id not refused by policy this pass is dropped: it was fetched, it was
   * adopted from a file that was already there, or the tree no longer has it.
   * Without the drop the map only ever grows, and a status bar counting files the
   * user downloaded last week is worse than no status bar.
   */
  private recordDeferredAttachments(ctx: PassContext | null): void {
    if (ctx === null) return;                    // the pass refused; it observed nothing
    for (const id of Object.keys(this.deps.state.data.fetchDeferred)) {
      if (!ctx.deferredByPolicy.has(id)) delete this.deps.state.data.fetchDeferred[id];
    }

    this.lastDeferred = this.describe(ctx, ctx.diagnostics.deferred);
    // Too-large and unavailable attachments reach the user through the same
    // rescue, but through their own lists rather than `deferred`'s: all three are
    // "this version is not here", and only `deferred` has a remedy on this device.
    this.lastTooLarge = this.describe(ctx, ctx.diagnostics.fetchTooLarge);
    this.lastUnavailable = this.describe(ctx, ctx.diagnostics.unavailable);
    // Local files this device cannot hash, sized from the disk rather than the
    // tree: the file this bucket is about is not the version the tree names.
    this.lastUncheckable = this.describe(
      ctx,
      ctx.diagnostics.localTooLarge.map((e) => e.id),
      new Map(ctx.diagnostics.localTooLarge.map((e) => [e.id, e.bytes])),
    );
  }

  /**
   * Node ids -> everything a user surface needs to talk about them.
   *
   * `blobRefs` and `desired` are the pass's own derivation, so the path and the
   * size come from the same place the verdict did rather than from a second guess
   * about the tree. An id either of them lacks is dropped: the alternative is a
   * status bar naming a file whose node the pass could not resolve.
   *
   * Rebuilt from scratch every pass and never accumulated, because a list still
   * counting what stopped being outstanding last week is worse than no list.
   */
  private describe(
    ctx: PassContext,
    ids: readonly string[],
    /**
     * Sizes measured on this disk, for the one bucket that is about the local
     * file rather than about the version the tree names.
     */
    localBytes?: ReadonlyMap<string, number>,
  ): DeferredAttachment[] {
    const seen = new Set<string>();
    const out: DeferredAttachment[] = [];
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const ref = ctx.blobRefs.get(id);
      const want = ctx.desired.get(id);
      if (ref === undefined || want === undefined) continue;
      out.push({ id, path: want.path, sha256: ref.sha256, bytes: localBytes?.get(id) ?? ref.bytes });
    }
    out.sort((a, b) => cmp(a.path, b.path));
    return out;
  }

  /** The three ceilings the fetch policy decides against, as one value. */
  private fetchLimits(): FetchLimits {
    return {
      memoryCapBytes: this.deps.memoryCapBytes(),
      autofetchMaxBytes: this.deps.autofetchMaxBytes(),
      sessionBudgetBytes: this.deps.sessionBudgetBytes(),
    };
  }


  /**
   * The base for a `'b'` node: what this device confirmed is simultaneously on
   * disk and named by the tree.
   *
   * Never `recordHash`, which normalizes line endings before hashing. That rule is
   * about text; applied to a PNG it both changes the file's identity (the hash
   * this device computes is not the hash the store holds) and can make two
   * genuinely different files hash equal.
   */
  private recordBlobHash(id: string, sha256: string, len: number, mtime?: number): void {
    this.deps.state.data.contentHash[id] = mtime === undefined
      ? { sha256, len }
      : { sha256, len, mtime };
  }

  /**
   * A local file already sits where a live, seeded node wants to be.
   *
   * The local copy is moved into `ShadowLink Recovered/` before the shared bytes
   * are written, so at no point do the user's bytes exist only in memory.
   *
   * The occupant is renamed out and the shared text created in its place, rather
   * than stashing a copy and overwriting: `VaultPort.create` refuses an occupied
   * path (it never blind-overwrites, by design), and the port has no `modify`.
   * It is also strictly safer: the stash cannot fail after the original has been
   * overwritten, because the original is the stash.
   */
  private async adopt(ctx: PassContext, id: string, path: string): Promise<void> {
    // The kind branch, before anything reads. Everything below this line assumes
    // the file is text: `vault.read` decodes it as UTF-8, the comparison is a
    // string comparison, and the resolution writes a string. Handed a PNG, that
    // path decodes to mojibake, concludes it differs from the content doc,
    // renames the user's real attachment into `ShadowLink Recovered/` and creates
    // an empty file at the canonical path.
    const ref = ctx.blobRefs.get(id);
    if (ref !== undefined) {
      await this.adoptBlob(ctx, id, path, ref);
      return;
    }
    await this.guarded(ctx.failures, `adopt:${id}`, async () => {
      if (ctx.disk.kindOf(path) !== 'f') {
        throw new Error(`adopt: ${path} is not a file`);          // never touched, never deleted
      }
      // Writing under a live yCollab binding turns Obsidian's external-change
      // reload into a whole-document overwrite broadcast to every peer.
      if (this.deps.vault.isOpenInLeaf(path)) return;             // deferred to the next pass

      const local = normLF(await this.deps.vault.read(path));
      const opened = await this.deps.docs.openHeadless(`n_${id}`);
      try {
        if (!opened.synced) throw new RetryLater(`content doc n_${id} did not sync`);
        if (normLF(opened.text) !== local) {
          const dest = await this.uniquify(
            `${RECOVERED_DIR}/${stashName(path, this.now())}`,
          );
          await this.ensureReservedDir(RECOVERED_DIR);
          this.deps.tickets.arm('rename', path, dest);
          await this.deps.vault.rename(path, dest);
          ctx.disk.remove(path);
          this.deps.tickets.arm('create', path);
          await this.deps.vault.create(path, opened.text);        // the shared doc wins on disk
          ctx.disk.add(path, 'f');
          this.notice(
            `Your local "${baseOf(path)}" differed from the shared copy. `
            + `A copy was saved to ${RECOVERED_DIR}/.`,
          );
        }
        this.bindPath(ctx, id, path);
        await this.recordHash(id, opened.text);
      } finally {
        this.deps.docs.close(opened.handle);
      }
    });
  }

  /**
   * A local file already sits where a live, published `'b'` node wants to be.
   * Decide by its bytes, and by nothing else.
   *
   * This function never calls `vault.read`, `vault.create` or `openHeadless`, and
   * that is a promise about behaviour rather than about source text: the tests
   * that hold it drive a real pass and assert on the calls that were made.
   *
   * The outcomes are "these are the bytes the tree names, so bind" and "these
   * are not, so hand them to `forkAndTake`", which renames the local file aside
   * rather than writing over it: the local file is the user's, it is the only
   * copy of whatever it holds, and no amount of divergence makes overwriting it
   * the right answer.
   */
  private async adoptBlob(
    ctx: PassContext,
    id: string,
    path: string,
    ref: BlobRef,
  ): Promise<void> {
    await this.guarded(ctx.failures, `adopt:${id}`, async () => {
      if (ctx.disk.kindOf(path) !== 'f') {
        throw new Error(`adopt: ${path} is not a file`);        // never touched, never deleted
      }
      // A file the user has open in a view is one this pass does not touch, and
      // the fork below would rename it out from under that view.
      if (this.deps.vault.isOpenInLeaf(path)) return;           // deferred to the next pass

      // `stat` resolves null only for a definite not-found and rejects when the
      // lookup failed, so a null here means the file went away between `list()`
      // and now (step 3 re-materializes it on a later pass), and a rejection
      // leaves through `guarded` without a decision being made at all.
      const st = await this.deps.vault.stat(path);
      if (st === null) return;

      // The hash memo's main case. An incoming version merely over the auto-fetch
      // ceiling leaves this node unbound for as long as the ceiling stands, and
      // without the memo every pass re-reads and re-hashes the whole local file to
      // reach the same "not yet". This path has its own cap check and its own read
      // rather than going through `hashWithBudget`, so it consults the memo itself.
      //
      // A hit skips the read and the digest and nothing else: the comparison below
      // runs against exactly the same `local`.
      let local = this.memoHit(id, st);
      if (local === null) {
        // Hashing needs the whole file in memory. A file this device cannot
        // hash is one it cannot decide anything about, so it decides nothing: no
        // binding (which would claim bytes we never compared), and no fork.
        if (st.bytes > this.deps.memoryCapBytes()) {
          ctx.diagnostics.tooLarge.push(id);
          ctx.diagnostics.localTooLarge.push({ id, bytes: st.bytes });
          return;
        }
        local = await hashOfBytes(await this.deps.vault.readBinary(path));
        this.memoPut(id, st, local);
      }
      if (local === ref.sha256) {
        // Converged before the pass even started: the file the user has is the
        // file the workspace names. Binding is the entire job.
        this.bindPath(ctx, id, path);
        this.recordBlobHash(id, ref.sha256, st.bytes, st.mtime);
        return;
      }
      await this.forkAndTake(ctx, id, path, local, ref, st);
    });
  }

  /**
   * A peer replaced the file, and the version it published descends from exactly
   * the bytes on this disk, so nothing here is anybody's unpublished work, and
   * taking it is what "sync" means.
   *
   * Fetch first, mutate second, re-check between, and each of the three is a
   * separate refusal to guess:
   *
   *  - the bytes are in hand and verified before anything is touched, so a fetch
   *    that fails leaves the file exactly where it was;
   *  - `isOpenInLeaf` is asked again afterwards, mirroring `Deletions.applyOne`'s
   *    verdict/re-check pair, because a fetch is bounded by file size rather than
   *    by an 8 s doc timeout: this window is minutes wide, and the user can open
   *    the file inside it;
   *  - the file itself is re-`stat`ed, because bytes that changed while the
   *    download ran are unpublished local work, and overwriting them would
   *    destroy the only copy of a change nobody else has seen.
   *
   * The swap then runs through the staging journal, so the only crash window
   * leaves a visible file and a replayable line rather than a hole.
   */
  private async cleanReplace(
    ctx: PassContext,
    id: string,
    path: string,
    ref: BlobRef,
    seen: { bytes: number; mtime: number },
  ): Promise<void> {
    // Before the request: a file the user has open is not one this pass pays to
    // download for, let alone writes to.
    if (this.deps.vault.isOpenInLeaf(path)) return;
    // Refused before the request is made, exactly as in `materializeBlob`: the
    // node stays live, valid, published and simply not current on this device.
    if (!this.mayFetch(ctx, id, ref)) return;

    const bytes = await this.fetchBlob(ref);
    if (bytes === null) {
      if (this.reportUnavailable(ctx, id)) return;
      throw new RetryLater(`blob ${ref.sha256} did not fetch`);
    }
    // The second of two independent checks: the first lives inside the port, and
    // the point of the second is that the first can be wrong.
    if (await hashOfBytes(bytes) !== ref.sha256) {
      throw new Error(`replace: ${path} did not match its digest`);
    }

    // Everything below re-reads the world this verdict was based on.
    if (this.deps.vault.isOpenInLeaf(path)) return;
    const st = await this.deps.vault.stat(path);
    if (st === null || st.mtime !== seen.mtime || st.bytes !== seen.bytes) return;

    await this.swapBytes(ctx, id, path, bytes);
    // The base advances only once the write has returned, and it carries the
    // mtime that write produced.
    const after = await this.deps.vault.stat(path);
    this.recordBlobHash(id, ref.sha256, ref.bytes, after?.mtime);
  }

  /**
   * Replace a file's bytes without ever hard-deleting them, and without a moment
   * in which they exist nowhere.
   *
   * There is no in-place write anywhere in this plugin: an interrupted overwrite
   * leaves a corrupt file at the canonical path with no way to detect it. The
   * previous bytes are renamed into the visible staging folder (journal first,
   * rename second), and only then does the new file appear. A crash between the
   * two leaves a file the user can see plus a line `drainStaging` replays;
   * trash-then-create would leave a hole instead.
   *
   * The staged name is per-nodeId, so repeated replaces of different files cannot
   * collide on one basename in the flat vault trash.
   */
  private async swapBytes(
    ctx: PassContext,
    id: string,
    path: string,
    bytes: Uint8Array,
  ): Promise<void> {
    await this.stageOut(ctx, id, path);
    // Both echoes armed, and both before the write: `create` is what the watcher
    // would otherwise read as the user adding a file, and `modify` what
    // `onModify` would read as the user editing one — which for a `'b'` node
    // means queueing a publish of the bytes we have just fetched.
    this.deps.tickets.arm('create', path);
    this.deps.tickets.arm('modify', path);
    await this.deps.vault.createBinary(path, bytes);
    ctx.disk.add(path, 'f');
    this.bindPath(ctx, id, path);

    const staged = `${STAGING_DIR}/${id}${extOf(path)}`;
    this.deps.tickets.arm('delete', staged);
    await this.deps.vault.trashLocal(staged);                 // vault-local .trash
    delete this.deps.state.data.staging[id];
    await this.deps.state.flush();
  }

  /**
   * Two people changed one attachment without seeing each other, or this device
   * has simply never confirmed what is on its own disk. There is no merge for a
   * PNG, so the only answer that loses nothing is to keep both versions as
   * visible files: ours under a name of its own, theirs at the canonical path.
   *
   * The order is the promise, and every step of it is load-bearing:
   *
   *  1. Fetch and verify first, so a fetch that fails leaves the user's file
   *     exactly where it was, not renamed aside with an empty path beside it.
   *  2. Re-check between, as `cleanReplace` does; see the two paragraphs below.
   *  3. `vault.rename` the local file. The rename is the preservation: no copy,
   *     no read, and no instant in which the user's bytes exist only in memory.
   *  4. Write the incoming bytes at the canonical path: one write, never a stub.
   *  5. Tell the user, naming both files, because a file they did not create has
   *     just appeared next to one they did.
   *
   * `isOpenInLeaf` is re-checked after the fetch, which can take minutes, and it
   * matters more here than on the replace path: `cleanReplace` swaps a file's
   * bytes, while this moves the file out from under whatever view is showing it.
   *
   * The local file is re-`stat`ed as well. A mid-fetch save would not be
   * destroyed (the rename preserves whatever bytes are on disk), but it would be
   * preserved under a name built from `local`, the hash before the save, and that
   * name is the deterministic handle a re-observed divergence lands on. The fresh
   * bytes may also not call for a fork at all: a save that landed on
   * `ref.sha256` is converged, and one whose base still matches is a republish,
   * so forking on the stale verdict would move the user's newest work off the
   * path they saved it to. Deferring one pass re-derives all three hashes.
   *
   * `forkPathFor` runs before the fetch, so a file with no shareable name is
   * refused before this device pays to download anything for it. Its `uniquify`
   * read of the disk can go stale during the fetch, and that fails safe:
   * `vault.rename` refuses an occupied destination, so the throw lands in
   * `guarded` with both copies intact and the next pass recomputes the name.
   *
   * No tree write happens here. Step 6's `publishUntracked` mints and owns the
   * fork's node, which keeps this class a pure driver over a snapshot of
   * `entries()`. The store is content-addressed, so publishing the fork is a
   * `HEAD` hit plus a tree write, with zero bytes uploaded.
   */
  private async forkAndTake(
    ctx: PassContext,
    id: string,
    path: string,
    local: string,
    ref: BlobRef,
    seen: { bytes: number; mtime: number },
  ): Promise<void> {
    // Renaming a file out from under an open view is what the open-leaf check
    // exists to prevent. One pass of delay costs nothing.
    if (this.deps.vault.isOpenInLeaf(path)) return;
    // Before the request: a device that will not fetch the incoming object must
    // not fork either; half of the operation is not an outcome.
    if (!this.mayFetch(ctx, id, ref)) return;

    const forkPath = await this.forkPathFor(path, local);
    const bytes = await this.fetchBlob(ref);
    if (bytes === null) {
      // Nothing has moved yet, so a store that no longer holds the incoming
      // version leaves the user's file exactly where it is, under its own name,
      // and says so.
      if (this.reportUnavailable(ctx, id)) return;
      throw new RetryLater(`blob ${ref.sha256} did not fetch`);
    }
    if (await hashOfBytes(bytes) !== ref.sha256) {
      throw new Error(`fork: ${path} did not match its digest`);
    }
    if (!assertInsideShare(this.shareRoot, forkPath)) {
      throw new Error(`fork: destination is outside the share: ${forkPath}`);
    }

    // Everything below re-reads the world this verdict was based on.
    if (this.deps.vault.isOpenInLeaf(path)) return;
    const current = await this.deps.vault.stat(path);
    if (current === null
        || current.mtime !== seen.mtime
        || current.bytes !== seen.bytes) return;

    this.deps.tickets.arm('rename', path, forkPath);
    await this.deps.vault.rename(path, forkPath);             // nothing is destroyed
    ctx.disk.move(path, forkPath);
    this.unbindPath(ctx, id);

    this.deps.tickets.arm('create', path);
    this.deps.tickets.arm('modify', path);
    await this.deps.vault.createBinary(path, bytes);
    ctx.disk.add(path, 'f');
    this.bindPath(ctx, id, path);
    // The base names what was written, once the write has returned.
    const st = await this.deps.vault.stat(path);
    this.recordBlobHash(id, ref.sha256, ref.bytes, st?.mtime);

    this.notice(
      `"${baseOf(path)}" was replaced by a collaborator's version. `
      + `Your version is now "${baseOf(forkPath)}".`,
    );
  }

  /**
   * Where our version goes: the same folder, a deterministic name, and never over
   * something that is already there.
   *
   * The decorated name is validated with the kind the path derives, because the
   * fork is about to be offered to `publishUntracked` as an ordinary untracked
   * file: a name this client would refuse to publish is a file that would sit
   * there for ever, shared with nobody. When the display name pushes it past the
   * rel-path cap the fallback drops the name; when even that will not validate,
   * nothing moves at all and the failure is recorded, with both copies intact.
   */
  private async forkPathFor(path: string, local: string): Promise<string> {
    const dir = dirOf(path);
    const name = baseOf(path);
    const who = this.deps.displayName;
    const decorated = who === undefined || who.trim() === ''
      ? fallbackForkName(name, local)
      : forkName(name, local, who);
    const candidate = this.isPublishable(`${dir}/${decorated}`)
      ? `${dir}/${decorated}`
      : `${dir}/${fallbackForkName(name, local)}`;
    if (!this.isPublishable(candidate)) {
      throw new Error(`fork: no shareable name for ${path}`);
    }
    // `uniquify` only ever moves off a name something else already occupies, so
    // the deterministic name is what a re-observed divergence lands on.
    return await this.uniquify(candidate);
  }

  // ---------------------------------------------------------- step 4

  /**
   * Guarded rather than awaited bare, so a throwing deletion pass cannot skip the
   * folder sweep, lose the diagnostics, or turn `reconcile()` into something
   * callers have to wrap in try/catch.
   */
  private async runDeletions(ctx: PassContext): Promise<void> {
    const apply = this.deps.applyDeletions;
    if (apply === undefined) return;
    await this.guarded(ctx.failures, 'applyDeletions', () => apply(ctx));
  }

  // ---------------------------------------------------------- step 5

  /**
   * Remove directories the tree has finished with, deepest first, and only when
   * they are genuinely empty.
   *
   * Three things qualify. The last two cover a folder rename: its node is alive
   * under a new name, so it is never a dead folder, yet the directory it used to
   * be is an empty shell nothing will claim again.
   *
   *  - a dead folder node's path: the folder the user deleted;
   *  - a directory this pass moved the last file out of (`vacatedDirs`);
   *  - any directory under the share that no live node claims and the tree does
   *    not imply, except one that predates this session (`preexistingDirs`).
   *
   * The third clause is about the disk rather than about what the tree used to
   * want. A leftover does not stay put: the user renaming the folder above it
   * carries it along, path and all, and any bookkeeping keyed on where it used to
   * be loses it at that moment. Re-deriving the candidates from what is actually
   * there also means a removal that failed (an EPERM, a `.git` that vetoed it) is
   * retried on the next pass for free.
   *
   * Deepest first, because sweeping `X/inner` is what makes `X` empty in time for
   * its own turn.
   *
   * Emptiness is decided by `vault.listDir`, never by the DiskIndex: the index is
   * built from `vault.list()`, which cannot see `.git/`, `.obsidian/` or any
   * other dot path, so it would report a folder full of hidden files as empty and
   * this loop would trash it. `listDir` rejects for a missing or unreadable
   * folder, and `guarded` turns that into a no-op rather than permission to
   * remove.
   */
  private async sweepEmptyFolders(ctx: PassContext): Promise<void> {
    const exempt = this.preexistingDirs ?? new Set<string>();
    const rootFold = fold(this.shareRoot);
    const unclaimed = ctx.disk.dirsUnderShare()
      .filter((path) => fold(path) !== rootFold && !exempt.has(fold(path)));

    const candidates = [...new Set([...ctx.deadFolderPaths, ...ctx.vacatedDirs, ...unclaimed])]
      // A live node claims it, or the tree implies it as some node's ancestor —
      // including a file that failed to materialize this pass and will be
      // retried into it on the next one.
      .filter((path) => !ctx.wantAtFold.has(fold(path)) && fold(path) !== rootFold)
      .sort(byDepthDesc);

    for (const path of candidates) {
      await this.guarded(ctx.failures, `emptyfolder:${path}`, async () => {
        if (!ctx.disk.hasFold(path)) return;                      // already gone: idempotent
        const literal = ctx.disk.literal(path)!;
        if (ctx.disk.kindOf(literal) !== 'd') return;             // a file lives there now
        const children = await this.deps.vault.listDir(literal);
        if (children.length !== 0) return;
        this.deps.tickets.arm('delete', literal);
        await this.deps.vault.trashLocal(literal);                // vault-local .trash
        ctx.disk.remove(literal);
        ctx.removedThisPass.add(fold(literal));
      });
    }
  }

  // ---------------------------------------------------------- steps 6-7

  /**
   * Offer local files that no node owns to the publisher.
   *
   * The dead-node exclusions come first, before the "already bound" check, and
   * that ordering is load-bearing. A dead node whose file is still on disk is
   * still bound in device state until the deletion step unbinds it, so testing
   * "bound" first would hide it from both the publisher and the diagnostics, and
   * the user would never learn the file is there.
   */
  private async publish(ctx: PassContext): Promise<void> {
    const declined = new Set(this.deps.state.data.declinedPaths);
    const candidates: string[] = [];

    for (const path of ctx.disk.filesUnderShare()) {
      const key = fold(path);
      if (ctx.wantAtFold.has(key)) continue;                      // a live node owns it
      // A path publication has already refused as too large stays refused until
      // the file itself shrinks. Separate from `declinedPaths` on purpose: this
      // one self-heals, and a size refusal must never poison a path the way a
      // user's keep decision does.
      const size = await this.oversizedVerdict(ctx, path);
      if (size === 'refused') continue;
      // `deadFold` holds a dead node's plain path, so a file that materialized at
      // a collision suffix is only recognisable through the device state's record
      // of where that node actually lived. Without the second test, this pass
      // republishes the file the deletion just removed.
      //
      // `healed` is the one exemption, and it is narrow by construction: the only
      // tombstone that can sit at a path carrying an `oversized` record is the one
      // `PublishQueue.retract` wrote for a node that was never published and never
      // materialized anywhere, so no peer can act on it and nothing here can be
      // re-deleting what a peer removed. Without the exemption the retract would
      // be permanent: the file could never be shared again however small it
      // became.
      if (size !== 'healed' && (ctx.deadFold.has(key) || ctx.deadMaterializedFold.has(key))) {
        ctx.diagnostics.deletedButPresent.push(path);
        continue;
      }
      if (ctx.boundAtFold.has(key)) continue;                     // bound to some live node
      if (declined.has(key)) continue;
      if (ctx.removedThisPass.has(key)) continue;
      // The path filter, with the kind this path derives. A refused extension can
      // never become a node of either kind, so asking the filesystem about it is
      // pure cost and handing it over only routes it into `onCreate`, which
      // refuses it again.
      if (!this.isPublishable(path)) continue;
      let present = false;
      await this.guarded(ctx.failures, `exists:${path}`, async () => {
        present = await this.deps.vault.exists(path);             // the index can be stale
      });
      if (!present) continue;
      candidates.push(path);
    }

    const hand = this.deps.publishUntracked;
    if (hand === undefined) return;
    await this.guarded(ctx.failures, 'publishUntracked', () => hand(candidates));
  }

  /**
   * Could this vault path become a node at all? The tree kind is derived from the
   * path (`nodeKindOf`), never assumed, so an attachment is offered exactly as a
   * note is and an executable is offered as neither.
   *
   * The share-relative path is sliced by segment count off the real path: the
   * share root's casing on disk need not match the configured one.
   */
  private isPublishable(path: string): boolean {
    const segs = path.split('/');
    if (segs.length <= depthOf(this.shareRoot)) return false;      // the root itself
    const rel = segs.slice(depthOf(this.shareRoot)).join('/');
    const { d, n } = splitRel(rel);
    return validateRel(d, n, nodeKindOf(rel, 'f'));
  }

  /**
   * Is this path still the oversized file publication refused?
   *
   *   'none'    — no record: an ordinary path, decided by the other filters.
   *   'refused' — the record stands; the path is not offered.
   *   'healed'  — the file has shrunk, the record is dropped, and the path is
   *               offered again even though `retract`'s tombstone still names it.
   *
   * One `stat` per recorded path per pass: a handful of paths, not a sweep. The
   * record is dropped as soon as the file is smaller than the size that was
   * refused, so trimming an attachment re-shares it with no user action and no
   * command. A `stat` that could not answer keeps the record: "I could not look"
   * is not evidence that the file shrank.
   */
  private async oversizedVerdict(
    ctx: PassContext,
    path: string,
  ): Promise<'none' | 'refused' | 'healed'> {
    const key = fold(path);
    const record = this.deps.state.data.oversized[key];
    if (record === undefined) return 'none';

    let st: { bytes: number } | null = null;
    let looked = false;
    await this.guarded(ctx.failures, `oversized:${path}`, async () => {
      st = await this.deps.vault.stat(path);
      looked = true;
    });
    if (!looked || st === null) return 'refused';
    if ((st as { bytes: number }).bytes >= record.bytes) return 'refused';

    delete this.deps.state.data.oversized[key];
    return 'healed';
  }

  // ---------------------------------------------------------- bookkeeping

  private bindPath(ctx: PassContext, id: string, path: string): void {
    const previous = ctx.have.get(id);
    if (previous !== undefined && ctx.boundAtFold.get(fold(previous)) === id) {
      ctx.boundAtFold.delete(fold(previous));
    }
    ctx.have.set(id, path);
    ctx.boundAtFold.set(fold(path), id);
    this.deps.state.data.materialized[id] = path;
  }

  private unbindPath(ctx: PassContext, id: string): void {
    const previous = ctx.have.get(id);
    if (previous !== undefined && ctx.boundAtFold.get(fold(previous)) === id) {
      ctx.boundAtFold.delete(fold(previous));
    }
    ctx.have.delete(id);
    delete this.deps.state.data.materialized[id];
  }

  /** The watermark advances only once the write it describes has returned. */
  private async recordHash(id: string, text: string): Promise<void> {
    const normalized = normLF(text);
    this.deps.state.data.contentHash[id] = {
      sha256: await hashOf(normalized),
      len: normalized.length,
    };
  }

  /**
   * Take in the bindings the pass's collaborators wrote while it was running.
   *
   * Step 6 hands untracked paths to `publishUntracked`, which is
   * `VaultWatcher.onCreate`: it mints a node for the file and records the binding
   * by writing `state.materialized[id]` directly. That write happens behind the
   * pass's back (`ctx.have` never hears about it), so without this the rebuild
   * below, which keys on `ctx.have` alone, would wipe every binding the pass just
   * created. The next pass would then find files under the share, a non-empty
   * desired set and nothing bound, which is exactly the shape `mountMismatch`
   * reads as a wrong mount: a first-joining client that published its own notes
   * would wedge itself in read-only for the rest of the session.
   *
   * This is not the desired state creeping back in. Every candidate is confirmed
   * against `ctx.disk` first, so a binding whose file is not actually there is
   * still dropped, and a fold already spoken for by another node is left alone.
   * The rebuild stays a record of what was observed.
   */
  private absorbCollaboratorBindings(ctx: PassContext | null): void {
    if (ctx === null) return;
    for (const [id, path] of Object.entries(this.deps.state.data.materialized)) {
      if (ctx.have.has(id)) continue;
      const literal = ctx.disk.literal(path);
      if (literal === undefined) continue;                  // not observed, not recorded
      const claimed = ctx.boundAtFold.get(fold(literal));
      if (claimed !== undefined && claimed !== id) continue; // another node already owns it
      ctx.have.set(id, literal);
      ctx.boundAtFold.set(fold(literal), id);
    }
  }

  /**
   * Rebuild from what was observed, not from what was desired. A node whose
   * write failed must not be recorded as materialized, or the next pass will skip
   * the retry and the file will never appear.
   */
  private rebuildDeviceStateFromObserved(ctx: PassContext | null): void {
    const data = this.deps.state.data;
    if (ctx !== null) {
      const materialized: Record<string, string> = {};
      for (const id of [...ctx.have.keys()].sort(cmp)) {
        // A binding that was dropped from device state while the pass ran is
        // honoured rather than rebuilt from the pass's older view. `bindPath` and
        // `unbindPath` write both structures together, so the only way to be in
        // `have` and absent here is a collaborator that unbound deliberately:
        // `PublishQueue.retract`, which drops the binding so the next pass's
        // deletion step cannot find a dead node holding a real file and "rescue"
        // the user's oversized attachment out of the share.
        if (data.materialized[id] === undefined) continue;
        const literal = ctx.disk.literal(ctx.have.get(id)!);
        if (literal !== undefined) materialized[id] = literal;
      }
      data.materialized = materialized;
    }
    // contentHash is not pruned: the deletion step's `proven` check needs the
    // last confirmed text of a node whose file has since gone.
    data.contentHash = sortRecord(data.contentHash);
    data.owned = sortRecord(data.owned);
    data.publish = sortRecord(data.publish);
    data.staging = sortRecord(data.staging);
    // The attachment maps are sorted for the same reason as the rest: two devices
    // running the same events must serialize byte-identical state, and a map whose
    // key order follows insertion makes that untestable.
    data.fetchDeferred = sortRecord(data.fetchDeferred);
    data.fetchApproved = sortRecord(data.fetchApproved);
    data.oversized = sortRecord(data.oversized);
  }

  /**
   * Write device state at the end of the pass, but only if it changed.
   *
   * A converged share reconciles on every remote change, and every pass rebuilds
   * the same maps out of the same evidence. Flushing unconditionally serializes
   * the whole state object and writes it again each time, which on a share with a
   * thousand attachments is a multi-megabyte write every couple of seconds, on a
   * phone, for a file whose contents did not change.
   */
  private async persist(): Promise<void> {
    try {
      await this.deps.state.flushIfChanged();
    } catch (err) {
      this.deps.state.lastPersistError = err;
    }
  }

  // ---------------------------------------------------------- small helpers

  /**
   * One EPERM, one ENAMETOOLONG, one Windows MAX_PATH overflow, one antivirus
   * lock: contained to one item.
   */
  private async guarded(
    failures: ReconcileFailure[],
    key: string,
    fn: () => Promise<void>,
  ): Promise<void> {
    try {
      await fn();
    } catch (err) {
      failures.push({ key, err });
    }
  }

  /** Adapter-level existence, for paths the share-scoped DiskIndex cannot answer for. */
  private async exists(path: string): Promise<boolean> {
    try {
      return await this.deps.vault.exists(path);
    } catch {
      return false;
    }
  }

  /** `ShadowLink Recovered/` and `ShadowLink Staging/` live at the vault root, outside the share. */
  private async ensureReservedDir(dir: string): Promise<void> {
    if (await this.exists(dir)) return;
    this.deps.tickets.arm('create', dir);
    await this.deps.vault.createFolder(dir);
  }

  private async uniquify(candidate: string): Promise<string> {
    if (!(await this.exists(candidate))) return candidate;
    const ext = extOf(candidate);
    const stem = ext === '' ? candidate : candidate.slice(0, candidate.length - ext.length);
    for (let n = 2; n < 1000; n++) {
      const next = `${stem} (${n})${ext}`;
      if (!(await this.exists(next))) return next;
    }
    throw new Error(`could not find a free name for ${candidate}`);
  }
}

/** `Notes/a.md` -> `a (local copy 2026-06-26T10-00-00).md`. */
function stashName(path: string, at: number): string {
  const base = baseOf(path);
  const ext = extOf(base);
  const stem = ext === '' ? base : base.slice(0, base.length - ext.length);
  return `${stem} (local copy ${stampOf(at)})${ext}`;
}

function refused(reason: string): ReconcileResult {
  return {
    ran: false,
    refusedReason: reason,
    failures: [],
    diagnostics: {
      pending: [], invalid: [], deletedButPresent: [], tooLarge: [], deferred: [],
      unavailable: [], rehashDeferred: [], fetchTooLarge: [], localTooLarge: [],
    },
  };
}
