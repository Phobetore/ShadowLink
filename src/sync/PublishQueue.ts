// src/sync/PublishQueue.ts
// Content publication: the step that puts a local note's first bytes into its
// content document and then marks the node published.
//
// This is the only writer of a content doc's initial state outside an editing
// session, and a mistake here is not recoverable by a later pass, so these rules
// shape everything below.
//
// Only the creator publishes. Two devices seeding one content doc do not
// conflict: their inserts are disjoint Yjs items, so the merge keeps both and
// every peer's note holds the text twice. `owned[id]` is therefore checked when
// the entry is queued and again when it is drained, and a doc that already holds
// text is left as it is.
//
// Never seed a doc that has not been proven synced. `openHeadless` reports
// whether a genuine provider sync happened; a timeout reports an empty document
// that is not empty on the server, and seeding into it doubles the text on
// reconnect. An unsynced doc is a retry, never a publish.
//
// Confirm, then advance. `s` and `contentHash` both assert "the workspace holds
// this content now", so they are written only after `flush` has confirmed the
// round trip. A node whose `s` is set is never offered for publication again by
// anybody, so a premature `s` is permanent content loss, not a retry.
//
// An empty document is not content. A flush of an empty doc confirms nothing,
// and `s` is the whole definition of "published", so setting it makes every peer
// materialize a 0-byte file on the canonical path, and deleting that file by hand
// writes a tombstone that propagates. Obsidian's "New note" is a 0-byte file, so
// this is the ordinary state of a note until its author types. The node stays,
// peers list it as pending, and the entry stays queued until its first byte lands.
//
// `publishBlobOne` publishes an attachment's bytes into the content-addressed
// store instead of a note's text into a content doc. The same rules apply in a
// different shape:
//
//  * Confirm becomes "upload, then ask again". `put` resolving true is the
//    client's own account of a round trip; only a fresh `has()` is the store's.
//    `s` and `b` are written together, in one transaction, after that answer.
//  * The bytes must have settled first. Two `stat`s separated by
//    ATTACHMENT_SETTLE_MS must agree on size and mtime, because Obsidian fires
//    `create` when a file appears rather than when it is complete.
//  * A file that can never be published (over the device's memory cap or the
//    server's) is retracted rather than left pending for ever on every peer. On a
//    first publish the node is tombstoned, the path is recorded in `oversized`,
//    the user is told once, and the file is left where they put it: not moved,
//    not deleted, and unbound, so no deletion pass can take it for a file a
//    tombstone may remove. On a node that is already published the new bytes are
//    refused and the node is left alone: peers hold that file, and a tombstone
//    would be a remote delete of the last good version.
//
// Failure policy: an entry is never silently dropped. Every failure charges one
// step of the backoff ladder, the entry stays `pending`, and the ladder lives in
// device state, so a laptop that sleeps mid-queue resumes where it stopped. An
// entry past the end of the ladder is surfaced through `stalled()` and still
// retried.
//
// No `obsidian` import, no node builtins.

import {
  ATTACHMENT_SETTLE_MS,
  BLOB_PUBLISH_CONCURRENCY,
  PUBLISH_BACKOFF_MS,
  PUBLISH_CONCURRENCY,
  UPLOAD_FAILURES_BEFORE_NOTICE,
} from '../tree/constants.ts';
import {
  fold, formatBlobRef, hashOf, hashOfBytes, isLive, parseBlobRef,
} from '../tree/paths.ts';
import type { TreeDoc } from '../tree/TreeDoc.ts';
import type { NodeFields } from '../tree/types.ts';
import {
  BlobQuotaExceeded, BlobTooLarge, BlobTransport, blobFailureReason,
  type BlobPort, type BlobPresence,
} from './BlobPort.ts';
import type { DeviceState, PublishEntry } from './DeviceState.ts';
import type { DocHandle, DocPort } from './DocPort.ts';
import { publishVerdict } from './FetchPolicy.ts';
import { RetryLater } from './Reconciler.ts';
import type { VaultPort } from './VaultPort.ts';

// ============================================================ public surface

/**
 * Why a pending entry is not work.
 *
 * Each is worded differently to the user because each calls for something
 * different: `'empty'` ends when the author types, `'empty-attachment'` when
 * something writes bytes into the file, `'not-text'` when somebody renames it,
 * `'unbound'` when the file appears on this device at all. None of them ends by
 * waiting, which is why none of them is "waiting to upload".
 *
 * `'unbound'` is never recorded by a drain. It is what `parked()` reports for an
 * entry whose node is still live but has no materialized path, where there is no
 * file on this device to type into, write bytes into or rename. The entry keeps
 * the reason that parked it, so once a path appears `repark` applies that
 * reason's own rule.
 */
export type ParkReason = 'empty' | 'empty-attachment' | 'not-text' | 'unbound';

export interface PublishQueueDeps {
  docs: DocPort;
  vault: VaultPort;
  /** The attachment store. Attachments are the only user of it here. */
  blobs: BlobPort;
  state: DeviceState;
  /** Written only to set `s` on a node whose content is confirmed published. */
  tree: TreeDoc;
  /**
   * The nodeId currently bound in an editor, or null. That note is the editing
   * session's to write. Read per item.
   */
  openNodeId: () => string | null;
  now?: () => number;
  concurrency?: number;
  /** Attachment publishes get their own, smaller pool. */
  blobConcurrency?: number;
  backoff?: number[];
  /** This device's display name, written to a retracted node's `xb`. Display only. */
  displayName?: string;
  /** Told once when a file is too large to share. */
  notice?: (msg: string) => void;
  /**
   * Whether the tree's connection is up. No attachment is sent while it is down,
   * and nothing is announced: the reconnect makes the queue due again. Absent
   * means always up.
   */
  online?: () => boolean;
  /**
   * The largest attachment this device will hold in memory. Injected as a
   * plain number so the engine never has to ask Obsidian what platform it is on.
   */
  memoryCapBytes: () => number;
  /** Injected only by tests, which need the settle window to be deterministic. */
  settleMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export class PublishQueue {
  private readonly deps: PublishQueueDeps;
  private readonly now: () => number;
  private readonly concurrency: number;
  private readonly blobConcurrency: number;
  private readonly backoff: number[];
  private readonly settleMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  /** In flight, so a re-entrant `drain()` joins the running one. */
  private draining: Promise<void> | null = null;

  /** Last error per still-pending id. Diagnostics only; never drives control flow. */
  private readonly errors = new Map<string, unknown>();

  /**
   * Nodes whose file turned out not to be text, so the Notice is shown once
   * rather than on every drain. The refusal itself is recomputed every time: this
   * set only governs how loud it is.
   */
  private readonly seedRefused = new Set<string>();

  /**
   * Nodes the last drain refused for a reason only the user's file can change.
   *
   * Refusing is not failing: the entry stays `pending` and no rung of the ladder
   * is charged. It has to stay, because nothing else re-offers a note:
   * `VaultWatcher.onModify` returns early for one, so the periodic retry is how
   * an empty note publishes itself after the first keystroke.
   *
   * But such an entry is not work, so `pendingCount()` (the status bar's
   * "N file(s) waiting to upload") excludes it. Counted, one permanently empty
   * note would keep the bar on "syncing…" for the life of the vault, since
   * publish entries are never pruned.
   *
   * In memory, and re-decided by every drain rather than persisted: it is a
   * conclusion about a file, and it goes stale the moment the file changes.
   *
   * A note deferred because the user has it open is "not now", not "not ever":
   * it is not parked and stays counted.
   */
  private readonly parkedNodes = new Map<string, ParkReason>();

  /**
   * What the file looked like when it was parked, so `repark` can tell whether
   * it has moved without running a whole pass.
   */
  private readonly parkedStat = new Map<string, { bytes: number; mtime?: number }>();

  /**
   * Pending entries nothing can lift, and why: a dead node, a node this device
   * does not own, an attachment deleted before it published.
   *
   * None of these is a failure, so none charges a rung and the entry stays
   * `pending`; none is work either, so `pendingCount()` does not count it. With
   * no rung charged `stalled()` would not show them, so the reason is kept here
   * and in `errors` for diagnostics.
   *
   * In memory and re-decided by every drain, like the park: it is a conclusion
   * about the tree and the state file, and goes stale when either moves. `repark`
   * re-asks it too, so the periodic tick notices ownership arriving without
   * waiting for some other note to create work.
   *
   * Not the status bar's business: `parked()` reaches the tooltip because the
   * user can do something, and there is nothing to say about a note that no
   * longer exists beyond not claiming to be uploading it.
   */
  private readonly blockedNodes = new Map<string, string>();

  /**
   * The server's per-file ceiling, once this session has managed to ask for it.
   *
   * Cached rather than re-fetched per item, and never cached as a failure:
   * `limits()` throws on transport, and an unknown ceiling must never be treated
   * as a small one, which would retract a publishable file because the network
   * blinked. Until it is known only the device cap applies, and an over-limit
   * upload comes back as a 413 refusal, which is a backoff.
   */
  private serverMaxBytes: number | null = null;

  /** Whether the user has been told about the uploads that are failing right now. */
  private uploadFailureAnnounced = false;

  constructor(deps: PublishQueueDeps) {
    this.deps = deps;
    this.now = deps.now ?? ((): number => Date.now());
    this.concurrency = Math.max(1, deps.concurrency ?? PUBLISH_CONCURRENCY);
    this.blobConcurrency = Math.max(1, deps.blobConcurrency ?? BLOB_PUBLISH_CONCURRENCY);
    // Copied, so a caller's array cannot be mutated underneath a running drain.
    const ladder = deps.backoff ?? PUBLISH_BACKOFF_MS;
    this.backoff = ladder.length > 0 ? [...ladder] : [0];
    this.settleMs = deps.settleMs ?? ATTACHMENT_SETTLE_MS;
    this.sleep = deps.sleep ?? ((ms) => new Promise<void>((r) => { setTimeout(r, ms); }));
  }

  /**
   * Queue a node for publication.
   *
   * A node this device does not own is refused here rather than accepted and
   * dropped later: no entry means nothing for a later restart to find and act
   * on. An existing entry is left untouched: re-queueing must not reset a
   * backoff, or a caller that enqueues on every reconcile pass defeats the
   * ladder.
   */
  enqueue(nodeId: string): void {
    const data = this.deps.state.data;
    if (data.owned[nodeId] !== true) return;
    if (data.publish[nodeId] !== undefined) return;
    data.publish[nodeId] = { state: 'pending', attempts: 0, nextAt: 0 };
    this.deps.state.schedulePersist();
  }

  /**
   * Repeatable admission. Markdown publication is one-shot, so `enqueue` refuses
   * a node that already has an entry; an attachment's bytes can change, so the
   * same node has to be admissible again, but only for content it has not
   * already been queued for.
   *
   * `intent` is the sha256 of the bytes this entry is meant to publish. A matching
   * intent is a no-op whether the entry is pending or done, so a caller that
   * requeues on every reconcile pass cannot defeat the backoff ladder or
   * re-publish what is already published. Anything else (new bytes, or an entry
   * from the markdown path with no intent) restarts the ladder, because it is new
   * work.
   *
   * No ownership test here on purpose: an attachment's first publish is
   * creator-only and a replace is not, so that decision belongs where the node's
   * state can be read.
   */
  requeue(nodeId: string, intent: string): void {
    const data = this.deps.state.data;
    const entry = data.publish[nodeId];
    if (entry !== undefined && entry.intent === intent) return;
    data.publish[nodeId] = { state: 'pending', attempts: 0, nextAt: 0, intent };
    // New bytes: whatever the last drain refused was about the old ones, so the
    // entry counts as work again now rather than at the next drain.
    this.unpark(nodeId);
    this.deps.state.schedulePersist();
  }

  /**
   * Entries still owed work by this device, whether or not they are due yet.
   *
   * The status bar's number, and therefore a promise: each is a file that will be
   * uploaded without the user doing anything. Parked and blocked entries are
   * not, so they are excluded here and reported by `parked()` and `blocked()`.
   */
  pendingCount(): number {
    let n = 0;
    for (const [id, entry] of Object.entries(this.deps.state.data.publish)) {
      if (entry.state !== 'pending') continue;
      if (this.parkedNodes.has(id) || this.blockedNodes.has(id)) continue;
      n += 1;
    }
    return n;
  }

  /**
   * Pending ids the last drain found nothing could ever lift, with the reason.
   *
   * Diagnostics, not the status bar: unlike a parked entry there is nothing for
   * the user to do. These stop being counted without becoming invisible; each
   * also carries a `lastError`.
   */
  blocked(): Array<{ id: string; reason: string }> {
    const out: Array<{ id: string; reason: string }> = [];
    for (const [id, reason] of this.blockedNodes) {
      if (this.deps.state.data.publish[id]?.state === 'pending') out.push({ id, reason });
    }
    return out.sort((a, b) => compare(a.id, b.id));
  }

  /**
   * Pending ids the last drain refused over the state of the file itself: an
   * empty note or attachment, or a `.md` node whose bytes are not text.
   *
   * They are still retried; this keeps them visible while they are out of
   * `pendingCount()`. The reason travels with them because the status bar words
   * each case differently: "it will be shared as soon as you type in it" and
   * "rename it to share it" are different instructions, and neither is "waiting
   * to upload".
   *
   * An entry with no materialized path is reported as `'unbound'`, whatever
   * parked it: every other reason names something about a file on this device,
   * and there is none (the binding went while the node stayed live, and `repark`
   * keeps it parked because the file may come back). The stored reason is kept,
   * so once a path reappears `repark` asks that reason's own question.
   */
  parked(): Array<{ id: string; reason: ParkReason }> {
    const out: Array<{ id: string; reason: ParkReason }> = [];
    for (const [id, reason] of this.parkedNodes) {
      if (this.deps.state.data.publish[id]?.state !== 'pending') continue;
      const path = this.deps.state.data.materialized[id];
      out.push({ id, reason: path === undefined || path === '' ? 'unbound' : reason });
    }
    return out.sort((a, b) => compare(a.id, b.id));
  }

  /**
   * Ask, cheaply, whether any parked entry's file has changed, and unpark it if
   * so; re-ask every blocked entry too. Returns whether anything was unparked or
   * unblocked.
   *
   * The other half of the park. Nothing else re-offers a note
   * (`VaultWatcher.onModify` returns early for one), so `main.ts`'s interval is
   * the only periodic drain, and it asks `pendingCount() > 0`, which leaves
   * parked entries out. Without this second question the drain could never
   * reach them again, and an empty note would never publish after its first
   * keystroke.
   *
   * A `stat` per parked entry, typically none, rather than a full pass, so an
   * idle vault holding one permanently empty note does not pay a tree derivation
   * and a stat per attachment on every tick. A `stat` that cannot answer leaves
   * the entry parked: "could not look" must never become "assume it changed", or
   * an unhappy filesystem becomes a drain that publishes nothing and re-parks on
   * every tick.
   */
  async repark(): Promise<boolean> {
    let woke = false;
    // Blocked entries first. They need no `stat`: every block reason is a fact
    // about the tree or the state file, both in memory. Asking here rather than
    // only in a drain lets the tick notice ownership arriving in a vault where
    // every entry is blocked.
    for (const id of [...this.blockedNodes.keys()]) {
      if (this.deps.state.data.publish[id]?.state !== 'pending') {
        this.blockedNodes.delete(id);
        continue;
      }
      if (this.blockOf(id) !== null) continue;
      this.blockedNodes.delete(id);
      woke = true;
    }
    for (const [id, reason] of [...this.parkedNodes]) {
      if (this.deps.state.data.publish[id]?.state !== 'pending') {
        this.unpark(id);
        continue;
      }
      const path = this.deps.state.data.materialized[id];
      if (path === undefined || path === '') {
        // Nothing to `stat`, but `blockOf` reads only the tree and the state
        // file. A note parked `empty` and then deleted is tombstoned and unbound
        // in a local tree transaction, which no reconcile follows; with nothing
        // else pending no drain runs, so this is where its park is cleared.
        // Otherwise the tooltip would keep asking the user to type into a
        // deleted note. `block()` unparks it and keeps a `lastError`. A node that
        // is still live stays parked: its file may come back.
        const why = this.blockOf(id);
        if (why !== null) this.block(id, why);
        continue;
      }
      let st: Awaited<ReturnType<VaultPort['stat']>>;
      try {
        st = await this.deps.vault.stat(path);
      } catch {
        continue;                                        // could not look: stays parked
      }
      if (st === null) continue;
      const was = this.parkedStat.get(id);
      // An empty note or attachment needs a byte in it; a file that is not text
      // needs to have been rewritten, and only its size and mtime can say so
      // from out here.
      const moved = reason === 'not-text'
        ? was === undefined || st.bytes !== was.bytes || st.mtime !== was.mtime
        : st.bytes > 0;
      if (!moved) continue;
      this.unpark(id);
      woke = true;
    }
    return woke;
  }

  /**
   * Pending ids that have exhausted the ladder and are retrying at its last rung,
   * so a permanently failing publish appears in diagnostics. They are still
   * retried; this only makes them visible.
   */
  stalled(): string[] {
    const out: string[] = [];
    for (const [id, entry] of Object.entries(this.deps.state.data.publish)) {
      if (entry.state === 'pending' && entry.attempts >= this.backoff.length) out.push(id);
    }
    return out.sort(compare);
  }

  /**
   * What to tell the user about attachments that keep failing to upload, or null.
   * A failure from an earlier session does not count, because its reason is gone.
   */
  uploadFailure(): string | null {
    const failing = Object.entries(this.deps.state.data.publish)
      .filter(([id, entry]) => entry.state === 'pending'
        && entry.attempts >= UPLOAD_FAILURES_BEFORE_NOTICE
        && this.errors.has(id)
        && !this.parkedNodes.has(id) && !this.blockedNodes.has(id)
        && this.deps.tree.get(id)?.k === 'b')
      .map(([id]) => id)
      .sort(compare);
    if (failing.length === 0) return null;
    const others = failing.length > 1 ? ` and ${failing.length - 1} more` : '';
    return `"${this.deps.tree.get(failing[0])?.n}"${others} could not be uploaded: `
      + `${blobFailureReason(this.errors.get(failing[0]))}. Still trying.`;
  }

  /** The server is back, so what failed while it was gone need not wait out its rung. */
  retryNow(): void {
    for (const entry of Object.values(this.deps.state.data.publish)) {
      if (entry.state === 'pending') entry.nextAt = 0;
    }
  }

  /** The most recent error recorded for `nodeId`, for a diagnostics panel. */
  lastError(nodeId: string): unknown {
    return this.errors.get(nodeId);
  }

  /**
   * Close an entry on behalf of the one writer of `s` other than this queue: the
   * editing session, which owns a node it holds open.
   *
   * `publishOne` defers on an open node rather than failing, so the entry stays
   * pending and counted. Once the session has published the note itself, nothing
   * else can tell: the queue may not touch a live document, so it would keep
   * deferring, keep asking for a retry pass, and keep the status bar on "1 file
   * waiting to upload" for as long as the note stays open.
   */
  markPublished(nodeId: string): void {
    if (this.deps.state.data.publish[nodeId] === undefined) return;
    this.markDone(nodeId);
    this.errors.delete(nodeId);
    this.deps.state.schedulePersist();
  }

  /**
   * Publish everything that is pending and due. Called from the reconcile pass,
   * after it has materialized everything.
   *
   * Single-flight: a call arriving while a drain is running joins it instead of
   * starting a second pass over the same entries, which would open every room
   * twice and race two seeds of one document against each other.
   */
  drain(): Promise<void> {
    if (this.draining === null) this.draining = this.runAndClear();
    return this.draining;
  }

  // ============================================================ internals

  private async runAndClear(): Promise<void> {
    try {
      await this.runDrain();
    } finally {
      this.draining = null;
    }
  }

  private async runDrain(): Promise<void> {
    const data = this.deps.state.data;
    const at = this.now();
    const notes: string[] = [];
    const attachments: string[] = [];
    for (const id of Object.keys(data.publish).sort(compare)) {
      const entry = data.publish[id];
      if (entry.state !== 'pending' || entry.nextAt > at) continue;
      // Two lanes, sized separately: a 200 MB video occupying every slot would
      // hold the publication of every note behind it for the whole upload, and
      // the two kinds of work do not contend for the same resource.
      if (this.deps.tree.get(id)?.k === 'b') attachments.push(id);
      else notes.push(id);
    }

    // A fixed pool rather than a chunked batch: one slow room must not hold four
    // slots idle while it finishes.
    const lane = (due: string[], width: number): Array<Promise<void>> => {
      let next = 0;
      const worker = async (): Promise<void> => {
        for (;;) {
          const i = next;
          next += 1;
          if (i >= due.length) return;
          await this.publishOne(due[i]);
        }
      };
      const workers: Array<Promise<void>> = [];
      for (let i = 0; i < Math.min(width, due.length); i++) workers.push(worker());
      return workers;
    };
    await Promise.all([
      ...lane(notes, this.concurrency),
      ...lane(attachments, this.blobConcurrency),
    ]);

    const failure = this.uploadFailure();
    if (failure === null) {
      this.uploadFailureAnnounced = false;
    } else if (!this.uploadFailureAnnounced && this.deps.online?.() !== false) {
      this.deps.notice?.(`ShadowLink: ${failure}`);
      this.uploadFailureAnnounced = true;
    }

    // The ladder is only useful if it survives a restart, so it is written out at
    // the end of every drain rather than left to the debounce.
    try {
      await this.deps.state.flush();
    } catch (err) {
      this.deps.state.lastPersistError = err;
    }
  }

  /** Publish one entry. Never throws: a failure is a backoff, not an abort. */
  private async publishOne(id: string): Promise<void> {
    const state = this.deps.state;
    const data = state.data;
    const entry = data.publish[id];
    if (entry === undefined || entry.state !== 'pending') return;

    // The kind decides which arm runs, and it is read from the tree rather than
    // from the path: `k` is written once at creation and never mutated, so it is
    // the only answer that cannot drift from what every peer sees. An attachment
    // must never reach the markdown arm below: `vault.read` would decode a PNG to
    // lossy UTF-8 and seed the mojibake into a `Y.Text` that is never re-offered.
    const fields = this.deps.tree.get(id);
    if (fields !== null && fields.k === 'b') {
      await this.publishBlobOne(id, fields);
      return;
    }

    // The editing session seeds a note it has open; a second writer under a live
    // yCollab binding would overwrite the whole document. Deferring is not a
    // failure (charging a step would delay the publish for minutes after the user
    // closed the tab), so nothing is touched, not even the disk. This comes before
    // the block check because "not now" outranks any conclusion drawn from a tree
    // the session is writing into.
    if (this.deps.openNodeId() === id) return;

    // Nothing can lift a node that is gone or dead, or one this device does not
    // own. Ownership is re-checked here and not only in `enqueue` because the
    // entry may come from a state file written before ownership was resolved.
    // None of these is a failure, so no rung is charged.
    const why = this.blockOf(id, fields);
    if (why !== null) { this.block(id, why); return; }
    this.unblock(id);

    const path = data.materialized[id];
    if (path === undefined || path === '') {
      // The reconciler has not bound this node to a file yet, or dropped the
      // binding because the file went missing. This comes before `unpark` on
      // purpose: a parked entry whose file has gone stays parked, so it is not
      // counted as an upload for ever and `repark` still handles it.
      this.fail(id, new RetryLater(`no local file is bound to ${id}`));
      return;
    }

    // Past every deferral and the path check, so this attempt will look at the
    // file. The last drain's conclusion about it stops being current here, and
    // is re-established below only if this attempt reaches the same refusal.
    this.unpark(id);

    let handle: DocHandle | null = null;
    try {
      const raw = await this.deps.vault.read(path);
      if (!(await this.roundTrips(id, path, raw))) return;
      this.assertStillAt(id, path);
      const text = toLF(raw);
      const opened = await this.deps.docs.openHeadless(`n_${id}`);
      handle = opened.handle;

      if (!opened.synced) throw new RetryLater(`content doc n_${id} did not sync`);

      const remote = toLF(opened.text);
      if (remote.length === 0 && text.length > 0) {
        const inserted = await this.deps.docs.insertIfEmpty(handle, text);
        if (!inserted) {
          // The doc gained content between the open and the insert. We no longer
          // know what it holds, and guessing would record a contentHash for text
          // that is not there. Retry: the next attempt reads the real remote.
          throw new RetryLater(`content doc n_${id} was seeded concurrently`);
        }
      }

      // Confirm the round trip before writing either watermark.
      if (!(await this.deps.docs.flush(handle))) {
        throw new RetryLater(`content doc n_${id} was not confirmed`);
      }

      // What the workspace is confirmed to hold: the local text where we seeded
      // it, the remote text where a peer had already published. Never the local
      // copy in the second case: the doc was not ours to overwrite.
      const published = remote.length === 0 ? text : remote;

      // An empty document is not content. A confirmed flush of one confirms
      // nothing, and setting `s` would make `Reconciler` write a 0-byte file on
      // every peer's canonical path; deleting it by hand writes a tombstone that
      // reaches everybody, the author included. Obsidian's "New note" is a 0-byte
      // file, so this is every note's state until its author types. Refusing is
      // not failing: no rung is charged and the user is told nothing. The entry
      // is kept so the note is offered again after its first byte, and parked so
      // the status bar does not report an upload that is not owed.
      if (published.length === 0) {
        await this.park(id, 'empty', path);
        return;
      }

      this.deps.tree.patchNode(id, { s: 1 });

      // A base names bytes that are both in the workspace and on this disk, and
      // is recorded only when both are true. When the doc already held a peer's
      // text that differs from this disk's, no such bytes exist. The remote's
      // hash would name a file this disk does not hold; the local's is worse:
      // `Deletions.isProvenNote` would find base and disk agree and let a remote
      // tombstone trash unpublished local work that no peer can give back. So
      // nothing is recorded and any stale base is dropped. Every reader rescues
      // the file when there is no base, and resolving the divergence is the
      // reconciler's job.
      if (published === text) {
        data.contentHash[id] = { sha256: await hashOf(published), len: published.length };
      } else {
        delete data.contentHash[id];
      }
      data.publish[id] = { state: 'done', attempts: 0, nextAt: 0 };
      this.errors.delete(id);
    } catch (err) {
      this.fail(id, err);
    } finally {
      if (handle !== null) this.deps.docs.close(handle);
    }
  }

  /**
   * Did the text just read come from this file, or is it what a UTF-8 decoder
   * made of bytes that are not text?
   *
   * `vault.read` decodes as UTF-8 and every invalid sequence becomes U+FFFD, so a
   * `'f'` node over a PNG yields mojibake that is an ordinary string, and seeding
   * that into a `Y.Text` is irreversible: `s` is never re-offered and no later
   * pass may touch a seeded doc. `publishUntracked` offers any file named `.md`
   * whatever it holds, and a rename that crosses kinds mints an `'f'` node over
   * the bytes of a `.png` on purpose.
   *
   * Comparing the re-encoded length with the file's size is not enough: the
   * decoder collapses a truncated multi-byte sequence into one U+FFFD, so
   * `68 69 20 f0 9f 92` ("hi " and the first three bytes of a four-byte
   * character) re-encodes to exactly six bytes. A file cut mid-emoji is the
   * likeliest way a `.md` arrives corrupted.
   *
   * The decoder emits U+FFFD for every error and for nothing else, so a decode
   * without one is lossless and the bytes are UTF-8. A decode with one is
   * ambiguous (a note may hold U+FFFD on purpose), and only then are the bytes
   * read again with a decoder that refuses rather than replaces.
   *
   * Refusing is not failing: no rung is charged, because a file that is not text
   * will not become text by waiting. The entry stays pending, the reason reaches
   * diagnostics and the user is told once. It is parked like an empty note,
   * because a rename by hand is what fixes it, so there is no upload in progress
   * for the status bar to report.
   *
   * A `stat` or a read that cannot answer is a retry: "could not look" must not
   * become "seed it anyway".
   */
  private async roundTrips(id: string, path: string, raw: string): Promise<boolean> {
    const st = await this.deps.vault.stat(path);
    if (st === null) throw new RetryLater(`${path} is not on disk`);
    if (!raw.includes(REPLACEMENT)) return true;
    // The decode lost something, or the note genuinely contains a replacement
    // character. Nothing in the string can tell those apart; the bytes can.
    const bytes = await this.deps.vault.readBinary(path);
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      return true;
    } catch {
      /* not UTF-8: refused below */
    }

    this.parkedNodes.set(id, 'not-text');
    this.parkedStat.set(id, { bytes: st.bytes, mtime: st.mtime });
    this.errors.set(id, new Error(
      `${path} is ${st.bytes} bytes on disk that are not valid UTF-8 text`,
    ));
    if (!this.seedRefused.has(id)) {
      this.seedRefused.add(id);
      this.deps.notice?.(
        `"${baseOf(path)}" is not a text file, so it is not being shared as a note. `
        + 'Rename it back to its original extension to share it as an attachment.',
      );
    }
    return false;
  }

  /**
   * A pass may move the file while it is being read and put a collaborator's in
   * its place, so what was read is this node's only if the node is still there.
   */
  private assertStillAt(id: string, path: string): void {
    if (this.deps.state.data.materialized[id] !== path) {
      throw new RetryLater(`${path} was moved while it was being read`);
    }
  }

  // ============================================================ attachments

  /**
   * Publish an attachment's bytes. Never throws: like the markdown arm, a failure
   * charges one rung of the ladder and the entry stays pending.
   *
   * The order below is the point, and each step is a refusal to guess: settle
   * before reading, size before allocating, hash what was actually read, ask the
   * store whether it already has it, upload, ask again, and only then write `s`
   * and `b` together.
   */
  private async publishBlobOne(id: string, f: NodeFields): Promise<void> {
    const data = this.deps.state.data;

    // A dead node is never published (the user deleted it, or an earlier attempt
    // retracted it), and the first publish of a live one is creator-only. Neither
    // is a failure, so no rung is charged; `block` keeps either from being
    // counted as an upload in progress.
    const why = this.blockOf(id, f);
    if (why !== null) { this.block(id, why); return; }
    this.unblock(id);
    // Deferred, not failed: an attempt now could only fail and count towards a
    // notice about an outage the bar already reports.
    if (this.deps.online?.() === false) return;

    const path = data.materialized[id];
    if (path === undefined || path === '') {
      this.fail(id, new RetryLater(`no local file is bound to ${id}`));
      return;
    }
    // Open in an editor: defer. Deferring is not failing; charging a rung here
    // would delay the publish for minutes after the user closed the tab.
    if (this.deps.vault.isOpenInLeaf(path)) return;

    try {
      // The settle check. Obsidian fires `create` when a file appears, so the
      // first `stat` may describe a file still being written. Two stats that
      // agree on size and mtime are the cheapest evidence that the writer has
      // finished; publishing between them would put a truncated object in front
      // of every peer, and since the store verifies what it is given, it would
      // be authoritative for good.
      const first = await this.deps.vault.stat(path);
      if (first === null) {                                  // missing is not a delete
        this.fail(id, new RetryLater(`${path} is not on disk`));
        return;
      }
      await this.sleep(this.settleMs);
      const st = await this.deps.vault.stat(path);
      if (st === null || st.bytes !== first.bytes || st.mtime !== first.mtime) {
        this.fail(id, new RetryLater(`${path} is still being written`));
        return;
      }

      // A settled 0-byte file is not a file mid-write: the writer has finished
      // and wrote nothing. There is no object to store and nothing for `b` to
      // name, so publishing it would announce content that does not exist, as
      // an empty note would. Parked like a note: bytes arriving in the file are
      // what fix it, and `repark` sees that with one `stat`.
      if (st.bytes === 0) {
        this.errors.set(id, new Error(`${path} is empty, so there is nothing to share`));
        await this.park(id, 'empty-attachment', path);
        return;
      }

      // Size is decided here, where the bytes have settled, never at create
      // time. Both caps are checked before `readBinary`, so a file too big to
      // hold in memory is never held in memory.
      //
      // Asked twice of the same pure function so the server ceiling is fetched
      // only once the device check has passed: a phone never needs the network
      // to learn it cannot hold a file, and an `await` in a single call's
      // arguments would fetch the ceiling first. A null ceiling skips the server
      // check, so the first call is the device check alone.
      const deviceCap = this.deps.memoryCapBytes();
      let verdict = publishVerdict(st.bytes, deviceCap, null);
      if (verdict === 'ok') verdict = publishVerdict(st.bytes, deviceCap, await this.serverCap());
      if (verdict !== 'ok') {
        this.retract(id, f, path, st.bytes, verdict.cap, verdict.refused);
        return;
      }

      const bytes = await this.deps.vault.readBinary(path);
      if (bytes.length !== st.bytes) {
        // The file changed between the second `stat` and the read. Whatever is on
        // disk now has not settled after all.
        this.fail(id, new RetryLater(`${path} changed while it was being read`));
        return;
      }
      this.assertStillAt(id, path);
      const sha256 = await hashOfBytes(bytes);

      // The tree already names these exact bytes: there is nothing to publish,
      // and re-uploading would be a second upload of an object the store holds.
      const ref = parseBlobRef(f.b);
      if (f.s === 1 && ref !== null && ref.sha256 === sha256) {
        this.recordBlob(id, sha256, st.bytes, st.mtime);
        this.markDone(id, sha256);
        return;
      }

      // `has` throws on transport failure and never answers false for "I could
      // not ask", so a false here means the store does not hold these bytes.
      if (!holds(await this.deps.blobs.has(sha256), bytes.length)) {
        if (!(await this.deps.blobs.put(sha256, bytes))) {
          // A refusal (413 / 507 / 422), not a transport failure: those throw and
          // land in the catch below. The reason is the user's to see.
          //
          // A 413 or 507 drops the remembered server ceiling, as `BlobPort.limits`
          // promises. Otherwise a self-hoster who lowers `MAX_FILE_SIZE_MB`
          // mid-session leaves every over-limit attachment in a silent loop: the
          // old ceiling never triggers a retract (or its Notice), so the whole
          // file is re-read, re-hashed and re-offered on every rung. Only the 413
          // changes a decision; the 507 costs one extra GET per rung of a publish
          // that is failing anyway.
          const err = this.deps.blobs.lastError;
          if (err instanceof BlobTooLarge || err instanceof BlobQuotaExceeded) {
            this.serverMaxBytes = null;
          }
          this.fail(id, this.deps.blobs.lastError);
          return;
        }
      }
      // `put` resolving true is this client's account of a round trip; only a
      // fresh `has` is the store's. Advancing `s` on the first can publish a node
      // against bytes nobody can fetch, permanently, because `s` is never
      // re-offered.
      const confirmed = await this.deps.blobs.has(sha256);
      if (!holds(confirmed, bytes.length)) {
        this.fail(id, confirmed.present
          ? new BlobTransport(`the store answers ${String(confirmed.bytes)} bytes for `
            + `${sha256}, the file has ${bytes.length}`)
          : new RetryLater(`the store did not confirm ${sha256}`));
        return;
      }

      // The empty check again, where `s` is set, so the rule cannot be lost by
      // somebody relaxing a comparison several screens away. The check above is
      // where refusing is cheap, before a read, a hash and a dedup probe. `s` is
      // never re-offered by anybody, so a wrong one is permanent.
      if (bytes.length === 0) {
        this.errors.set(id, new Error(`${path} is empty, so there is nothing to share`));
        await this.park(id, 'empty-attachment', path);
        return;
      }

      // `s` and `b` in one transaction. Split across two, a peer observing the
      // tree between them sees a published node whose reference is absent (or,
      // worse, still names the previous version) and materializes the wrong bytes.
      const parent = f.s === 1 && ref !== null ? ref.sha256 : null;
      const b = formatBlobRef(sha256, bytes.length, parent);
      this.deps.tree.transactLocal(() => { this.deps.tree.patchNode(id, { s: 1, b }); });
      this.recordBlob(id, sha256, bytes.length, st.mtime);
      this.markDone(id, sha256);
      this.errors.delete(id);
    } catch (err) {
      // Transport, an unreadable file, a `stat` that could not look: all of them
      // are "not now", and not one of them touches the tree or the disk.
      this.fail(id, err);
    }
  }

  /**
   * A file that can never be published must not sit in every peer's Pending list
   * for ever, so the node is tombstoned, and the file is left exactly where the
   * user put it.
   *
   * The tombstone is safe only on a first publish: the node was never published,
   * so no peer materialized it and `collectDeletable` skips it. `publishBlobOne`
   * is reachable with `f.s === 1` by design (a replace is admitted from any peer
   * holding the node materialized, and the reconciler requeues a replace on every
   * pass), so the published case goes to `refuseReplace` first: there a
   * tombstone would be a remote delete of the last good version rather than a
   * refusal of the new bytes.
   *
   * Nothing is moved and nothing is removed. The local binding is dropped too:
   * otherwise this device would hold a dead node bound to a real file, which the
   * deletion pass reads as "rescue it into ShadowLink Recovered/", and the user's
   * file would be moved out of the share with its path permanently declined.
   *
   * `oversized` is keyed by folded path and is consulted by `onCreate` and by the
   * reconciler's pass over untracked files, where it self-heals: a later `stat`
   * showing the file has shrunk drops the record and the path is offered again as
   * a fresh node.
   */
  private retract(
    id: string,
    f: NodeFields,
    path: string,
    bytes: number,
    cap: number,
    why: 'server' | 'device',
  ): void {
    if (f.s === 1) {
      this.refuseReplace(id, path, bytes, cap, why);
      return;
    }
    const data = this.deps.state.data;
    this.deps.tree.transactLocal(() => {
      this.deps.tree.patchNode(id, { x: f.g, xa: this.now(), xb: this.deps.displayName });
    });
    data.oversized[fold(path)] = { bytes, cap, why };
    delete data.materialized[id];
    this.markDone(id);
    this.errors.delete(id);
    this.deps.state.schedulePersist();
    this.deps.notice?.(
      `"${baseOf(path)}" is ${mb(bytes)} MB — over the ${mb(cap)} MB limit `
      + `${why === 'server' ? 'this server accepts' : 'this device can handle'}. `
      + 'It is not being shared.',
    );
  }

  /**
   * A size refusal on a node that is already published (a replace).
   *
   * The new bytes are refused; the node is not. Every peer has this file
   * materialized, its bytes still hash to the reference the tree names, and the
   * store still holds them, so a tombstone here would be proven content on the
   * far side and their copy would be trashed, under a notice naming a user who
   * deleted nothing. Worse than a real delete: `retract` writes no `xh`, so
   * `canResurrect` can never bring the node back.
   *
   * So the tree is not touched, and the last good version stays shared.
   *
   * Three things this deliberately does not do:
   *
   *  * Write `oversized`. That record is keyed by folded path and self-heals in
   *    the reconciler's pass over untracked files, which skips any path a live
   *    node claims before it asks for a size. A record written here would never
   *    be swept, and if the node were deleted later it would stop `onCreate` from
   *    ever re-adopting the file: the path-poisoning `oversized` is kept separate
   *    from `declinedPaths` to avoid.
   *  * Unbind. The node is live and the file at that path is the one every peer
   *    holds; dropping the binding would hide it from the reconciler's attachment
   *    re-hash and leave the tree naming bytes no device is watching.
   *  * Touch `contentHash`. The base still names what is both in the tree and on
   *    some disk; the oversized bytes on this disk are unpublished local work,
   *    like the local copy the reconciler forks aside when two devices changed
   *    one attachment.
   *
   * The entry is closed carrying the intent it refused. The reconciler requeues
   * on every pass, and `requeue` is a no-op for a matching intent, so the refusal
   * costs one Notice rather than one per pass. The intent must be read before
   * `markDone`, which replaces the entry.
   */
  private refuseReplace(
    id: string,
    path: string,
    bytes: number,
    cap: number,
    why: 'server' | 'device',
  ): void {
    const data = this.deps.state.data;
    const intent = data.publish[id]?.intent;
    this.markDone(id, intent);
    // A permanent diagnostics entry. Refusing is not failing, so no rung of the
    // ladder is charged and the entry does not stay pending.
    this.errors.set(id, new Error(
      `${path} is ${bytes} bytes, over the ${why} limit of ${cap}: the new version is not shared`,
    ));
    this.deps.state.schedulePersist();
    this.deps.notice?.(
      `"${baseOf(path)}" is ${mb(bytes)} MB — over the ${mb(cap)} MB limit `
      + `${why === 'server' ? 'this server accepts' : 'this device can handle'}. `
      + 'Your change is not being shared; the previous version still is.',
    );
  }


  /**
   * The server's per-file ceiling, or null while it is unknown.
   *
   * `limits()` throws on transport, and the failure is swallowed rather than
   * charged: an unknown ceiling must never be read as a small one. Treating "I
   * could not ask" as a refusal would retract (tombstone) a publishable file
   * because the network blinked, and that is not recoverable by a later pass.
   * Publishing proceeds; if the object really is over the ceiling, the server
   * answers 413 and `put` refuses, which is a backoff.
   *
   * Asked once and remembered, because a round trip per attachment would be
   * absurd, but forgotten on a 413 or a 507, where the remembered number has just
   * been proven wrong or the store's shape has just changed.
   */
  private async serverCap(): Promise<number | null> {
    if (this.serverMaxBytes !== null) return this.serverMaxBytes;
    try {
      const limits = await this.deps.blobs.limits();
      if (typeof limits.maxFileBytes === 'number' && limits.maxFileBytes > 0) {
        this.serverMaxBytes = limits.maxFileBytes;
      }
    } catch {
      return null;                                     // asked, not answered
    }
    return this.serverMaxBytes;
  }

  /**
   * Record a refusal only the user's file can lift, together with what that file
   * looked like — which is what `repark` compares against, and the whole reason
   * it can answer with one `stat` instead of a pass.
   */
  private async park(id: string, reason: ParkReason, path: string): Promise<void> {
    this.parkedNodes.set(id, reason);
    try {
      const st = await this.deps.vault.stat(path);
      if (st === null) this.parkedStat.delete(id);
      else this.parkedStat.set(id, { bytes: st.bytes, mtime: st.mtime });
    } catch {
      this.parkedStat.delete(id);                        // asked, not answered
    }
  }

  private unpark(id: string): void {
    this.parkedNodes.delete(id);
    this.parkedStat.delete(id);
  }

  /**
   * Why nothing can ever lift this entry, or null when something can.
   *
   * Pure, and it reads only the tree and the state file (no `stat`, no network),
   * which is what lets `repark` re-ask it for every blocked entry without paying
   * for a pass. Both publish arms use it, so "the queue owes nothing here" is one
   * state rather than separate silent returns.
   */
  private blockOf(id: string, fields?: NodeFields | null): string | null {
    const f = fields === undefined ? this.deps.tree.get(id) : fields;
    if (f === null) return `${id} is no longer in the tree`;
    // Dead: no drain, rename or keystroke brings a tombstoned node back.
    if (!isLive(f)) return `${id} has been deleted`;
    // A note is creator-only outright; an attachment's first publish is and a
    // replace is not, so a published blob is never blocked here.
    const creatorOnly = f.k !== 'b' || f.s !== 1;
    if (creatorOnly && this.deps.state.data.owned[id] !== true) {
      return `${id} is not this device's to publish`;
    }
    return null;
  }

  /**
   * Stop counting an entry, and say why where a diagnostics panel can read it.
   *
   * The entry stays `pending` and no rung is charged, so nothing is thrown away:
   * the drain still reaches it and `repark` re-asks the question. What changes
   * is that the status bar stops promising an upload, and `lastError` explains a
   * state the user could otherwise not see at all.
   */
  private block(id: string, reason: string): void {
    this.blockedNodes.set(id, reason);
    this.errors.set(id, new Error(reason));
    // A blocked entry is not refused over the state of the file, so it must not
    // also claim a park — the two say different things to the status bar and only
    // one of them has a sentence for the user.
    this.unpark(id);
  }

  private unblock(id: string): void {
    this.blockedNodes.delete(id);
  }

  /** The base: what this device confirmed is both on disk and in the tree. */
  private recordBlob(id: string, sha256: string, len: number, mtime?: number): void {
    this.deps.state.data.contentHash[id] = mtime === undefined
      ? { sha256, len }
      : { sha256, len, mtime };
  }

  /** Close an entry. The intent travels with it, so a requeue for the same bytes is a no-op. */
  private markDone(id: string, intent?: string): void {
    const entry: { state: 'done'; attempts: number; nextAt: number; intent?: string } = {
      state: 'done', attempts: 0, nextAt: 0,
    };
    if (intent !== undefined) entry.intent = intent;
    this.deps.state.data.publish[id] = entry;
    // Both accessors already filter on the entry's state, so this is hygiene
    // rather than correctness: it keeps the maps from only ever growing.
    this.unpark(id);
    this.unblock(id);
  }

  /**
   * Charge one rung of the ladder, capped at the last one. The entry stays pending.
   *
   * The intent survives the failure. Without it, a failed attempt erases what the
   * entry was queued to publish, and the next `requeue` for the same bytes reads
   * as new work and resets `attempts` to zero, so a caller that requeues every
   * pass (as the reconciler does) would defeat the ladder.
   */
  private fail(id: string, err: unknown): void {
    const data = this.deps.state.data;
    const entry = data.publish[id];
    if (entry === undefined) return;
    const attempts = entry.attempts + 1;
    const step = this.backoff[Math.min(attempts, this.backoff.length) - 1];
    const next: PublishEntry = { state: 'pending', attempts, nextAt: this.now() + step };
    if (entry.intent !== undefined) next.intent = entry.intent;
    data.publish[id] = next;
    this.errors.set(id, err);
  }
}

// ============================================================ helpers

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Presence of an object of another length is not presence of these bytes. */
function holds(presence: BlobPresence, length: number): boolean {
  return presence.present && presence.bytes === length;
}

function baseOf(path: string): string {
  const i = path.lastIndexOf('/');
  return i === -1 ? path : path.slice(i + 1);
}

/** Bytes as megabytes, for a Notice a human reads. One decimal, never rounded to 0. */
function mb(bytes: number): string {
  const value = bytes / (1024 * 1024);
  return value >= 10 ? String(Math.round(value)) : value.toFixed(1);
}

/**
 * U+FFFD, the only thing a UTF-8 decoder puts where it could not decode.
 *
 * Its presence is what makes a decode ambiguous rather than what makes it wrong:
 * a note may hold one on purpose. Its absence is what proves a decode lossless.
 */
const REPLACEMENT = '�';

/**
 * Normalize line endings on the way in: the normalized form is the only form that
 * exists inside ShadowLink, and it is what gets written into a content document.
 *
 * `\r\n?` and not `\r\n`. This is one of the two writers that put a file's bytes
 * into a content `Y.Text`, so it is one of the two places that guarantee "a
 * content document never contains `\r`". CodeMirror normalizes a lone `\r` too,
 * so a document holding one (from a classic-Mac file) could never be bound into
 * an editor: no configuration makes the two sides equal, and every launch would
 * refuse the mount and file another recovery copy.
 */
function toLF(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}
