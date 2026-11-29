// src/sync/ProviderAck.ts
// The one acknowledgement mechanism both flush paths use.
//
// y-websocket exposes no application-level acknowledgement. `synced` latches true
// after the first sync and says nothing about an update sent later, and
// `bufferedAmount === 0` only means the bytes left this process. Neither can
// confirm a flush: `s` on a node and `contentHash` on this device claim that the
// workspace holds the content, and a node whose `s` is set is never offered for
// publication again by anybody. A premature confirmation is therefore permanent
// content loss, not a retry.
//
// What is proven here: after the send buffer has drained, a fresh SyncStep1 is
// written onto the same socket that carried the updates. Frames on one socket are
// delivered and processed in order, so the server can only answer that SyncStep1
// once it has applied everything that preceded it, which makes the SyncStep2 that
// comes back an acknowledgement of this handle's updates. Anything else (a closed
// socket, a reconnect mid-flush, no reply before the deadline) is false.
//
// Three counters:
//
//  * `step2` counts acknowledgements seen on the current socket.
//  * `unanswered` counts SyncStep1 frames still owed a reply, so a stale
//    acknowledgement (the reply to a previous, timed-out flush) advances the
//    count without standing in for the round trip the caller asked about.
//    It starts at one on every attach, not zero, because y-websocket sends its own
//    SyncStep1 the moment the socket opens: a flush entering that ~1 RTT window
//    with a zero would compute a target the provider's reply satisfies, and
//    confirm a round trip that never carried the caller's bytes.
//
//    One is a default. It is exact for a provider that owns its socket, whose only
//    question is the handshake's. A room whose subscription is held by an owner can
//    be attached to a wire already carrying questions (a cold handshake the owner
//    wrote, or a timed-out flush's SyncStep1 that will still be answered), and a
//    seed of one against two questions in flight lets the first reply, generated
//    before the server saw the flush's bytes, retire the next flush's target: a
//    premature confirmation without one frame going missing. So `AckProvider` may
//    declare `outstanding()` and the seed is what it reports. That keeps the count
//    true at every attach, including a re-attach with a question still in flight,
//    which a `{ has asked, has not asked }` flag cannot express.
//  * `epoch` is bumped on every attach, so a flush that spans a reconnect fails
//    rather than counting the new socket's frames as answers to the old one's
//    question.
//
// The count is positional: a SyncStep1's reply is identified by being the next
// SyncStep2 to arrive, which is exact while every question is eventually answered.
// If one question is lost (the frame dropped after it left this process, so no
// reply is ever produced), `unanswered` never comes back down, and every later
// flush on that room asks for one more answer than the socket will ever produce.
// A late answer self-heals; a lost one never does.
//
// The counters cannot be cleared in place to repair it: a reply to a question
// asked before the clear can still arrive, and would be counted as the answer to a
// flush whose bytes the server had never seen. A new socket has no such replies in
// flight, which is why `attach()`'s reset is safe and an in-place one is not. So a
// flush that drained its buffer, asked on a live socket and got nothing back
// reports a stall, and whoever owns the connection answers it with a new one.
//
// A question that was never sent is not outstanding, or a flush that could not
// write at all would inflate every later flush's target, permanently. The count is
// rolled back when the send fails rather than raised after it, because a peer can
// answer inside `send` itself.
//
// This module owns no document and no connection: it follows a provider that
// someone else created and tears down only what it added. `ObsidianDocPort`'s
// per-room connection and `MuxRoom` both build one.
//
// No `obsidian` import, no node builtins.

import type * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';

/** y-websocket's outer message tag for a sync frame. */
const MESSAGE_SYNC = 0;

/** How often the send buffer is re-checked while it drains. */
const DRAIN_POLL_MS = 25;

/** `WebSocket.OPEN`, spelled out so this module needs no DOM constant at runtime. */
const WS_OPEN = 1;

/**
 * The socket surface this module uses. Structurally satisfied by a real
 * `WebSocket`, and small enough that a test can supply one without a network.
 */
export interface AckSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  /**
   * False when the bytes did not go.
   *
   * A real `WebSocket.send` returns `void`, so `undefined` reads as "it went". A
   * shared link can refuse a write it never put on the wire (`MuxRoom`'s
   * `RoomSocketView` does), and a question that was never asked must not be
   * counted as outstanding.
   */
  send(data: Uint8Array): void | boolean;
  addEventListener(type: 'message' | 'close', listener: (event: { data?: unknown }) => void): void;
  removeEventListener(
    type: 'message' | 'close',
    listener: (event: { data?: unknown }) => void,
  ): void;
}

/** The provider surface: satisfied by y-websocket's `WebsocketProvider`. */
export interface AckProvider {
  readonly wsconnected: boolean;
  readonly ws: AckSocket | null;
  /**
   * How many SyncStep1 frames are on this wire and still owed a reply, counted at
   * the moment `attach()` asks, including any the provider is about to write for
   * this connection and not including the ack's own future flushes.
   *
   * Optional, and its absence means one. A `WebsocketProvider` owns its socket:
   * the socket is new, it writes exactly one handshake, and one is exact. A room
   * riding a subscription somebody else owns has no such guarantee (see the
   * header). Answering with a number this provider cannot actually know is worse
   * than not declaring it: too low and a flush is confirmed by a reply to a
   * question it never asked, which is permanent content loss.
   */
  outstanding?(): number;
  on(event: 'status', handler: () => void): void;
  off(event: 'status', handler: () => void): void;
}

/**
 * Decode just far enough to tell whether a frame is a SyncStep2.
 *
 * Read-only: the frame goes into a throwaway decoder and nothing is applied from
 * it. y-websocket's own handler decodes the same bytes independently and remains
 * the only thing that touches the document.
 */
export function isSyncStep2(data: unknown): boolean {
  let bytes: Uint8Array;
  if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
  else if (ArrayBuffer.isView(data)) {
    const view = data as ArrayBufferView;
    bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  } else return false;

  try {
    const dec = decoding.createDecoder(bytes);
    if (decoding.readVarUint(dec) !== MESSAGE_SYNC) return false;
    return decoding.readVarUint(dec) === syncProtocol.messageYjsSyncStep2;
  } catch {
    return false;
  }
}

export class ProviderAck {
  private readonly provider: AckProvider;
  private readonly doc: Y.Doc;
  private readonly onStall: (() => boolean | void) | undefined;

  private step2 = 0;
  private unanswered = 0;
  private epoch = 0;
  /**
   * One stall report per socket, so a caller in a retry loop cannot storm.
   *
   * Set from what the owner did, not from the fact of asking. The owner may
   * decline (`MuxRoom` declines for a room that was never synced, which stops one
   * unserved room turning every retry into a vault-wide reconnect), and a
   * declined report must not burn the one-shot, or the room could never report
   * again once it can be repaired.
   */
  private stallReported = false;

  private socket: AckSocket | null = null;
  private readonly listeners = new Set<() => void>();
  private destroyed = false;

  private readonly onStatus = (): void => { this.attach(); };

  private readonly onMessage = (event: { data?: unknown }): void => {
    if (!isSyncStep2(event.data)) return;
    this.step2 += 1;
    if (this.unanswered > 0) this.unanswered -= 1;
    this.notify();
  };

  private readonly onClose = (): void => { this.notify(); };

  /**
   * `onStall` is called when a flush drained its buffer, asked its question on a
   * live socket and received nothing before the deadline. It means "this
   * connection can no longer prove anything"; the owner's answer is a new socket.
   * Callers on a plain `WebsocketProvider` pass nothing: a real socket cannot
   * lose one message and stay up, so there is nothing there to repair.
   *
   * It returns whether it acted. An owner that declines has not spent the one
   * report, because a one-shot is consumed when the action happens, not when it
   * is offered. Returning nothing reads as "acted", which is what an owner with
   * no opinion means.
   */
  constructor(provider: AckProvider, doc: Y.Doc, onStall?: () => boolean | void) {
    this.provider = provider;
    this.doc = doc;
    this.onStall = onStall;
    // Re-attaching on every status transition is what keeps `epoch` honest: a
    // reconnect replaces the socket, and every counter that described the old one
    // is meaningless against the new.
    this.provider.on('status', this.onStatus);
    this.attach();
  }

  /**
   * Await the update round trip: true only once the server has answered a
   * question asked after everything this handle sent. Every uncertain outcome is
   * false, and a false flush is a retry, not a completion.
   */
  async flush(ms: number): Promise<boolean> {
    if (this.destroyed) return false;
    this.attach();
    const socket = this.socket;
    if (socket === null || !this.provider.wsconnected) return false;

    const deadline = Date.now() + ms;
    const epoch = this.epoch;

    // 1. The bytes must leave this process first. Until the buffer has drained
    //    there is nothing for the server to have acknowledged, and a SyncStep1
    //    queued behind them would only prove that the queue exists.
    while (socket.bufferedAmount > 0) {
      if (Date.now() >= deadline) return false;
      await sleep(DRAIN_POLL_MS);
      if (this.epoch !== epoch || !this.provider.wsconnected) return false;
    }

    // 2. Ask a question the server can only answer after it has processed
    //    everything we sent before it.
    //
    //    The count is raised before the send and rolled back if the send did not
    //    happen. A peer can answer synchronously, inside `send` itself; raising
    //    the count after the send would let that answer decrement a zero and
    //    leave the question outstanding for ever.
    const target = this.step2 + this.unanswered + 1;
    this.unanswered += 1;
    if (!this.sendStep1(socket)) {
      // A question that never left this process is not outstanding; counting it
      // would raise every later flush's target by one, for ever.
      this.unanswered = Math.max(0, this.unanswered - 1);
      return false;
    }

    await this.waitFor(
      () => this.epoch !== epoch || this.step2 >= target || !this.provider.wsconnected,
      Math.max(0, deadline - Date.now()),
    );

    // Every clause is a way of being unsure, and an unconfirmed flush is a retry
    // rather than a completion.
    const confirmed = this.epoch === epoch && this.step2 >= target && this.provider.wsconnected;
    if (!confirmed) this.noteStallIfSilent(epoch, target);
    return confirmed;
  }

  /** Release the socket and the status subscription. The provider is not ours to destroy. */
  destroy(): void {
    this.destroyed = true;
    try {
      this.provider.off('status', this.onStatus);
    } catch {
      /* the provider is already gone */
    }
    this.detach();
    this.listeners.clear();
  }

  // ---------------------------------------------------------- internals

  /**
   * Follow the provider onto its current socket.
   *
   * y-websocket assigns `ws.onmessage` rather than registering a listener, so an
   * added listener sits alongside its handler instead of replacing it.
   */
  private attach(): void {
    if (this.destroyed) return;
    const next = this.provider.ws;
    if (next === this.socket) return;
    this.detach();
    if (next === null) return;
    this.socket = next;
    this.epoch += 1;
    this.step2 = 0;
    this.stallReported = false;
    // One by default, not zero: y-websocket writes its own SyncStep1 as soon as
    // this socket opens, and the server's reply to it must not answer a flush's
    // question. A carrier that knows how many questions this wire is already
    // carrying reports that instead (see the header).
    this.unanswered = this.seedUnanswered();
    next.addEventListener('message', this.onMessage);
    next.addEventListener('close', this.onClose);
    this.notify();
  }

  /**
   * What `unanswered` starts this connection at.
   *
   * Every way of not getting an answer reads as one, the safe end of the scale: a
   * seed too high costs a flush an extra round trip it will get on the next
   * attempt, a seed too low confirms a flush with somebody else's reply, which is
   * permanent content loss. So a carrier that declares nothing, throws, or answers
   * with something that is not a finite non-negative number gets the default.
   *
   * A truthful zero is honoured, because it is a real state: an owner that has
   * written no handshake yet and is about to let this ack ask the first question on
   * the wire. Being right about it is the caller's business; `MuxRoom` reports
   * `max(1, n)` because it is always about to write one.
   */
  private seedUnanswered(): number {
    const read = this.provider.outstanding;
    if (typeof read !== 'function') return 1;
    let reported: unknown;
    try {
      reported = read.call(this.provider);
    } catch {
      return 1;                                  // a carrier that cannot count
    }
    if (typeof reported !== 'number' || !Number.isFinite(reported) || reported < 0) return 1;
    return Math.floor(reported);
  }

  private detach(): void {
    const socket = this.socket;
    this.socket = null;
    if (socket === null) return;
    try {
      socket.removeEventListener('message', this.onMessage);
      socket.removeEventListener('close', this.onClose);
    } catch {
      /* the socket is already gone; nothing left to unbind */
    }
  }

  private sendStep1(socket: AckSocket): boolean {
    if (socket.readyState !== WS_OPEN) return false;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MESSAGE_SYNC);
    syncProtocol.writeSyncStep1(enc, this.doc);
    try {
      // A real `WebSocket.send` returns undefined; a link that shares the socket
      // returns false for a frame it refused. Only the explicit false is a failure.
      return socket.send(encoding.toUint8Array(enc)) !== false;
    } catch {
      return false;
    }
  }

  /**
   * The flush asked its question on a socket that stayed up, drained its buffer
   * first, and got nothing back. Whatever the cause (a frame the relay dropped,
   * a peer that stopped reading), this socket can no longer prove anything, and
   * the count it carries can never come back down on its own.
   *
   * Reported once per socket. The owner's repair is a new socket; there is no
   * safe repair that keeps this one.
   *
   * "Once per socket" counts repairs, not offers. The gate exists so that a
   * server dropping frames for many rooms cannot turn into a reconnect loop, and
   * an owner that declines has caused no reconnect; a report it declined must
   * still be available when the same room can be repaired. Otherwise a
   * repairable stall becomes a permanent one.
   */
  private noteStallIfSilent(epoch: number, target: number): void {
    if (this.onStall === undefined || this.stallReported) return;
    if (this.epoch !== epoch || !this.provider.wsconnected) return;
    if (this.step2 >= target) return;
    try {
      // An owner that returns nothing has no opinion: treat it as having acted.
      this.stallReported = this.onStall() !== false;
    } catch {
      // A repair that threw did not happen, so it does not consume the report.
      this.stallReported = false;
    }
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }

  private waitFor(predicate: () => boolean, ms: number): Promise<void> {
    if (predicate()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.listeners.delete(check);
        resolve();
      };
      const check = (): void => { if (predicate()) finish(); };
      this.listeners.add(check);
      const timer = setTimeout(finish, ms);
    });
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => { setTimeout(resolve, ms); });
}
