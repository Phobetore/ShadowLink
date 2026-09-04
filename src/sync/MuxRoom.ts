// src/sync/MuxRoom.ts
// One room's y-websocket protocol, riding one subscription on a `MuxLink`
// (P3 spec §1.1, §2 "Per-room handshake").
//
// WHAT THIS IS. A faithful port of `y-websocket`'s message handling — the same
// four message tags, the same handshake on connect, the same "reply only if the
// encoder grew" rule — with the socket replaced by a room subscription. The
// payload inside a frame is therefore BYTE-IDENTICAL to what a `WebsocketProvider`
// would have written on its own socket, which is what lets the server relay it
// through an unmodified `DocHub`, and what lets a mux client and a legacy
// per-room client share one document (structural case 79b).
//
// WHAT IS DELIBERATELY ABSENT, and each absence is the point of the mux:
//
//  * no reconnect loop — the link has ONE, for the whole vault;
//  * no `process.on('exit')` handler — y-websocket registers one PER PROVIDER,
//    which at 2,000 rooms is 2,000 exit handlers. Spec §Rejected 11 refused the
//    `WebSocketPolyfill` shim over exactly this class of per-room residue;
//  * no BroadcastChannel — `disableBc: true` is what every shipped provider
//    already passes;
//  * no 30-second "no message received" watchdog that closes the socket. One
//    quiet room may not drop a socket that 1,999 other rooms are using. Liveness
//    is the link's business and only the link's — and the link now HAS that
//    business (`MuxLink.armIdleWatch`). When this file was written the sentence
//    was a promise nobody had kept, and a half-open socket reported
//    `synced === true` for as long as anyone cared to watch. What a room owes the
//    link is `onProbe`: something the server will answer, on demand.
//
// TWO MODES, and the second one exists so a subscription can outlive the document
// built over it. By DEFAULT the room subscribes in its constructor and leaves in
// `destroy()`, which is every caller today and is what `MuxRoomTransport` and
// `TreeTransport` build. Given `options.subscription` it rides a subscription an
// OWNER holds: it subscribes to nothing, leaves nothing, handshakes only when the
// owner calls `onLinkOpen()`, and the four link callbacks are public so the owner
// can route frames to its own bookkeeping and to this tier from the one handler the
// link holds. The reason is a frame nobody would count: unsubscribing to rebuild a
// room around a fresh document leaves the link with no handler for it, and
// `MuxLink`'s `handler === undefined` branch drops whatever lands in that window.
//
// THE ACKNOWLEDGEMENT, which is the part with teeth. `ProviderAck`'s guarantee is
// "frames on one socket are delivered and processed in order, so a SyncStep1
// written after our updates can only be answered once the server has applied
// them". On the mux that stops being an argument about one document and becomes
// literally true across every room on the socket, because there IS one socket.
// `RoomSocketView` is what lets the shipped, unmodified `ProviderAck` sit on a
// room; I17 says a premature confirmation is permanent content loss rather than
// a retry, so this had to be a re-hosting and not a re-implementation.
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
 * A subscription this room RIDES rather than owns, and the owner's count of the
 * questions already on it.
 *
 * ⚠ WHY A ROOM WOULD NOT OWN ITS OWN SUBSCRIPTION. A subscription that outlives the
 * document built over it is what makes hydrating a cold room lossless. The
 * alternative — unsubscribe, then subscribe again around the new document — leaves
 * a window in which the link holds no handler for the room, and `MuxLink`'s
 * `handler === undefined` branch drops whatever lands in it. That frame is a user's
 * keystroke and nothing counts it. So the owner subscribes once, for the room's
 * whole life, and hands the same subscription to each tier in turn.
 *
 * ⚠ AND WHY THE COUNT COMES WITH IT. The room is no longer the only thing writing
 * SyncStep1s on this wire: the owner asks its own while the room is cold. Two
 * questions on the wire and one in the ack is I17's premature confirmation — the
 * cold answer flips `synced` and retires a flush's target that the server met
 * before it saw the edits that flush exists to prove. `outstandingStep1s()` is the
 * owner's honest number, and it is a NUMBER because a re-hydrate can happen with a
 * timed-out flush's question still in flight, which is two, and no flag says two.
 */
export interface MuxRoomCarrier {
  /** The owner's subscription. Neither taken nor released by this room. */
  sub: MuxSubscription;
  /**
   * SyncStep1 frames written on the CURRENT connection and not yet answered,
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
   * nothing, leaves nothing, and handshakes only when the owner says so — the four
   * link callbacks below are public for exactly that. Without it the room owns its
   * subscription, which is every caller today.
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
   * ⚠ Rebuilt, never reused. `ProviderAck.attach` compares object identity to
   * decide whether the socket changed, and bumps its `epoch` when it did — and
   * `epoch` is the counter that makes a flush spanning a reconnect FAIL instead
   * of counting the new socket's frames as answers to the old one's question. A
   * view that survived a reconnect would silently disable that.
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

    // ⚠ `subscribe` fires `onOpen` SYNCHRONOUSLY when the link is already up,
    // which is the right contract — a room that joined a live link must
    // handshake at once, not on the next reconnect — but it lands inside the
    // assignment to `this.subscription`, before that field, `this.ack` and the
    // document listeners exist. So the first one is deferred to the end of this
    // constructor rather than dropped.
    //
    // ⚠ AND IN EXTERNAL MODE THERE IS NO DANCE, because there is no `subscribe`
    // to fire it. The owner already holds the subscription, already has the
    // handler registered, and calls `onLinkOpen()` when IT is ready — after it has
    // hydrated the document, which is the whole reason the deferred open exists
    // here. A room that handshook from its own constructor in that mode would ask
    // the server for a state vector taken before the ledger was applied.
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
      // ⚠ The RETURN is the point: `ProviderAck` spends its one stall report only
      // on a report this room actually acted on. Dropping it here would put the
      // permanent [false × N] stall straight back.
      () => this.onAckStalled(),
    );

    this.unwatchStatus = link.onStatus((status) => {
      this.emitStatus(status === 'connected' ? 'connected' : 'disconnected');
    });

    if (deferredOpen) this.onLinkOpen();
  }

  // ---------------------------------------------------------- provider surface

  /**
   * A completed handshake on a link that is STILL UP.
   *
   * ⚠ The conjunction closes a window a real socket opens and `WebsocketProvider`
   * leaves open: `terminate()` moves `readyState` to CLOSED at once, while the
   * close EVENT that clears the flag arrives on a later turn. In between, a
   * provider answers `synced === true` about a connection that is already gone.
   * Found by the structural reconnect case, which read the link as down and the
   * room as synced in the same tick.
   *
   * It can only ever make this answer more conservative, which is the direction
   * I3/I4 require: a room whose link is down is not current, whatever its last
   * handshake said.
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
   * Resolves TRUE only on a GENUINE sync event. A timeout is not a sync (I3/I4).
   * The same shape `main.ts` and `ObsidianDocPort` already use.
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
   * Spec §6.2's "await the update round-trip", invariant I17's whole basis, and
   * the reason this file re-hosts `ProviderAck` rather than re-implementing it.
   */
  flush(ms: number = this.flushTimeoutMs): Promise<boolean> {
    if (this.destroyed) return Promise.resolve(false);
    return this.ack.flush(ms);
  }

  /** Ask the LINK to connect. A room has no socket of its own to revive. */
  connect(): void {
    this.link.connect();
  }

  /**
   * ⚠ IN EXTERNAL MODE THIS WRITES NO LEAVE, and that is the point of the mode.
   * `unsubscribe()` tells the SERVER to stop relaying the room; a room being
   * evicted back to its owner's ledger is still a room this client wants every
   * frame for. Leaving here would make eviction a wire event, and the frames
   * between the leave and the next subscribe would be gone with nothing counting
   * them. The owner leaves, once, when the room is genuinely finished with.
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
   * Fired on EVERY connect, which is I24: reconnect re-handshakes every
   * subscribed room from the state vector of the bytes it holds, and nothing is
   * marked synced on a handshake that did not complete. In default mode the link's
   * `onOpen` fires it; in external mode the OWNER does, once it has put its bytes
   * into the document — a state vector taken before that would ask the server to
   * re-send history this client already has.
   *
   * ⚠ THE STEP1 IS WRITTEN ONLY WHEN NOTHING ELSE IS OUTSTANDING (I17). A room
   * hydrating onto a wire that already carries an unanswered SyncStep1 — the
   * owner's cold handshake — would put a second question on it, and the two are
   * indistinguishable coming back: `ProviderAck` identifies an answer positionally.
   * The cold answer would then flip `synced` and retire a count that was raised for
   * the hot question, so the NEXT flush's target is met by a reply the server
   * generated before it saw the edits that flush exists to prove. Skipping the
   * write costs nothing: the outstanding question is the same question, asked from
   * the same state vector over the same ordered socket, and its answer is a valid
   * answer for this document.
   *
   * The read happens FIRST, before anything below it can fire an observer, so a
   * carrier that throws leaves this room exactly as it was. `ProviderAck` takes its
   * own reading through the provider surface a line later — that is its contract,
   * not a duplicate — and the two agree because nothing between them writes a frame.
   *
   * The awareness announcement is NOT gated. Presence is not a question, and
   * skipping it would make this client invisible to every peer for the life of the
   * connection, which is I27's failure and not I17's.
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
        // answer to OUR step 1. That is the event `WebsocketProvider` reports,
        // and it is what I4 requires callers to branch on.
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
      // never fatal: the link is carrying other rooms. The REPLY is abandoned with
      // it — whatever the encoder holds was written for a message that did not
      // complete — but the frame itself still reaches the observers below.
      wrote = false;
    }
    if (wrote && encoding.length(reply) > 1) this.write(encoding.toUint8Array(reply));

    // ⚠ AFTER the document has been updated, matching the order a real socket
    // gives: y-websocket assigns `ws.onmessage` at connect and `ProviderAck` adds
    // its listener afterwards, so the ack counts a SyncStep2 that has already
    // been applied. A count that ran first would confirm a flush one tick before
    // the bytes it is confirming had landed.
    //
    // ⚠ AND ON EVERY PATH, INCLUDING THE THROW ABOVE. This used to `return` out of
    // the catch, and that made the ack's count and its OWNER's disagree. Both are
    // decided by the same bytes and neither trusts the other: `LiveRoom.onPayload`
    // retires its own question from its own parse, ABOVE the delegation, and
    // `ProviderAck.onMessage` retires its own from `isSyncStep2` on the raw frame.
    // A SyncStep2 whose body `readSyncMessage` refused therefore reached the owner
    // and not the ack.
    //
    // ⚠ THE OWNER'S COUNT WAS THE CORRECT ONE, AND THE ACK'S WAS LEFT ONE TOO HIGH.
    // Measured on the old shape with a throw injected after `readSyncMessage` for a
    // Step2 — the future this is written for, a `y-protocols` that stops swallowing:
    // the owner retired its question, the ack never saw the frame, so the ack kept an
    // `unanswered` it had already been answered and missed the `step2` that answered
    // it. `ProviderAck.flush` computes `target = step2 + unanswered + 1`, so every
    // later target on that connection is one beyond anything the server will send.
    // The failure was a PERMANENT STALL of every flush on the connection until a
    // reconnect re-seeds — the safe end, a publish that will not confirm rather than
    // one confirmed too early. It is not I17's premature confirmation: no flush ever
    // returned true early on either shape, and the seed the next `attach` hands the
    // next ack comes from the owner, whose count was right.
    //
    // ⚠ AND WHAT MAKES THE STALL PERMANENT IS THAT THE MISSED STEP2 WAS A REAL ANSWER
    // THE SERVER WILL NOT RESEND, WHICH IS NARROWER THAN THE FIRST WRITE-UP CLAIMED.
    // The miss does not ratchet: `step2` is left one LOW and `unanswered` one high,
    // the two cancel in `target = step2 + unanswered + 1`, and `unanswered` floors at
    // 0 (`ProviderAck.onMessage`), so what remains is a `step2` permanently one behind
    // its own target. Any one extra SyncStep2 covers it. Measured against a fake that
    // answers every question the way a live server does, `{flushA, flushB}`:
    //
    //   healthy control                 true  true
    //   one Step2 missed                false false   <- the permanent stall
    //   healthy, plus one extra Step2   true  true
    //   missed, plus one extra Step2    false TRUE    <- and it is cleared
    //
    // So the two shapes differ only when the answer that went missing is one nothing
    // else will replace — which is every ordinary flush on a quiet connection, and is
    // why the fix is still the right one. "Both flushes returned false on both shapes"
    // was the earlier sentence and it overstated what the probe had shown.
    //
    // ⚠ AND `21f1560`'s COMMIT BODY HAS THIS BACKWARDS. It says the old `return` left
    // the OWNER one lower and calls it I17's seed-too-low content loss. `d978633`
    // corrects it, but a commit body can only be superseded forward, so the line a
    // reader reaches from `git blame` on this file is the wrong one. It is the ACK
    // that was left high, the direction is safe, and this comment is the correction.
    //
    // Delivering unconditionally is also what a real socket does, which is the
    // reason to prefer it over teaching `LiveRoom` to decrement only what this
    // tier accepted: `ProviderAck` listens through its own `addEventListener`, so
    // on a genuine `WebSocket` a throw inside y-websocket's handler never stops
    // the ack's listener from seeing the message. `RoomSocketView` is emulating
    // that socket; the early return was the emulation diverging from it. With it
    // gone the two counts are pure functions of the same payload with no branch
    // between them, so a disagreement is unconstructible rather than merely
    // unreached.
    this.view?.deliver(payload);
  }

  /**
   * Say something the SERVER will answer, because the link asked.
   *
   * Re-setting the local awareness state is exactly y-protocols' own 15-second
   * heartbeat, and `DocHub` broadcasts an awareness update to every connection on
   * the room INCLUDING the one it came from — which is what feeds y-websocket's
   * watchdog and is now what feeds the link's. Measured against the real server:
   * an idle healthy link received one echo every 15.03 s, six times in 95 s.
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
   * WHY A RECONNECT AND NOT A COUNTER RESET. `ProviderAck` counts answers
   * positionally: a SyncStep1's reply is identified by being the next SyncStep2
   * to arrive. That is sound while every question is eventually answered and it
   * has no way back when one is not — a lost answer leaves the count permanently
   * short of its own target, and every later flush on that room fails for ever.
   * Clearing the counters in place would be worse than the disease: a reply to a
   * question asked before the reset can still arrive, and would then be counted
   * as the answer to a flush whose bytes the server had never seen. I17 says that
   * particular mistake is permanent content loss.
   *
   * A NEW SOCKET has no such replies in flight, which is why `attach()`'s existing
   * reset is safe and an in-place one is not. So the repair is spelled as the
   * thing that is actually true: this connection is no longer usable for proof.
   *
   * Gated on a room that WAS synced, so a room the server has stopped serving
   * cannot turn every retry into another reconnect.
   *
   * ⚠ AND IT SAYS SO, because the gate and the one-shot are two different things.
   * `ProviderAck` allows one stall report per socket; declining here used to spend
   * it anyway, so a room whose frames were lost BEFORE its first answer could
   * never report again even after it healed. Measured: cut before the handshake,
   * then healed with the socket never moving — the room synced, the documents
   * converged, a neighbour on the same socket flushing true, and twelve
   * consecutive flushes returning false with zero recycles. Returning the truth
   * about whether a repair happened is the whole fix.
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
   * ⚠ `max(1, n)` AND NOT `n`, and the one is not a floor for safety's sake — it is
   * the Step1 this room is ABOUT to write. `attach` runs from `notifyAckStatus()`
   * inside `onLinkOpen`, one statement before the handshake goes out, and the owner
   * cannot count a frame that has not been written yet. So a carrier reporting zero
   * means "your handshake will be the only question", which is one; a carrier
   * reporting two means "there are already two and you will write none", which is
   * two. Both are the count that will be true when this method returns.
   *
   * In default mode there is no carrier and no other writer, so this is the plain
   * one `ProviderAck` has always seeded itself with.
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
 * ⚠ `bufferedAmount` is the WHOLE LINK's, deliberately. A flush waits for the
 * send buffer to drain before it asks its question, and on a shared socket that
 * means waiting for every room's bytes rather than only this room's. That is
 * conservative in the safe direction — it can make a flush slower, never earlier
 * — and I17's failure mode is a confirmation that arrives too early. There is no
 * per-room buffer to read, and inventing one would be a number that means nothing.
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
   * ⚠ Writes to the ROOM, not to the socket. `ProviderAck.sendStep1` calls this
   * with a bare y-websocket message; framing it here is what makes that SyncStep1
   * a question about this room, asked behind this room's updates on the one
   * ordered socket. Without the framing it would reach the server as a message
   * naming no room at all, and be dropped — a flush that could never confirm.
   *
   * ⚠ And it REPORTS. A real `WebSocket.send` returns nothing, but the link can
   * refuse a frame it never wrote, and `ProviderAck` counts a question as
   * outstanding for ever once it believes it was asked. Returning the link's
   * answer is what keeps a question that never left this process from inflating
   * every later flush's target.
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
    // cannot attribute to a named receiver, and that refusal is the whole reason
    // "write it across two lines" is not a way past the I1 guard.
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
