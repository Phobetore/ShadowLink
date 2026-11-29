// src/sync/MuxRoom.ts
// One room's y-websocket protocol, riding one subscription on a `MuxLink`.
//
// A port of `y-websocket`'s message handling — the same four message tags, the
// same handshake on connect, the same "reply only if the encoder grew" rule — with
// the socket replaced by a room subscription. The payload inside a frame is
// therefore byte-identical to what a `WebsocketProvider` would have written on its
// own socket, which is what lets the server relay it through an unmodified
// `DocHub`, and what lets a mux client and a legacy per-room client share one
// document.
//
// Deliberately absent, because the link does each of these once for the vault:
//
//  * no reconnect loop — the link has one;
//  * no `process.on('exit')` handler — y-websocket registers one per provider,
//    which at 2,000 rooms is 2,000 exit handlers;
//  * no BroadcastChannel — `disableBc: true` is what every shipped provider
//    passes;
//  * no 30-second "no message received" watchdog that closes the socket. One
//    quiet room may not drop a socket that 1,999 other rooms are using. Liveness
//    is the link's business only (`MuxLink.armIdleWatch`); what a room owes the
//    link is `onProbe`: something the server will answer, on demand.
//
// Two modes. By default the room subscribes in its constructor and leaves in
// `destroy()`, which is what `TreeTransport` builds. Given `options.subscription`
// it rides a subscription an owner holds: it subscribes to nothing, leaves
// nothing, handshakes only when the owner calls `onLinkOpen()`, and the four link
// callbacks are public so the owner can route frames to its own bookkeeping and to
// this tier from the one handler the link holds. That mode lets a subscription
// outlive the document built over it: unsubscribing to rebuild a room around a
// fresh document leaves the link with no handler for it, and `MuxLink` drops
// whatever lands in that window.
//
// The acknowledgement. `ProviderAck`'s guarantee is "frames on one socket are
// delivered and processed in order, so a SyncStep1 written after our updates can
// only be answered once the server has applied them". On the mux that holds across
// every room on the socket, because there is one socket. `RoomSocketView` is what
// lets the unmodified `ProviderAck` sit on a room. A confirmation that comes before
// the server has the bytes is permanent content loss rather than a retry, so this
// is a re-hosting and not a re-implementation.
//
// No `obsidian` import, no node builtins.

import * as Y from 'yjs';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as authProtocol from 'y-protocols/auth';
import * as syncProtocol from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';

import type { MuxLink, MuxSubscription } from './MuxLink.ts';
import { ProviderAck, type AckSocket } from './ProviderAck.ts';

/** y-websocket's outer message tags, at the installed 1.5.4. */
const MESSAGE_SYNC = 0;
const MESSAGE_AWARENESS = 1;
const MESSAGE_AUTH = 2;
const MESSAGE_QUERY_AWARENESS = 3;

const WS_CLOSED = 3;

/** How long a `flush` waits for the round trip, matching `ObsidianDocPort`'s. */
const FLUSH_TIMEOUT_MS = 8_000;

type SyncHandler = (isSynced: boolean) => void;
type StatusHandler = (event: { status: string }) => void;

/**
 * A subscription this room rides rather than owns, and the owner's count of the
 * questions already on it.
 *
 * Why the room does not own it: a subscription that outlives the document built
 * over it is what makes hydrating a cold room lossless. Unsubscribing and
 * subscribing again around the new document leaves a window in which the link
 * holds no handler for the room, and `MuxLink` drops whatever lands in it, which
 * can be a user's keystroke. So the owner subscribes once, for the room's whole
 * life, and hands the same subscription to each tier in turn.
 *
 * Why the count comes with it: the room is not the only writer of SyncStep1s on
 * this wire, because the owner asks its own while the room is cold. Two questions
 * on the wire and one in the ack is a premature confirmation — the cold answer
 * flips `synced` and retires a flush's target that the server met before it saw
 * the edits that flush exists to prove. `outstandingStep1s()` is a number and not
 * a flag because a re-hydrate can happen with a timed-out flush's question still
 * in flight, which makes two.
 */
export interface MuxRoomCarrier {
  /** The owner's subscription. Neither taken nor released by this room. */
  sub: MuxSubscription;
  /**
   * SyncStep1 frames written on the current connection and not yet answered,
   * counted by the owner, which sees every frame in both directions.
   */
  outstandingStep1s(): number;
}

export interface MuxRoomOptions {
  /** Supply one to share an awareness instance; otherwise the room makes its own. */
  awareness?: awarenessProtocol.Awareness;
  flushTimeoutMs?: number;
  /**
   * Ride a subscription somebody else owns. With it this room subscribes to
   * nothing, leaves nothing, and handshakes only when the owner says so — the
   * room's four link callbacks are public for exactly that. Without it the room
   * owns its subscription.
   */
  subscription?: MuxRoomCarrier;
}

export class MuxRoom {
  readonly room: string;
  readonly doc: Y.Doc;
  readonly awareness: awarenessProtocol.Awareness;

  private readonly link: MuxLink;
  private readonly subscription: MuxSubscription;
  /** Undefined when this room owns its subscription, which is the default mode. */
  private readonly carrier: MuxRoomCarrier | undefined;
  private readonly ownsAwareness: boolean;
  private readonly flushTimeoutMs: number;

  private readonly syncHandlers = new Set<SyncHandler>();
  private readonly statusHandlers = new Set<StatusHandler>();
  /** `ProviderAck`'s own status subscription, which takes no argument. */
  private readonly ackStatusHandlers = new Set<() => void>();

  private _synced = false;
  private destroyed = false;

  /**
   * The per-room socket view handed to `ProviderAck`, rebuilt on every connect.
   *
   * Rebuilt, never reused: `ProviderAck.attach` compares object identity to decide
   * whether the socket changed, and bumps its `epoch` when it did. `epoch` is what
   * makes a flush spanning a reconnect fail instead of counting the new socket's
   * frames as answers to the old one's question; a view that survived a reconnect
   * would silently disable that.
   */
  private view: RoomSocketView | null = null;

  private readonly ack: ProviderAck;
  private readonly unwatchStatus: () => void;

  private readonly onDocUpdate = (update: Uint8Array, origin: unknown): void => {
    if (origin === this) return;                     // came off the wire; do not echo
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MESSAGE_SYNC);
    syncProtocol.writeUpdate(enc, update);
    this.write(encoding.toUint8Array(enc));
  };

  private readonly onAwarenessUpdate = (
    changes: { added: number[]; updated: number[]; removed: number[] },
  ): void => {
    const changed = changes.added.concat(changes.updated).concat(changes.removed);
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MESSAGE_AWARENESS);
    encoding.writeVarUint8Array(
      enc,
      awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed),
    );
    this.write(encoding.toUint8Array(enc));
  };

  constructor(link: MuxLink, room: string, doc: Y.Doc, options: MuxRoomOptions = {}) {
    this.link = link;
    this.room = room;
    this.doc = doc;
    this.ownsAwareness = options.awareness === undefined;
    this.awareness = options.awareness ?? new awarenessProtocol.Awareness(doc);
    this.flushTimeoutMs = options.flushTimeoutMs ?? FLUSH_TIMEOUT_MS;
    this.carrier = options.subscription;

    // `subscribe` fires `onOpen` synchronously when the link is already up — a
    // room that joined a live link must handshake at once, not on the next
    // reconnect — but that lands inside the assignment to `this.subscription`,
    // before that field, `this.ack` and the document listeners exist. So the first
    // one is deferred to the end of this constructor rather than dropped.
    //
    // In external mode there is no `subscribe` to fire it. The owner calls
    // `onLinkOpen()` once it has hydrated the document; a room that handshook from
    // its own constructor in that mode would ask the server for a state vector
    // taken before the ledger was applied.
    let constructed = false;
    let deferredOpen = false;
    const carrier = this.carrier;
    if (carrier === undefined) {
      this.subscription = link.subscribe(room, {
        onOpen: () => {
          if (constructed) this.onLinkOpen();
          else deferredOpen = true;
        },
        onPayload: (payload) => { this.onPayload(payload); },
        onClose: () => { this.onLinkClose(); },
        onProbe: () => { this.onProbe(); },
      });
    } else {
      this.subscription = carrier.sub;
    }
    constructed = true;

    this.doc.on('update', this.onDocUpdate);
    this.awareness.on('update', this.onAwarenessUpdate);

    // Read through closures rather than through `this` inside the literal: an
    // object literal's own getters would bind `this` to the literal.
    const currentView = (): AckSocket | null => this.view;
    const ackStatus = this.ackStatusHandlers;
    const outstanding = (): number => this.seedForAck();
    this.ack = new ProviderAck(
      {
        get wsconnected(): boolean { return link.connected; },
        get ws(): AckSocket | null { return currentView(); },
        outstanding,
        on: (_event, handler) => { ackStatus.add(handler); },
        off: (_event, handler) => { ackStatus.delete(handler); },
      },
      doc,
      // The return value matters: `ProviderAck` spends its one stall report only
      // on a report this room acted on. Dropping it would spend the report on a
      // decline too, and every later flush on that socket would fail.
      () => this.onAckStalled(),
    );

    this.unwatchStatus = link.onStatus((status) => {
      this.emitStatus(status === 'connected' ? 'connected' : 'disconnected');
    });

    if (deferredOpen) this.onLinkOpen();
  }

  // ---------------------------------------------------------- provider surface

  /**
   * A completed handshake on a link that is still up.
   *
   * The conjunction closes a window a real socket opens and `WebsocketProvider`
   * leaves open: `terminate()` moves `readyState` to CLOSED at once, while the
   * close event that clears the flag arrives on a later turn. In between, a
   * provider answers `synced === true` about a connection that is already gone.
   *
   * It can only make this answer more conservative: a room whose link is down is
   * not current, whatever its last handshake said.
   */
  get synced(): boolean {
    return this._synced && this.link.connected;
  }

  /** `AckProvider.wsconnected`. */
  get wsconnected(): boolean {
    return this.link.connected;
  }

  /** `AckProvider.ws` — the per-room view, or null while the link is down. */
  get ws(): AckSocket | null {
    return this.view;
  }

  on(event: 'sync' | 'synced', handler: SyncHandler): void;
  on(event: 'status', handler: StatusHandler): void;
  on(event: string, handler: SyncHandler | StatusHandler): void {
    if (event === 'status') this.statusHandlers.add(handler as StatusHandler);
    else this.syncHandlers.add(handler as SyncHandler);
  }

  off(event: 'sync' | 'synced', handler: SyncHandler): void;
  off(event: 'status', handler: StatusHandler): void;
  off(event: string, handler: SyncHandler | StatusHandler): void {
    if (event === 'status') this.statusHandlers.delete(handler as StatusHandler);
    else this.syncHandlers.delete(handler as SyncHandler);
  }

  /**
   * Resolves true only on a genuine sync event; a timeout is not a sync. The same
   * shape `main.ts` and `ObsidianDocPort` use.
   */
  whenSynced(ms: number): Promise<boolean> {
    if (this.synced) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (value: boolean): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.off('sync', onSync);
        resolve(value);
      };
      const onSync = (isSynced: boolean): void => { if (isSynced) finish(true); };
      this.on('sync', onSync);
      const timer = setTimeout(() => finish(this.synced), ms);
    });
  }

  /**
   * Awaits the update round trip. A true that comes before the server has the
   * bytes is permanent content loss, which is why this file re-hosts `ProviderAck`
   * rather than re-implementing it.
   */
  flush(ms: number = this.flushTimeoutMs): Promise<boolean> {
    if (this.destroyed) return Promise.resolve(false);
    return this.ack.flush(ms);
  }

  /** Ask the link to connect. A room has no socket of its own to revive. */
  connect(): void {
    this.link.connect();
  }

  /**
   * In external mode this writes no leave. `unsubscribe()` tells the server to
   * stop relaying the room; a room being evicted back to its owner's ledger is
   * still a room this client wants every frame for. Leaving here would make
   * eviction a wire event, and the frames between the leave and the next
   * subscribe would be gone with nothing counting them. The owner leaves, once,
   * when the room is finished with.
   */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.ack.destroy();
    this.unwatchStatus();
    if (this.carrier === undefined) this.subscription.unsubscribe();
    this.doc.off('update', this.onDocUpdate);
    this.awareness.off('update', this.onAwarenessUpdate);
    if (this.ownsAwareness) {
      try {
        this.awareness.destroy();
      } catch {
        /* already gone */
      }
    }
    const view = this.view;
    this.view = null;
    view?.shut();
    this.syncHandlers.clear();
    this.statusHandlers.clear();
    this.ackStatusHandlers.clear();
  }

  // ---------------------------------------------------------- the protocol

  /**
   * The handshake, byte-for-byte y-websocket's `onopen`: SyncStep1 first, then
   * this client's own awareness state if it has one.
   *
   * Fired on every connect: reconnect re-handshakes every subscribed room from the
   * state vector of the bytes it holds, and nothing is marked synced on a
   * handshake that did not complete. In default mode the link's `onOpen` fires it;
   * in external mode the owner does, once it has put its bytes into the document —
   * a state vector taken before that would ask the server to re-send history this
   * client already has.
   *
   * The SyncStep1 is written only when nothing else is outstanding. A room
   * hydrating onto a wire that already carries an unanswered SyncStep1 — the
   * owner's cold handshake — would put a second question on it, and the two are
   * indistinguishable coming back: `ProviderAck` identifies an answer positionally.
   * The cold answer would then flip `synced` and retire a count that was raised for
   * the hot question, so the next flush's target is met by a reply the server
   * generated before it saw the edits that flush exists to prove. Skipping the
   * write costs nothing: the outstanding question is the same question, asked from
   * the same state vector over the same ordered socket, and its answer is a valid
   * answer for this document.
   *
   * The carrier is read first, before anything below can fire an observer, so a
   * carrier that throws leaves this room as it was. `ProviderAck` takes its own
   * reading through the provider surface a line later — that is its contract, not a
   * duplicate — and the two agree because nothing between them writes a frame.
   *
   * The awareness announcement is not gated. Presence is not a question, and
   * skipping it would make this client invisible to every peer for the life of the
   * connection.
   */
  onLinkOpen(): void {
    if (this.destroyed) return;
    const outstanding = this.carrier === undefined ? 0 : this.carrier.outstandingStep1s();
    const previous = this.view;
    this.view = new RoomSocketView(this.link, this.subscription);
    previous?.shut();
    this.setSynced(false);
    this.notifyAckStatus();

    if (outstanding === 0) {
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MESSAGE_SYNC);
      syncProtocol.writeSyncStep1(enc, this.doc);
      this.write(encoding.toUint8Array(enc));
    }

    if (this.awareness.getLocalState() !== null) {
      const aenc = encoding.createEncoder();
      encoding.writeVarUint(aenc, MESSAGE_AWARENESS);
      encoding.writeVarUint8Array(
        aenc,
        awarenessProtocol.encodeAwarenessUpdate(this.awareness, [this.doc.clientID]),
      );
      this.write(encoding.toUint8Array(aenc));
    }
  }

  /** The connection went away. Public so an external owner can route its close. */
  onLinkClose(): void {
    if (this.destroyed) return;
    this.setSynced(false);
    const view = this.view;
    this.view = null;
    // Everyone except this client left, as far as this room can tell — the same
    // sweep y-websocket makes on its socket's close.
    awarenessProtocol.removeAwarenessStates(
      this.awareness,
      [...this.awareness.getStates().keys()].filter((id) => id !== this.doc.clientID),
      this,
    );
    view?.shut();
    this.notifyAckStatus();
  }

  /**
   * y-websocket's `readMessage`, verbatim in behaviour: build a reply encoder,
   * dispatch on the tag, and write the reply back only if the handler put
   * something into it beyond the tag itself.
   *
   * Public so an external owner can route one frame to both its ledger and this
   * tier from the one handler the link holds.
   */
  onPayload(payload: Uint8Array): void {
    if (this.destroyed) return;
    const reply = encoding.createEncoder();
    let wrote = false;
    try {
      const dec = decoding.createDecoder(payload);
      const messageType = decoding.readVarUint(dec);
      if (messageType === MESSAGE_SYNC) {
        encoding.writeVarUint(reply, MESSAGE_SYNC);
        const kind = syncProtocol.readSyncMessage(dec, reply, this.doc, this);
        wrote = true;
        // `synced` flips on a SyncStep2 and only on a SyncStep2 — the server's
        // answer to our step 1. That is the event `WebsocketProvider` reports, and
        // the one callers are required to branch on.
        if (kind === syncProtocol.messageYjsSyncStep2 && !this._synced) this.setSynced(true);
      } else if (messageType === MESSAGE_QUERY_AWARENESS) {
        encoding.writeVarUint(reply, MESSAGE_AWARENESS);
        encoding.writeVarUint8Array(
          reply,
          awarenessProtocol.encodeAwarenessUpdate(
            this.awareness,
            [...this.awareness.getStates().keys()],
          ),
        );
        wrote = true;
      } else if (messageType === MESSAGE_AWARENESS) {
        awarenessProtocol.applyAwarenessUpdate(
          this.awareness,
          decoding.readVarUint8Array(dec),
          this,
        );
      } else if (messageType === MESSAGE_AUTH) {
        authProtocol.readAuthMessage(dec, this.doc, (_doc, reason) => {
          console.warn(`[ShadowLink] permission denied for room ${this.room}: ${reason}`);
        });
      }
    } catch {
      // A payload the handler could not finish is dropped, never guessed at, and
      // never fatal: the link is carrying other rooms. The reply is abandoned with
      // it — whatever the encoder holds was written for a message that did not
      // complete — but the frame itself still reaches the observers below.
      wrote = false;
    }
    if (wrote && encoding.length(reply) > 1) this.write(encoding.toUint8Array(reply));

    // After the document has been updated, matching the order a real socket
    // gives: y-websocket assigns `ws.onmessage` at connect and `ProviderAck` adds
    // its listener afterwards, so the ack counts a SyncStep2 that has already
    // been applied. A count that ran first would confirm a flush one tick before
    // the bytes it is confirming had landed.
    //
    // And on every path, including the throw above. The ack's count and its
    // owner's are decided from the same bytes and neither trusts the other:
    // `LiveRoom.onPayload` retires its own question from its own parse, above the
    // delegation, and `ProviderAck.onMessage` retires its own from `isSyncStep2` on
    // the raw frame. A SyncStep2 that reached the owner and not the ack would leave
    // the ack one answer short: `ProviderAck.flush` computes
    // `target = step2 + unanswered + 1`, so every later flush on that connection
    // would wait for a SyncStep2 the server will not send, and fail until a
    // reconnect re-seeds the ack. That fails safe — no flush confirms early — but
    // it stalls every ordinary flush on a quiet connection.
    //
    // Delivering unconditionally is also what a real socket does, which is the
    // reason to prefer it over teaching `LiveRoom` to decrement only what this
    // tier accepted: `ProviderAck` listens through its own `addEventListener`, so
    // on a genuine `WebSocket` a throw inside y-websocket's handler never stops
    // the ack's listener from seeing the message. With no branch between them, the
    // two counts are pure functions of the same payload and cannot disagree.
    this.view?.deliver(payload);
  }

  /**
   * Say something the server will answer, because the link asked.
   *
   * Re-setting the local awareness state is exactly y-protocols' own 15-second
   * heartbeat, and `DocHub` broadcasts an awareness update to every connection on
   * the room including the one it came from — which is what feeds y-websocket's
   * watchdog, and the link's.
   *
   * A room with no local state says nothing; the link rotates, so another room
   * answers instead.
   *
   * Public so an external owner can hand the link's rotation to whichever tier the
   * room is on.
   */
  onProbe(): void {
    if (this.destroyed) return;
    const state = this.awareness.getLocalState();
    if (state === null) return;
    try {
      this.awareness.setLocalState(state);
    } catch {
      /* a room that cannot say hello is not the link's problem */
    }
  }

  /**
   * The acknowledgement accounting on this socket has become unusable, and the
   * only clean repair is a socket that never carried the question.
   *
   * Why a reconnect and not a counter reset: `ProviderAck` counts answers
   * positionally — a SyncStep1's reply is identified by being the next SyncStep2
   * to arrive. That is sound while every question is eventually answered and it
   * has no way back when one is not: a lost answer leaves the count permanently
   * short of its own target, and every later flush on that room fails for ever.
   * Clearing the counters in place would be worse: a reply to a question asked
   * before the reset can still arrive, and would then be counted as the answer to
   * a flush whose bytes the server had never seen, which is permanent content
   * loss. A new socket has no such replies in flight, which is why `attach()`'s
   * reset is safe and an in-place one is not.
   *
   * Gated on a room that was synced, so a room the server has stopped serving
   * cannot turn every retry into another reconnect.
   *
   * Returns whether it acted, because the gate and the one-shot are different
   * things: `ProviderAck` allows one stall report per socket and spends it only on
   * a true here, so a room declined because its frames were lost before its first
   * answer can still report once it has healed.
   */
  private onAckStalled(): boolean {
    if (this.destroyed || !this._synced || !this.link.connected) return false;
    this.link.recycle();
    return true;
  }

  /**
   * `AckProvider.outstanding` — how many questions this wire is carrying, counted
   * so that the number is true the instant `ProviderAck.attach` reads it.
   *
   * `max(1, n)` and not `n`, and the one is not a safety floor: it is the Step1
   * this room is about to write. `attach` runs from `notifyAckStatus()` inside
   * `onLinkOpen`, one statement before the handshake goes out, and the owner
   * cannot count a frame that has not been written yet. So a carrier reporting
   * zero means "your handshake will be the only question", which is one; a carrier
   * reporting two means "there are already two and you will write none", which is
   * two.
   *
   * In default mode there is no carrier and no other writer, so this is the plain
   * one `ProviderAck` seeds itself with.
   */
  private seedForAck(): number {
    const carrier = this.carrier;
    if (carrier === undefined) return 1;
    return Math.max(1, carrier.outstandingStep1s());
  }

  private write(payload: Uint8Array): void {
    this.subscription.send(payload);
  }

  private setSynced(next: boolean): void {
    if (this._synced === next) return;
    this._synced = next;
    for (const handler of [...this.syncHandlers]) {
      try {
        handler(next);
      } catch {
        /* an observer may not break the room */
      }
    }
  }

  private emitStatus(status: string): void {
    for (const handler of [...this.statusHandlers]) {
      try {
        handler({ status });
      } catch {
        /* an observer may not break the room */
      }
    }
  }

  /** Tell `ProviderAck` to re-read `provider.ws`, which is how it re-epochs. */
  private notifyAckStatus(): void {
    for (const handler of [...this.ackStatusHandlers]) {
      try {
        handler();
      } catch {
        /* the ack contains its own failures */
      }
    }
  }
}

/**
 * One room's view of the shared socket — the object `ProviderAck` is handed in
 * place of a `WebSocket`.
 *
 * `bufferedAmount` is the whole link's, deliberately. A flush waits for the send
 * buffer to drain before it asks its question, and on a shared socket that means
 * waiting for every room's bytes rather than only this room's. That can make a
 * flush slower, never earlier, and the failure that loses content is a
 * confirmation that arrives too early. There is no per-room buffer to read.
 */
class RoomSocketView implements AckSocket {
  private readonly messageListeners = new Set<(event: { data?: unknown }) => void>();
  private readonly closeListeners = new Set<(event: { data?: unknown }) => void>();
  private closed = false;

  constructor(
    private readonly link: MuxLink,
    private readonly subscription: MuxSubscription,
  ) {}

  get readyState(): number {
    if (this.closed) return WS_CLOSED;
    return this.link.rawSocket?.readyState ?? WS_CLOSED;
  }

  get bufferedAmount(): number {
    return this.link.rawSocket?.bufferedAmount ?? 0;
  }

  /**
   * Writes to the room, not to the socket. `ProviderAck.sendStep1` calls this
   * with a bare y-websocket message; framing it here is what makes that SyncStep1
   * a question about this room, asked behind this room's updates on the one
   * ordered socket. Without the framing it would reach the server as a message
   * naming no room at all, and be dropped — a flush that could never confirm.
   *
   * And it reports. A real `WebSocket.send` returns nothing, but the link can
   * refuse a frame, and `ProviderAck` counts a question as outstanding for ever
   * once it believes it was asked. Returning the link's answer keeps a question
   * that never left this process from inflating every later flush's target.
   */
  send(data: Uint8Array): boolean {
    return this.subscription.send(data);
  }

  addEventListener(
    type: 'message' | 'close',
    listener: (event: { data?: unknown }) => void,
  ): void {
    if (type === 'close') this.closeListeners.add(listener);
    else this.messageListeners.add(listener);
  }

  removeEventListener(
    type: 'message' | 'close',
    listener: (event: { data?: unknown }) => void,
  ): void {
    // Written with the receiver spelled out on each branch, not as a ternary
    // picking the Set: `banned-calls.test.ts` refuses a destructive call it
    // cannot attribute to a named receiver.
    if (type === 'close') this.closeListeners.delete(listener);
    else this.messageListeners.delete(listener);
  }

  /** Every payload that arrived for this room, in arrival order. */
  deliver(payload: Uint8Array): void {
    if (this.closed) return;
    for (const listener of [...this.messageListeners]) {
      try {
        listener({ data: payload });
      } catch {
        /* one observer may not break the others */
      }
    }
  }

  /** The link went away, or the room did. Fires the close listeners exactly once. */
  shut(): void {
    if (this.closed) return;
    this.closed = true;
    for (const listener of [...this.closeListeners]) {
      try {
        listener({});
      } catch {
        /* teardown is not optional */
      }
    }
  }
}
