// src/sync/WorkspaceSession.ts
// One shared document, bound into the live editor, for the note the user is
// looking at.
//
// The room is `n_<nodeId>`, and the nodeId is immutable, so renaming or moving an
// open note is a no-op for this class: the reconciler calls `vault.rename`,
// Obsidian keeps the same `TFile` and the same leaf, no `file-open` fires, the
// CodeMirror compartment is never reconfigured, and no cursor is lost. Rooms are
// never derived from the path and rooms keyed by path are not migrated: their
// snapshots stay on disk for manual recovery. A test greps this file for the name
// of the path encoder, so it is not spelled here.
//
// The rules that shape everything below:
//
//  - `waitForSync` returns a boolean and every caller branches on it. Seeding on
//    a timeout doubles the document on reconnect: the local insert and the
//    server's existing items are disjoint Yjs insertions, so the merge keeps both.
//  - Only the node's creator ever writes its first bytes. Two devices seeding one
//    content doc concatenates both copies into every peer's note.
//  - An unpublished node this device does not own is never mounted. An empty
//    file on the canonical path is worse than no file: it looks correct.
//  - A superseded open must not mount. `open()` bumps a token and an in-flight
//    open bails at every await point if it lost it. Without that, the wait window
//    (up to ~11 s: 3 s for the node plus 8 s for the doc) lets note A's Y.Text be
//    seeded with note B's body and mounted into B's editor.
//  - `s` and `contentHash` are different claims about content. `s` says the
//    workspace holds it, and advances only after `flush()` reports a genuine
//    acknowledgement. `contentHash` says this disk holds it, and may name only
//    bytes that are both in the workspace and in this device's own file, never
//    the CRDT's text on the strength of a mount, which would record another
//    vault's file as this vault's base.
//  - A content document never contains `\r`. Both writers of disk bytes into one
//    normalize `\r\n?`, and a document that holds one is repaired in place before
//    anything compares it. CodeMirror cannot hold a `\r`, so such a document can
//    never equal a buffer and the bind gate would refuse the note for good.
//  - A `Y.Text` is bound into an editor only when it equals what that editor
//    holds, raw `===`, re-read after every dispatch. The two sides are made equal
//    beforehand by moving whichever one is provably stale, and the buffer may move
//    into the CRDT only where this device can show it is its own continuation of
//    that note. See `decide`.
//
// That last rule is why `decide` has five arms. Replacing the buffer whenever it
// differs from the shared document is right on only one of them: elsewhere it
// destroys a brand-new note's only copy, or the user's own keystrokes on a note
// whose workspace and disk agree.
//
// Everything that does not need a running Obsidian is behind a port: the vault
// (`VaultPort`), the network (`ProviderPort`) and the editor (`EditorBinding`).
// This file never imports `obsidian`: the leaf/view lookup arrives as an injected
// callback so the module stays loadable in a headless test. `EditorState` needs no
// DOM, so `CodeMirrorBinding` can be driven against a real document with only
// `@codemirror/state`, and `FakeEditorBinding` in `fakes.ts` does that.

import * as Y from 'yjs';
import { yCollab } from 'y-codemirror.next';
import { history, historyField, redo } from '@codemirror/commands';
import { Compartment, EditorState, Prec, StateEffect, Transaction } from '@codemirror/state';
import type { Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';

import {
  EDITOR_POLL_MS, EDITOR_WAIT_MS, NODE_WAIT_MS, NOTE_SYNC_TIMEOUT_MS, RECOVERED_DIR,
} from '../tree/constants.ts';
import {
  assertInsideShare, fallbackForkName, fold, forkName, hashOf, validateRel,
} from '../tree/paths.ts';
import { deriveTree } from '../tree/TreeIndex.ts';
import type { TreeDoc } from '../tree/TreeDoc.ts';
import type { DeviceState } from './DeviceState.ts';
import type { VaultPort } from './VaultPort.ts';

// ============================================================ ports

/**
 * The awareness surface the editor binding needs: what `yCollab` writes the
 * cursor through. Structurally satisfied by `y-protocols`' `Awareness`, which is
 * what the real provider hands back.
 *
 * The session's own presence does not go through here. `setLocalStateField`
 * mutates a local state that must already exist (`y-protocols` returns silently
 * when it is null), so it suits the binding, which only adds a `cursor` to a state
 * the session has just announced, and not the announcement itself. See
 * `SessionProvider.announcePresence`.
 */
export interface SessionAwareness {
  setLocalStateField(field: string, value: unknown): void;
}

/** How this device appears to the room's other peers while a note is bound. */
export interface PresenceUser {
  readonly name: string;
  readonly color: string;
  readonly colorLight: string;
}

/**
 * The provider surface the session needs — a subset of y-websocket's
 * `WebsocketProvider`, narrowed so a test can supply one without a socket.
 */
export interface SessionProvider {
  /** True once a genuine server sync has been observed. A timeout is not a sync. */
  readonly synced: boolean;
  readonly awareness: SessionAwareness;
  on(event: 'sync', handler: (isSynced: boolean) => void): void;
  off(event: 'sync', handler: (isSynced: boolean) => void): void;
  /**
   * Put this session in the room, so its peers can see it.
   *
   * Asked of the provider rather than of the awareness: the awareness belongs to
   * the room and outlives every mount onto it, while the provider's life is this
   * session's turn in the room and its `destroy()` takes the presence back out.
   * One object writes both the arrival and the departure, and a shared `Awareness`
   * has exactly one announcer; split between two writers, a reopened note can
   * mount invisibly to its peers.
   *
   * Called on every mount, including a mount onto a room another consumer kept
   * alive, and it must succeed on all of them.
   */
  announcePresence(user: PresenceUser): void;
  /**
   * Resolves true only once this connection's pending updates have been
   * acknowledged; false when that confirmation did not arrive. Mirrors
   * `DocPort.flush`, for the same reason: `s` advances only on a genuine
   * acknowledgement.
   */
  flush(): Promise<boolean>;
  /**
   * This session is done with the room.
   *
   * It releases a reference and does not necessarily close anything. The room's
   * document is `RoomRegistry`'s and the publish queue may hold the same one, so
   * the connection goes when the last borrower lets go.
   */
  destroy(): void;
}

/**
 * What the session is handed for one room: the document and the connection.
 *
 * The document comes from the port so that a client holds one document per room.
 * With two (the session's and `ObsidianDocPort`'s), the emptiness check behind
 * `insertIfEmpty`, which keeps a note's first bytes to one writer, could be
 * answered "empty" by both. There is no parameter here through which a caller
 * could supply a second one.
 */
export interface SessionRoom {
  /** The room's shared document. Released by `provider.destroy()`, never destroyed here. */
  readonly doc: Y.Doc;
  readonly provider: SessionProvider;
}

export interface ProviderPort {
  /** Borrow `room`: its one document, and a live connection to it. */
  connect(room: string): SessionRoom;
}

/**
 * The single contiguous change that turns one string into another.
 *
 * Exact: applying it to `from` yields `to`, always. The common prefix and suffix
 * are held fixed and everything between them replaced, which is the only edit
 * shape this file needs: the two strings it is computed over are one revision of
 * a note and the same revision with the user's last few seconds of typing in it.
 *
 * The indices are UTF-16 code units, because `Y.Text` indexes in code units, and
 * never the middle of a surrogate pair; see `affixEdit`.
 */
export interface AffixEdit {
  readonly from: number;
  readonly to: number;
  readonly insert: string;
}

function isHighSurrogate(unit: number): boolean {
  return unit >= 0xD800 && unit <= 0xDBFF;
}

function isLowSurrogate(unit: number): boolean {
  return unit >= 0xDC00 && unit <= 0xDFFF;
}

/**
 * The single contiguous change turning `from` into `to`.
 *
 * The scan is per code unit and the result is per character. A boundary inside a
 * surrogate pair is exact as a string splice but not on a `Y.Text`: Yjs's
 * `ContentString.splice` will not split a pair and rewrites both halves as
 * U+FFFD, so the character is destroyed on the way into the CRDT and broadcast
 * before the bind gate compares the two sides.
 *
 * The input is ordinary. Every codepoint in one 1024-point block shares its
 * leading unit, so swapping an emoji for its neighbour (🔴 for 🔵, 👍 for 👎)
 * stops the prefix scan between the two halves. Blocks whose codepoints are 1024
 * apart share their trailing unit, so the suffix scan can stop there too.
 *
 * So each boundary is moved one code unit off a pair, in the direction that
 * widens the replaced range: the edit stays exact as a string and contiguous.
 * Codepoint indices (`Array.from`) would not fix it: they address positions the
 * `Y.Text` does not have.
 */
export function affixEdit(from: string, to: string): AffixEdit {
  const max = Math.min(from.length, to.length);
  let p = 0;
  while (p < max && from[p] === to[p]) p += 1;
  let s = 0;
  while (s < max - p && from[from.length - 1 - s] === to[to.length - 1 - s]) s += 1;

  // The prefix boundary. The unit before it is common to both strings, so it is
  // high in both or neither; the unit after it may be a low surrogate in either.
  // One step back clears it in both, because a high surrogate is not a low one
  // and so `p - 1` cannot itself be mid-pair.
  if (
    p > 0 && isHighSurrogate(from.charCodeAt(p - 1))
    && (isLowSurrogate(from.charCodeAt(p)) || isLowSurrogate(to.charCodeAt(p)))
  ) {
    p -= 1;
  }

  // The suffix boundary, mirrored. The first unit of the common suffix is shared,
  // so it is low in both or neither; what precedes it may be high in either. One
  // step forward — a shorter common suffix — puts that low surrogate inside the
  // replaced range on both sides, and the new boundary follows a low surrogate,
  // which cannot be mid-pair either.
  if (
    s > 0 && isLowSurrogate(from.charCodeAt(from.length - s))
    && (isHighSurrogate(from.charCodeAt(from.length - s - 1))
      || isHighSurrogate(to.charCodeAt(to.length - s - 1)))
  ) {
    s -= 1;
  }

  return { from: p, to: from.length - s, insert: to.slice(p, to.length - s) };
}

/**
 * Does `buf` keep at least half of `base` untouched at its two ends?
 *
 * Not a merge heuristic: a sanity bound on the claim "this buffer was built from
 * this note". `viewFor` resolves a leaf by `view.file.path` while reading
 * `view.editor.cm`, and Obsidian sets the file before it loads the document, so a
 * foreign buffer that shares a prefix and a suffix with the shared text would pass
 * an affix check and be broadcast to every peer as this note's new body.
 *
 * One half is picked, not derived: well above eight seconds of typing and well
 * below a realistic foreign buffer. The cost: a user who deletes more than half a
 * note inside the open window has that edit refused, the buffer preserved and the
 * cursor reset. Nothing is lost and they are told. The alternative, on a state
 * the plugin cannot tell apart, is broadcasting another note's body to everybody.
 */
export function retains(base: string, buf: string): boolean {
  if (base === '') return true;
  const edit = affixEdit(base, buf);
  return edit.from + (base.length - edit.to) >= base.length / 2;
}

/**
 * Does the file account for what the buffer holds? The seed arm's bound:
 * `retains` plus the half `retains` cannot have.
 *
 * `retains(base, buf)` scales its evidence requirement with `|base|`, which is
 * right on the catch-up arm, where the base is a whole note. On the seed arm the
 * base is a brand-new note's file, the shortest string this will be handed, so
 * the requirement shrinks to nothing: for `|base| <= 2` one shared character at
 * either end satisfies it, and a file holding a single `"\n"` (a template stub, or
 * a note whose first keystroke was Return) would authorise the previous note's
 * entire body as a new node's first publish. The flag that publish sets is not
 * spelled in comments here: a source guard counts its occurrences.
 *
 * So the bound is two-sided: the buffer keeps half of the file and the file
 * accounts for half of the buffer. Both say "a short file cannot authorise a long
 * buffer", and the same half is reused rather than a new number tuned.
 *
 * The cost: a user who typed a paragraph, had it saved, then typed three more
 * before the queue published has this open refused. Nothing is lost: the buffer
 * is untouched, the queue publishes the note from the file, and the next open is
 * arm 4, where the base is the published text, `retains` is meaningful again, and
 * the CRDT catches up to the buffer. In exchange no stub file can authorise a
 * first publish of something else, the one mistake on this arm that cannot be
 * taken back.
 */
export function vouches(file: string, buf: string): boolean {
  if (file === '') return false;                     // an empty file vouches for nothing
  const edit = affixEdit(file, buf);
  const kept = edit.from + (file.length - edit.to);
  return kept * 2 >= file.length && kept * 2 >= buf.length;
}

/**
 * What `apply` is being asked to do, decided before it is called from four
 * strings and two booleans (see `decide`).
 *
 * `expect` is the buffer the decision was made from. `apply` re-reads the live
 * document and refuses if it has moved, so a plan can never be executed against
 * a buffer nobody looked at.
 */
export type MountPlan =
  | { kind: 'agree'; expect: string }
  | { kind: 'converge-up'; expect: string; edit: AffixEdit }
  | { kind: 'take-shared'; expect: string };

/**
 * What a mount did: three facts, not one.
 *
 * A mount that reaches equality by replacing a document has destroyed what that
 * document held, and only the mount knows what that was. The caller reads the
 * file, not the editor, and afterwards the buffer holds the shared text.
 */
export interface MountResult {
  /** A binding is installed and the editor holds the shared text, exactly. */
  readonly ok: boolean;
  /**
   * The buffer `apply` actually displaced, present only when it displaced any.
   *
   * The newest copy of the note at that instant: newer than the file, because
   * Obsidian saves a dirty buffer asynchronously and the user has been typing
   * into it since the open began. The caller must preserve it, since no user
   * bytes are displaced without a copy; preserving the file instead keeps a
   * revision the user has moved past and loses the paragraph they just wrote.
   *
   * Reported on a refusal too: the buffer is left holding the shared text when a
   * bind does not take, so the characters are just as gone as after a success.
   */
  readonly replaced?: string;
  /** The buffer moved between `bufferOf` and `apply`; nothing was written. */
  readonly stale?: boolean;
}

export interface EditorBinding {
  /**
   * What the editor showing `notePath` holds right now, or null when there is no
   * bindable leaf for it: no view, or a view whose state does not carry the
   * compartment. Never writes. Never dispatches.
   *
   * Separate from `apply` so that on the three arms that displace nothing there
   * is no `await` between reading the buffer and acting on it, and so no window
   * in which a keystroke is decided about and then destroyed.
   */
  bufferOf(notePath: string): string | null;
  /**
   * Execute `plan` against the editor showing `notePath`, then bind `text` into
   * it. Synchronous from the first read to the gate.
   *
   * `y-codemirror.next` never reconciles an editor with the `Y.Text` it is
   * handed: `YSyncPluginValue`'s constructor installs an observer and nothing
   * else, and its documented usage is `EditorState.create({ doc: ytext.toString(),
   * … })`, the two made equal beforehand. Bind a 184-character `Y.Text` into an
   * editor showing 166 characters and every later remote delta addresses a
   * position that does not exist (`RangeError: Invalid change range 15 to 16 (in
   * doc of length 0)`): the note's content never appears and its file is never
   * rewritten.
   *
   * So `ok` is a claim about what the editor now contains, not about a dispatch,
   * and the gate that decides it compares raw `===`.
   */
  apply(
    notePath: string,
    text: Y.Text,
    awareness: SessionAwareness,
    plan: MountPlan,
  ): MountResult;
  /** Remove any binding. Idempotent, and safe once the view is gone. */
  unmount(): void;
}

/**
 * The bind rule, whole, and pure so that every case of it is a table rather than
 * a scenario.
 *
 * `B`: what the editor holds. Always LF: CodeMirror cannot hold a `\r`.
 * `R`: the shared document, after the line-ending repair.
 * `f`: `toLF` of what `vault.read` returned at the top of this open.
 * `foreign`: this device can show that `B` is a different note's body: it is
 *   exactly the text the previous leaf held when this session released it (see
 *   `WorkspaceSession.lastBound`). Consulted on the catch-up arm only, as an extra
 *   refusal on top of a bound that already applies there.
 *
 * The order of the arms is the design: agree if the two sides are already the
 * same string; refuse if the buffer is not there to be believed; seed a brand-new
 * note only from what is on the disk; move the CRDT up to the buffer when this
 * device can show the buffer is its own continuation of that note; otherwise the
 * shared copy wins on screen and whatever it displaces is preserved first.
 *
 * Nothing here normalises anything. Both writers into a content document
 * normalise on the way in and the document is repaired before this is called, so
 * every string reaching it is already LF-only, and a comparison that decides a
 * binding must never be normalised.
 */
export type Decision =
  | { kind: 'agree' }
  | { kind: 'converge-up'; edit: AffixEdit }
  | { kind: 'take-shared' }
  | { kind: 'local-only'; reason: string };

export function decide(
  B: string,
  R: string,
  f: string,
  own: boolean,
  seeded: boolean,
  foreign = false,
): Decision {
  // 1. Agree. Nothing is written to either side and nothing is preserved.
  if (B === R) return { kind: 'agree' };

  // 2. The buffer is empty and the file is not. A leaf Obsidian has not
  //    populated and a select-all-delete are the same state from in here, and
  //    acting on it could empty a shared note on the strength of a transient
  //    editor state. Costs one open; the next `file-open` heals it.
  if (B === '' && f !== '') {
    return {
      kind: 'local-only',
      reason: 'its editor had not finished loading — switch away and back to try again.',
    };
  }

  // 3. The shared document has never held anything.
  if (R === '' && !seeded) {
    // Only the creator writes a content doc's first bytes; two devices seeding
    // one concatenates both copies into every peer's note. `doOpen` checks this
    // too, before the editor is touched; it is kept here so this function is
    // total and the table is the whole rule.
    if (!own) return { kind: 'local-only', reason: 'Waiting for the author to upload this note.' };
    // Seed, and only the file may authorise it.
    //
    // This arm publishes a buffer under a brand-new node's name, to every peer,
    // irreversibly: `s` is never re-offered. The buffer cannot prove it belongs
    // here: `retains(f, B)` is true for any buffer when `f === ''`, and a 0-byte
    // file is exactly what Obsidian's "New note" is. An exact match against the
    // text this session last bound is defeated by one keystroke into the previous
    // note, by a collaborator typing into it and by a note this session never
    // bound, and refuses a legitimate duplicate for ever. So a note's first bytes
    // come from the file:
    //
    //  - an empty file authorises nothing. Nothing is published or bound; the
    //    note stays local for this open, Obsidian saves the buffer to disk by
    //    itself, and `PublishQueue.publishOne` seeds the document from those
    //    bytes on its next drain, with no guess made anywhere.
    //  - a file with bytes vouches for the buffer only as far as it goes (see
    //    `vouches`). That lets Obsidian's "Make a copy", whose file already holds
    //    the bytes, seed and bind on its first open, and stops a one-byte stub
    //    from authorising the previous note's whole body.
    //
    // Nothing on this arm falls through to take-shared. `R === ''` here, so "the
    // shared copy wins on screen" would empty the buffer: the user's text filed
    // under `ShadowLink Recovered/` as a conflicted copy of a note no other device
    // has opened, and Obsidian's next save writing the empty string over the
    // note's own bytes. Refusing touches neither side, and the queue publishes the
    // note from the file either way.
    if (f === '') return unsaved;
    if (vouches(f, B)) return { kind: 'converge-up', edit: affixEdit(R, B) };
    return unvouched;
  }

  // 4. The workspace and this disk agree, so the buffer is the only thing that
  //    has moved: this device's own typing during the open window. Catch-up:
  //    the CRDT comes up to the buffer, and the buffer is never touched.
  if (R !== '' && R === f) {
    if (foreign) return elsewhere;
    if (retains(R, B)) return { kind: 'converge-up', edit: affixEdit(R, B) };
    return { kind: 'take-shared' };
  }

  // 5. Genuine divergence: the file and the workspace hold different revisions
  //    of this note and there is no merge UI.
  return { kind: 'take-shared' };
}

/**
 * The refusal for a buffer this device can show belongs to a different note.
 *
 * Arm 4 only. Unlike take-shared, it touches neither side. Take-shared is right
 * when it is unknown whether the buffer belongs here: the shared copy wins on
 * screen and whatever it displaces is preserved. Here the buffer is known to
 * belong elsewhere: the view is showing another note, so a replacement would take
 * that note's body off the user's screen, and a preserved copy of it would be a
 * recovery file for a note nothing happened to.
 *
 * "Switch away and back" is honest here: the buffer is the previous note's
 * document, Obsidian loads this note's own document into the leaf a moment later,
 * and the second open agrees.
 */
const elsewhere: Decision = {
  kind: 'local-only',
  reason: 'its editor was still showing another note — switch away and back to try again.',
};

/**
 * The seed arm's refusal: nothing on this disk says what this note holds yet.
 *
 * Says nothing about the editor, because the editor was not consulted, and asks
 * nothing of the user: the queue publishes the note from the file on its next
 * pass. Not a `take-shared`: the shared document has never held anything, so "the
 * shared copy wins on screen" would empty a note the user is writing.
 *
 * Answered from the disk as it is at this instant, with no poll giving Obsidian
 * time to catch up. A wait cannot make it truer: Obsidian's autosave debounce
 * restarts on every keystroke, so the user who most needs the note bound is the
 * one whose file is still empty when any window of any size expires.
 */
const unsaved: Decision = {
  kind: 'local-only',
  reason: 'it has not been saved to disk yet — it will be shared on its own once Obsidian saves it.',
};

/**
 * The seed arm's other refusal: the file exists but does not account for what
 * the editor is showing.
 *
 * It covers two states this device cannot tell apart, a leaf still holding the
 * previous note and a user who has typed much more than the last save caught, and
 * says something true of both. In neither is a first publish under a brand-new
 * node's name defensible, and in neither is anything owed a copy: nothing is
 * displaced.
 *
 * The queue publishes the note from the file on its next pass whatever the
 * editor holds, and the open after that is arm 4, where the shared text is a real
 * base and the buffer's extra paragraphs converge up into it.
 */
const unvouched: Decision = {
  kind: 'local-only',
  reason: 'the file does not account for what is on screen yet — it will be shared from the file, '
    + 'and nothing on screen has been changed.',
};

// ============================================================ public surface

export interface WorkspaceSessionDeps {
  vault: VaultPort;
  state: DeviceState;
  tree: TreeDoc;
  providers: ProviderPort;
  editor: EditorBinding;
  /** Read fresh: the user can move the shared folder mid-session. */
  shareRoot: () => string;
  /** The path of the file currently focused. Re-checked before the editor is touched. */
  activePath: () => string | null;
  userName: string;
  userColor: string;
  notice: (msg: string) => void;
  /**
   * Tell the publish queue this session has published a node itself.
   *
   * `publishOne` defers on a node the session holds open, and a deferral is "not
   * now" rather than "not ever", so the entry stays pending and counted: an
   * unpublished note held open would ask the reconciler for a full pass every 30
   * seconds for as long as it is open. This is the one writer of `s` other than
   * the queue, so it owes the queue an answer.
   */
  markPublished?: (nodeId: string) => void;
  /**
   * Ask for a reconcile pass. Called when a session closes: `publishOne` defers
   * on a node this session holds open, and the deferral lifts once `openNodeId()`
   * goes null. Without this the queue finds out at the next 30-second tick, so a
   * note the user closed sits unpublished for up to half a minute.
   */
  scheduleReconcile?: (cause: string) => void;
  /** Bound wait for the tree to name a node for the path. */
  nodeWaitMs?: number;
  /** Bound wait for a genuine content-doc sync. */
  syncTimeoutMs?: number;
  /** How long a note with no bindable leaf is retried. */
  editorWaitMs?: number;
}

interface ActiveSession {
  nodeId: string;
  notePath: string;
  doc: Y.Doc;
  provider: SessionProvider;
}

export class WorkspaceSession {
  private readonly deps: WorkspaceSessionDeps;
  private readonly nodeWaitMs: number;
  private readonly syncTimeoutMs: number;
  private readonly editorWaitMs: number;

  private active: ActiveSession | null = null;

  /**
   * Bumped by every `open()`. An in-flight open compares it at every await point
   * and abandons its work the moment it no longer matches.
   */
  private token = 0;

  /**
   * Waits that must be interrupted when a newer open arrives. Without this the
   * token would only be read after the full 8 s wait elapsed, so switching notes
   * would stall behind the previous note's timeout.
   */
  private readonly waiters = new Set<() => void>();

  /** Opens are serialized: a session fully closes before the next one starts. */
  private queue: Promise<void> = Promise.resolve();

  /**
   * The digest of the shared text this session most recently bound for a node.
   *
   * A third claim about content, with a third name. `s` says the workspace holds
   * it; `contentHash` says this disk holds it; this says this workspace's document
   * held these bytes. It makes no claim about any disk, so it can never be misread
   * as `contentHash`: conflating the two would put each vault's watermark on the
   * other's file.
   *
   * It serves one decision: whether a copy is owed when the buffer is about to be
   * replaced. Notes are never rewritten from the CRDT while closed (the reconciler
   * skips every bound node), so a stale disk copy is the normal state of every
   * note a collaborator has touched; without a redundancy test each of those opens
   * would file a recovery copy of this device's own past revision and tell the
   * user their work differed.
   *
   * `contentHash` answers the same question for a note this device materialized
   * or published, and it survives a restart. This covers the case it cannot: a
   * divergent open deletes the watermark (no bytes are both in the workspace and
   * on this disk at that moment), so the next divergence would otherwise fork the
   * revision this very session put on screen.
   */
  private readonly sharedSeen = new Map<string, string>();

  /**
   * The node this session last bound, and the exact text the leaf was holding
   * when it was released, not when it was bound.
   *
   * The evidence behind `decide`'s `foreign`, on the catch-up arm. `viewFor`
   * resolves a leaf by `view.file.path` while reading `view.editor.cm`, Obsidian
   * sets the file before it loads the document, and it reuses the leaf, so the
   * document in it during that window is the note the user just left. This is
   * what that note held when this session let go of it.
   *
   * Captured at release because `yCollab` carries every local keystroke and every
   * remote delta into the `Y.Text`: a string captured at bind time stops naming
   * what the leaf shows after one keystroke or one word from a collaborator. Read
   * at close it costs one `toString()` and cannot go stale, because the room is
   * released in the same breath and no further delta can arrive.
   *
   * The whole string rather than a digest, because the comparison happens
   * between `bufferOf` and `apply`, where there must be no `await`, and hashing is
   * asynchronous. One note's text, not a map: the leaf can only be showing the
   * note it showed last.
   *
   * It does not cover a note this session never bound: one whose room never
   * synced, or one Obsidian restored into the leaf at launch. That is why the seed
   * arm, where a wrong answer is published irreversibly under a new node's name,
   * does not consult it and works from the file.
   */
  private lastBound: { nodeId: string; text: string } | null = null;

  /** Disposes the first-byte publisher's observer, or null when none is armed. */
  private publisherOff: (() => void) | null = null;

  /**
   * Whether this session has already said an update did not reach the server.
   * Once is information; once per keystroke is noise the user learns to ignore.
   */
  private publishNoticed = false;

  constructor(deps: WorkspaceSessionDeps) {
    this.deps = deps;
    this.nodeWaitMs = deps.nodeWaitMs ?? NODE_WAIT_MS;
    this.syncTimeoutMs = deps.syncTimeoutMs ?? NOTE_SYNC_TIMEOUT_MS;
    this.editorWaitMs = deps.editorWaitMs ?? EDITOR_WAIT_MS;
  }

  /**
   * The nodeId currently bound in the editor, or null.
   *
   * An arrow property rather than a method so it can be handed straight to
   * `PublishQueue`, the reconciler, `adopt` and `Deletions`, all of which must
   * refuse to write a file's bytes while it is live under a `yCollab` binding.
   * `PublishQueue` defers on a match, which is why the seeding path below is not
   * optional: a note held open here is a note only this session can publish.
   */
  readonly openNodeId = (): string | null => this.active?.nodeId ?? null;

  /** The path currently bound, or null. Diagnostics and status only. */
  openNotePath(): string | null {
    return this.active?.notePath ?? null;
  }

  /**
   * Open `notePath` for collaboration, or pass null to close the active session.
   *
   * The token is bumped synchronously, before anything is queued, so a rapid
   * sequence of `file-open` events leaves exactly one winner however the
   * scheduler interleaves them.
   */
  open(notePath: string | null): Promise<void> {
    this.token += 1;
    const token = this.token;
    this.wakeWaiters();
    this.queue = this.queue
      .then(() => this.doOpen(notePath, token))
      .catch((err) => { this.deps.notice(`ShadowLink: ${messageOf(err)}`); });
    return this.queue;
  }

  /** Close whatever is open and stop. Safe to call more than once. */
  async destroy(): Promise<void> {
    this.token += 1;
    this.wakeWaiters();
    this.queue = this.queue.then(() => { this.closeActive(); });
    await this.queue;
  }

  // ============================================================ the open

  private async doOpen(notePath: string | null, token: number): Promise<void> {
    this.closeActive();
    if (notePath === null) return;
    if (token !== this.token) return;

    // Resolve the room through the tree. Never derive it from the path and never
    // guess: a guessed room is a room some other note may already own, and
    // binding into it publishes this note's bytes into that one.
    const nodeId = await this.awaitNodeForPath(notePath, this.nodeWaitMs);
    if (token !== this.token) return;
    if (nodeId === null) {
      this.localOnly(notePath, 'Not synced yet — editing locally only.');
      return;
    }

    // `f`: the bytes of the file being opened, not whatever the active editor
    // happens to hold. Reading the editor would let note B's body seed note A.
    //
    // Read here, before the connect, and not after the sync wait. Arm 4's
    // condition is `R === f` ("the workspace and this disk agree, so the buffer is
    // the only thing that has moved"), and Obsidian's save of the buffer lands
    // inside the sync window often enough that a later read would make `f` equal
    // the buffer, turning this device's own typing into arm 5: reverted on screen
    // and filed under `ShadowLink Recovered/` as a conflicted copy. `f` is the note
    // as this device last knew it, which is what arms 3 and 4 both ask about.
    let localText: string;
    try {
      localText = toLF(await this.deps.vault.read(notePath));
    } catch {
      if (token !== this.token) return;
      this.localOnly(notePath, 'This note could not be read — editing locally only.');
      return;
    }
    if (token !== this.token) return;

    // One document per room, borrowed rather than built: the publish queue and
    // the reconciler borrow the same one, and `release` gives it back the instant
    // this session is done with it.
    const { doc, provider } = this.deps.providers.connect(`n_${nodeId}`);
    // One release, structurally. `kept` is set at the one place the session takes
    // ownership, so the `finally` gives the room back on every other path,
    // including a throw from `editor.apply`, `preserveCopy`, `lostStrings` or
    // `hashOf`, which `open()`'s `.catch` would swallow while the reference leaked
    // until the plugin unloaded. On the mux a leaked reference is a room the
    // server keeps fanning out to.
    let kept = false;
    try {
      // Through the provider, and on every mount: `awareness.setLocalStateField`
      // announces nothing when the shared local state is null, and null is what the
      // previous session's departure leaves on a room the publish queue kept alive
      // while this note was closed and reopened. The user would be invisible to
      // every peer while their keystrokes flowed normally.
      provider.announcePresence({
        name: this.deps.userName,
        color: this.deps.userColor,
        colorLight: `${this.deps.userColor}33`,
      });

      const synced = await this.waitForSync(provider, this.syncTimeoutMs);
      // The token check comes first. A superseded open that tested `synced` first
      // would emit a misleading "this note is not syncing" notice about a note the
      // user already navigated away from.
      if (token !== this.token) return;
      if (!synced) {
        this.localOnly(notePath, 'Offline — this note is not syncing.');
        return;
      }

      const text = doc.getText('content');
      // Before any comparison, and before the mount can be asked to make an
      // equality no configuration can satisfy. Both writers that put disk bytes
      // into a document normalize, so this only repairs one written without that.
      this.repairLineEndings(text);
      const seeded = this.deps.tree.get(nodeId)?.s === 1;
      const own = this.deps.state.data.owned[nodeId] === true;

      if (text.length === 0 && !seeded && !own) {
        // Only the creator writes a node's first bytes. Not a failure: the author
        // has not uploaded yet. Binding an empty document here would strand their
        // content, because the first keystroke would make this device's empty doc
        // the shared truth. `decide` encodes this rule too; it is also here so the
        // editor is never read for a note this device has no business writing into.
        this.localOnly(notePath, 'Waiting for the author to upload this note.');
        return;
      }

      /**
       * `R`: the shared document, after the repair.
       *
       * From here to `apply` there is no `await` on any arm that writes into this
       * document, and the file is built around that. With a wait in between,
       * another writer landing in the window (a peer, or this device's own publish
       * queue seeding the note from the file) leaves the converge-up edit computing
       * `affixEdit('', B)` from an `R` that is no longer empty, inserting the buffer
       * at position 0 of a document that already holds content: two copies
       * concatenated, on a live provider, with `s` set and nothing said to the user.
       */
      const shared = text.toString();

      // The seed arm does not wait for the disk. A wait would put an `await`
      // between the read of `shared` and the write into it, and could not succeed
      // anyway: Obsidian's autosave debounce restarts on every keystroke, so a user
      // who keeps typing after Cmd-N reaches any expiry with a 0-byte file. Arm 3
      // decides from one instant: a file with bytes authorises the seed, and an
      // empty file is local-only, touching neither side, until Obsidian saves and
      // the drain publishes from the file.

      // The target must still be the file the user is looking at. Between the first
      // await and here the user may have switched notes without a newer `open()`
      // having reached us yet.
      if (this.deps.activePath() !== notePath) return;

      // The decision and its application. On three of the five arms there is no
      // `await` between them: the buffer is read, decided about and acted on inside
      // one turn of the event loop, so no keystroke can be observed and then thrown
      // away. The loop runs at most twice, only for the `stale` answer the no-await
      // arms cannot produce: a can't-happen worth one comparison, because what it
      // would otherwise write is a string nobody looked at into a document every
      // peer reads.
      let mounted: MountResult | undefined;
      let buffer = '';
      let preserved: string[] = [];
      for (let attempt = 0; attempt < 2; attempt++) {
        const B = this.deps.editor.bufferOf(notePath);
        if (B === null) {            // arm 0: no bindable leaf
          this.reopenOnceLive(notePath, token);
          return;
        }
        buffer = B;
        // A string comparison, deliberately: this sits between `bufferOf` and
        // `apply`, where there is no `await` to be raced.
        const prior = this.lastBound;
        const foreign = B !== '' && prior !== null && prior.nodeId !== nodeId && prior.text === B;
        const plan = decide(B, shared, localText, own, seeded, foreign);
        if (plan.kind === 'local-only') {
          this.localOnly(notePath, plan.reason);
          return;
        }
        if (plan.kind === 'take-shared') {
          // Preserve first. Both the buffer and the file are about to stop
          // existing (the buffer is replaced with the shared text, and Obsidian
          // then saves that over the file), so nothing is displaced until a copy
          // of it is confirmed on disk. Preserving afterwards would leave a window,
          // between the replacement and a `vault.create` that throws, in which the
          // user's bytes are nowhere.
          preserved = [];
          for (const lost of await this.lostStrings(nodeId, B, localText, shared)) {
            const dest = await this.preserveCopy(notePath, lost);
            if (dest === null) {
              // No bind. A bind after a failed preservation lets Obsidian save the
              // shared text over bytes nothing holds. `preserveCopy` has already
              // said so, naming the note and the reason.
              return;
            }
            if (dest !== '') preserved.push(dest);
          }
          if (token !== this.token) return;
        }
        const planned: MountPlan = plan.kind === 'converge-up'
          ? { kind: 'converge-up', expect: B, edit: plan.edit }
          : plan.kind === 'agree'
            ? { kind: 'agree', expect: B }
            : { kind: 'take-shared', expect: B };
        mounted = this.deps.editor.apply(notePath, text, provider.awareness, planned);
        if (mounted.stale !== true) break;
      }
      if (mounted === undefined) return;
      if (mounted.ok) {
        this.active = { nodeId, notePath, doc, provider };
        kept = true;
        // The gate has just proved the editor holds exactly this, so it is the
        // one string this session knows a leaf is displaying. See `lastBound`.
        this.lastBound = { nodeId, text: text.toString() };
      }

      // What the apply actually displaced, when that is not the buffer the
      // decision was made about. `take-shared` is the one arm with an await
      // between reading the buffer and acting on it, and Obsidian saves a dirty
      // buffer asynchronously, so from the user's first keystroke the editor holds
      // the newest copy of this note and the file does not; only `apply` sees the
      // copy it displaced. Owed on a refusal too: the buffer is left holding the
      // shared text either way.
      //
      // `displaced` is true here and false at the pre-write: by this line the
      // buffer already holds the shared text, so the other call's reassurance
      // would be false.
      let unsaved = false;
      if (mounted.replaced !== undefined && mounted.replaced !== buffer) {
        const dest = await this.preserveCopy(notePath, mounted.replaced, true);
        if (dest === null) unsaved = true;
        else if (dest !== '') preserved.push(dest);
      }

      // Said on a refusal too: the buffer holds the shared text either way, and
      // silence would leave the user looking at a note that changed under them
      // with no idea a copy exists.
      if (mounted.replaced !== undefined) {
        this.reportTakeShared(notePath, preserved, mounted.ok, unsaved);
      }
      if (!mounted.ok) return;

      // The node goes live the moment it has content, and not before.
      if (!seeded && own) {
        if (text.length > 0) await this.publishFirstBytes(nodeId, text, provider, token);
        else this.armPublisher(nodeId, text, provider, token);
        if (token !== this.token) return;
      }

      // A watermark names bytes that are both in the workspace and on this disk,
      // and it may advance only once a write has returned. This method performs no
      // disk write and can observe none, so the only string in it this device is
      // known to hold is `localText`, read off its own disk a moment ago: recording
      // is honest only when the workspace's text is that string. Deletion's
      // `proven` check reads this watermark to choose between the vault trash and
      // a rescue, so a wrong one is not cosmetic.
      //
      // The divergent case records nothing and removes what it finds: after the
      // mount the disk holds a revision the workspace has moved past and the editor
      // one the disk has not caught up with, so no text is on both. The next open
      // of this note reads the bytes Obsidian saved, they equal the shared text,
      // and the watermark is recorded from them. Meanwhile an unproven note is
      // rescued rather than trashed: the safe direction.
      //
      // The token is tested again after the hash, because mounting is itself an
      // observable event: a `file-open` fired by the dispatch above can supersede
      // this session before the digest resolves, and a watermark recorded for a
      // session being torn down would claim content this device no longer has open.
      const finalText = text.toString();
      const sha256 = await hashOf(finalText);
      if (token !== this.token) return;

      // "This workspace's document held these bytes." Recorded on every bind,
      // including the ones that record no watermark, because it makes no claim
      // about any disk and so cannot go stale the way `contentHash` can.
      this.sharedSeen.set(nodeId, sha256);

      if (finalText !== localText) {
        if (this.deps.state.data.contentHash[nodeId] !== undefined) {
          delete this.deps.state.data.contentHash[nodeId];
          this.deps.state.schedulePersist();
        }
        return;
      }
      if (this.deps.tree.get(nodeId)?.s === 1) {
        this.deps.state.data.contentHash[nodeId] = { sha256, len: finalText.length };
        this.deps.state.schedulePersist();
      }
    } finally {
      if (!kept) release(provider);
    }
  }

  /**
   * Publish this node the moment its document has content, rather than when the
   * note closes.
   *
   * Obsidian's "New note" is a 0-byte file that Obsidian then opens, so the
   * session reaches such a node before the publish queue can, and the queue
   * defers on a node the session holds open. Without a publisher here the note is
   * invisible to every peer for as long as it is open, and its still-pending
   * entry asks the reconciler for a full pass every 30 seconds meanwhile.
   *
   * A one-shot observer on the document, disposed by `closeActive`. In
   * production the user's own typing reaches the `Y.Text` through `yCollab`, so
   * this fires on the first keystroke.
   */
  private armPublisher(
    nodeId: string,
    text: Y.Text,
    provider: SessionProvider,
    token: number,
  ): void {
    this.disarmPublisher();
    const observer = (): void => {
      if (text.length === 0) return;
      this.disarmPublisher();
      void this.publishFirstBytes(nodeId, text, provider, token);
    };
    text.observe(observer);
    this.publisherOff = (): void => { text.unobserve(observer); };
  }

  private disarmPublisher(): void {
    const off = this.publisherOff;
    this.publisherOff = null;
    off?.();
  }

  /**
   * Confirm, then advance. `s` is never re-offered by anybody, so a premature one
   * is permanent content loss rather than a retry.
   *
   * `contentHash` is not recorded alongside it. A watermark names bytes that are
   * both in the workspace and on this disk, and at this moment the disk still
   * holds whatever it held before the user typed: Obsidian's save is asynchronous
   * and this method performs no disk write. Such a note is unproven until its next
   * converged open, so a remote tombstone rescues it rather than trashing it: the
   * safe direction.
   */
  private async publishFirstBytes(
    nodeId: string,
    text: Y.Text,
    provider: SessionProvider,
    token: number,
  ): Promise<void> {
    let confirmed = false;
    try {
      confirmed = await provider.flush();
    } catch {
      confirmed = false;                                 // transport, not a publish
    }
    if (token !== this.token) return;
    if (confirmed && text.length > 0) {
      this.deps.tree.patchNode(nodeId, { s: 1 });
      this.deps.markPublished?.(nodeId);
      return;
    }
    // An unconfirmed flush is a retry, re-armed on the next change rather than
    // immediately (a tight loop is not retrying), and said once rather than once
    // per keystroke.
    if (!this.publishNoticed) {
      this.publishNoticed = true;
      this.deps.notice('This note has not reached the server yet; it will retry.');
    }
    this.armPublisher(nodeId, text, provider, token);
  }

  /**
   * Make the content document LF-only, in place, before anything compares it.
   * Returns whether it had to do anything.
   *
   * CodeMirror cannot hold a `\r`: `EditorState.create({ doc: 'a\r\nb' })` and
   * `{ doc: 'a\rb' }` both yield `"a\nb"`, `EditorState.lineSeparator` does not
   * change it, and `y-codemirror.next` sends `sliceString(0, len, '\n')`. So a
   * `Y.Text` holding `\r` can never equal a buffer, and the bind gate would refuse
   * such a note for ever. Repairing is what lets the note be edited again.
   *
   * Backwards, so an index already visited stays valid, and in one transaction,
   * so no remote update can interleave and no peer sees a half-fixed document.
   *
   * Delete-then-insert for a lone `\r`. Delete-only converges, but removes the
   * break entirely (`"one\rtwo\rthree"` becomes `"onetwothree"` on every device),
   * which destroys structure the user typed. Delete-then-insert is lossless with
   * one repairer; N peers repairing inside one sync window converge on N-1 extra
   * breaks per site (two peers give `"one\n\ntwo\n\nthree"`), which is
   * convergent, cosmetic, confined to classic-Mac line endings, and needs every
   * one of those devices to bind the same document for the first time inside one
   * window. For `\r\n` both rules reach the LF text with any number of repairers.
   * Repairing twice is a no-op.
   */
  private repairLineEndings(text: Y.Text): boolean {
    const before = text.toString();
    if (!before.includes('\r')) return false;
    text.doc?.transact(() => {
      for (let i = before.length - 1; i >= 0; i--) {
        if (before[i] !== '\r') continue;
        text.delete(i, 1);
        if (before[i + 1] !== '\n') text.insert(i, '\n');
      }
    });
    return true;
  }

  // ============================================================ waits

  /**
   * Returns whether a genuine sync happened, never "the wait is over". On
   * supersession it returns the provider's real state so the caller's token
   * check, not a lie about syncing, is what ends the open.
   */
  private waitForSync(provider: SessionProvider, ms: number): Promise<boolean> {
    if (provider.synced) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (value: boolean): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        provider.off('sync', onSync);
        this.waiters.delete(wake);
        resolve(value);
      };
      const onSync = (isSynced: boolean): void => { if (isSynced) finish(true); };
      const wake = (): void => finish(provider.synced);
      provider.on('sync', onSync);
      this.waiters.add(wake);
      const timer = setTimeout(() => finish(provider.synced), ms);
    });
  }

  /** A new leaf has its view before its note: `file-open` fires, then Obsidian loads the file. */
  private reopenOnceLive(notePath: string, token: number): void {
    const deadline = Date.now() + this.editorWaitMs;
    const poll = setInterval(() => {
      if (token !== this.token || Date.now() >= deadline) {
        clearInterval(poll);
      } else if (this.deps.editor.bufferOf(notePath) !== null) {
        clearInterval(poll);
        void this.open(notePath);
      }
    }, EDITOR_POLL_MS);
  }

  /**
   * Bounded, and it resolves against the derived path (collision suffixes
   * applied), because that is where the file actually sits on disk. A stored-path
   * lookup would hand back the node that lost the collision, i.e. a different
   * note's room.
   */
  private awaitNodeForPath(notePath: string, ms: number): Promise<string | null> {
    const immediate = this.resolveNode(notePath);
    if (immediate !== null) return Promise.resolve(immediate);

    return new Promise<string | null>((resolve) => {
      let done = false;
      const finish = (value: string | null): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        unobserve();
        this.waiters.delete(wake);
        resolve(value);
      };
      const wake = (): void => finish(this.resolveNode(notePath));
      // Every tree transaction, local or remote: the node may be minted by
      // this device's own watcher a moment after the file was created.
      const unobserve = this.deps.tree.observe(() => {
        const id = this.resolveNode(notePath);
        if (id !== null) finish(id);
      });
      this.waiters.add(wake);
      const timer = setTimeout(() => finish(this.resolveNode(notePath)), ms);
    });
  }

  /** The live, valid file node materializing at `notePath`, or null. */
  private resolveNode(notePath: string): string | null {
    const root = this.deps.shareRoot().replace(/\/+$/, '');
    if (root === '') return null;
    if (!notePath.startsWith(`${root}/`)) return null;      // outside the share, and never the root itself
    const rel = notePath.slice(root.length + 1);
    if (rel === '') return null;

    const key = fold(rel);
    const entries = this.deps.tree.entries();
    const kinds = new Map(entries.map(([id, f]) => [id, f.k]));
    const derived = deriveTree(entries);

    let best: string | null = null;
    for (const [id, path] of derived.derivedPath) {
      if (kinds.get(id) !== 'f') continue;                  // a folder is not a note
      if (fold(path) !== key) continue;
      if (best === null || id < best) best = id;
    }
    return best;
  }

  private wakeWaiters(): void {
    for (const wake of [...this.waiters]) wake();
  }

  // ============================================================ teardown + notices

  private closeActive(): void {
    // Before anything else: an observer left on a released document would keep
    // this session publishing a node it no longer holds.
    this.disarmPublisher();
    const session = this.active;
    this.active = null;
    if (session === null) return;
    // Before the release, and before the unmount: this is the last instant at
    // which what the leaf holds is knowable, and it is the string the next open
    // may find still sitting in the reused leaf. See `lastBound`.
    this.lastBound = { nodeId: session.nodeId, text: session.doc.getText('content').toString() };
    try {
      this.deps.editor.unmount();
    } catch {
      /* the view is already gone; nothing left to unbind */
    }
    release(session.provider);
    // `openNodeId()` is null from here, so the queue's deferral on the open note
    // has lifted. Telling it now publishes the note when the user closes it,
    // rather than at the next 30-second tick.
    this.deps.scheduleReconcile?.('sync');
  }

  /**
   * The note stays editable, it simply is not collaborative. This is never an
   * error path: a node that has not arrived, a doc that will not sync and an
   * author who has not published are all "not yet", and a "not yet" is never
   * turned into something destructive.
   */
  private localOnly(notePath: string, reason: string): void {
    this.deps.notice(`${baseOf(notePath)}: ${reason}`);
  }

  /**
   * Which of the two strings about to stop existing are owed a copy.
   *
   * `B` is the buffer, replaced with the shared text. `f` is the file, which
   * Obsidian then saves that same shared text over. A copy is owed for each one
   * that is neither the shared text itself nor provably still held by the
   * workspace.
   *
   * Provably held means the workspace can give those exact bytes back: it holds
   * something (`R !== ''`), and this device has a record of those bytes having
   * been in the workspace's document or on this disk. Notes are never rewritten
   * from the CRDT while closed, so a stale disk copy is the ordinary state of
   * every note a collaborator has touched; without this test, the most common
   * event in the product files a recovery copy and tells the user their work
   * differed.
   *
   * An emptied document holds nothing to give back, so when `R === ''` nothing
   * is ever provably held, whatever the watermarks say.
   *
   * `f` is skipped when `B` is being preserved and the buffer retains it: the
   * buffer is then this device's own continuation of the file, so a second file
   * for one note is noise rather than safety.
   */
  private async lostStrings(nodeId: string, B: string, f: string, R: string): Promise<string[]> {
    const held = async (x: string): Promise<boolean> => {
      if (R === '') return false;
      if (x === '') return true;
      const h = await hashOf(x);
      return this.sharedSeen.get(nodeId) === h
        || this.deps.state.data.contentHash[nodeId]?.sha256 === h;
    };
    const out: string[] = [];
    const keepB = B !== '' && B !== R && !(await held(B));
    if (keepB) out.push(B);
    if (f !== '' && f !== R && f !== B && !(keepB && retains(f, B)) && !(await held(f))) {
      out.push(f);
    }
    return out;
  }

  /**
   * Put `lost` under `ShadowLink Recovered/`, which is at the vault root and
   * outside the share by construction, so the watcher ignores it and no node is
   * ever minted for a preserved copy.
   *
   * Returns the destination path, `''` when there was nothing to preserve, or
   * null when the copy could not be made. Null is not advisory: the caller must
   * not bind after it, because a bind lets Obsidian save the shared text over
   * bytes nothing holds.
   *
   * The name is derived from the content and carries no timestamp. With
   * `VaultPort.create` refusing an occupied path, repeated `file-open`s inside
   * Obsidian's save window land on one name and produce one file, and that
   * survives a plugin reload. It mirrors `Reconciler.forkPathFor`.
   *
   * An occupied name is not proof: `forkName` embeds `hash.slice(0, 8)`, so two
   * revisions of one note sharing a 32-bit prefix land on one name, and a name
   * can also be occupied by a file the user made. So the destination is read and
   * compared. A match is the ordinary case and costs one read; anything else
   * moves to the next window of the same digest, still deterministic, so a second
   * open recomputes the same digest, finds window 0 occupied by other bytes, and
   * lands on the same window 1 the first one did. Eight windows (sha256 is 64 hex
   * characters) and then an honest failure.
   *
   * The file at the canonical path is not removed: Obsidian is about to write the
   * editor's buffer over it, and removing it first would leave the user staring
   * at a missing note for as long as that save took.
   *
   * Every step is inside the try, hashing and name-finding included: a failed
   * preservation must not abort the open and must not be silent, whatever failed.
   *
   * `displaced` says whether the buffer has already been replaced by the time
   * this runs, because one sentence cannot be true of both callers. Before the
   * write nothing is touched, so "the shared copy has not been applied — your text
   * is untouched" is a fact, and tells the user they can still copy their work
   * out by hand. After the bind the note is syncing, the shared copy is on screen,
   * and the characters typed during the preservation window are gone.
   */
  private async preserveCopy(
    notePath: string,
    lost: string,
    displaced = false,
  ): Promise<string | null> {
    // A copy of nothing preserves nothing, and the notice that goes with it
    // would be untrue.
    if (lost.length === 0) return '';
    try {
      const digest = await hashOf(lost);
      const name = baseOf(notePath);
      for (let window = 0; window * 8 < digest.length; window++) {
        const dest = `${RECOVERED_DIR}/${this.forkNameFor(name, digest.slice(window * 8))}`;
        if (!assertInsideShare(this.deps.shareRoot(), dest, true)) {
          throw new Error(`${dest} is not a destination this plugin may write`);
        }
        if (await this.exists(dest)) {
          // Ask the file, do not infer from the name. A destination that already
          // holds these exact bytes is preserved; one that holds anything else (a
          // prefix collision, or a file the user put there) is not this copy and
          // must not be reported as one. A read that cannot answer takes the same
          // branch: an extra file is the safe direction and a false claim is not.
          let held: string | null;
          try {
            held = await this.deps.vault.read(dest);
          } catch {
            held = null;
          }
          if (held === lost) return dest;
          continue;
        }
        if (!(await this.exists(RECOVERED_DIR))) await this.deps.vault.createFolder(RECOVERED_DIR);
        await this.deps.vault.create(dest, lost);
        return dest;
      }
      throw new Error(`no free name under ${RECOVERED_DIR}/ for ${name}`);
    } catch (err) {
      this.deps.notice(
        `Could not save a copy of "${baseOf(notePath)}": ${messageOf(err)}. `
        + (displaced
          // No promise of recovery: the replacement carries
          // `addToHistory.of(false)`, so undo does not reach past it.
          ? `"${baseOf(notePath)}" now shows the shared version, and what was on `
            + 'your screen a moment ago could not be saved anywhere.'
          : 'It is not syncing and the shared copy has not been applied — your text is untouched.'),
      );
      return null;
    }
  }

  /**
   * `Plan.md` -> `Plan (conflicted copy — Ada, 3f9c1a02).md`, falling back to the
   * undecorated form when the display name pushes the result past what
   * `validateRel` accepts. Mirrors `Reconciler.forkPathFor`.
   */
  private forkNameFor(name: string, digest: string): string {
    const who = this.deps.userName;
    const decorated = who.trim() === ''
      ? fallbackForkName(name, digest)
      : forkName(name, digest, who);
    if (validateRel(RECOVERED_DIR, decorated, 'f')) return decorated;
    const plain = fallbackForkName(name, digest);
    if (validateRel(RECOVERED_DIR, plain, 'f')) return plain;
    throw new Error(`no valid name under ${RECOVERED_DIR}/ for ${name}`);
  }

  /**
   * What the user is told after the one arm that displaces anything.
   *
   * The other arms say nothing: they did nothing the user needs to know about.
   * This one names the note and, where there is one, the file, never just "a copy
   * was saved to ShadowLink Recovered/", which leaves them to work out which of
   * the files in it is theirs.
   */
  private reportTakeShared(
    notePath: string,
    preserved: string[],
    bound: boolean,
    unsaved: boolean,
  ): void {
    const name = baseOf(notePath);
    // A refusal leaves the buffer holding the shared text, so the same thing
    // happened to the user's screen — what did not happen is the collaboration.
    const tail = bound ? '' : ' It is not syncing yet; switch away and back to try again.';
    if (preserved.length === 0) {
      this.deps.notice(`"${name}" was updated to the shared version.${tail}`);
      return;
    }
    const where = preserved.length === 1
      ? preserved[0]
      : `${preserved.slice(0, -1).join(', ')} and ${preserved[preserved.length - 1]}`;
    // What these files actually hold. When the copy made after the bind failed,
    // the files that did land are earlier revisions (the buffer the decision was
    // made about, and the file), and the newest one, what was on the screen a
    // moment ago, is nowhere. Calling those "what was on your screen" would send
    // the user to a file missing their last paragraph. `preserveCopy` has already
    // named the failure; this only avoids contradicting it.
    const what = unsaved
      ? `${preserved.length === 1 ? 'An earlier copy is' : 'Earlier copies are'} saved to ${where}`
      : `What was on your screen is saved to ${where}`;
    this.deps.notice(`"${name}" now shows the shared version. ${what}.${tail}`);
  }

  private async exists(path: string): Promise<boolean> {
    try {
      return await this.deps.vault.exists(path);
    } catch {
      return false;
    }
  }

}

// ============================================================ real ports

/**
 * The `Compartment` approach behind `EditorBinding`.
 *
 * `editorExtension()` must be registered exactly once, via
 * `plugin.registerEditorExtension`. The compartment is then reconfigured in
 * place, which is what makes a rename of an open note invisible to the editor.
 *
 * Reconfiguring the compartment is not a mount: it binds a `Y.Text` into
 * whatever document the editor happens to hold, and `y-codemirror.next` will not
 * reconcile the two. `apply` establishes that equality itself, and reports when
 * it cannot.
 */
export class CodeMirrorBinding implements EditorBinding {
  private readonly compartment = new Compartment();
  /** Present in a state once `apply` has appended its history init there. */
  private readonly historyKept = new Compartment();
  private mounted: EditorView | null = null;

  /**
   * `viewFor` resolves the CM6 view of the leaf whose file is `path`, or null;
   * `copiesOf` lists the other views showing the file a view shows.
   */
  constructor(
    private readonly viewFor: (path: string) => EditorView | null,
    private readonly copiesOf: (view: EditorView) => readonly EditorView[] = () => [],
  ) {}

  editorExtension(): Extension {
    return [
      this.compartment.of([]),
      // Obsidian copies a note into its other panes as a `set` edit, peers' text included.
      EditorState.transactionExtender.of((tr) => (
        tr.isUserEvent('set') && this.mounted !== null && tr.newDoc.eq(this.mounted.state.doc)
          ? { annotations: Transaction.addToHistory.of(false) }
          : null
      )),
    ];
  }

  /**
   * The buffer, and nothing else. No writes, no dispatch, no decision.
   *
   * `null` covers both "there is no view for this path" and "there is a view
   * whose state does not carry the compartment". The liveness check belongs
   * here, before anything is read or written, because `Compartment.reconfigure`
   * aimed at a state that does not contain the compartment is inert and silent
   * (`compartment.get(state)` is `undefined` there), so an `apply` into an editor
   * Obsidian has not finished building would report success having bound nothing,
   * and the session would behave as though the user were editing collaboratively.
   */
  bufferOf(notePath: string): string | null {
    const view = this.viewFor(notePath);
    if (view === null) return null;
    if (this.compartment.get(view.state) === undefined) return null;
    return view.state.doc.toString();
  }

  apply(
    notePath: string,
    text: Y.Text,
    awareness: SessionAwareness,
    plan: MountPlan,
  ): MountResult {
    const view = this.viewFor(notePath);
    if (view === null) return { ok: false };
    // Liveness again, before anything is written: `bufferOf` and this are two
    // calls, and on the one arm that has an await between them Obsidian may have
    // rebuilt the state in the meantime.
    if (this.compartment.get(view.state) === undefined) return { ok: false };

    // What is on screen now, re-read rather than trusted. Not necessarily the
    // file's bytes: Obsidian saves a dirty buffer asynchronously, so from the
    // user's first keystroke after the open began this is the newest copy of the
    // note anywhere.
    const now = view.state.doc.toString();
    if (now !== plan.expect && plan.kind !== 'take-shared') {
      // The decision was made about a buffer that no longer exists. On the two
      // arms that write the buffer into the CRDT that is a can't-happen (there is
      // no await between `bufferOf` and here), and a can't-happen that writes a
      // stale string into a shared document is worth one comparison. Nothing is
      // written; the caller re-reads and re-decides.
      //
      // `take-shared` proceeds: its preservation is already confirmed on disk, and
      // the buffer it actually displaces is `now`, which is what it reports.
      return { ok: false, stale: true };
    }

    let replaced: string | undefined;
    if (plan.kind === 'converge-up') {
      // The CRDT comes up to the buffer, in one transaction and as genuine ops,
      // so peers receive an edit rather than a whole-document rewrite. `yCollab`
      // is not installed yet, so nothing echoes this back, and the editor is not
      // dispatched into at all, so the cursor and the selection survive.
      const edit = plan.edit;
      text.doc?.transact(() => {
        if (edit.to > edit.from) text.delete(edit.from, edit.to - edit.from);
        if (edit.insert !== '') text.insert(edit.from, edit.insert);
      });
    } else if (plan.kind === 'take-shared') {
      replaced = now;
      // Replacing the whole document is the bluntest convergence: the user's
      // selection is remapped through a change that touches every character, so a
      // cursor mid-note lands at the start, and any inline decoration state for
      // the old text is discarded. A minimal diff is not available: the two sides
      // are independent revisions of one note, not two points of one edit
      // history, and a diff that guesses wrong writes the guess into the CRDT for
      // every peer. After the blunt version the editor holds exactly the
      // workspace's text.
      //
      // `addToHistory: false` keeps the replacement out of the undo stack: once
      // `yCollab` is installed one Ctrl+Z would push the stale local revision back
      // through `YSyncPluginValue.update` as a local edit, and broadcast it to
      // every peer.
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: text.toString() },
        annotations: Transaction.addToHistory.of(false),
      });
    }

    // Two dispatches, not one, and the replacement goes first. First, because
    // `yCollab` is not installed yet, so `YSyncPluginValue` cannot see the
    // replacement and cannot echo the old bytes back into the shared document.
    // Separate, because a single dispatch would depend on CodeMirror constructing
    // a newly added `ViewPlugin` from the post-transaction state and never handing
    // it that transaction's `update()`: true of the copy in this repo, but
    // `@codemirror/state` and `@codemirror/view` are `external` in the build, so
    // at runtime this is Obsidian's CodeMirror and not one this suite can pin.
    //
    // `yCollab` types its awareness parameter as `any`; the structural interface
    // above is what the session is allowed to depend on, and the real provider
    // hands over a y-protocols Awareness that satisfies both.
    //
    // Every way to undo reaches the editor's own history: the keys, both Edit menu items, a
    // `beforeinput` and `Editor.undo()`. It starts each bind empty: Obsidian restores a reopened
    // note's history, and nothing in it was recorded against the shared text.
    //
    // The field takes its value from the first `historyField.init` in the state, again whenever
    // that changes. A reopened note holds Obsidian's, with the history saved at its last close,
    // after this compartment. The one appended here, as high as the one in this compartment and
    // after it, comes first once this compartment empties or the plugin unloads, so the editor
    // keeps the history it has. Never into a state Obsidian rebuilt without this compartment.
    const keep = this.compartment.get(view.state) !== undefined
      && this.historyKept.get(view.state) === undefined
      ? [StateEffect.appendConfig.of(Prec.highest(this.historyKept.of(
        historyField.init(() => view.state.field(historyField)),
      )))]
      : [];
    view.dispatch({
      effects: [this.compartment.reconfigure([
        yCollab(text, awareness, { undoManager: false }),
        Prec.highest(historyField.init(
          () => EditorState.create({ extensions: history() }).field(historyField),
        )),
        // Obsidian's Edit > Redo sends Mod-Shift with a lowercase `z`, which its keymap reads as
        // Mod-z: an undo whenever there is one left.
        Prec.high(EditorView.domEventHandlers({
          keydown: (event, editor) => {
            if (event.key !== 'z' || !event.shiftKey || !(event.ctrlKey || event.metaKey)) return false;
            redo(editor);
            return true;
          },
        })),
        // y-sync dispatches a peer's edit once the `Y.Text` holds it, and a local edit before. A
        // `set` edit that leaves this pane holding what another pane of the note holds is Obsidian
        // copying that pane into this one: it is that pane's to undo. Its other `set` edits, from
        // the properties editor or a reload from disk, are this pane's.
        EditorState.transactionExtender.of((tr) => (
          tr.docChanged && (
            (tr.isUserEvent('set')
              && this.copiesOf(view).some((copy) => copy.state.doc.eq(tr.newDoc)))
            || (tr.newDoc.length === text.length && tr.newDoc.toString() === text.toString())
          )
            ? { annotations: Transaction.addToHistory.of(false) }
            : null
        )),
      ]), ...keep],
    });

    // The gate: raw `===`, re-read from the live state after every dispatch.
    //
    // Not normalized, although CodeMirror cannot hold a CRLF: `yCollab` indexes
    // the raw text, so a normalized comparison would answer "equal" for a
    // `Y.Text` that still holds `\r`, bind it, and every later remote delta would
    // address a position the editor does not have (`Invalid change range 22 to 22
    // (in doc of length 20)`). The equality is made achievable instead: the
    // session repairs the document before anything compares it, so both sides are
    // LF-only by the time they get here. One that still holds a `\r` is refused:
    // there is no configuration in which such a document and a buffer are equal.
    if (
      this.compartment.get(view.state) === undefined
      || text.toString() !== view.state.doc.toString()
    ) {
      // `ok` claims that the binding is installed and that the editor holds the
      // shared text. If either is false after the dispatches, say so rather than
      // let the session record a watermark and defer repairs for a note nothing is
      // bound to. The buffer is left holding whatever it now holds: restoring a
      // stale revision would only re-dirty it with bytes the workspace has already
      // moved past.
      //
      // `replaced` is reported here too: the displaced characters are exactly as
      // gone as after a success, so the caller owes them the same copy.
      try {
        view.dispatch({ effects: this.compartment.reconfigure([]) });
      } catch {
        /* the view was destroyed with its leaf */
      }
      return { ok: false, replaced };
    }

    this.mounted = view;
    return { ok: true, replaced };
  }

  unmount(): void {
    const view = this.mounted;
    this.mounted = null;
    if (view === null) return;
    try {
      view.dispatch({ effects: this.compartment.reconfigure([]) });
    } catch {
      /* the view was destroyed with its leaf */
    }
  }
}

// ============================================================ helpers

/**
 * Give the room back. Never throws: teardown is not optional.
 *
 * It neither destroys the document nor disconnects. The document belongs to
 * `RoomRegistry`, which destroys it when the last borrower releases, and a shared
 * connection is not this session's to take down.
 */
function release(provider: SessionProvider): void {
  try {
    provider.destroy();
  } catch {
    /* already gone */
  }
}

/**
 * Normalize on the way in: the normalized form is the only form that exists
 * inside ShadowLink, and it is what gets written.
 *
 * `\r\n?` and not `\r\n`. CodeMirror normalizes a lone `\r` as well
 * (`EditorState.create({ doc: 'a\rb' })` yields `"a\nb"`, length 3), so a
 * half-normalizer makes a lone `\r` compare unequal to its own normalization, for
 * ever: the buffer holds `one\ntwo`, the document holds `one\rtwo`, the mount
 * refuses, and every launch makes another recovery file for a note nothing was
 * wrong with.
 *
 * Never normalize a comparison that decides a binding. `yCollab` indexes the raw
 * text, so a normalized comparison of an unnormalized document leaves a note one
 * position out per line ending. The bind gate compares raw, and
 * `repairLineEndings` is what makes that equality achievable.
 */
function toLF(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

function baseOf(path: string): string {
  const i = path.lastIndexOf('/');
  return i === -1 ? path : path.slice(i + 1);
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
