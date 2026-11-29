// main.ts
// The plugin shell: settings, and the wiring that runs the headless sync engine
// inside Obsidian.
//
// Almost nothing here is logic. Every decision that can be made without Obsidian
// sits behind `VaultPort`, `DocPort` and `StatePort`, where it can be tested; what
// is left is what only the real application supplies (its events, editor, status
// bar and modals) and the order in which the pieces are handed to each other.
// That order is what matters:
//
//  * Vault handlers are registered inside `onLayoutReady`. Any earlier, Obsidian
//    replays a `create` for every file already in the vault, and a 2000-note vault
//    becomes 2000 spurious node mints. They are registered at once there, though:
//    while `phase !== 'ready'` they queue rather than drop, and a dropped event is
//    lost user work.
//
//  * One `Reconciler` for the whole session. Its `preexistingDirs` set is captured
//    on its first pass: the folders that existed before ShadowLink ran here, which
//    no node will claim and the empty-folder sweep must leave alone. A reconciler
//    per pass would re-capture that set every time and disable the sweep.
//
//  * Deletions are gated on bootstrap. `applyDeletions` checks
//    `bootstrap.tombstonesEnabled`, which flips only once the first
//    `reconcile('bootstrap')` has resolved. Without the gate, a client back after
//    a week offline deletes files in the same breath as it discovers them.
//
//  * The editor extension is registered exactly once, in `onload`. Its CM6
//    compartment is reconfigured in place, which is what keeps renaming an open
//    note invisible to the editing session; a second registration would lose that.
//
//  * The status indicator polls and never latches. A read-only pause the
//    reconciler diagnosed itself (the share root looks missing) clears on the next
//    pass with no user action; an imposed one (a newer schema, a cancelled first
//    sync) lasts until it is lifted. A latched one-shot event would show the first
//    kind for ever.

import {
  MarkdownView, Notice, Platform, Plugin, TFolder, normalizePath, requestUrl,
} from 'obsidian';
import type { TAbstractFile, TFile } from 'obsidian';
import type { EditorView } from '@codemirror/view';

import { SettingsTab } from './src/ui/SettingsTab';
import {
  chooseAttachments,
  chooseKeptFiles,
  confirmBulkDelete,
  confirmFirstSync,
  confirmLocalBulkDelete,
  confirmUnshare,
  warnAttachmentFolder,
} from './src/ui/modals';
import { deferredEmbedProcessor, matchDeferred } from './src/ui/DeferredEmbeds';
import {
  formatBytes, linkOffline, nothingToDownload, statusLine, syncedStatus, tooLargeNotice,
} from './src/ui/format';
import { DEFAULT_SETTINGS, ShadowLinkSettings } from './src/types';

import {
  AUTOFETCH_MAX_BYTES,
  AUTOFETCH_MAX_BYTES_MOBILE,
  AUTOFETCH_SESSION_BUDGET,
  AUTOFETCH_SESSION_BUDGET_MOBILE,
  BLOB_MAX_BYTES,
  BLOB_MAX_BYTES_MOBILE,
  RECONCILE_DEBOUNCE_MS,
  REHASH_BUDGET_BYTES,
  REHASH_BUDGET_BYTES_MOBILE,
  TREE_SNAPSHOT_DEBOUNCE_MS,
} from './src/tree/constants';
import { nodeIdFromRoom } from './src/tree/ids';
import { attachmentsLandInsideShare, isLive, relPath } from './src/tree/paths';
import { TreeDoc } from './src/tree/TreeDoc';
import { Bootstrap } from './src/sync/Bootstrap';
import { DeviceState } from './src/sync/DeviceState';
import { Deletions } from './src/sync/Deletions';
import { KeptFiles } from './src/sync/KeptFiles';
// The compatibility path for servers without the multiplexed route, meant to be
// removed: this import and the `openTreeTransport` call below then become
// `new MuxTreeTransport(this.mux, this.tree.doc)` and the file goes.
import {
  LegacyTreeTransport, legacyNoticeFor, openTreeTransport, type RouteWitness,
} from './src/sync/LegacyTreeTransport';
import { MuxLink } from './src/sync/MuxLink';
import type { TreeTransport } from './src/sync/TreeTransport';
import { ObsidianBlobPort } from './src/sync/ObsidianBlobPort';
import { LegacyRoomTransport } from './src/sync/ObsidianDocPort';
import { MuxRoomTransport } from './src/sync/MuxRoomTransport';
import {
  RegistryDocPort, RegistryProviderPort, RoomRegistry,
} from './src/sync/RoomRegistry';
import { ObsidianStatePort, treeSnapshotKey } from './src/sync/ObsidianStatePort';
import { ObsidianVaultPort } from './src/sync/ObsidianVaultPort';
import { PublishQueue } from './src/sync/PublishQueue';
import { Reconciler } from './src/sync/Reconciler';
import type { DeferredAttachment, ReconcileCause } from './src/sync/Reconciler';
import { Tickets } from './src/sync/Tickets';
import { VaultWatcher } from './src/sync/VaultWatcher';
import type { Kind } from './src/sync/VaultPort';
import { CodeMirrorBinding, WorkspaceSession } from './src/sync/WorkspaceSession';

/** How often the status indicator re-reads both modules' read-only reasons. */
const STATUS_POLL_MS = 1_000;

/**
 * How often a pass is scheduled purely so the publish queue's backoff ladder can
 * advance. The ladder's own rungs are minutes long; this only guarantees that
 * something asks.
 */
const PUBLISH_RETRY_MS = 30_000;

/** A share field saves on every keystroke; the retry it asks for waits for the typing to stop. */
const SETTINGS_RETRY_DEBOUNCE_MS = 2_000;

/**
 * The platform half of `memoryCapBytes`.
 *
 * Obsidian's `createBinary` takes a whole `ArrayBuffer`, `requestUrl` buffers a
 * whole response and Web Crypto has no incremental digest, so every attachment this
 * plugin touches is held whole in memory once. A phone cannot do that with a
 * 100 MB screen recording, so the cap is lower there, and it applies to uploads as
 * well as downloads: the file the user made on the phone is the one most likely to
 * be huge.
 */
function blobMemoryCap(): number {
  return Platform.isMobile ? BLOB_MAX_BYTES_MOBILE : BLOB_MAX_BYTES;
}

/**
 * How many bytes one reconcile pass may re-hash.
 *
 * Lower on a phone for the same reason as the memory cap: the first pass over a
 * share with no recorded mtimes would hash all of it at once, which on a phone is
 * the difference between a slow launch and a killed renderer.
 */
function blobRehashBudget(): number {
  return Platform.isMobile ? REHASH_BUDGET_BYTES_MOBILE : REHASH_BUDGET_BYTES;
}

/**
 * The largest attachment this device fetches unasked.
 *
 * Far below the memory cap, and a different question: the cap asks whether this
 * device could hold the file, this asks whether the user would expect it to arrive
 * on its own. A 40 MB video syncing silently onto a phone on a hotel connection is
 * not a feature.
 */
function blobAutofetchMax(): number {
  return Platform.isMobile ? AUTOFETCH_MAX_BYTES_MOBILE : AUTOFETCH_MAX_BYTES;
}

/**
 * How many bytes one session fetches unattended.
 *
 * The per-file ceiling cannot express this: 4,000 files of a megabyte each pass
 * every per-file check and still eat a data plan. Not persisted, on purpose: it is
 * a statement about this afternoon, so a restart picks up exactly where the last
 * session stopped.
 */
function blobSessionBudget(): number {
  return Platform.isMobile ? AUTOFETCH_SESSION_BUDGET_MOBILE : AUTOFETCH_SESSION_BUDGET;
}

/** 16 random hex characters, minted once per device. */
function newDeviceId(): string {
  const buf = new Uint8Array(8);
  crypto.getRandomValues(buf);
  return [...buf].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** `TFolder`, not an extension test: a `delete` event hands back a live object. */
function kindOf(file: TAbstractFile): Kind {
  return file instanceof TFolder ? 'd' : 'f';
}

/**
 * Obsidian's "Default location for new attachments", or null.
 *
 * `getConfig` is undocumented and absent from the public typings, so every failure
 * to read it answers null rather than a default. Null means "could not tell", and
 * `attachmentsLandInsideShare` treats that as no reason to warn: missing evidence
 * is never acted on. Guessing `''` instead would warn every user of a future
 * Obsidian about a problem nobody has confirmed they have.
 */
function attachmentFolderSetting(app: { vault: unknown }): string | null {
  const holder = app.vault as { getConfig?: (key: string) => unknown };
  if (typeof holder?.getConfig !== 'function') return null;
  try {
    const value = holder.getConfig('attachmentFolderPath');
    return typeof value === 'string' ? value : null;
  } catch {
    return null;
  }
}

/**
 * The reconciler's four causes, from a watcher that describes its own reasons.
 *
 * Only `'bootstrap'` genuinely changes behaviour (it suppresses the mount-mismatch
 * guard and forces the deletion confirmation), so an unrecognised reason maps to
 * `'sync'` — the conservative choice, since it keeps every guard armed.
 */
function toCause(reason: string): ReconcileCause {
  return reason === 'remote' || reason === 'sync' || reason === 'bootstrap' || reason === 'retry'
    ? reason
    : 'sync';
}

// ============================================================ the runtime

/**
 * Everything that exists only while a workspace is configured and connected.
 *
 * It is a separate object from the plugin so that `onunload` has exactly one
 * thing to tear down, and so the plugin can load — settings tab and all — when
 * the share is not configured yet, without half a sync stack in an undefined
 * state.
 */
class SyncRuntime {
  readonly vault: ObsidianVaultPort;
  /**
   * One `Y.Doc` per room, borrowed by the editing session and the headless
   * publishes alike, so a client never holds two documents for one room that
   * cannot see each other. `docs` and the session's provider port are two views
   * of this one map.
   */
  readonly rooms: RoomRegistry;
  readonly docs: RegistryDocPort;
  readonly blobs: ObsidianBlobPort;
  readonly statePort: ObsidianStatePort;
  readonly state: DeviceState;
  readonly tickets: Tickets;
  readonly tree: TreeDoc;
  /**
   * The vault's one socket, carrying `_tree` and every live note's room. A field
   * rather than inside the tree transport because the room registry's transport
   * is built over the same object.
   */
  readonly mux: MuxLink;
  readonly treeLink: TreeTransport;

  /**
   * The bridge, when there is one, as the thing that can answer "does the server
   * answer on the per-room route right now".
   *
   * Null when the user has chosen the compatibility connection: there is no
   * bridge and no mux route, so there is nothing to ask and nothing to say.
   */
  private readonly routeWitness: RouteWitness | null;

  /**
   * What the setting said when the transport was built, and whether the plugin
   * has since fallen back on its own.
   *
   * The status bar reports these, never `settings.useCompatibilityConnection`
   * alone. The transport is chosen once, in this constructor, so from the moment
   * the setting changes until the plugin reloads it is only an intention, and that
   * is exactly when someone is reading the bar. `compatibilityFellBack` is the same
   * fact for a fallback the plugin made on its own, which costs the session just as
   * much.
   */
  private readonly compatibilityChosen: boolean;
  private compatibilityFellBack = false;
  private linkDownSince: number | null = null;
  readonly session: WorkspaceSession;
  readonly queue: PublishQueue;
  readonly watcher: VaultWatcher;
  readonly deletions: Deletions;
  readonly reconciler: Reconciler;
  readonly bootstrap: Bootstrap;
  readonly kept: KeptFiles;

  /** Read fresh by the watcher and the session; moving the shared folder changes it mid-session. */
  private shareRoot: string;

  private reconcileTimer: ReturnType<typeof setTimeout> | null = null;
  private snapshotTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setInterval> | null = null;
  private reconcileRunning = false;
  private reconcileDirty = false;
  private nextCause: ReconcileCause = 'sync';

  /** Releases the tree's reconnect subscription. Set in `start`, called in `dispose`. */
  private releaseTreeConnected: (() => void) | null = null;

  /** Releases the registry's subscription to the link's verdict. Called in `dispose`. */
  private releaseRoomFallback: (() => void) | null = null;

  /** Chained so two `status: connected` transitions cannot run bootstrap twice at once. */
  private reconnectChain: Promise<void> = Promise.resolve();
  private booted = false;
  private disposed = false;

  constructor(private readonly plugin: ShadowLinkPlugin, deviceId: string) {
    const app = plugin.app;
    const share = plugin.settings.share;
    this.shareRoot = normalizePath(share.sharedFolder).replace(/\/+$/, '');

    this.vault = new ObsidianVaultPort({
      vault: app.vault,
      workspace: app.workspace,
      getShareRoot: () => this.shareRoot,
    });

    this.statePort = new ObsidianStatePort(
      app.vault.adapter,
      plugin.manifest.dir ?? '.obsidian/plugins/shadowlink',
    );
    this.state = new DeviceState(this.statePort, deviceId, share.workspaceId);
    this.tickets = new Tickets();

    this.tree = new TreeDoc();
    this.tree.onSubscriberError = (err): void => {
      console.error('[ShadowLink] a tree observer threw', err);
    };

    const link = {
      serverUrl: share.serverUrl,
      serverKey: share.serverKey,
      workspaceId: share.workspaceId,
    };

    // Carries `_tree` and every note's room. Constructed before anything that
    // borrows a room, because the registry's transport is built over it; it opens
    // nothing until `connect`.
    this.mux = new MuxLink(link);
    this.mux.onFrameTooLarge((room) => {
      const label = this.roomLabel(room);
      if (label !== undefined) new Notice(tooLargeNotice(label), 15_000);
    });

    // The user's choice, taken ahead of the client's own. A deployment can accept
    // the `/_mux` upgrade and carry nothing on it, which from in here looks the
    // same as a slow path, so when the user has said so the mux is never dialled
    // at all rather than dialled, measured and second-guessed. `this.mux` is still
    // constructed (it opens nothing until `connect`) so that `dispose` and the
    // registry have one shape to handle.
    //
    // The choice moves two transports: the branch below picks the tree's, and
    // `this.rooms` further down takes the same answer for every note's room. The
    // value stays next to the branch it drives, or the bar and the transport could
    // disagree about which connection was built.
    this.compatibilityChosen = this.plugin.settings.useCompatibilityConnection;
    if (this.compatibilityChosen) {
      this.treeLink = new LegacyTreeTransport(link, this.tree.doc);
      this.routeWitness = null;
    } else {
      const bridge = openTreeTransport(
        this.mux,
        this.tree.doc,
        link,
        // Said once, with only the sentence true for this verdict: an old server
        // and a blocked route have different fixes, and telling someone to update
        // a server that is already current is worse than saying nothing.
        //
        // Also recorded, because the Notice lasts fifteen seconds and the cost
        // lasts the session. The bar shows the same compatibility line as for the
        // user's own choice: unopened notes go stale either way.
        (reason) => {
          this.compatibilityFellBack = true;
          new Notice(legacyNoticeFor(reason), 15_000);
        },
      );
      this.treeLink = bridge;
      // The same object under its other name: the bar asks it, live, whether the
      // server is answering on the per-room route at the moment it renders.
      this.routeWitness = bridge;
    }
    this.treeLink.connect();

    // One document per room, for the editing session and the headless publishes
    // alike. Same transport choice as the branch above, and switchable for the
    // same reason: see `onUnsupported` below.
    this.rooms = new RoomRegistry(
      this.compatibilityChosen
        ? new LegacyRoomTransport(link)
        : new MuxRoomTransport(this.mux),
    );

    // The rooms' own fallback. The bridge covers `_tree` and nothing else, while
    // the same `MuxLink` carries the note rooms, and an unsupported link makes
    // `connect()` a permanent no-op for all of them: without this switch an old
    // server would lose note sync entirely. The bridge moves the tree, this moves
    // every note's room, and both keep their documents, so the fallback costs a
    // re-handshake and nothing else. `onUnsupported` fires at most once per link,
    // and at once for a handler registered after the verdict, so a fallback that
    // has already happened still moves the rooms.
    //
    // The disposer is kept although `MuxLink.destroy()` clears its handler sets:
    // that the link and the registry are destroyed together is a property of the
    // current wiring, not a guarantee of this one. Released in `dispose` and
    // nowhere else, since this handler can fire until then.
    this.releaseRoomFallback = this.mux.onUnsupported(() => {
      this.rooms.switchTransport(new LegacyRoomTransport(link));
    });

    this.docs = new RegistryDocPort(this.rooms);

    // Attachments travel over HTTP to the server's content-addressed store, not
    // through Yjs. Same host, same key, same workspace.
    this.blobs = new ObsidianBlobPort({
      serverUrl: share.serverUrl,
      serverKey: share.serverKey,
      workspaceId: share.workspaceId,
      request: requestUrl,
    });

    this.session = new WorkspaceSession({
      vault: this.vault,
      state: this.state,
      tree: this.tree,
      // The session borrows the room's document rather than building one; the
      // publish queue borrows the same one through `this.docs`.
      providers: new RegistryProviderPort(this.rooms),
      editor: plugin.editorBinding,
      shareRoot: () => this.shareRoot,
      activePath: () => app.workspace.getActiveFile()?.path ?? null,
      userName: plugin.settings.displayName,
      userColor: plugin.settings.cursorColor,
      notice: (msg) => { new Notice(msg); },
      // The session is the one writer of `s` other than the queue: it publishes a
      // brand-new note the moment it has a byte in it, because the queue may not
      // touch a document the editor holds open. Without this the queue defers that
      // node for as long as the note stays open: a full reconcile pass every 30
      // seconds, and a status bar that never says synced.
      markPublished: (nodeId) => { this.queue.markPublished(nodeId); },
      // The other half of that handoff: a note that closes stops being deferred,
      // and a pass now beats one up to 30 seconds later.
      scheduleReconcile: (cause) => { this.scheduleReconcile(toCause(cause)); },
    });

    this.queue = new PublishQueue({
      docs: this.docs,
      vault: this.vault,
      blobs: this.blobs,
      state: this.state,
      tree: this.tree,
      openNodeId: this.session.openNodeId,
      displayName: plugin.settings.displayName,
      notice: (msg) => { new Notice(msg); },
      online: () => this.treeLink.connected,
      // The platform test lives here and reaches the engine as a plain number, so
      // nothing under src/sync has to know what Obsidian is running on.
      memoryCapBytes: () => blobMemoryCap(),
    });

    this.watcher = new VaultWatcher({
      tree: this.tree,
      entries: () => this.tree.entries(),
      vault: this.vault,
      state: this.state,
      tickets: this.tickets,
      getShareRoot: () => this.shareRoot,
      // Following the folder is only half the job: the new root has to survive a
      // restart, or the next launch mounts the old one and every file under it
      // reads as missing.
      setShareRoot: (next) => { void this.moveShareRoot(next); },
      displayName: plugin.settings.displayName,
      phase: () => this.bootstrap.phase,
      notice: (msg) => { new Notice(msg); },
      enterReadOnly: (reason) => { this.reconciler.enterReadOnly(reason); },
      scheduleReconcile: (reason) => { this.scheduleReconcile(toCause(reason)); },
      // A freshly minted node has nothing to publish it: the tree observer skips
      // local-origin transactions by design, so without this a brand-new note
      // would sit unpublished until some unrelated remote change arrived.
      enqueuePublish: (nodeId) => {
        this.queue.enqueue(nodeId);
        this.scheduleReconcile('sync');
      },
      // An attachment that just came back from the dead republishes the
      // bytes that are actually on disk, so a reference that had drifted from
      // them converges instead of pointing at a version nobody has.
      requeuePublish: (nodeId, intent) => {
        this.queue.requeue(nodeId, intent);
        this.scheduleReconcile('sync');
      },
      // The same platform cap, here on the hash that decides whether a recreated
      // attachment may reuse a dead node.
      memoryCapBytes: () => blobMemoryCap(),
      confirmLocalBulkDelete: (count) => confirmLocalBulkDelete(app, count),
      confirmUnshare: (rootPath, count) => confirmUnshare(app, rootPath, count),
    });

    this.deletions = new Deletions({
      vault: this.vault,
      // An attachment is proven by asking the store whether it still holds
      // the exact bytes the tree names. With no store the answer is "I could not
      // ask", which rescues — safe, but it fills Recovered/ with 200 MB files.
      blobs: this.blobs,
      state: this.state,
      tickets: this.tickets,
      shareRoot: this.shareRoot,
      // The same platform cap the publisher and the reconciler use, here applied
      // to the hash a deletion verdict would otherwise cost.
      memoryCapBytes: () => blobMemoryCap(),
      notice: (msg, ms) => { new Notice(msg, ms); },
      confirmBulk: (summary) => confirmBulkDelete(app, summary),
      openNodeId: this.session.openNodeId,
      // Unbind the editor before anything touches that file's bytes: a write under
      // a live binding reaches every peer as a whole-document overwrite.
      closeSession: async (nodeId) => {
        if (this.session.openNodeId() === nodeId) await this.session.open(null);
      },
    });

    this.reconciler = new Reconciler({
      vault: this.vault,
      docs: this.docs,
      blobs: this.blobs,
      state: this.state,
      memoryCapBytes: () => blobMemoryCap(),
      // The same platform test, applied to the first-pass hash sweep. A cold
      // 3 GB share amortizes it over several passes instead of freezing one.
      rehashBudgetBytes: () => blobRehashBudget(),
      // The two autofetch gates. Both are plain numbers by the time they reach
      // the engine, so nothing under src/sync has to know what a phone is.
      autofetchMaxBytes: () => blobAutofetchMax(),
      sessionBudgetBytes: () => blobSessionBudget(),
      tickets: this.tickets,
      shareRoot: this.shareRoot,
      entries: () => this.tree.entries(),
      // The queue is reached through a callback rather than injected, so the pass
      // stays a driver over a tree snapshot; the entry it writes is drained by
      // `publishUntracked` below, in the same pass.
      requeuePublish: (nodeId, intent) => { this.queue.requeue(nodeId, intent); },
      // The files the user has just saved go to the front of the re-hash budget.
      // The pass takes the set, so a save landing mid-pass is answered by the next
      // pass rather than absorbed by this one.
      takeDirtyPaths: () => this.watcher.takeDirtyPaths(),
      // A pass firing while the unshare modal is open must not put back the very
      // file the user just dragged out.
      pendingDecision: () => this.watcher.pendingDecision,
      // Tombstones stay off until bootstrap's first reconcile has finished.
      applyDeletions: (ctx) => (
        this.bootstrap.tombstonesEnabled ? this.deletions.apply(ctx) : Promise.resolve()
      ),
      // The pass's last two steps. `onCreate` mints the node, records `owned[id]`
      // and binds `materialized[id]` before it enqueues: `enqueue` refuses an
      // unowned node, and a node with no binding costs a whole backoff step. The
      // drain comes last, so it runs after the pass has materialized everything.
      publishUntracked: async (paths) => {
        for (const path of paths) await this.watcher.onCreate(path, 'f');
        await this.queue.drain();
      },
      notice: (msg) => { new Notice(msg); },
    });


    this.bootstrap = new Bootstrap({
      state: this.state,
      tree: this.tree,
      vault: this.vault,
      shareRoot: this.shareRoot,
      deviceId,
      loadSnapshot: () => this.statePort.readBinary(treeSnapshotKey(share.workspaceId)),
      connectTree: async (ms) => {
        if (this.treeLink.synced) return true;
        // `immediate`, because somebody is waiting on this call: a bootstrap or a
        // reconnect pass, both of which give up after `TREE_SYNC_TIMEOUT_MS` and
        // drop the plugin to read-only. The backoff rung is there to stop the retry
        // loop hammering a server that is down; waiting one out against a server
        // that is up stretches an outage and can end in a false "could not reach
        // the workspace".
        this.treeLink.connect({ immediate: true });
        return this.treeLink.whenSynced(ms);
      },
      confirm: (confirmation) => confirmFirstSync(app, confirmation),
      // The same three numbers the reconciler applies, so the attachments the
      // modal says will not be downloaded are exactly the ones the first pass
      // then declines to fetch.
      memoryCapBytes: () => blobMemoryCap(),
      autofetchMaxBytes: () => blobAutofetchMax(),
      sessionBudgetBytes: () => blobSessionBudget(),
      sessionSpentBytes: () => this.reconciler.fetchedThisSession,
      reconcile: (cause) => this.reconciler.reconcile(cause),
      // Both halves of the same answer: one module must not report `ready` while
      // the other is refusing every pass.
      syncPaused: () => this.reconciler.readOnlyReason,
      resumeSync: () => { this.reconciler.clearReadOnly(); },
      replayPendingEvents: () => this.watcher.flushPending(),
      notice: (msg) => { new Notice(msg); },
    });

    // The way back for files kept out of the share. Adoption uses the same pair
    // as the reconciler's last two steps (`onCreate` mints and owns the node, the
    // drain publishes it) because the reconciler never publishes a file sitting at
    // a dead node's path, so clearing the decline alone would publish nothing.
    this.kept = new KeptFiles({
      state: this.state,
      entries: () => this.tree.entries(),
      vault: this.vault,
      shareRoot: () => this.shareRoot,
      adopt: (path) => this.watcher.onCreate(path, 'f'),
      drain: () => this.queue.drain(),
      scheduleReconcile: (cause) => { this.scheduleReconcile(toCause(cause)); },
      notice: (msg) => { new Notice(msg); },
    });
  }

  // ---------------------------------------------------------- kept files

  /**
   * The `resolve kept files` command's whole body.
   *
   * Listing is free and side-effect-free, so the "nothing is kept" case is
   * answered without opening a window; everything else is the user's decision,
   * and dismissing the dialog shares nothing.
   */
  async resolveKeptFiles(): Promise<void> {
    const entries = this.kept.list();
    if (entries.length === 0) {
      new Notice('ShadowLink: nothing is being kept back — every local file is shared.');
      return;
    }
    const chosen = await chooseKeptFiles(this.plugin.app, entries);
    if (chosen.length === 0) return;

    const result = await this.kept.share(chosen);
    const failed = result.failed.length;
    // `chosen.length`, never `result.cleared`: one decision can hold two records —
    // a node id and a folded path — and telling the user "2" for one file they
    // picked would be arithmetic about device state rather than about their vault.
    new Notice(
      `ShadowLink shared ${result.shared} file(s)`
      + (failed > 0 ? `, ${failed} could not be shared` : '')
      + `. ${chosen.length} item(s) are no longer kept back.`,
    );
  }

  // ---------------------------------------------------------- lifecycle

  /** Run from inside `onLayoutReady`, with the vault handlers already queueing. */
  async start(): Promise<void> {
    // Any tree transaction, whatever its origin, changes what the offline
    // baseline should say. Only a remote one implies work on disk: a local write
    // was made by a module that schedules its own pass.
    this.tree.observe((isLocal) => {
      this.scheduleSnapshot();
      if (!isLocal) this.scheduleReconcile('remote');
    });

    this.releaseTreeConnected = this.treeLink.onConnected(() => { this.onReconnect(); });

    // The ladder in `state.publish` is measured in minutes; this is only what
    // guarantees somebody asks once a rung comes due.
    this.retryTimer = setInterval(() => { void this.drainTick(); }, PUBLISH_RETRY_MS);

    try {
      await this.bootstrap.run();
    } catch (err) {
      console.error('[ShadowLink] bootstrap failed', err);
      new Notice('ShadowLink could not start. See the developer console for details.');
    } finally {
      // A failed bootstrap must still let a reconnect retry.
      this.booted = true;
    }
    // A load is a moment the cause may have been fixed: the rungs persisted by the
    // last session are not waited out.
    this.retryNow();
    await this.writeSnapshot();

    // A note that was already open when the plugin loaded never fires
    // `file-open`, so without this the one note the user is actually looking at
    // is the one note that does not collaborate until they switch away and back.
    const active = this.plugin.app.workspace.getActiveFile();
    if (active !== null && this.bindsNow(active.path)) {
      void this.session.open(active.path);
    }

    // Last, so it lands on top of the first-sync modal rather than under it, and
    // never on a client that failed to start.
    await this.warnIfAttachmentsLandOutside();
  }

  /**
   * Without this warning, attachments in a shared note fail silently on a default
   * install.
   *
   * ShadowLink shares one folder, while Obsidian's "Default location for new
   * attachments" is vault-global and defaults to the vault root. So the first image
   * the user drags into a shared note is written outside the share, never
   * published, and a broken embed for every peer. The sync engine cannot fix that,
   * since the file really is outside the shared folder, so the remedy is to say so
   * once, name the setting, and let them dismiss it.
   *
   * Checked on every start, not only on a first join, because the share root can
   * move and the vault setting can change under it. Dismissing bounds it, and a
   * user who fixes the setting stops seeing it without dismissing anything.
   */
  private async warnIfAttachmentsLandOutside(): Promise<void> {
    if (this.plugin.settings.attachmentFolderWarningDismissed) return;
    const folder = attachmentFolderSetting(this.plugin.app);
    if (attachmentsLandInsideShare(folder, this.shareRoot)) return;

    const answer = await warnAttachmentFolder(
      this.plugin.app, this.shareRoot, folder ?? '',
    );
    if (answer !== 'dismiss') return;
    this.plugin.settings.attachmentFolderWarningDismissed = true;
    await this.plugin.saveSettings();
  }

  /**
   * Two questions, on purpose.
   *
   * `pendingCount()` is the status bar's number and excludes parked entries (an
   * empty note, a `.md` file that is not text), because no upload is owed for them
   * and waiting changes nothing. The drain must still reach them, and nothing else
   * will: `VaultWatcher.onModify` returns early for a note, so this interval is the
   * only periodic drain in the plugin.
   *
   * `repark()` is a `stat` per parked entry, usually none, rather than a full pass:
   * an idle vault holding one permanently empty note would otherwise pay a tree
   * derivation and a stat per attachment every 30 seconds for ever.
   */
  private async drainTick(): Promise<void> {
    if (this.queue.pendingCount() > 0 || this.reconciler.fetchFailure !== null) {
      this.scheduleReconcile('retry');
      return;
    }
    if (await this.queue.repark()) this.scheduleReconcile('retry');
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.clearTimer('reconcile');
    this.clearTimer('snapshot');
    if (this.retryTimer !== null) {
      clearInterval(this.retryTimer);
      this.retryTimer = null;
    }
    this.watcher.dispose();

    try {
      await this.session.destroy();
    } catch (err) {
      console.error('[ShadowLink] closing the editing session failed', err);
    }
    // The snapshot before the state, and both before the sockets: they are what
    // the next start reads, and neither needs a connection.
    try {
      await this.writeSnapshot();
    } catch (err) {
      console.error('[ShadowLink] writing the tree snapshot failed', err);
    }
    try {
      await this.state.flush();
    } catch (err) {
      console.error('[ShadowLink] writing device state failed', err);
    }
    this.releaseTreeConnected?.();
    this.releaseTreeConnected = null;
    this.releaseRoomFallback?.();
    this.releaseRoomFallback = null;
    try {
      this.treeLink.destroy();
    } catch {
      /* already gone */
    }
    // The port gives its handles back; the registry tears the rooms down, whoever
    // still holds one. Before the link, like the tree's transport: a room
    // unsubscribing from a destroyed socket would run its teardown against an
    // object already emptied.
    this.docs.destroy();
    this.rooms.destroy();
    // After both transports: destroying the link first would take the socket out
    // from under something that is still unsubscribing from it.
    try {
      this.mux.destroy();
    } catch {
      /* already gone */
    }
    try {
      this.tree.doc.destroy();
    } catch {
      /* already gone */
    }
  }

  // ---------------------------------------------------------- vault events

  /**
   * Called from inside `onLayoutReady`, so Obsidian does not replay a `create` for
   * the whole vault.
   */
  registerVaultEvents(): void {
    const plugin = this.plugin;
    const vault = plugin.app.vault;

    plugin.registerEvent(vault.on('create', (file) => {
      void this.guard(this.watcher.onCreate(file.path, kindOf(file)));
    }));
    plugin.registerEvent(vault.on('rename', (file, oldPath) => {
      void this.guard(this.watcher.onRename(file.path, oldPath, kindOf(file)));
    }));
    plugin.registerEvent(vault.on('delete', (file) => {
      this.watcher.onDelete(file.path, kindOf(file));
    }));
    // Only ever about attachments: the handler returns at once for a note, because
    // markdown changes flow through the CRDT, and a second writer under a live
    // yCollab binding would overwrite the whole document for every peer.
    plugin.registerEvent(vault.on('modify', (file) => {
      void this.guard(this.watcher.onModify(file.path));
    }));

    plugin.registerEvent(plugin.app.workspace.on('file-open', (file) => {
      const path = file === null ? null : file.path;
      void this.session.open(path !== null && this.bindsNow(path) ? path : null);
    }));
  }

  // ---------------------------------------------------------- status

  /**
   * What the status bar should say right now: its state. The wording is
   * `statusLine`'s, in `src/ui/format.ts`, because this file imports `obsidian`
   * and nothing in it is reachable from a unit test.
   *
   * Both read-only reasons are polled rather than latched from an event, because
   * one of the two kinds heals by itself: the reconciler re-derives a pause it
   * diagnosed on its own evidence at the top of every pass, so a one-shot listener
   * would keep showing a state that stopped being true several passes ago.
   *
   * `pendingCount()` is every entry the queue will act on by itself, and excludes
   * the ones it parked or blocked: counting those would pin the bar on "syncing…"
   * for as long as the vault holds one empty note.
   *
   * All four attachment buckets go into `syncedStatus`, not just the fetchable
   * one: a file this device cannot fetch is off this disk exactly as a deferred one
   * is, and a local file this device cannot hash has no remedy, so it reaches the
   * tooltip and stops. Passed as a thunk because three of the four branches never
   * look at it.
   *
   * `route` is four current facts, not a state the link holds. A conclusion
   * written onto the link would need the link still talking to be retracted, and
   * a path that goes dark says nothing. So `serverAnswersElsewhere` is a live read
   * of the bridge's probe (`RouteWitness`: a provider that exists and is synced
   * this instant); the counts are the link's own; `condemned` is the verdict, kept
   * only because it is a fact about a message that arrived. `format.ts` composes
   * them. A value recomputed on every poll cannot outlive its evidence.
   *
   * `routeWitness` is null in exactly one case: the user chose the compatibility
   * connection, so there is no bridge, no mux and no route to say anything about.
   *
   * `compatibility` reports the transport that was built, not only the setting.
   * The setting is what the user wants and the transport what they have; the two
   * disagree from the moment the setting changes until the plugin reloads, because
   * it is read once in the constructor. So all three facts go to the bar, and
   * `format.ts` picks the sentence true of them, including that the setting has
   * changed and nothing will until the plugin reloads.
   */
  status(): { text: string; tooltip: string } {
    const now = Date.now();
    this.linkDownSince = this.treeLink.connected ? null : this.linkDownSince ?? now;
    return statusLine({
      paused: this.bootstrap.readOnlyReason ?? this.reconciler.readOnlyReason,
      ready: this.bootstrap.phase === 'ready',
      offline: linkOffline(this.linkDownSince, now),
      attachmentFailure: this.queue.uploadFailure() ?? this.reconciler.fetchFailure,
      busy: this.reconciler.reconciling || this.reconcileRunning
        || this.reconcileTimer !== null,
      pending: this.queue.pendingCount(),
      parked: this.queue.parked(),
      route: {
        serverAnswersElsewhere: this.routeWitness?.serverAnswersElsewhere === true,
        framesIn: this.mux.stats.framesIn,
        framesOut: this.mux.stats.framesOut,
        condemned: this.mux.unsupportedReason !== null,
      },
      compatibility: {
        active: this.compatibilityChosen || this.compatibilityFellBack,
        requested: this.plugin.settings.useCompatibilityConnection,
        chosen: this.compatibilityChosen,
      },
      tooLarge: [...this.mux.roomsTooLarge.keys()]
        .map((room) => this.roomLabel(room))
        .filter((label): label is string | null => label !== undefined),
      synced: () => syncedStatus(
        this.shareRoot,
        this.reconciler.deferredAttachments,
        this.reconciler.tooLargeAttachments,
        this.reconciler.unavailableAttachments,
        blobMemoryCap(),
        this.reconciler.uncheckableAttachments,
      ),
    });
  }

  /**
   * A note room's share-relative path, null for the tree's room, and undefined once
   * the note has been deleted: deleting it is the remedy, and the bar must not go
   * on naming it.
   */
  private roomLabel(room: string): string | null | undefined {
    const id = nodeIdFromRoom(room);
    if (id === null) return null;
    const fields = this.tree.get(id);
    return fields !== null && isLive(fields) ? relPath(fields) : undefined;
  }

  // ---------------------------------------------------------- downloads

  /** Every attachment the last pass decided not to fetch, for the commands and the UI. */
  get deferredAttachments(): readonly DeferredAttachment[] {
    return this.reconciler.deferredAttachments;
  }

  /**
   * The two buckets a download command cannot act on: too large for this device,
   * and gone from the store.
   *
   * Kept apart from `deferredAttachments` all the way to the surface, because
   * every consumer of that list either offers a Download button for it or counts
   * it as fetchable — and both are promises this device cannot keep for these.
   */
  get tooLargeAttachments(): readonly DeferredAttachment[] {
    return this.reconciler.tooLargeAttachments;
  }

  get unavailableAttachments(): readonly DeferredAttachment[] {
    return this.reconciler.unavailableAttachments;
  }

  /**
   * The bucket that is not a download at all.
   *
   * These files are on this disk, but this device cannot hash them, so a change
   * made here cannot be detected and would not be shared, and no command can fix
   * that. It reaches the same surfaces as the other three only so the user
   * is told once, passively, in the place they already look.
   */
  get uncheckableAttachments(): readonly DeferredAttachment[] {
    return this.reconciler.uncheckableAttachments;
  }

  /**
   * The one mechanism behind all three download commands and the embed button:
   * `fetchApproved[id] = true`, then a pass.
   *
   * Approval is persisted before the pass runs, so it survives a reconciler that
   * refuses this pass, a network that is down right now and a restart in between:
   * the user decided once, and a failed fetch must not make them decide again.
   *
   * Nothing here fetches anything itself. The pass owns every rule about what may
   * be written where, and a command that reached around it would be a second
   * writer with none of them.
   */
  async downloadAttachments(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) {
      // Reached only by a caller that asked for nothing; every command has said
      // something more specific by here. It makes no claim about what is
      // downloaded: that answer is `nothingToDownload`'s, which sees the buckets.
      new Notice('ShadowLink: nothing to download.');
      return;
    }
    for (const id of ids) this.state.data.fetchApproved[id] = true;
    await this.state.flush();
    // Asked for by a person, so not held back by a rung an earlier failure charged.
    this.reconciler.retryFetchesNow();
    await this.reconciler.reconcile('sync');

    // Report against what is still deferred, not against what was asked for: the
    // memory cap outranks an approval, so on a phone "download" and "arrived" can
    // be different numbers.
    const stuck = new Set(this.reconciler.deferredAttachments.map((d) => d.id));
    const done = ids.filter((id) => !stuck.has(id)).length;
    new Notice(
      done === ids.length
        ? `ShadowLink downloaded ${done} attachment(s).`
        : `ShadowLink downloaded ${done} of ${ids.length} attachment(s); the rest could not `
          + 'be fetched yet. See the status bar for what is still outstanding.',
    );
  }

  /** For "Download attachments in this note": the fetchable bucket only. */
  deferredInNote(path: string): DeferredAttachment[] {
    return this.inNote(path, this.reconciler.deferredAttachments);
  }

  /**
   * The answer when a download command finds nothing it can fetch.
   *
   * "Every attachment here is already downloaded" is only true when nothing is
   * outstanding, and the too-large and unavailable buckets are outstanding and
   * unfetchable: the cap is tested before an approval is consulted, and the store
   * has answered 404. The first-sync modal sends the user here, so a false answer
   * would contradict it.
   */
  nothingToDownloadHere(): string {
    return this.sayNothing(
      'this workspace',
      this.reconciler.tooLargeAttachments,
      this.reconciler.unavailableAttachments,
      this.reconciler.uncheckableAttachments,
    );
  }

  /** The same answer, scoped to one note's embeds and links. */
  nothingToDownloadInNote(path: string): string {
    return this.sayNothing(
      'this note',
      this.inNote(path, this.reconciler.tooLargeAttachments),
      this.inNote(path, this.reconciler.unavailableAttachments),
      this.inNote(path, this.reconciler.uncheckableAttachments),
    );
  }

  private sayNothing(
    where: string,
    tooLarge: readonly DeferredAttachment[],
    unavailable: readonly DeferredAttachment[],
    uncheckable: readonly DeferredAttachment[],
  ): string {
    return nothingToDownload(
      this.shareRoot, where, tooLarge, unavailable, blobMemoryCap(), uncheckable,
    );
  }

  /**
   * Which of `entries` this note embeds or links to.
   *
   * Obsidian's metadata cache lists an embed whether or not it resolves, and an
   * attachment that is not here never resolves, since there is nothing on disk to
   * resolve to. So the match runs on the link text against a list of paths rather
   * than against a `TFile`, which serves every bucket: three of the four have no
   * file, and the fourth (a local file this device cannot hash) resolves normally.
   */
  private inNote(path: string, entries: readonly DeferredAttachment[]): DeferredAttachment[] {
    if (entries.length === 0) return [];
    const file = this.plugin.app.vault.getFileByPath(path);
    if (file === null) return [];
    const cache = this.plugin.app.metadataCache.getFileCache(file);
    const out = new Map<string, DeferredAttachment>();
    for (const embed of cache?.embeds ?? []) {
      const hit = matchDeferred(embed.link, path, entries);
      if (hit !== null) out.set(hit.id, hit);
    }
    for (const link of cache?.links ?? []) {
      const hit = matchDeferred(link.link, path, entries);
      if (hit !== null) out.set(hit.id, hit);
    }
    return [...out.values()];
  }

  // ---------------------------------------------------------- reconcile driver

  /**
   * Debounced, single-flight, and dirty-looped, so a trigger that lands mid-pass
   * is answered by another pass rather than lost.
   *
   * The reconciler has its own single-flight too; this one exists so that a burst
   * of vault events collapses into one pass instead of a queue of refusals.
   */
  scheduleReconcile(cause: ReconcileCause): void {
    if (this.disposed) return;
    // 'bootstrap' outranks everything: it is the only cause that suppresses the
    // mount guard, and a later trigger must not downgrade it.
    if (cause === 'bootstrap' || this.nextCause !== 'bootstrap') this.nextCause = cause;
    if (this.reconcileTimer !== null) return;
    this.reconcileTimer = setTimeout(() => {
      this.reconcileTimer = null;
      void this.runReconcile();
    }, RECONCILE_DEBOUNCE_MS);
  }

  private async runReconcile(): Promise<void> {
    // No pass until the bootstrap is ready: the first sync is not confirmed yet,
    // or sync is paused. The bootstrap pass covers what arrived meanwhile.
    if (this.bootstrap.phase !== 'ready') return;
    if (this.reconcileRunning) {
      this.reconcileDirty = true;
      return;
    }
    this.reconcileRunning = true;
    try {
      do {
        this.reconcileDirty = false;
        const cause = this.nextCause;
        this.nextCause = 'sync';
        await this.reconciler.reconcile(cause);
      } while (this.reconcileDirty && !this.disposed);
    } catch (err) {
      // A pass that threw must not wedge the driver for the rest of the session.
      // The reconciler contains its own per-item failures; anything that escapes
      // it is a defect and is surfaced rather than swallowed.
      console.error('[ShadowLink] reconcile pass failed', err);
    } finally {
      this.reconcileRunning = false;
    }
  }

  // ---------------------------------------------------------- reconnect

  private onReconnect(): void {
    if (this.disposed || !this.booted) return;
    this.reconnectChain = this.reconnectChain.then(async () => {
      if (this.disposed) return;
      try {
        await this.bootstrap.onReconnect();
      } catch (err) {
        console.error('[ShadowLink] reconnect failed', err);
      }
      this.retryNow();
    });
  }

  /** Every upload and download that is backing off is due now, and a pass is asked for. */
  retryNow(): void {
    if (this.disposed || this.bootstrap.phase !== 'ready') return;
    this.queue.retryNow();
    this.reconciler.retryFetchesNow();
    if (this.queue.pendingCount() > 0 || this.reconciler.fetchFailure !== null) {
      this.scheduleReconcile('retry');
    }
  }

  // ---------------------------------------------------------- tree snapshot

  private scheduleSnapshot(): void {
    if (this.disposed || this.snapshotTimer !== null) return;
    this.snapshotTimer = setTimeout(() => {
      this.snapshotTimer = null;
      void this.writeSnapshot();
    }, TREE_SNAPSHOT_DEBOUNCE_MS);
  }

  private async writeSnapshot(): Promise<void> {
    const workspaceId = this.plugin.settings.share.workspaceId;
    if (workspaceId === '') return;
    try {
      await this.statePort.writeBinary(treeSnapshotKey(workspaceId), this.tree.encodeState());
    } catch (err) {
      // The offline baseline is an optimization and a recovery aid, never a
      // precondition: the server's copy is authoritative and the bootstrap syncs it.
      console.error('[ShadowLink] tree snapshot could not be written', err);
    }
  }

  // ---------------------------------------------------------- helpers

  /**
   * A move of the shared folder, made durable.
   *
   * The watcher and the editing session both read `shareRoot` fresh, so they
   * follow immediately. `Reconciler`, `Deletions` and `Bootstrap` each captured
   * the root at construction — deliberately, since a mid-pass change of mount
   * would be far worse than a stale one — so the move is only fully applied after
   * a reload, and the user is told so rather than left to discover it.
   */
  private async moveShareRoot(next: string): Promise<void> {
    const target = normalizePath(next).replace(/\/+$/, '');
    if (target === this.shareRoot) return;
    this.shareRoot = target;
    this.plugin.settings.share.sharedFolder = target;
    await this.plugin.saveSettings();
    new Notice(
      `ShadowLink is now watching "${target}". Reload the plugin to finish moving `
      + 'the shared folder.',
    );
  }

  /** A markdown file inside the share — the only thing an editing session applies to. */
  private isSharedNote(path: string): boolean {
    if (this.shareRoot === '') return false;
    if (!path.toLowerCase().endsWith('.md')) return false;
    return path.startsWith(`${this.shareRoot}/`);
  }

  /**
   * A shared note, once the first sync has run. Before that, or after it was cancelled,
   * binding one can replace the file with the workspace's copy.
   */
  private bindsNow(path: string): boolean {
    return this.bootstrap.phase === 'ready' && this.isSharedNote(path);
  }

  /** One failing handler must never take the event pipeline down with it. */
  private guard(work: Promise<void>): Promise<void> {
    return work.catch((err) => {
      console.error('[ShadowLink] a vault event handler failed', err);
    });
  }

  private clearTimer(which: 'reconcile' | 'snapshot'): void {
    const timer = which === 'reconcile' ? this.reconcileTimer : this.snapshotTimer;
    if (timer !== null) clearTimeout(timer);
    if (which === 'reconcile') this.reconcileTimer = null;
    else this.snapshotTimer = null;
  }
}

// ============================================================ the plugin

export default class ShadowLinkPlugin extends Plugin {
  settings: ShadowLinkSettings = { ...DEFAULT_SETTINGS };

  /**
   * The CM6 mount, created here and registered once.
   *
   * It has to outlive any single session: `registerEditorExtension` is what puts
   * the compartment into every editor, and reconfiguring that one compartment in
   * place is what makes a rename of an open note invisible to the collaboration
   * session. Registering a second one would leave the first still installed and
   * holding a stale binding.
   */
  readonly editorBinding: CodeMirrorBinding = new CodeMirrorBinding(
    (path) => this.viewFor(path),
    (cm) => this.copiesOf(cm),
  );

  private runtime: SyncRuntime | null = null;
  private statusEl: HTMLElement | null = null;
  private statusTimer: ReturnType<typeof setInterval> | null = null;
  private settingsRetryTimer: ReturnType<typeof setTimeout> | null = null;

  async onload(): Promise<void> {
    await this.loadSettings();
    this.addSettingTab(new SettingsTab(this.app, this));
    this.registerEditorExtension(this.editorBinding.editorExtension());

    // This command is why permanent local divergence is acceptable, and the
    // first-sync dialog names it. Registered in `onload`, not with the runtime, so
    // it exists (and can say why it does nothing) even when the share is not
    // configured or sync failed to start.
    this.addCommand({
      id: 'resolve-kept-files',
      name: 'Resolve kept files',
      callback: () => { void this.resolveKeptFiles(); },
    });

    // Three ways to ask for a deferred attachment, one mechanism behind them
    // (`fetchApproved[id] = true`, then a pass). Three because "the picture in
    // front of me", "everything" and "these ones" are different questions, and
    // offering only the middle one makes the answer to the first "download 3 GB".
    this.addCommand({
      id: 'download-attachments-in-note',
      name: 'Download attachments in this note',
      callback: () => { void this.downloadInActiveNote(); },
    });
    this.addCommand({
      id: 'download-all-attachments',
      name: 'Download all attachments',
      callback: () => { void this.downloadAllAttachments(); },
    });
    this.addCommand({
      id: 'download-attachments',
      name: 'Download attachments',
      callback: () => { void this.chooseAttachmentsToDownload(); },
    });

    // The compatibility connection, reachable without going through settings: the
    // same persisted boolean the settings toggle writes. The status bar names this
    // state mid-session, and a fix the user has to go hunting for is one most
    // users never find.
    this.addCommand({
      id: 'toggle-compatibility-connection',
      name: 'Use the compatibility connection (toggle)',
      callback: () => { void this.toggleCompatibilityConnection(); },
    });

    // The embed's download button. Registered once, in `onload`, for the same
    // reason as the editor extension: it has to outlive any single runtime, and it
    // reads the runtime through a closure so a share that starts later still gets
    // it. With no runtime it finds nothing deferred and does nothing at all.
    this.registerMarkdownPostProcessor(deferredEmbedProcessor({
      deferred: () => this.runtime?.deferredAttachments ?? [],
      download: (id) => { void this.downloadAttachments([id]); },
    }));

    this.statusEl = this.addStatusBarItem();
    this.setStatus('ShadowLink: starting…', 'ShadowLink is waiting for the workspace to load.');

    // Registering the vault handlers any earlier makes Obsidian replay a `create`
    // for every file already in the vault.
    this.app.workspace.onLayoutReady(() => { void this.startSync(); });
  }

  async onunload(): Promise<void> {
    if (this.statusTimer !== null) {
      clearInterval(this.statusTimer);
      this.statusTimer = null;
    }
    if (this.settingsRetryTimer !== null) {
      clearTimeout(this.settingsRetryTimer);
      this.settingsRetryTimer = null;
    }
    const runtime = this.runtime;
    this.runtime = null;
    if (runtime !== null) await runtime.dispose();
  }

  async loadSettings(): Promise<void> {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    this.settings.share = Object.assign({}, DEFAULT_SETTINGS.share, this.settings.share);
    // Minted once and then never again: the device-state file is only trusted
    // when it names this exact id, so regenerating it would cold-start the
    // client on every launch.
    if (this.settings.deviceId === '') {
      this.settings.deviceId = newDeviceId();
      await this.saveSettings();
    }
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  /**
   * The server URL, the key or the workspace was saved: whoever changed it may
   * have fixed what uploads and downloads were failing on, so nothing waits out
   * its rung once the typing stops.
   */
  shareSettingSaved(): void {
    if (this.settingsRetryTimer !== null) clearTimeout(this.settingsRetryTimer);
    this.settingsRetryTimer = setTimeout(() => {
      this.settingsRetryTimer = null;
      this.runtime?.retryNow();
    }, SETTINGS_RETRY_DEBOUNCE_MS);
  }

  /** True once the share is fully configured; the settings tab reads it. */
  get configured(): boolean {
    const share = this.settings.share;
    return share.serverUrl !== '' && share.serverKey !== ''
      && share.workspaceId !== '' && share.sharedFolder !== '';
  }

  // ---------------------------------------------------------- start

  private async startSync(): Promise<void> {
    if (!this.configured) {
      this.setStatus(
        'ShadowLink: not configured',
        'Set the server, workspace and shared folder in ShadowLink\'s settings.',
      );
      return;
    }

    const runtime = new SyncRuntime(this, this.settings.deviceId);
    this.runtime = runtime;
    // Registered before the bootstrap is awaited, on purpose: while
    // `phase !== 'ready'` the handlers queue rather than drop, and bootstrap's
    // last step replays the queue through them.
    runtime.registerVaultEvents();

    this.statusTimer = setInterval(() => { this.refreshStatus(); }, STATUS_POLL_MS);
    this.refreshStatus();

    await runtime.start();
    this.refreshStatus();
  }

  // ---------------------------------------------------------- commands

  /**
   * Delegated to the runtime, which owns the state the answer changes.
   *
   * Without a runtime there is nothing to list and nothing that could act on an
   * answer, so the command says so rather than opening an empty window: the
   * declines live in device state, which only a configured, started share reads.
   */
  private async resolveKeptFiles(): Promise<void> {
    const runtime = this.runtime;
    if (runtime === null) {
      new Notice('ShadowLink is not running in this vault. Check its settings and reload it.');
      return;
    }
    try {
      await runtime.resolveKeptFiles();
    } catch (err) {
      console.error('[ShadowLink] resolving kept files failed', err);
      new Notice('ShadowLink could not finish sharing those files. See the console.');
    }
  }

  // ---------------------------------------------------------- download commands

  /** The active note's unresolved attachment embeds — the picture in front of you. */
  private async downloadInActiveNote(): Promise<void> {
    const runtime = this.runtime;
    if (runtime === null) return this.notRunning();
    const file = this.app.workspace.getActiveFile();
    if (file === null) {
      new Notice('ShadowLink: open a note first.');
      return;
    }
    const wanted = runtime.deferredInNote(file.path);
    if (wanted.length === 0) {
      new Notice(runtime.nothingToDownloadInNote(file.path));
      return;
    }
    await this.downloadAttachments(wanted.map((d) => d.id));
  }

  /**
   * Everything, sizes and all.
   *
   * The total goes in the Notice rather than in a confirmation dialog: this command
   * only exists because the user went looking for it, and asking "are you sure" after
   * somebody typed the words "download all attachments" is a dialog that teaches
   * people to dismiss dialogs.
   */
  private async downloadAllAttachments(): Promise<void> {
    const runtime = this.runtime;
    if (runtime === null) return this.notRunning();
    const entries = runtime.deferredAttachments;
    if (entries.length === 0) {
      new Notice(runtime.nothingToDownloadHere());
      return;
    }
    const bytes = entries.reduce((sum, d) => sum + d.bytes, 0);
    new Notice(`ShadowLink is downloading ${entries.length} attachment(s) (${formatBytes(bytes)})…`);
    await this.downloadAttachments(entries.map((d) => d.id));
  }

  /** The per-item list: names, sizes, and a toggle each. */
  private async chooseAttachmentsToDownload(): Promise<void> {
    const runtime = this.runtime;
    if (runtime === null) return this.notRunning();
    const entries = runtime.deferredAttachments;
    if (entries.length === 0) {
      new Notice(runtime.nothingToDownloadHere());
      return;
    }
    const chosen = await chooseAttachments(this.app, entries);
    if (chosen.length === 0) return;                       // dismissing downloads nothing
    await this.downloadAttachments(chosen);
  }

  private async downloadAttachments(ids: readonly string[]): Promise<void> {
    const runtime = this.runtime;
    if (runtime === null) return this.notRunning();
    try {
      await runtime.downloadAttachments(ids);
    } catch (err) {
      console.error('[ShadowLink] downloading attachments failed', err);
      new Notice('ShadowLink could not download those attachments. See the console.');
    }
  }

  private notRunning(): void {
    new Notice('ShadowLink is not running in this vault. Check its settings and reload it.');
  }

  // ---------------------------------------------------------- compatibility connection

  /**
   * Flip the compatibility connection and say what happens next.
   *
   * It persists and does not latch: nothing in the plugin writes this value, only
   * the user does, from this command or the settings toggle, and either undoes
   * the other. The transport is chosen once, when the runtime starts, so the
   * Notice names the reload rather than pretending the socket swapped underneath
   * the vault.
   *
   * Registered in `onload`, so it can be found from the palette when the status
   * bar says nothing is coming back, even with no runtime and no configured share.
   */
  private async toggleCompatibilityConnection(): Promise<void> {
    const next = !this.settings.useCompatibilityConnection;
    this.settings.useCompatibilityConnection = next;
    await this.saveSettings();
    new Notice(
      next
        ? 'ShadowLink will use the compatibility connection. Reload the plugin to apply it. '
          + 'Notes you have not opened will stay out of date until you open them.'
        : 'ShadowLink will use the multiplexed connection again. Reload the plugin to apply it.',
      15_000,
    );
  }

  // ---------------------------------------------------------- status bar

  private refreshStatus(): void {
    const runtime = this.runtime;
    if (runtime === null) return;
    const status = runtime.status();
    this.setStatus(status.text, status.tooltip);
  }

  private setStatus(text: string, tooltip: string): void {
    const el = this.statusEl;
    if (el === null) return;
    el.setText(text);
    el.setAttribute('aria-label', tooltip);
    el.setAttribute('title', tooltip);
  }

  // ---------------------------------------------------------- editor lookup

  /**
   * The CM6 view of the leaf whose file is `path`, not the active view.
   *
   * When the reconciler renames an open note, the leaf keeps the same `TFile` and
   * no `file-open` fires; a lookup through the active view would resolve to
   * whatever the user happens to be looking at, and mount one note's document into
   * another note's editor.
   */
  private viewFor(path: string): EditorView | null {
    const found: EditorView[] = [];
    this.app.workspace.iterateAllLeaves((leaf) => {
      if (found.length > 0) return;
      const view = leaf.view;
      if (!(view instanceof MarkdownView)) return;
      if (view.file === null || view.file.path !== path) return;
      const cm = (view.editor as unknown as { cm?: EditorView }).cm;
      if (cm !== undefined) found.push(cm);
    });
    return found.length > 0 ? found[0] : null;
  }

  /** The other CM6 views showing the file `cm` shows: the panes of a split note. */
  private copiesOf(cm: EditorView): EditorView[] {
    let file: TFile | null = null;
    const views: Array<{ file: TFile; cm: EditorView }> = [];
    this.app.workspace.iterateAllLeaves((leaf) => {
      const view = leaf.view;
      if (!(view instanceof MarkdownView) || view.file === null) return;
      const other = (view.editor as unknown as { cm?: EditorView } | undefined)?.cm;
      if (other === undefined) return;
      if (other === cm) file = view.file;
      else views.push({ file: view.file, cm: other });
    });
    return file === null ? [] : views.filter((v) => v.file === file).map((v) => v.cm);
  }
}
