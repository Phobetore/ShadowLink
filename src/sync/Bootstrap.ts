// src/sync/Bootstrap.ts
// First join and reconnect.
//
// Here the plugin has the least evidence and the most power: no device state, a
// tree it has never seen, and a vault already full of the user's notes. A wrong
// ordering at this point cannot be undone.
//
//  - Never act on an unsynced tree. A timeout is not a sync: a client that
//    bootstraps on one reads an empty tree as "nothing has ever been shared" and
//    publishes the whole vault as new nodes, which every peer then sees as
//    duplicates of what they already have.
//  - Classification touches nothing. Step 7 reads the tree and the disk and
//    writes down what it found; the user has not agreed to anything yet.
//  - The founder claim (step 5) is a latency optimization, never a correctness
//    mechanism. Losing it is harmless because adoption matches on
//    `fold(relPath)`, so a double publish merges instead of duplicating. Nothing
//    here may read the claim to decide who "wins".
//
// Tombstones are not processed in the first pass. "You were offline while the
// team reorganized" is the case where a silent bulk delete is unrecoverable, so
// `tombstonesEnabled` stays false until step 9's reconcile has completed, and
// deletions then go through the same circuit breaker as any other batch.
//
// No `obsidian` import, no node builtins.

import {
  FOUNDER_GRACE_MS,
  FOUNDER_QUIET_MS,
  FOUNDER_SETTLE_MS,
  FOUNDER_WAIT_CAP_MS,
  TREE_SYNC_TIMEOUT_MS,
} from '../tree/constants.ts';
import { fold, isLive, nodeKindOf, relPath, splitRel, validateRel } from '../tree/paths.ts';
import { deriveTree } from '../tree/TreeIndex.ts';
import type { TreeDoc } from '../tree/TreeDoc.ts';
import type { DeviceState } from './DeviceState.ts';
import { DiskIndex } from './DiskIndex.ts';
import { fetchVerdict, publishVerdict, type FetchLimits } from './FetchPolicy.ts';
import type { ReconcileCause } from './Reconciler.ts';
import type { VaultPort } from './VaultPort.ts';
import type { Phase } from './VaultWatcher.ts';

// ============================================================ public surface

/**
 * One line of the first-sync modal: how many, and how big.
 *
 * `bytes` is 0 when a size is not knowable at classification time, not when it is
 * zero. A note's bytes live in a content doc that has not synced. An attachment's
 * size rides in the tree and a local file's is on disk, so those two are real.
 */
export interface BucketTotals {
  count: number;
  bytes: number;
}

/** Step 7's classification and the first-sync modal's totals. Nothing in here has been acted on. */
export interface BootstrapBuckets {
  /** A live seeded node whose desired path already holds a local file. nodeId -> literal path. */
  adopt: Map<string, string>;
  /** A live seeded node with no local file. nodeId -> the vault path it wants. */
  download: Map<string, string>;
  /**
   * Local content under the share that no live node claims, that is not at a dead
   * node's last path, and that the user has not already declined. Literal vault
   * paths, sorted, notes and attachments together: this is the list the
   * confirmation acts on, so nothing may fall between it and the counts below.
   */
  upload: string[];
  /** Live valid file nodes whose author has not published yet: shown, never acted on. */
  pending: string[];

  // Sizes for the modal. A user joining a large folder, or sharing an existing
  // vault, has to know how much will move before it starts. None of these costs
  // more than a `stat` per local candidate.

  /** Notes to download. `bytes` is 0 — see `BucketTotals`. */
  downloadNotes: BucketTotals;
  /** Attachments the first pass will actually fetch, sized from the tree. */
  downloadNow: BucketTotals;
  /**
   * Attachments the first pass will not fetch, sized from the tree.
   *
   * Three refusals share this one line because to the user they are one fact,
   * "this will not arrive yet": over this device's memory cap, over the
   * auto-fetch ceiling, or past this session's fetch budget. In each case the
   * node stays live, valid and published, just not materialized on this device.
   */
  downloadDeferred: BucketTotals;
  /** Local markdown that would be shared, sized from disk. */
  uploadNotes: BucketTotals;
  /** Local attachments that would be shared, sized from disk. */
  uploadAttachments: BucketTotals;
  /**
   * Local attachments past this device's memory cap, which will not be shared.
   *
   * They are not merely uncounted, they are retracted: the publish queue reaches
   * the cap, tombstones the node, drops the binding, records the path as
   * oversized and shows one notice per file. Counting them as uploadable would
   * promise the opposite of what the user is then told.
   *
   * The device cap only. The server's ceiling is not asked for: a first-join
   * modal must not wait on the network to count files already on disk, and a
   * ceiling that cannot be asked for is never treated as a small one.
   */
  uploadAttachmentsTooLarge: BucketTotals;
}

/** What the confirmation modal is handed. */
export interface BootstrapConfirmation extends BootstrapBuckets {
  shareRoot: string;
  /** True when this device has no usable state for this workspace: the mandatory first sync. */
  firstSync: boolean;
}

export interface BootstrapDecision {
  /** False aborts: nothing is touched and the client stays read-only. */
  proceed: boolean;
  /**
   * Step 8's checkbox, checked by default. Unchecking sends every `upload` path
   * to `declinedPaths`, where both the watcher and the reconciler's publish step
   * keep skipping it.
   */
  shareLocalFiles: boolean;
}

export type BootstrapOutcome = 'ready' | 'readonly' | 'cancelled';

export interface BootstrapResult {
  outcome: BootstrapOutcome;
  phase: Phase;
  /** Why the client is read-only, for the persistent status indicator. */
  reason?: string;
  /** Empty when the run stopped before step 7. */
  buckets: BootstrapBuckets;
  /** True when device state was absent, unreadable or written by another device. */
  coldStart: boolean;
}

export interface BootstrapDeps {
  state: DeviceState;
  tree: TreeDoc;
  vault: VaultPort;
  shareRoot: string;
  deviceId: string;

  /** The local tree snapshot, or null when there is none. */
  loadSnapshot: () => Promise<Uint8Array | null>;

  /**
   * Connect the `_tree` provider and resolve true only on a genuine `sync`
   * event. Resolving true on a timeout would let bootstrap act on an unsynced
   * tree, and this module cannot detect it: the contract is the whole guarantee.
   */
  connectTree: (timeoutMs: number) => Promise<boolean>;

  /** Step 8. Asked once, and the default action must be safe. */
  confirm: (confirmation: BootstrapConfirmation) => Promise<BootstrapDecision>;

  reconcile: (cause: ReconcileCause) => Promise<unknown>;

  /**
   * Why the reconciler is refusing to mutate the vault, or null. Wire it to
   * `Reconciler.readOnlyReason`.
   *
   * The reconciler can pause itself mid-session (a mount that looked wrong, a
   * share root that has gone). Reading its answer keeps this class from
   * reporting `ready` while every pass is refused.
   */
  syncPaused?: () => string | null;

  /**
   * Lift a collaborator's self-imposed pause once the tree has genuinely synced
   * again. `Reconciler.clearReadOnly` is the implementation.
   *
   * Safe because it asserts nothing: the reconciler re-runs its own share-root
   * and mount checks on the next pass, before mutating anything, and pauses
   * again if either problem remains.
   */
  resumeSync?: () => void;

  /** Step 10: `VaultWatcher.flushPending`. */
  replayPendingEvents: () => Promise<void>;

  notice?: (msg: string) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /**
   * The per-device whole-file allocation cap, injected as a plain number so
   * nothing here has to know what platform it is running on.
   *
   * Classification only reads it, to say which attachments this device will not
   * fetch. The reconciler applies the same number when the pass runs, which keeps
   * the counts a description of that pass.
   */
  memoryCapBytes: () => number;
  /**
   * The fetch policy's auto-fetch ceiling and session budget, injected for the
   * same reason as the memory cap.
   *
   * They matter to the modal rather than to the vault: `materialize` applies the
   * fetch policy, not the memory cap alone, so download counts split on the cap
   * alone would announce fetches the pass does not make.
   */
  autofetchMaxBytes: () => number;
  sessionBudgetBytes: () => number;
  /**
   * How much of this session's fetch budget the reconciler has already spent.
   *
   * `Reconciler.fetchedThisSession` is the implementation. It is zero on a first
   * join, when the modal is shown; wiring it keeps a re-classification later in
   * the session in agreement with the reconciler.
   */
  sessionSpentBytes?: () => number;
  treeSyncTimeoutMs?: number;
  founderWaitCapMs?: number;
}

// ============================================================ Bootstrap

export class Bootstrap {
  /** Last contained failure from step 9 or 10, for diagnostics. */
  lastFailure: unknown = null;

  private readonly deps: BootstrapDeps;
  private readonly shareRoot: string;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly treeSyncTimeoutMs: number;
  private readonly founderWaitCapMs: number;

  private _phase: Phase = 'boot';
  private _readOnlyReason: string | null = null;
  private _tombstonesEnabled = false;
  private _buckets: BootstrapBuckets = emptyBuckets();
  private _coldStart = true;

  /**
   * A read-only state a reconnect cannot heal.
   *
   * Two causes: a tree written by a newer schema (reconnecting does not make
   * this client newer), and a first sync the user cancelled (they were shown
   * what would happen and said no, so a network blip a minute later must not do
   * it anyway). Reloading the plugin clears both, which is a deliberate action
   * rather than an accident of connectivity.
   */
  private fatal = false;

  /** Set once the confirmation has been answered, so a reconnect does not re-ask. */
  private confirmed = false;

  constructor(deps: BootstrapDeps) {
    this.deps = deps;
    // A trailing slash would break every `startsWith(root + '/')` containment test.
    this.shareRoot = deps.shareRoot.replace(/\/+$/, '');
    this.now = deps.now ?? ((): number => Date.now());
    this.sleep = deps.sleep ?? ((ms): Promise<void> => new Promise((r) => setTimeout(r, ms)));
    this.treeSyncTimeoutMs = deps.treeSyncTimeoutMs ?? TREE_SYNC_TIMEOUT_MS;
    this.founderWaitCapMs = deps.founderWaitCapMs ?? FOUNDER_WAIT_CAP_MS;
  }

  /** `VaultWatcher` reads this: while it is not `ready`, events queue rather than drop. */
  get phase(): Phase {
    return this._phase;
  }

  /** Non-null while the client is read-only. Drives the persistent status indicator. */
  get readOnlyReason(): string | null {
    return this._readOnlyReason;
  }

  /**
   * False until step 9's first reconcile has completed.
   *
   * The reconciler's step 4 is an injected collaborator, so the wiring must gate
   * it on this flag — `applyDeletions: (ctx) => bootstrap.tombstonesEnabled ?
   * deletions.apply(ctx) : Promise.resolve()`. Applying tombstones in the pass
   * that materializes and adopts would have a client back from a week offline
   * delete files in the same pass that discovers them, before the user has seen
   * anything.
   */
  get tombstonesEnabled(): boolean {
    return this._tombstonesEnabled;
  }

  /** The most recent classification, for a diagnostics panel. */
  get buckets(): BootstrapBuckets {
    return this._buckets;
  }

  // ---------------------------------------------------------- steps 1-3

  async run(): Promise<BootstrapResult> {
    // 1. Device state. A file naming another device or another workspace is
    //    discarded whole by DeviceState.load: `.obsidian/` is replicated by
    //    Obsidian Sync and by git, so another machine's path map turning up here
    //    is routine, and replaying it would be a mass relocation.
    const loaded = await this.deps.state.load();
    this._coldStart = loaded.coldStart;

    // 2. The offline baseline, before connecting: it lets a client re-merge full
    //    tree history into a server whose snapshot was lost.
    await this.loadSnapshot();

    // 3. A tree written by a newer schema: read-only, and stop. A client that
    //    does not understand the fields must not rewrite them.
    if (this.deps.tree.isFutureSchema()) {
      this.fatal = true;
      return this.enterReadOnly(
        'This workspace was created by a newer version of ShadowLink. '
        + 'Update the plugin; syncing is paused until then.',
      );
    }

    return this.syncAndClassify();
  }

  /**
   * Called on every `provider.on('status', 'connected')` transition.
   *
   * Re-attempts step 4 and, if the tree genuinely syncs this time, runs steps
   * 6-10. A ready client is left alone; a `fatal` one is never retried.
   *
   * "Ready" means ready in both modules. A client whose reconciler paused itself
   * after bootstrap finished is re-run, because that pause is one a reconnect can
   * lift.
   */
  async onReconnect(): Promise<BootstrapResult> {
    if (this.fatal) {
      return this.result('readonly', this._readOnlyReason ?? undefined);
    }
    if (this._phase === 'ready' && this.pausedReason() === null) return this.result('ready');
    return this.syncAndClassify();
  }

  // ---------------------------------------------------------- steps 4-10

  private async syncAndClassify(): Promise<BootstrapResult> {
    // 4. A genuine sync. A timeout is read-only with a persistent indicator,
    //    retried on every reconnect, never a bootstrap.
    let synced = false;
    try {
      synced = await this.deps.connectTree(this.treeSyncTimeoutMs);
    } catch {
      synced = false;
    }
    if (!synced) {
      return this.enterReadOnly(
        'ShadowLink could not reach the workspace. Editing locally; sync is paused.',
      );
    }
    this._readOnlyReason = null;
    // The tree is genuinely synced, so a collaborator that paused itself may try
    // again. It re-runs its own guards before it mutates anything, so this
    // assumes nothing about the vault.
    this.deps.resumeSync?.();

    // 5. Founder claim. Latency only, and skipped on a reconnect, which is not a
    //    first join.
    if (this._phase === 'boot') await this.founderClaim();

    // 6 + 7. Walk the share and classify, touching nothing.
    const buckets = await this.classify();
    this._buckets = buckets;

    // 8. One confirmation. Mandatory on the first sync of this workspace on this
    //    device; on later starts it is skipped unless there is something new to
    //    share, because a modal nobody needs is a modal everybody dismisses.
    if (!this.confirmed && (this._coldStart || buckets.upload.length > 0)) {
      const decision = await this.deps.confirm({
        ...buckets,
        shareRoot: this.shareRoot,
        firstSync: this._coldStart,
      });
      this.confirmed = true;
      if (!decision.proceed) {
        this.fatal = true;
        return this.enterReadOnly('ShadowLink is not syncing: the first sync was cancelled.');
      }
      if (!decision.shareLocalFiles) this.decline(buckets.upload);
    }

    // 9. Only now may anything be touched.
    this.deps.tree.initMeta();
    this._phase = 'ready';
    await this.guarded(() => this.deps.reconcile('bootstrap'));

    // Only once the first reconcile has completed: see `tombstonesEnabled`.
    this._tombstonesEnabled = true;

    // 10. Replay what arrived while booting. The handlers are idempotent, so
    //     whatever the pass above already fixed drops out.
    await this.guarded(() => this.deps.replayPendingEvents());

    // Step 9 may have paused the reconciler on evidence only it can see (the
    // share root really is gone). Report its answer rather than a `ready` the
    // pass just contradicted.
    const paused = this.pausedReason();
    if (paused !== null) {
      this._phase = 'readonly';
      this._readOnlyReason = paused;
      return this.result('readonly', paused);
    }

    return this.result('ready');
  }

  /** The collaborator's own read-only reason, or null when it is not wired. */
  private pausedReason(): string | null {
    return this.deps.syncPaused?.() ?? null;
  }

  // ---------------------------------------------------------- step 7

  /**
   * Read the tree and the disk, write down what is there, change nothing.
   *
   * Adoption matches on `fold(relPath)`, which is what makes a double founder
   * merge: a client whose 100 local files sit exactly where another client's 100
   * nodes want to be adopts all 100 and publishes none, rather than minting a
   * rival node at every path and leaving both peers with `note (2).md` beside
   * every note.
   */
  private async classify(): Promise<BootstrapBuckets> {
    const disk = DiskIndex.build(this.deps.vault, this.shareRoot);
    const entries = this.deps.tree.entries();
    const derived = deriveTree(entries);

    const adopt = new Map<string, string>();
    const download = new Map<string, string>();
    // The three download lines all come out of the tree, which is already
    // synced, so counting them costs nothing.
    const downloadNotes = { count: 0, bytes: 0 };
    const downloadNow = { count: 0, bytes: 0 };
    const downloadDeferred = { count: 0, bytes: 0 };

    for (const id of [...derived.files.keys()].sort(cmp)) {
      const path = this.vaultPathOf(derived.files.get(id)!);
      // Mirrors the reconciler's step 3: occupied means adopt, free means
      // materialize. Deciding it differently here would make the counts shown
      // to the user describe a pass that never happens.
      if (disk.hasFold(path)) adopt.set(id, disk.literal(path)!);
      else download.set(id, path);
    }

    // A note's size is in a content doc that has not synced: see `BucketTotals`.
    const blobIds: string[] = [];
    for (const id of download.keys()) {
      if (derived.blobs.has(id)) blobIds.push(id);
      else downloadNotes.count += 1;
    }
    // The fetch policy, walked exactly as `Reconciler.materialize` walks it:
    // ascending byte order, the same pure predicate, the same session budget
    // charged as it goes. Anything else makes these two counts describe a pass
    // that does not happen.
    const limits: FetchLimits = {
      memoryCapBytes: this.deps.memoryCapBytes(),
      autofetchMaxBytes: this.deps.autofetchMaxBytes(),
      sessionBudgetBytes: this.deps.sessionBudgetBytes(),
    };
    let spent = this.deps.sessionSpentBytes?.() ?? 0;
    const approved = this.deps.state.data.fetchApproved;
    blobIds.sort((a, b) => derived.blobs.get(a)!.bytes - derived.blobs.get(b)!.bytes || cmp(a, b));
    for (const id of blobIds) {
      const ref = derived.blobs.get(id)!;
      const willFetch = fetchVerdict(ref.bytes, limits, approved[id] === true, spent) === 'yes';
      const bucket = willFetch ? downloadNow : downloadDeferred;
      bucket.count += 1;
      bucket.bytes += ref.bytes;
      if (willFetch) spent += ref.bytes;
    }

    // Occupancy, rebuilt from real paths rather than by prefixing `deriveTree`'s
    // already-folded keys: `fold` is `toLowerCase` on an NFC string and case
    // mapping does not reliably distribute over concatenation.
    const claimedFold = new Set<string>();
    const deadFold = new Set<string>();
    const liveIds = new Set<string>();
    for (const [id, f] of entries) {
      if (!validateRel(f.d, f.n, f.k)) continue;         // invalid: never acted on at all
      const path = this.vaultPathOf(relPath(f));
      // A live node's stored path counts as claimed even when the node is
      // unseeded or a directory: the question here is "does the tree already
      // have a node here?", which is about identity, not materialization.
      if (isLive(f)) {
        claimedFold.add(fold(path));
        liveIds.add(id);
      } else deadFold.add(fold(path));
    }
    // ...plus the collision-suffixed paths files actually land on, and every
    // folder the tree implies.
    for (const rel of derived.files.values()) claimedFold.add(fold(this.vaultPathOf(rel)));
    for (const rel of derived.folders) claimedFold.add(fold(this.vaultPathOf(rel)));
    // ...plus every file this device has bound to a live node. A peer may have
    // moved the node while this device was away; the file is still that node's.
    for (const [id, path] of Object.entries(this.deps.state.data.materialized)) {
      if (liveIds.has(id)) claimedFold.add(fold(path));
    }

    const declined = new Set(this.deps.state.data.declinedPaths);
    const rootDepth = this.shareRoot.split('/').length;
    const upload: string[] = [];
    const uploadNotePaths: string[] = [];
    const uploadAttachmentPaths: string[] = [];
    for (const path of disk.filesUnderShare()) {
      const key = fold(path);
      if (claimedFold.has(key)) continue;
      if (deadFold.has(key)) continue;                   // never republish a delete
      if (declined.has(key)) continue;
      // Sliced by segment count off the real path, never by a byte offset into a
      // folded one: the share root's casing on disk need not match the
      // configured one.
      const rel = path.split('/').slice(rootDepth).join('/');
      const { d, n } = splitRel(rel);
      // The tree kind, derived from the path, so an attachment is validated and
      // counted as an attachment rather than as a note.
      const kind = nodeKindOf(rel, 'f');
      if (!validateRel(d, n, kind)) continue;            // not eligible
      upload.push(path);
      (kind === 'b' ? uploadAttachmentPaths : uploadNotePaths).push(path);
    }
    upload.sort(cmp);
    uploadNotePaths.sort(cmp);
    uploadAttachmentPaths.sort(cmp);
    const attachments = await this.splitUploads(uploadAttachmentPaths);

    return {
      adopt,
      download,
      upload,
      pending: [...derived.pending],
      downloadNotes,
      downloadNow,
      downloadDeferred,
      uploadNotes: await this.sizeOf(uploadNotePaths),
      uploadAttachments: attachments.shareable,
      uploadAttachmentsTooLarge: attachments.tooLarge,
    };
  }

  /**
   * Split the local attachments this device is offering to share on its memory
   * cap, so the modal does not count as uploadable a file the publish queue will
   * retract.
   *
   * `publishVerdict` rather than a comparison written here, because it is the same
   * predicate the queue will apply, and two copies of a rule agree only on the day
   * they are written. `serverCap` is null on purpose: this count is a local
   * question and must not wait on the network, and an unknown ceiling is never a
   * small one.
   *
   * A `stat` that could not look contributes nothing and counts as shareable. "I
   * could not measure it" is not evidence that a file is huge, and hiding it from
   * the only list the user is shown would be a silent omission.
   */
  private async splitUploads(
    paths: readonly string[],
  ): Promise<{ shareable: BucketTotals; tooLarge: BucketTotals }> {
    const cap = this.deps.memoryCapBytes();
    const shareable: BucketTotals = { count: 0, bytes: 0 };
    const tooLarge: BucketTotals = { count: 0, bytes: 0 };
    for (const path of paths) {
      let bytes = 0;
      try {
        const st = await this.deps.vault.stat(path);
        if (st !== null) bytes = st.bytes;
      } catch {
        // Counted, unsized, and never refused: a plan is not a decision.
      }
      const bucket = publishVerdict(bytes, cap, null) === 'ok' ? shareable : tooLarge;
      bucket.count += 1;
      bucket.bytes += bytes;
    }
    return { shareable, tooLarge };
  }

  /**
   * Total the sizes of local files, with one `stat` each.
   *
   * A read, never a mutation, so classification still touches nothing. It is the
   * only way to size the modal's upload lines (`list()` reports paths and kinds
   * and no sizes), and it runs over untracked files only.
   *
   * A `stat` that fails contributes nothing rather than aborting the run: this
   * number goes into a sentence, and a sentence is not a decision.
   */
  private async sizeOf(paths: string[]): Promise<BucketTotals> {
    let bytes = 0;
    for (const path of paths) {
      try {
        const st = await this.deps.vault.stat(path);
        if (st !== null) bytes += st.bytes;
      } catch {
        // Counted, unsized. Never a reason to refuse the sync.
      }
    }
    return { count: paths.length, bytes };
  }

  // ---------------------------------------------------------- step 5

  /**
   * The founder claim, deliberately weak in effect.
   *
   * Waiting is bounded and losing the claim is survivable, so the worst outcome
   * of every branch here is a slower first join, never a wrong one.
   */
  private async founderClaim(): Promise<void> {
    if (this.deps.tree.size() !== 0) return;

    await this.sleep(FOUNDER_GRACE_MS);
    this.deps.tree.claimFounder(this.deps.deviceId, this.now());
    await this.sleep(FOUNDER_SETTLE_MS);

    if (this.deps.tree.getMeta()?.claim?.by === this.deps.deviceId) return;
    await this.waitForNodes(this.founderWaitCapMs);
  }

  /**
   * Wait for the founder's first publish, and then for it to stop.
   *
   * "The tree holds a node" is not enough. A founder mints one node per file,
   * each in its own Yjs transaction, so a tree that has just gained its first
   * node is still being filled in. Classifying then, the paths whose nodes are
   * still in flight look unclaimed and this client mints a rival node at each:
   * matching on `fold(relPath)` can only match nodes that have arrived, so the
   * claim's loser has to wait for the whole burst.
   *
   * So: resolve once the tree holds nodes and has been quiet for
   * `FOUNDER_QUIET_MS`, and never later than `ms`. The quiet window makes this a
   * wait for the founder rather than a timer; the cap stops a chatty workspace,
   * or a founder that crashed halfway, from holding this client in `boot` for
   * ever. Running off the cap costs at worst a duplicate node, which is a
   * collision suffix, never lost content.
   */
  private waitForNodes(ms: number): Promise<void> {
    const quietMs = Math.min(FOUNDER_QUIET_MS, ms);
    return new Promise<void>((resolve) => {
      let done = false;
      let quiet: ReturnType<typeof setTimeout> | null = null;
      const finish = (): void => {
        if (done) return;
        done = true;
        if (quiet !== null) clearTimeout(quiet);
        clearTimeout(cap);
        unobserve();
        resolve();
      };
      // Every arriving change restarts the window, so the wait ends on the
      // founder falling silent rather than on a fixed delay after its first node.
      const restartQuiet = (): void => {
        if (done) return;
        if (quiet !== null) clearTimeout(quiet);
        quiet = setTimeout(finish, quietMs);
      };
      const unobserve = this.deps.tree.observe(() => {
        if (this.deps.tree.size() > 0) restartQuiet();
      });
      const cap = setTimeout(finish, ms);
      if (this.deps.tree.size() > 0) restartQuiet();
    });
  }

  // ---------------------------------------------------------- helpers

  private async loadSnapshot(): Promise<void> {
    let snapshot: Uint8Array | null = null;
    try {
      snapshot = await this.deps.loadSnapshot();
    } catch {
      snapshot = null;
    }
    if (snapshot === null || snapshot.length === 0) return;
    try {
      this.deps.tree.applyUpdate(snapshot);
    } catch {
      // A truncated snapshot is a lost offline baseline, not a reason to refuse
      // to start: the server's copy is authoritative and step 4 is about to
      // fetch it. Surfaced rather than swallowed, because the local file is
      // corrupt and will stay so.
      this.notice('The local tree snapshot could not be read; rebuilding it from the server.');
    }
  }

  /**
   * Step 8's opt-out. `declinedPaths` holds `fold(vaultPath)`, the key both
   * `VaultWatcher.onCreate` and the reconciler's publish step test, so a declined
   * file stays local even if its nodeId is lost.
   */
  private decline(paths: string[]): void {
    const declined = new Set(this.deps.state.data.declinedPaths);
    for (const path of paths) declined.add(fold(path));
    this.deps.state.data.declinedPaths = [...declined].sort(cmp);
    this.deps.state.schedulePersist();
  }

  private enterReadOnly(reason: string): BootstrapResult {
    this._phase = 'readonly';
    this._readOnlyReason = reason;
    this.notice(reason);
    return this.result(reason.includes('cancelled') ? 'cancelled' : 'readonly', reason);
  }

  private result(outcome: BootstrapOutcome, reason?: string): BootstrapResult {
    return {
      outcome,
      phase: this._phase,
      ...(reason === undefined ? {} : { reason }),
      buckets: this._buckets,
      coldStart: this._coldStart,
    };
  }

  /** A failing step 9 or 10 must not wedge the plugin in `boot` for ever. */
  private async guarded(fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn();
    } catch (err) {
      this.lastFailure = err;
    }
  }

  private vaultPathOf(rel: string): string {
    return `${this.shareRoot}/${rel}`;
  }

  private notice(msg: string): void {
    this.deps.notice?.(msg);
  }
}

// ============================================================ helpers

function emptyBuckets(): BootstrapBuckets {
  return {
    adopt: new Map(), download: new Map(), upload: [], pending: [],
    downloadNotes: noTotals(), downloadNow: noTotals(), downloadDeferred: noTotals(),
    uploadNotes: noTotals(), uploadAttachments: noTotals(),
    uploadAttachmentsTooLarge: noTotals(),
  };
}

function noTotals(): BucketTotals {
  return { count: 0, bytes: 0 };
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
