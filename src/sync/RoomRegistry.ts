// src/sync/RoomRegistry.ts
// One refcounted `Y.Doc` per room, borrowed by every consumer.
//
// The editing session and the headless publishes borrow the same document for a
// room instead of each building one. Two documents for one room cannot see each
// other's writes, and `insertIfEmpty`'s emptiness check is a check on one
// document: asked of two, it answers "empty" twice and the note is published
// concatenated with itself.
//
//     const lease = registry.acquire('n_abc');   // refs 0 -> 1, doc created
//     const other = registry.acquire('n_abc');   // refs 1 -> 2, same doc
//     lease.release();                           // refs 2 -> 1, doc kept
//     other.release();                           // refs 1 -> 0, doc destroyed
//
// The document and the `Awareness` are the registry's, not the transport's. A
// `MuxRoom` and a `WebsocketProvider` both accept them rather than making them,
// so the connection under a live room can be replaced without the borrowers
// noticing, which an old server forces (see `switchTransport`). If the transport
// owned the document, a fallback would leave the editor's `yCollab` binding on a
// document nothing is connected to.
//
// The flush timeout is the caller's: the headless path waits 8 s and the editing
// session 5 s, so `RoomConnection.flush` takes the number rather than picking one.
//
// Presence belongs to the session, not to a lease. Every holder of a room shares
// one `Awareness` and one local state on it, so a holder that nulls it speaks for
// all of them, and a holder that cannot re-announce leaves the user editing
// invisibly. The rule runs in both directions:
//
//   * Announcing is always allowed and makes the announcer the room's presence
//     holder, whatever the local state was: null, `{}`, or a holder that leaked
//     without withdrawing. A mount is never refused by a departure before it.
//   * Withdrawing is the holder's alone. A lease that never announced cannot null
//     what another one announced, so the headless consumers (the publish queue and
//     the reconciler, which set no cursor) cannot touch presence at all, whichever
//     of them releases last.
//
// `RoomEntry` keeps the holder's identity, and those two calls are the only writers
// of the local state in this file besides the room's own teardown, which is the
// awareness ending rather than another holder speaking for it.
//
// No `obsidian` import, no node builtins, and no transport: this file names what a
// connection must be able to do and never builds one.

import * as Y from 'yjs';
import * as awarenessProtocol from 'y-protocols/awareness';

import { NOTE_SYNC_TIMEOUT_MS } from '../tree/constants.ts';
import type { DocHandle, DocPort } from './DocPort.ts';
import type {
  PresenceUser, ProviderPort, SessionProvider, SessionRoom,
} from './WorkspaceSession.ts';

/** Flush deadline for the headless path (`RegistryDocPort`). */
const DOC_FLUSH_TIMEOUT_MS = 8_000;

/** Flush deadline for the editing session (`RegistryProviderPort`). */
const SESSION_FLUSH_TIMEOUT_MS = 5_000;

// ============================================================ the transport seam

/**
 * One room's live connection to the workspace, over whatever carries it.
 *
 * Satisfied by `MuxRoom` and by the per-room `WebsocketProvider` the
 * compatibility route uses. The document and the `Awareness` are handed in: a
 * connection may be built and destroyed several times over one room's life, and
 * neither of those two objects may move when it is.
 */
export interface RoomConnection {
  /** True only after a genuine handshake on the current connection, never a timeout. */
  readonly synced: boolean;
  on(event: 'sync', handler: (isSynced: boolean) => void): void;
  off(event: 'sync', handler: (isSynced: boolean) => void): void;
  /**
   * Resolves true only once the server has acknowledged this room's pending
   * updates. `ms` is the caller's deadline (see the header).
   */
  flush(ms: number): Promise<boolean>;
  /** Release the connection. Never the document, and never the `Awareness`. */
  destroy(): void;
}

/** Builds one connection per room, over one route. */
export interface RoomTransport {
  open(room: string, doc: Y.Doc, awareness: awarenessProtocol.Awareness): RoomConnection;
}

/**
 * A borrowed reference to one room.
 *
 * Every member reads through the registry's entry rather than capturing the
 * connection, so a lease taken before a `switchTransport` keeps working after it.
 */
export interface RoomLease {
  readonly room: string;
  /** The room's one document. The registry destroys it; a borrower must not. */
  readonly doc: Y.Doc;
  readonly awareness: awarenessProtocol.Awareness;
  readonly synced: boolean;
  on(event: 'sync', handler: (isSynced: boolean) => void): void;
  off(event: 'sync', handler: (isSynced: boolean) => void): void;
  flush(ms: number): Promise<boolean>;
  /**
   * Put this client in the room on this lease's behalf, and make this lease the
   * room's presence holder.
   *
   * Writes the whole local state rather than a field, which is what makes a mount
   * onto an entry another borrower kept alive visible at all. Nothing refuses it.
   */
  announcePresence(user: PresenceUser): void;
  /**
   * Take this client back out of the room, only if this lease is the one that put
   * it there. A borrower that announced nothing removes nothing.
   */
  withdrawPresence(): void;
  /** Give the reference back. Idempotent: borrowers release in a `finally`. */
  release(): void;
}

// ============================================================ one room

/**
 * A connection that is not one, for a registry that has been destroyed.
 *
 * A destroyed registry still hands back a lease rather than throwing, since the
 * caller's `finally` closes it either way. This is its answer: not synced,
 * nothing confirmed.
 */
const DEAD_CONNECTION: RoomConnection = {
  synced: false,
  on: () => undefined,
  off: () => undefined,
  flush: () => Promise.resolve(false),
  destroy: () => undefined,
};

class RoomEntry {
  readonly doc = new Y.Doc();
  readonly awareness: awarenessProtocol.Awareness;

  refs = 0;
  released = false;

  private connection: RoomConnection = DEAD_CONNECTION;

  /**
   * The one lease currently speaking for this client's presence here, or null.
   *
   * An identity check rather than a role check on purpose: what has to be
   * impossible is one holder nulling the local state another holder wrote, and only
   * the object that announced tells them apart. A borrower that never announced is
   * never in this field and can never take a cursor off the screen.
   */
  private presenceHolder: object | null = null;

  /**
   * The borrowers' handlers, held here rather than on the connection.
   *
   * A swap destroys one connection and builds another; a handler registered on the
   * old one would stop being called, and the session's `waitForSync` would wait out
   * its whole deadline against a room that had synced.
   */
  private readonly syncHandlers = new Set<(isSynced: boolean) => void>();

  private readonly relay = (isSynced: boolean): void => {
    for (const handler of [...this.syncHandlers]) handler(isSynced);
  };

  constructor(readonly room: string) {
    this.awareness = new awarenessProtocol.Awareness(this.doc);
  }

  get synced(): boolean {
    return this.connection.synced;
  }

  open(transport: RoomTransport): void {
    this.connection = transport.open(this.room, this.doc, this.awareness);
    this.connection.on('sync', this.relay);
  }

  /**
   * Swap the route under a live room, keeping the document and the awareness.
   *
   * Presence is untouched in both directions. A swap is not a departure (the user
   * has not left the note) and not a mount: the holder that announced is still
   * holding, and its local state stays on the awareness this method does not
   * replace.
   *
   * Known gap, left open: if this client's state is ever removed server-side across
   * a swap, the re-announcement on the new connection carries the same awareness
   * clock, and a peer that has seen that clock ignores it until `y-protocols`' 15 s
   * renewal. `main.ts` only switches from `onUnsupported`, which fires after the
   * link is already down and no leave is written, so the shipped path does not
   * reach it. Re-stamping the local state here would close it, at the cost of a
   * behaviour change on the fallback path with no reachable trigger.
   */
  reopen(transport: RoomTransport): void {
    const previous = this.connection;
    previous.off('sync', this.relay);
    // Dead before the dial, not after it. If `transport.open` throws, the field
    // must not still name a connection already destroyed: `MuxRoom.synced` reads a
    // latched flag and the link, neither of which its `destroy()` clears, so a
    // destroyed room on a live link answers `true`.
    this.connection = DEAD_CONNECTION;
    try {
      previous.destroy();
    } catch {
      /* teardown is not optional */
    }
    this.open(transport);
  }

  on(handler: (isSynced: boolean) => void): void {
    this.syncHandlers.add(handler);
  }

  off(handler: (isSynced: boolean) => void): void {
    this.syncHandlers.delete(handler);
  }

  flush(ms: number): Promise<boolean> {
    return this.connection.flush(ms);
  }

  /**
   * `holder` puts this client in the room, and becomes the one that may take it
   * out again.
   *
   * `setLocalState`, not `setLocalStateField`: `y-protocols`' field setter returns
   * silently when the local state is null, so a mount onto an entry whose previous
   * holder withdrew would announce nothing (no wire traffic, no clock advance), and
   * since the 15 s renewal re-sends only a non-null state, it would stay invisible
   * for the life of the entry. That is the case whenever another borrower, such as
   * the publish queue, keeps the room alive across a note being closed and reopened.
   *
   * Writing the state whole is also the right semantics for a mount: what the
   * previous binding left on the shared local state (`y-codemirror.next`'s `cursor`
   * field, addressing an editor that is gone) must not survive into it.
   */
  claimPresence(holder: object, user: PresenceUser): void {
    this.presenceHolder = holder;
    try {
      this.awareness.setLocalState({ user });
    } catch {
      /* an awareness that is already gone has nowhere to be */
    }
  }

  /**
   * `holder` leaves the room, if it is the holder that arrived.
   *
   * Without the guard, the publish queue's release would null an open note's
   * cursor every time its drain lands.
   */
  withdrawPresence(holder: object): void {
    if (this.presenceHolder !== holder) return;
    this.presenceHolder = null;
    this.announceDeparture();
  }

  /**
   * Say this client is gone from the room, through the live connection.
   *
   * The awareness update is written by the connection's own update handler, so a
   * removal made after `connection.destroy()`, such as the one `awareness.destroy()`
   * makes, reaches no peer. Hence the ordering in `destroy()` below.
   *
   * Idempotent: `removeAwarenessStates` emits nothing for a client whose state is
   * already gone.
   */
  private announceDeparture(): void {
    try {
      awarenessProtocol.removeAwarenessStates(this.awareness, [this.doc.clientID], 'local');
    } catch {
      /* an awareness that is already gone has nothing to announce */
    }
  }

  /** The departure, then the connection, the awareness and the document, once. */
  destroy(): void {
    if (this.released) return;
    this.released = true;
    // The departure goes first, while the connection can still carry it, so a
    // peer does not keep showing this user's cursor in a closed note until the
    // awareness protocol's 30 s staleness sweep. y-websocket's teardown broadcasts
    // a null state for the same reason.
    //
    // At refcount zero both shipped routes also make the server remove the same
    // states a moment later (the mux through the leave frame `connection.destroy()`
    // writes, the compatibility route through its socket closing), so only the
    // unit fake, which records whether the removal reached the wire while there was
    // one, notices this line missing. It is kept so "the cursor goes before the
    // room does" belongs to this file; a later transport may have no socket to die.
    //
    // Unguarded, which is not an exception to the header's rule: the `Awareness` is
    // destroyed two steps down, so this is the object ending, not another holder
    // speaking for the session, and the next `acquire` of this name builds a fresh
    // `Awareness` whose constructor sets `{}`. The holder is cleared with it so a
    // lease that outlives the entry (`registry.destroy()` while a session still
    // holds one, from `main.ts`'s `dispose()`) cannot withdraw a presence that no
    // longer exists. A stale withdraw would emit nothing anyway, since the awareness
    // then holds no state for this client; the clearing keeps the property here
    // rather than relying on the later lines.
    this.presenceHolder = null;
    this.announceDeparture();
    this.connection.off('sync', this.relay);
    this.syncHandlers.clear();
    for (const step of [
      (): void => { this.connection.destroy(); },
      // `WebsocketProvider.destroy()` does not destroy an `Awareness` it was
      // handed, and `MuxRoom` does not either when it did not build one. Whoever
      // built it destroys it, and here that is this object.
      //
      // `y-protocols` registers `doc.on('destroy', () => this.destroy())`, so the
      // next step would tear the awareness down too; this step is kept so a
      // `doc.destroy()` that throws cannot leave the awareness's 3-second interval
      // running.
      (): void => { this.awareness.destroy(); },
      (): void => { this.doc.destroy(); },
    ]) {
      try {
        step();
      } catch {
        /* already gone */
      }
    }
    this.connection = DEAD_CONNECTION;
  }
}

// ============================================================ RoomRegistry

/**
 * The one owner of a room's document.
 *
 * `acquire` takes a room name and nothing else: no parameter lets a caller supply
 * a second document for a room, and no consumer constructs one.
 * `RoomRegistry.test.ts` and `one-doc-per-room.test.ts` hold that, the second by
 * scanning shipped source so it also binds callers not yet written.
 */
export class RoomRegistry {
  private readonly entries = new Map<string, RoomEntry>();

  /** How many documents this registry has ever built for a room. A leak detector. */
  private readonly built = new Map<string, number>();

  private transport: RoomTransport;
  private destroyed = false;
  private reopens = 0;
  private reopenFailures = 0;

  constructor(transport: RoomTransport) {
    this.transport = transport;
  }

  /**
   * Borrow `room`. The same name always yields the same document while any lease
   * is outstanding.
   */
  acquire(room: string): RoomLease {
    // A torn-down registry still hands back a lease, because callers close in a
    // `finally`. It is an honest one: a document connected to nothing, which never
    // syncs and confirms nothing.
    if (this.destroyed) {
      const orphan = new RoomEntry(room);
      return leaseOf(orphan, () => { orphan.destroy(); });
    }

    let entry = this.entries.get(room);
    if (entry === undefined) {
      entry = new RoomEntry(room);
      this.entries.set(room, entry);
      this.built.set(room, (this.built.get(room) ?? 0) + 1);
      // A dial that throws (the link refuses a room it already holds) must not
      // leave the room in the map: every later `acquire` would reuse the half-built
      // entry, a room connected to nothing and `synced === false` for the rest of
      // the session. It also holds an `Awareness`, whose 3-second interval keeps the
      // process alive, so a test run would hang rather than fail.
      try {
        entry.open(this.transport);
      } catch (err) {
        this.entries.delete(room);
        entry.destroy();
        throw err;
      }
    }
    const held = entry;
    held.refs += 1;
    return leaseOf(held, () => { this.releaseEntry(room, held); });
  }

  /**
   * Move every live room onto another route, keeping every document.
   *
   * The vault's one socket carries the note rooms as well as `_tree`, and a link
   * the server does not speak makes `connect()` a permanent no-op for all of them.
   * Without this, a client talking to a server without the mux would keep its tree
   * through the compatibility bridge, which covers `_tree` only, and lose note sync
   * entirely.
   *
   * The new connection re-handshakes from the state vector of the document it was
   * handed, and nothing is marked synced before that handshake completes.
   */
  switchTransport(next: RoomTransport): void {
    if (this.destroyed) return;
    if (next === this.transport) return;
    this.transport = next;
    for (const entry of this.entries.values()) {
      // Per-room containment, as `server/mux.js` does on its side: one room that
      // cannot be reopened may not strand the rooms after it. It is left with
      // `synced` false and `flush` false rather than a stale connection, and the
      // next pass finds it that way.
      try {
        entry.reopen(next);
      } catch {
        this.reopenFailures += 1;
      }
      this.reopens += 1;
    }
  }

  // ---------------------------------------------------------- census

  /**
   * How many live documents exist for `room`: zero or one, at every instant, on
   * every path.
   */
  liveDocs(room: string): number {
    return this.entries.has(room) ? 1 : 0;
  }

  /** Outstanding leases on `room`. */
  refs(room: string): number {
    return this.entries.get(room)?.refs ?? 0;
  }

  /** Every room currently held, sorted. */
  liveRooms(): string[] {
    return [...this.entries.keys()].sort();
  }

  /**
   * How many documents this registry has ever built for `room`.
   *
   * One while a lease is continuously held, however many borrowers come and go;
   * it rises only when a room went to zero and was asked for again.
   */
  docsBuilt(room: string): number {
    return this.built.get(room) ?? 0;
  }

  /** How many connections `switchTransport` has replaced, in total. */
  get connectionsReplaced(): number {
    return this.reopens;
  }

  /** How many of those could not be reopened, and were left unsynced. */
  get connectionsNotReplaced(): number {
    return this.reopenFailures;
  }

  get isDestroyed(): boolean {
    return this.destroyed;
  }

  /** Tear every room down, whatever is still holding one. The plugin's `onunload`. */
  destroy(): void {
    this.destroyed = true;
    for (const entry of this.entries.values()) entry.destroy();
    this.entries.clear();
  }

  private releaseEntry(room: string, entry: RoomEntry): void {
    entry.refs -= 1;
    if (entry.refs > 0) return;
    // Only if it is still ours: a `destroy()` in between has already cleared the
    // map, and a room re-acquired since would be a different entry.
    if (this.entries.get(room) === entry) this.entries.delete(room);
    entry.destroy();
  }
}

/**
 * One borrowed reference, reading through the entry.
 *
 * Nothing here captures the connection: `switchTransport` replaces it under a
 * live lease and every member has to follow. `release` is one-shot per lease, so
 * a borrower closing twice cannot drop a reference somebody else is holding.
 *
 * The lease is its own presence identity: `holder` belongs to this lease and
 * nothing else can be handed it, so a second borrower calling `withdrawPresence()`
 * presents a different object and the entry declines it.
 */
function leaseOf(entry: RoomEntry, giveBack: () => void): RoomLease {
  let live = true;
  const holder = {};
  return {
    room: entry.room,
    doc: entry.doc,
    awareness: entry.awareness,
    get synced(): boolean { return live && entry.synced; },
    on: (_event, handler) => { entry.on(handler); },
    off: (_event, handler) => { entry.off(handler); },
    flush: (ms) => (live ? entry.flush(ms) : Promise.resolve(false)),
    // A released lease announces nothing: the reference it would be speaking on
    // behalf of is gone, and the entry may already belong to somebody else.
    announcePresence: (user) => { if (live) entry.claimPresence(holder, user); },
    withdrawPresence: () => { entry.withdrawPresence(holder); },
    release: () => {
      if (!live) return;
      live = false;
      giveBack();
    },
  };
}

// ============================================================ the two consumers

interface RegistryHandle extends DocHandle {
  readonly room: string;
  readonly id: number;
}

/**
 * `DocPort` over the registry, for the publish queue and the reconciler.
 *
 * A handle is returned whether or not the room synced, the text is withheld when
 * it did not, `close` is idempotent and cannot over-release, and `flush` is a real
 * acknowledgement.
 *
 * An unsynced document is not necessarily empty. A re-acquired room is hydrated
 * from `RoomLedger`'s bytes when it is acquired, so an unsynced handle can carry
 * the room's whole text with no server behind it. `insertIfEmpty` then finds
 * content and declines, which is the safe direction, and every caller gates on
 * `synced` before it reads anything. But non-empty does not imply synced, and no
 * test catches a new caller that assumes it does: `synced` is the only thing that
 * says the server has been heard from; the document's length says only what this
 * client remembers.
 *
 * The client also remembers notes it is not subscribed to. After a server-side
 * loss the ledger's row outlives the server's copy, so re-acquiring a closed note
 * re-uploads it from that stale row. That is CRDT-correct (it makes the ledger a
 * backup rather than a cache), but this client's memory of a note can outlive the
 * server's.
 */
export class RegistryDocPort implements DocPort {
  private readonly live = new Map<number, RoomLease>();
  private nextHandleId = 1;
  private closed = false;

  private readonly syncTimeoutMs: number;
  private readonly flushTimeoutMs: number;

  constructor(
    private readonly registry: RoomRegistry,
    options: { syncTimeoutMs?: number; flushTimeoutMs?: number } = {},
  ) {
    this.syncTimeoutMs = options.syncTimeoutMs ?? NOTE_SYNC_TIMEOUT_MS;
    this.flushTimeoutMs = options.flushTimeoutMs ?? DOC_FLUSH_TIMEOUT_MS;
  }

  async openHeadless(
    room: string,
  ): Promise<{ text: string; synced: boolean; handle: DocHandle }> {
    const handle: RegistryHandle = { room, id: this.nextHandleId++ };
    if (this.closed) return { text: '', synced: false, handle };

    const lease = this.registry.acquire(room);
    this.live.set(handle.id, lease);

    const synced = await waitSync(lease, this.syncTimeoutMs);
    // The handle is returned either way: branching on `synced` is the caller's
    // obligation, and withholding the handle would only hide a caller that does not.
    if (!synced) return { text: '', synced: false, handle };
    return { text: lease.doc.getText('content').toString(), synced: true, handle };
  }

  async insertIfEmpty(handle: DocHandle, text: string): Promise<boolean> {
    const lease = this.leaseOf(handle);
    if (lease === null) return false;
    const content = lease.doc.getText('content');
    if (content.length !== 0) return false;                  // never seed over content
    content.insert(0, text);
    return true;
  }

  async flush(handle: DocHandle): Promise<boolean> {
    const lease = this.leaseOf(handle);
    if (lease === null) return false;
    return lease.flush(this.flushTimeoutMs);
  }

  close(handle: DocHandle): void {
    const h = handle as RegistryHandle;
    if (typeof h.id !== 'number') return;
    const lease = this.live.get(h.id);
    if (lease === undefined) return;                         // already released
    this.live.delete(h.id);
    lease.release();
  }

  /** Give every handle this port is holding back. The registry outlives it. */
  destroy(): void {
    this.closed = true;
    for (const lease of this.live.values()) lease.release();
    this.live.clear();
  }

  private leaseOf(handle: DocHandle): RoomLease | null {
    const h = handle as RegistryHandle;
    if (typeof h.id !== 'number') return null;
    return this.live.get(h.id) ?? null;    // a released handle has nothing to await
  }
}

/**
 * `ProviderPort` over the registry, for the editing session.
 *
 * The session borrows the document and the connection. The room is `n_<nodeId>`,
 * `synced` is a genuine handshake and never a timeout, and `destroy()` means "this
 * session is done with the room": it gives a reference back rather than tearing a
 * socket down, because the publish queue may be holding the same room.
 */
export class RegistryProviderPort implements ProviderPort {
  private readonly flushTimeoutMs: number;

  constructor(
    private readonly registry: RoomRegistry,
    options: { flushTimeoutMs?: number } = {},
  ) {
    this.flushTimeoutMs = options.flushTimeoutMs ?? SESSION_FLUSH_TIMEOUT_MS;
  }

  connect(room: string): SessionRoom {
    const lease = this.registry.acquire(room);
    return { doc: lease.doc, provider: new LeaseProvider(lease, this.flushTimeoutMs) };
  }
}

class LeaseProvider implements SessionProvider {
  constructor(
    private readonly lease: RoomLease,
    private readonly flushTimeoutMs: number,
  ) {}

  get synced(): boolean {
    return this.lease.synced;
  }

  get awareness(): awarenessProtocol.Awareness {
    return this.lease.awareness;
  }

  on(event: 'sync', handler: (isSynced: boolean) => void): void {
    this.lease.on(event, handler);
  }

  off(event: 'sync', handler: (isSynced: boolean) => void): void {
    this.lease.off(event, handler);
  }

  flush(): Promise<boolean> {
    return this.lease.flush(this.flushTimeoutMs);
  }

  /**
   * This session is in the room, and every peer is to be told so, on every mount.
   *
   * This call and `destroy()` below are the only two things in the client that
   * move this session's presence, and they go through the same lease so they
   * cannot disagree about what they write into.
   */
  announcePresence(user: PresenceUser): void {
    this.lease.announcePresence(user);
  }

  /**
   * This session is done with the room, and the room may not be done.
   *
   * The cursor goes even when the room stays, which a leave frame cannot do. The
   * `Awareness` is shared by both consumers, so it outlives the leaf closing
   * whenever the publish queue still holds the room, and the session's `user`
   * state would outlive it too: `y-protocols` renews a live local state every 15 s,
   * so a peer's 30 s staleness sweep would never fire and the departed user's
   * cursor would stay indefinitely.
   *
   * Withdrawn before the reference goes back: after it, the room may already be
   * torn down with no connection left to say it on.
   *
   * It withdraws this lease's own announcement only, and the entry declines a
   * withdrawal from anything else. `RegistryDocPort` announces nothing, so it cannot
   * reach presence at all, and a drain landing under an open note cannot wipe its
   * cursor.
   */
  destroy(): void {
    this.lease.withdrawPresence();
    this.lease.release();
  }
}

/**
 * Resolves true only on a genuine sync event. A timeout is not a sync.
 */
function waitSync(lease: RoomLease, ms: number): Promise<boolean> {
  if (lease.synced) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    let done = false;
    const finish = (value: boolean): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      lease.off('sync', onSync);
      resolve(value);
    };
    const onSync = (isSynced: boolean): void => { if (isSynced) finish(true); };
    lease.on('sync', onSync);
    const timer = setTimeout(() => finish(lease.synced), ms);
  });
}
