// src/sync/MuxLink.ts
// The client half of the mux: one WebSocket per vault, carrying many rooms,
// with one backoff loop behind it.
//
// y-websocket bakes the room into the URL at construction
// (`this.url = serverUrl + '/' + roomname + …` at the installed 1.5.4), so a
// vault with 2,000 live rooms needs 2,000 sockets, 2,000 awareness objects,
// 2,000 `process.on('exit')` handlers and 2,000 independent reconnect loops.
// That makes continuous sync of unopened notes unaffordable, and tunnelling N
// providers down one socket through a `WebSocketPolyfill` shim would keep all N
// of everything else. Here there is one link, and rooms are subscriptions on it.
//
// It knows nothing about Yjs. A frame is a room name and an opaque payload;
// `MuxRoom` puts the y-websocket protocol inside one. The split lets the link
// be tested for delivery, partition and reconnect without a document, and the
// protocol without a socket.
//
// The frame is byte-for-byte the server's: `varString(room) + varUint8Array(payload)`,
// where the payload is a standard y-websocket message. `server/mux.js` exports
// the same codec; the structural suite keeps the two in step, because a codec
// that drifts silently addresses the wrong room.
//
// An empty payload is a leave (see `MuxSubscription.unsubscribe`). The grammar
// is unchanged; the meaning is carried by a length no y-websocket message can
// have.
//
// No `obsidian` import, no node builtins.

import {
  MUX_CONNECT_TIMEOUT_MS,
  MUX_DIAL_PATIENCE,
  MUX_IDLE_TIMEOUT_MS,
  MUX_MAX_FRAME_BYTES,
  MUX_RECONNECT_BACKOFF_MS,
  MUX_RECONNECT_JITTER,
  MUX_UNREACHABLE_DIALS,
} from '../tree/constants.ts';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';

/**
 * The docId that selects the mux route, matching `server/mux.js`'s `MUX_DOC_ID`.
 *
 * It is a plain docId on purpose: the upgrade's `DOC_RE` on a server that
 * predates the mux already accepts it, so the route needed no grammar change.
 * That is also why an old server accepts this URL instead of refusing it, and
 * why detection cannot be "did the socket open". See `noteLegacyEvidence` below.
 */
export const MUX_DOC_ID = '_mux';

/** `WebSocket.OPEN`, spelled out so this module needs no DOM constant at runtime. */
const WS_OPEN = 1;

/** The close code a server sends for a message over its size limit. */
const CLOSE_TOO_BIG = 1009;

/**
 * The leave, as bytes: a frame with no payload.
 *
 * `server/mux.js` spells the same thing out (`MUX_LEAVE_PAYLOAD_BYTES`,
 * `encodeMuxLeave`). No correct y-websocket message is empty, because every one
 * begins with a varuint message type.
 */
const EMPTY_PAYLOAD = new Uint8Array(0);

// ============================================================ the frame codec

/** Frame = `varString(room) + varUint8Array(payload)`. */
export function encodeMuxFrame(room: string, payload: Uint8Array): Uint8Array {
  const enc = encoding.createEncoder();
  encoding.writeVarString(enc, room);
  encoding.writeVarUint8Array(enc, payload);
  return encoding.toUint8Array(enc);
}

export interface MuxFrame {
  readonly room: string;
  readonly payload: Uint8Array;
}

/**
 * The inverse, returning null rather than throwing on anything that is not
 * exactly one frame.
 *
 * Trailing bytes are a decode failure, and that is half the legacy detector. A
 * server that predates the mux accepts the `/_mux` upgrade, serves it as an
 * ordinary room and sends a raw y-websocket SyncStep1 of
 * `[0x00, 0x00, 0x01, 0x00]`. Read as a frame, that is an empty room name, an
 * empty payload and two bytes left over; without this check it would pass as a
 * well-formed frame for a room called `""`.
 *
 * `encodeMuxFrame` and `server/mux.js` both write exactly these two fields and
 * nothing after them, so a real frame never has a tail.
 */
export function decodeMuxFrame(bytes: Uint8Array): MuxFrame | null {
  try {
    const dec = decoding.createDecoder(bytes);
    const room = decoding.readVarString(dec);
    const payload = decoding.readVarUint8Array(dec);
    if (dec.pos !== bytes.byteLength) return null;          // see above
    return { room, payload };
  } catch {
    return null;
  }
}

// ============================================================ the socket surface

/**
 * What a WebSocket must provide. Structurally satisfied by the browser's
 * `WebSocket`, by Obsidian's, and by `ws`, and small enough that `FakeMux`
 * supplies one with no network at all.
 *
 * Handlers are assigned rather than added, which is y-websocket's own shape:
 * assigning makes "this link owns this socket" unambiguous.
 */
export interface MuxSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  binaryType?: string;
  send(data: Uint8Array): void;
  close(): void;
  onopen: ((event?: unknown) => void) | null;
  onmessage: ((event: { data?: unknown }) => void) | null;
  onclose: ((event?: unknown) => void) | null;
  onerror: ((event?: unknown) => void) | null;
}

export type MuxSocketFactory = (url: string) => MuxSocket;

export type MuxStatus = 'connecting' | 'connected' | 'disconnected';

/**
 * One room's side of the link. Every method is scoped to that room; there is no
 * way to reach another one through a subscription, which is the containment the
 * "delivers each room's frames to that room and no other" rule needs.
 */
export interface MuxSubscription {
  readonly room: string;
  /** Write one y-websocket payload into this room. False if it did not go. */
  send(payload: Uint8Array): boolean;
  /**
   * Leave this room: tell the server, then stop delivering and forget it.
   * Idempotent.
   *
   * The leave has to reach the server, because on the mux the socket does not
   * close when a note does. Without it the server keeps this client registered
   * in every room it ever opened for the life of the vault socket: frames for a
   * departed room keep arriving only to be dropped here, and the departed
   * user's cursor stays on every peer's screen until awareness times out
   * (about 30 s).
   */
  unsubscribe(): void;
}

export interface MuxRoomHandler {
  /** The link is up and this room may (re)handshake. Fires on every connect. */
  onOpen?(): void;
  onPayload(payload: Uint8Array): void;
  /** The link went away. Fires once per connection that was open. */
  onClose?(): void;
  /**
   * The link has heard nothing for half the idle timeout and wants proof of life.
   *
   * The room must write something the server will answer, and it has to be the
   * room because the link knows no protocol. `MuxRoom` touches its own
   * awareness, which `DocHub` echoes back to the sender: the heartbeat
   * y-websocket's watchdog is fed by, driven from the link's one timer instead
   * of one interval per room.
   */
  onProbe?(): void;
}

export interface MuxLinkConfig {
  /** `ws://host:port`, with or without a trailing slash. */
  serverUrl: string;
  serverKey: string;
  workspaceId: string;
  /** Defaults to the ambient `WebSocket`. Injected by tests and by `FakeMux`. */
  openSocket?: MuxSocketFactory;
  backoffMs?: readonly number[];
  jitter?: number;
  /** Zero disables the liveness watchdog. Only a test that owns the clock should. */
  idleTimeoutMs?: number;
  /** The first rung of the dial-patience ladder. Zero disables the connect timeout. */
  connectTimeoutMs?: number;
  unreachableDials?: number;
  /** Defaults to the server's limit. */
  maxFrameBytes?: number;
  now?: () => number;
  random?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/**
 * Why the client concluded the peer is not a mux server, reported so the
 * fallback can say something true and a test can tell the reasons apart.
 *
 * Silence is never a verdict, and neither is a dial this client abandoned at
 * its own deadline. A proxy that holds the server's first frame, or a path
 * slower than any fixed bound, still fronts a working server, and no threshold
 * is fair because a slow dial and a fast probe can be the same path.
 *
 * A route may be condemned only by positive evidence: the peer or the path said
 * something that proves this route is not served. Everything else is a retry,
 * and the retry for a socket that is open and saying nothing is the liveness
 * watchdog, which closes it at `MUX_IDLE_TIMEOUT_MS` and lets the ladder dial
 * again. It is the project's rule that absence of evidence is never a delete,
 * applied to a transport.
 */
export type MuxUnsupportedReason =
  /** A message arrived that is not a well-formed frame for a room we subscribed. */
  | 'not-a-frame'
  /**
   * The `/_mux` route was refused, repeatedly, while the server itself answers
   * on the per-room route: a 404 at the upgrade, a proxy that only knows the
   * routes it was configured for.
   *
   * Refused, not merely unanswered. The evidence is a run of dials the path
   * ended (an error or a close on a socket that never opened). A dial the client
   * abandoned at its own deadline is not counted: a black-holed upgrade and an
   * arbitrarily slow path are the same observation, and one of them is a
   * working server.
   *
   * Only the bridge may conclude this one, and only once it has proved the
   * per-room route works: a browser `WebSocket` reports a refused upgrade and a
   * server that is down as the same bare close. `MuxLink` reports the evidence
   * (`onUnreachable`); it never latches this reason by itself, and it stops
   * reporting once the route has served this link a frame.
   */
  | 'unreachable';

/**
 * What a report on `onUnreachable` is made of. Both kinds ask the bridge to go
 * and look; only one of them may end in a verdict.
 */
export type MuxRouteEvidence =
  /** Dials the path ended without opening: an error, a close, a 404 upgrade. */
  | 'refused'
  /** Dials this client abandoned, or an open socket that never said anything. */
  | 'unanswered';

// ============================================================ MuxLink

export class MuxLink {
  private readonly config: MuxLinkConfig;
  private readonly openSocket: MuxSocketFactory;
  private readonly backoff: readonly number[];
  private readonly jitter: number;
  private readonly idleTimeoutMs: number;
  /** The first rung of the dial-patience ladder. Nothing may raise it. */
  private readonly connectTimeoutMs: number;
  private readonly unreachableDials: number;
  private readonly maxFrameBytes: number;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  private readonly rooms = new Map<string, MuxRoomHandler>();

  /**
   * Every room name ever subscribed on this link, never pruned.
   *
   * Not the same set as `rooms`, on purpose. A frame naming a room we never
   * subscribed is evidence the peer is not a mux server (an older server's first
   * message decodes as room `""`). A frame for a room we subscribed and then
   * dropped is an ordinary in-flight straggler and says nothing at all. Testing
   * the live map would turn every unsubscribe into a race that can tear the
   * whole topology down.
   */
  private readonly everSubscribed = new Set<string>();

  private socket: MuxSocket | null = null;
  private status: MuxStatus = 'disconnected';
  private readonly statusHandlers = new Set<(status: MuxStatus) => void>();
  private readonly unsupportedHandlers = new Set<(reason: MuxUnsupportedReason) => void>();
  private readonly unreachableHandlers = new Set<(evidence: MuxRouteEvidence) => void>();
  private readonly servedHandlers = new Set<() => void>();
  private readonly tooLargeHandlers = new Set<(room: string, bytes: number) => void>();

  /** Rooms this socket refuses frames for: one of theirs was over the limit on it. */
  private readonly refused = new Set<string>();
  /**
   * Rooms whose last frame was over the limit and that have sent nothing since, with
   * that frame's size. Kept across sockets and unsubscribes: a room is released
   * between publish attempts and is still not syncing.
   */
  private readonly tooLarge = new Map<string, number>();
  /** Rooms already reported through `onFrameTooLarge`, for the life of the link. */
  private readonly tooLargeReported = new Set<string>();

  private attempt = 0;
  private retryHandle: unknown = null;
  private idleHandle: unknown = null;
  private connectHandle: unknown = null;

  private shouldConnect = false;
  private destroyed = false;

  /**
   * True once this socket has answered in the frame protocol.
   *
   * Per socket, not per link: after a reconnect the peer may be a different
   * server on the same port, and a link-wide latch would stay in mux mode
   * against one that does not speak it and never sync again. A server that
   * still speaks mux re-proves itself in one round trip on every reconnect; one
   * that does not is detected in the same round trip a first connect is.
   */
  private socketSpokeMux = false;

  /**
   * True once any socket on this link has answered in the frame protocol.
   *
   * Link-lifetime, the other half of "silence is never a verdict". The positive
   * `not-a-frame` verdict is judged per socket (`socketSpokeMux`), because the
   * peer may be a different process after a reconnect. But the absence of an
   * answer says nothing about the peer, so once this route has served this link
   * even once, no later silence and no later run of failed dials may condemn it.
   */
  private routeEverServed = false;

  /**
   * This link stores no belief about whether the server answers on another
   * route. The status sentence is computed where it is rendered, from this
   * link's own counters and verdict and from whether the bridge's probe is
   * answering at that instant (`FallbackTreeTransport.serverAnswersElsewhere`,
   * a live read of the provider's `synced`, which y-websocket clears on close).
   * Nothing is remembered that could outlive its evidence when the path simply
   * goes dark.
   */

  /** When the current socket last received anything. Zero while it is down. */
  private lastInboundAt = 0;

  /**
   * Dials in a row the path ended without opening. Reset by any open, and by any
   * dial this client abandoned. Separate from `abandonedDials` because only this
   * one may reach a verdict.
   */
  private refusedDials = 0;

  /**
   * Dials in a row this client ended at its own deadline. Reset by any open.
   *
   * It drives the ladder (the rung index `dialPatience` reads) and is published
   * as `stats.dialsAbandoned`, and nothing else: it reaches no handler, no
   * report and no sentence. An expired deadline may make this client wait
   * longer and try again, but may not leave a conclusion about the route behind.
   */
  private abandonedDials = 0;

  /** When the dial in flight was started, so `immediate` knows what it has had. */
  private dialStartedAt = 0;

  /** Which room `onProbe` goes to next, so one dead room cannot mask a live link. */
  private probeCursor = 0;

  /** Whether the current socket ever reached OPEN. Read once, on its close. */
  private socketOpened = false;

  /** Latched once, so the fallback is armed exactly one time. */
  private unsupported: MuxUnsupportedReason | null = null;

  readonly stats = {
    socketsOpened: 0,
    framesIn: 0,
    framesOut: 0,
    bytesIn: 0,
    bytesOut: 0,
    /** Messages that were not a frame for a room this link ever subscribed. */
    droppedInbound: 0,
    /**
     * Frames for a room this link has subscribed at some point and holds no
     * handler for right now: unsubscribed while the frame was in flight.
     *
     * Deliberately not `droppedInbound`, which counts the messages that condemn
     * a route (not a frame at all, or naming a room nothing ever asked for). A
     * frame for a room this client let go is the opposite, proof the peer speaks
     * the protocol, and folding it in would make every ordinary unsubscribe a
     * race that can tear the transport down.
     *
     * For a subscribed room this should stay zero: the link's map entry is
     * written once at subscribe and deleted once at tombstone, and a
     * hydrate/evict switchover never touches it. A zero is what shows the
     * subscription survived the switch rather than being rebuilt.
     */
    droppedNoHandler: 0,
    /**
     * Frames a room's handler threw on. The link swallows the throw, because one
     * room may not take the socket down; this count keeps the swallowed frame
     * visible. Never evidence about the peer: the throw came from this client's
     * own code.
     */
    handlerThrew: 0,
    /** Sends made while the link was down. */
    droppedOutbound: 0,
    /** Frames not sent because their room has a frame over the server's limit. */
    framesTooLarge: 0,
    /**
     * Rooms this link told the server it was leaving. A teardown while the link
     * is down sends none and increments nothing: the server closed those rooms
     * when the socket closed.
     */
    leavesSent: 0,
    reconnects: 0,
    /** Dials that never produced an open socket, of either kind. */
    dialsFailed: 0,
    /** …of which the path ended: an error, a close, a refused upgrade. */
    dialsRefused: 0,
    /** …and of which this client abandoned at its own deadline. */
    dialsAbandoned: 0,
    /** Sockets closed by the liveness watchdog: OPEN, and dead. */
    idleClosures: 0,
    /** Sockets dropped because something on top of the link asked for a fresh one. */
    recycles: 0,
  };

  constructor(config: MuxLinkConfig) {
    this.config = config;
    const ambient = (globalThis as { WebSocket?: new (url: string) => MuxSocket }).WebSocket;
    this.openSocket = config.openSocket
      ?? ((url: string): MuxSocket => {
        if (ambient === undefined) throw new Error('MuxLink: no WebSocket available');
        return new ambient(url);
      });
    this.backoff = config.backoffMs ?? MUX_RECONNECT_BACKOFF_MS;
    this.jitter = config.jitter ?? MUX_RECONNECT_JITTER;
    this.idleTimeoutMs = config.idleTimeoutMs ?? MUX_IDLE_TIMEOUT_MS;
    this.connectTimeoutMs = config.connectTimeoutMs ?? MUX_CONNECT_TIMEOUT_MS;
    this.unreachableDials = config.unreachableDials ?? MUX_UNREACHABLE_DIALS;
    this.maxFrameBytes = config.maxFrameBytes ?? MUX_MAX_FRAME_BYTES;
    this.now = config.now ?? Date.now;
    this.random = config.random ?? Math.random;
    this.setTimer = config.setTimer
      ?? ((fn, ms): unknown => setTimeout(fn, ms));
    this.clearTimer = config.clearTimer
      ?? ((handle): void => { clearTimeout(handle as ReturnType<typeof setTimeout>); });
  }

  /**
   * `${serverUrl}/_mux?t=…&w=…`, the same query the per-room route takes: the
   * socket is authenticated once, by the same `authorizeUpgrade` every other
   * socket faces.
   */
  get url(): string {
    let base = this.config.serverUrl;
    while (base.endsWith('/')) base = base.slice(0, -1);
    const t = encodeURIComponent(this.config.serverKey);
    const w = encodeURIComponent(this.config.workspaceId);
    return `${base}/${MUX_DOC_ID}?t=${t}&w=${w}`;
  }

  get connected(): boolean {
    return this.socket !== null && this.socket.readyState === WS_OPEN;
  }

  /** The shared socket, for `MuxRoom`'s per-room `AckSocket` view. */
  get rawSocket(): MuxSocket | null {
    return this.connected ? this.socket : null;
  }

  /** Null while the link is still viable; the reason once it is not. */
  get unsupportedReason(): MuxUnsupportedReason | null {
    return this.unsupported;
  }

  /** True once this route has answered this link in the framing, ever. */
  get everServed(): boolean {
    return this.routeEverServed;
  }

  /**
   * True while enough dials in a row have been ended by the path, on a route
   * that has never served: the one thing the bridge may turn into a verdict.
   *
   * In a row means in a row. The run is broken by a socket that opens and by a
   * dial this client abandoned, so this reports a contiguous stretch of the path
   * saying no, not a tally of refusals with the client's own deadlines
   * interleaved through it.
   */
  get routeRefused(): boolean {
    return !this.routeEverServed && this.refusedDials >= this.unreachableDials;
  }

  /**
   * How long the dial in flight, or the next one, has to produce an OPEN
   * socket. A rung of the patience ladder, never a measurement of anything.
   */
  get dialTimeoutMs(): number {
    if (this.connectTimeoutMs <= 0) return 0;
    return this.connectTimeoutMs * this.dialPatience();
  }

  /**
   * The patience ladder: `MUX_DIAL_PATIENCE`, then doubling with no ceiling
   * (4 s, 8 s, 12 s, 24 s, 48 s, 96 s and on), the same shape as the bridge
   * probe's `probeDialPatience`.
   *
   * No ceiling, because a retry carries the same deadline: with a cap, a path
   * whose upgrade costs more than the top rung could never complete a dial, and
   * since an abandoned dial reports nothing and breaks the refusal run, the link
   * would stay unsynced and silent against a server that is up. A bound is still
   * needed, because `open()` assigns `this.socket` before the socket opens and a
   * hung upgrade would otherwise park the link forever with no timer armed.
   * Doubling rather than adding a rung keeps the total wait before a path
   * costing D is witnessed at O(D) rather than O(D² / `MUX_CONNECT_TIMEOUT_MS`).
   *
   * This bounds only dials that never opened. A socket that opened and delivers
   * nothing is bounded by `MUX_IDLE_TIMEOUT_MS`, with no widening.
   *
   * A wide rung delays a heal in one shape only. Only an abandoned dial advances
   * the rung, so a route that refuses (a 404, an RST, a drained load balancer)
   * redials on `MUX_RECONNECT_BACKOFF_MS` at any rung; any socket that opens
   * puts the ladder back on the first rung; and `connect({ immediate: true })`
   * drops a dial that has had the first rung, so anything user-visible waits
   * `MUX_CONNECT_TIMEOUT_MS` and not a rung. What is left is a TCP connection
   * accepted and an upgrade never answered: a heal that drops or completes that
   * parked connection recovers on the backoff or at once, and a heal that
   * leaves it parked costs the rest of the current rung.
   *
   * The multiplier is finite at every rung anything can reach: a rung only
   * advances when a bound has elapsed, so arriving at one whose bound is not a
   * finite number of milliseconds would take longer than every bound before it
   * put together.
   */
  private dialPatience(): number {
    const top = MUX_DIAL_PATIENCE.length - 1;
    if (this.abandonedDials <= top) return MUX_DIAL_PATIENCE[this.abandonedDials] ?? 1;
    return (MUX_DIAL_PATIENCE[top] ?? 1) * 2 ** (this.abandonedDials - top);
  }

  get roomCount(): number {
    return this.rooms.size;
  }

  roomNames(): string[] {
    return [...this.rooms.keys()].sort();
  }

  /** Rooms whose last frame was over the limit, and that frame's size. */
  get roomsTooLarge(): ReadonlyMap<string, number> {
    return this.tooLarge;
  }

  // ---------------------------------------------------------- subscription

  /**
   * Take `room` onto this link.
   *
   * Subscribing does not send anything by itself: the handshake is `MuxRoom`'s,
   * driven by `onOpen`, which fires immediately when the link is already up and
   * on every later connect. That is what makes reconnect a re-handshake of every
   * subscribed room rather than a special case somebody has to remember.
   */
  subscribe(room: string, handler: MuxRoomHandler): MuxSubscription {
    if (this.rooms.has(room)) {
      throw new Error(`MuxLink: ${room} is already subscribed on this link`);
    }
    this.rooms.set(room, handler);
    this.everSubscribed.add(room);
    let live = true;

    const subscription: MuxSubscription = {
      room,
      send: (payload) => (live ? this.send(room, payload) : false),
      unsubscribe: () => {
        if (!live) return;
        live = false;
        // Only if it is still ours: a resubscribe of the same name after this
        // one was dropped must not be unsubscribed by the old handle, nor left
        // by it, which is why the leave sits inside this clause.
        if (this.rooms.get(room) !== handler) return;
        this.rooms.delete(room);
        // Taken again, the room handshakes again, as it would on a new socket.
        this.refused.delete(room);
        this.leave(room);
      },
    };

    if (this.connected) handler.onOpen?.();
    return subscription;
  }

  /**
   * Write one payload into `room`. False when the link is down, the send threw, or
   * the room has a frame over the server's limit.
   *
   * A frame over the limit is not sent, because the server would close the whole
   * socket with 1009 and the room would send it again on the next one. Every later
   * frame for that room is refused on this socket too, until the room is taken
   * again: a flush's SyncStep1 answered behind the missing frame would confirm
   * bytes the server never received.
   */
  send(room: string, payload: Uint8Array): boolean {
    const socket = this.socket;
    if (socket === null || socket.readyState !== WS_OPEN) {
      this.stats.droppedOutbound += 1;
      return false;
    }
    if (this.refused.has(room)) {
      this.stats.framesTooLarge += 1;
      return false;
    }
    const frame = encodeMuxFrame(room, payload);
    if (frame.byteLength > this.maxFrameBytes) {
      this.refuseTooLarge(room, frame.byteLength);
      return false;
    }
    try {
      socket.send(frame);
    } catch {
      // A send that throws is the socket's problem, not this room's: the close
      // event is what tears the link down and schedules the retry.
      this.stats.droppedOutbound += 1;
      return false;
    }
    this.stats.framesOut += 1;
    this.stats.bytesOut += frame.byteLength;
    // A leave says nothing about the room's size.
    if (payload.byteLength > 0) this.tooLarge.delete(room);
    return true;
  }

  /**
   * Tell the server this client is done with `room`: a frame with an empty
   * payload, which `server/mux.js` reads as the leave.
   *
   * Only while the link is up. When the socket is down, the server has already
   * closed every room on it when that socket closed, so there is nothing left to
   * leave, and going through `send` anyway would count a `droppedOutbound` for a
   * frame that was never owed.
   *
   * A leave refused mid-flight is not retried: the only way it can be refused is
   * the socket going, and the socket going does the same job.
   */
  private leave(room: string): void {
    if (!this.connected) return;
    if (this.send(room, EMPTY_PAYLOAD)) this.stats.leavesSent += 1;
  }

  private refuseTooLarge(room: string, bytes: number): void {
    this.stats.framesTooLarge += 1;
    this.refused.add(room);
    this.tooLarge.set(room, bytes);
    if (this.tooLargeReported.has(room)) return;
    this.tooLargeReported.add(room);
    for (const handler of [...this.tooLargeHandlers]) {
      try {
        handler(room, bytes);
      } catch {
        /* an observer may not break the link */
      }
    }
  }

  // ---------------------------------------------------------- observers

  onStatus(handler: (status: MuxStatus) => void): () => void {
    this.statusHandlers.add(handler);
    return () => { this.statusHandlers.delete(handler); };
  }

  /**
   * The server does not speak the mux. Fires at most once per link, and the link
   * is dead by the time it does: the socket is closed, the backoff loop is
   * stopped, and every room has been told the link is gone.
   *
   * A handler registered after the verdict is called immediately, because
   * "the fallback was wired a tick late" must not mean "the fallback never ran".
   */
  onUnsupported(handler: (reason: MuxUnsupportedReason) => void): () => void {
    if (this.unsupported !== null) {
      handler(this.unsupported);
      return () => undefined;
    }
    this.unsupportedHandlers.add(handler);
    return () => { this.unsupportedHandlers.delete(handler); };
  }

  /**
   * This route has produced nothing, and here is what that looked like. Fires
   * repeatedly, never latches, and never stops the ladder.
   *
   * It is evidence, not a verdict: a refused `/_mux` upgrade and a server that is
   * simply down are the same bare close through a browser `WebSocket`. Only
   * something that can also try the per-room route (the bridge) can tell them
   * apart, which is why this reports rather than concludes.
   *
   * Two shapes reach it. A run of dials the path refused carries `'refused'` and
   * is the only one that may end in a verdict. A socket that opened, was written
   * to and was closed by the liveness watchdog having heard nothing, on a route
   * that has never served, carries `'unanswered'` and may only be described.
   * A dial this client abandoned at its own deadline never reports here.
   */
  onUnreachable(handler: (evidence: MuxRouteEvidence) => void): () => void {
    this.unreachableHandlers.add(handler);
    return () => { this.unreachableHandlers.delete(handler); };
  }

  /**
   * This route delivered something. Fires at most once per link, immediately for
   * a handler registered after the fact.
   *
   * The settling event is a frame, not an open socket: a route can upgrade and
   * then carry nothing (a proxy that upgrades `/_mux` and drops every frame),
   * which is the exact shape the bridge's probe exists to describe, so an open
   * socket must not settle the probe.
   */
  onServed(handler: () => void): () => void {
    if (this.routeEverServed) {
      handler();
      return () => undefined;
    }
    this.servedHandlers.add(handler);
    return () => { this.servedHandlers.delete(handler); };
  }

  /**
   * A frame for `room` was over the server's limit and was not sent. Fires once per
   * room for the life of the link; `roomsTooLarge` says which rooms are still not
   * syncing for it.
   */
  onFrameTooLarge(handler: (room: string, bytes: number) => void): () => void {
    this.tooLargeHandlers.add(handler);
    return () => { this.tooLargeHandlers.delete(handler); };
  }

  // ---------------------------------------------------------- lifecycle

  /**
   * Ask the link to be up.
   *
   * `immediate` cancels whatever rung is waiting and dials now. The rung stops
   * the retry loop from hammering a server that is down; it has no business
   * making a person wait, and waiting it out after an outage can run past
   * `TREE_SYNC_TIMEOUT_MS` and show a read-only banner against a server that is
   * up. `Bootstrap.connectTree` is the caller that passes it: somebody is
   * waiting. The loop itself never does.
   *
   * It also replaces a dial that has already had the first rung. `open()`
   * assigns `this.socket` before the socket opens and this method returns early
   * while one exists, so a dial parked on a widened deadline would otherwise
   * swallow every immediate request behind it.
   *
   * The first rung is left alone on purpose. A dial that has not yet had the
   * ordinary allowance may simply be on a slow path, and killing it to start an
   * identical one is the bias the patience ladder exists to remove.
   */
  connect(options: { immediate?: boolean } = {}): void {
    if (this.destroyed || this.unsupported !== null) return;
    this.shouldConnect = true;
    if (this.socket !== null) {
      if (options.immediate !== true || this.socketOpened) return;
      if (this.connectTimeoutMs <= 0) return;
      if (this.now() - this.dialStartedAt < this.connectTimeoutMs) return;
      this.dropSocket();
      this.attempt = 0;
      this.open();
      return;
    }
    if (this.retryHandle !== null) {
      if (options.immediate !== true) return;
      this.cancelRetry();
      this.attempt = 0;
    }
    this.open();
  }

  /**
   * Throw this socket away and dial a fresh one.
   *
   * The one caller is a room whose acknowledgement accounting has become
   * unusable on a live socket (see `ProviderAck`). A new socket is the only reset
   * that is provably clean — no reply to a question asked on the old one can
   * arrive on it — so "start again" is spelled as a reconnect rather than as a
   * counter being cleared underneath frames that are still in flight.
   */
  recycle(): void {
    if (this.destroyed || this.socket === null) return;
    this.stats.recycles += 1;
    this.closeCurrentSocket();
  }

  /** Stop connecting and drop the socket. `connect()` revives it. */
  disconnect(): void {
    this.shouldConnect = false;
    this.cancelRetry();
    this.dropSocket();
  }

  destroy(): void {
    this.destroyed = true;
    this.disconnect();
    this.rooms.clear();
    this.statusHandlers.clear();
    this.unsupportedHandlers.clear();
    this.unreachableHandlers.clear();
    this.servedHandlers.clear();
    this.tooLargeHandlers.clear();
  }

  /**
   * Conclude, from outside, that this link's route is not served.
   *
   * The bridge calls this once it has proved the per-room route works while
   * `/_mux` will not open. It runs the same teardown as the first-message
   * verdict, so there is one way the link dies and one way the fallback is
   * armed.
   */
  markUnsupported(reason: MuxUnsupportedReason): void {
    this.noteLegacyEvidence(reason, { external: true });
  }

  // ---------------------------------------------------------- internals

  private open(): void {
    if (this.destroyed || !this.shouldConnect || this.socket !== null) return;
    this.setStatus('connecting');
    this.socketSpokeMux = false;

    let socket: MuxSocket;
    try {
      socket = this.openSocket(this.url);
    } catch {
      // A factory that refuses outright is an unsuccessful attempt like any
      // other, and a refusal rather than a deadline: something said no, at once.
      // The ladder is what keeps it from becoming a spin.
      this.noteFailedDial('refused');
      this.scheduleRetry();
      return;
    }
    this.socket = socket;
    this.dialStartedAt = this.now();
    this.stats.socketsOpened += 1;
    this.armConnectTimeout(socket);
    try {
      socket.binaryType = 'arraybuffer';
    } catch {
      /* a fake, or a transport with no such knob */
    }

    socket.onopen = (): void => { this.onOpen(socket); };
    socket.onmessage = (event): void => { this.onMessage(socket, event); };
    socket.onclose = (event): void => { this.onClose(socket, event); };
    socket.onerror = (): void => {
      // `ws` and the browser both follow an error with a close, so there is
      // nothing to do here that `onClose` does not already do — and doing it
      // twice is what turns one failed attempt into two rungs of backoff.
    };

    // A socket handed over already open (a fake, or a reused transport) never
    // fires `onopen`, and a link that waited for it would never handshake.
    if (socket.readyState === WS_OPEN) this.onOpen(socket);
  }

  private onOpen(socket: MuxSocket): void {
    if (socket !== this.socket) return;
    // Both counts reset, so a session that connects once is back at the first
    // rung and a slow start never becomes a widened deadline carried into a
    // later outage.
    this.refusedDials = 0;
    this.abandonedDials = 0;
    this.socketOpened = true;
    this.cancelConnectTimeout();
    this.lastInboundAt = this.now();
    // This is `armIdleWatch`'s only caller and comes right after the only reset
    // of `abandonedDials`, so the dial ladder is at its first rung whenever the
    // idle watch is armed: the silence bound and the dial bound are separate by
    // construction, not by convention.
    this.armIdleWatch();
    // A refused room tries again on a new socket: one that has shrunk goes through,
    // one that has not is refused by its first frame.
    this.refused.clear();
    // Every subscribed room re-handshakes, in subscription order. The room asks
    // from the state vector of the bytes it holds, and nothing is marked synced
    // on a handshake that did not complete.
    for (const handler of [...this.rooms.values()]) {
      try {
        handler.onOpen?.();
      } catch {
        /* one room's handshake may not abort the others' */
      }
    }
    // After the handshakes, for two reasons. A room builds its fresh
    // `ProviderAck` socket view inside `onOpen`, and the ack re-reads that view
    // from the status transition, so announcing first would point it at the view
    // of the socket that just died. And `main.ts` runs `onReconnect` from this
    // transition, which should find the tree already asking rather than about to.
    this.setStatus('connected');
  }

  private onMessage(socket: MuxSocket, event: { data?: unknown }): void {
    if (socket !== this.socket) return;
    const bytes = toBytes(event.data);
    if (bytes === null) return;
    // Before the decode: liveness is a question about the path, not about the
    // protocol. Bytes arriving prove the socket is not one of the dead-but-open
    // ones, whatever they turn out to say.
    this.lastInboundAt = this.now();
    this.stats.framesIn += 1;
    this.stats.bytesIn += bytes.byteLength;

    const frame = decodeMuxFrame(bytes);
    if (frame === null || !this.everSubscribed.has(frame.room)) {
      this.stats.droppedInbound += 1;
      // The detector, a positive test rather than a timeout. A server that
      // predates the mux accepts this upgrade and immediately writes a raw
      // y-websocket SyncStep1 (`[0,0,1,0]`), which is not a frame for anything
      // we asked for, and then ignores every frame we send.
      //
      // Either clause above catches that greeting on its own (it has a two-byte
      // tail and names a room nothing subscribed); both stay. With no timeout
      // behind them, these two clauses are the whole of what may condemn a peer.
      this.noteLegacyEvidence('not-a-frame');
      return;
    }

    // This socket's peer answered in the framing. From here a malformed message
    // on this socket is a network fault, never an old server, and the next
    // socket has to prove it again, because the peer on the other end of it may
    // be a different process entirely.
    this.socketSpokeMux = true;
    // The route's own record, which no reconnect resets: see `routeEverServed`.
    const first = !this.routeEverServed;
    this.routeEverServed = true;
    if (first) {
      const handlers = [...this.servedHandlers];
      this.servedHandlers.clear();
      for (const handler of handlers) {
        try {
          handler();
        } catch {
          /* an observer may not break the link */
        }
      }
    }

    const handler = this.rooms.get(frame.room);
    if (handler === undefined) {            // unsubscribed while in flight
      this.stats.droppedNoHandler += 1;
      return;
    }
    try {
      handler.onPayload(frame.payload);
    } catch {
      // One room's handler may not take the link down with it. The server half
      // makes the same promise per virtual connection, for the same reason.
      // Counted, so the swallowed frame does not vanish without a trace. Neither
      // this nor `droppedNoHandler` reaches `noteLegacyEvidence`: see their
      // declarations.
      this.stats.handlerThrew += 1;
    }
  }

  private onClose(socket: MuxSocket, event?: unknown): void {
    if (socket !== this.socket) return;
    const hadOpened = this.socketOpened;
    this.socket = null;
    this.socketOpened = false;
    this.lastInboundAt = 0;
    this.cancelIdleWatch();
    this.cancelConnectTimeout();
    // A close on a socket that never reached OPEN is a failed dial, not a dropped
    // connection, and it is the only shape a refused `/_mux` upgrade has.
    //
    // It is the path that ended it, so it may count towards a verdict: getting
    // here means an error or a close arrived (a 404 at the upgrade, an RST, a
    // refused connection). The client's own deadline never lands here:
    // `armConnectTimeout` unhooks this handler through `dropSocket` before it
    // closes, so the two cannot be confused.
    if (!hadOpened) this.noteFailedDial('refused');
    // The ladder starts again after a socket that worked. One the server closed
    // with 1009 did not: a room sends the same frame again on the next one.
    const code = (event as { code?: unknown } | undefined)?.code;
    if (hadOpened && code !== CLOSE_TOO_BIG) this.attempt = 0;
    // Rooms first, status second — the mirror of `onOpen`, so an observer that
    // reads a room from the status transition sees a room that already knows.
    for (const handler of [...this.rooms.values()]) {
      try {
        handler.onClose?.();
      } catch {
        /* teardown is not optional */
      }
    }
    this.setStatus('disconnected');
    if (this.unsupported !== null || !this.shouldConnect) return;
    this.stats.reconnects += 1;
    this.scheduleRetry();
  }

  private dropSocket(): void {
    const socket = this.socket;
    this.socket = null;
    this.socketOpened = false;
    this.lastInboundAt = 0;
    this.cancelIdleWatch();
    this.cancelConnectTimeout();
    if (socket === null) return;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    // A no-op, never null. `ws` emits a bare `error` when `close()` lands on a
    // socket that is still CONNECTING, and an `error` with no handler is an
    // unhandled event that takes the process down. Closing a still-connecting
    // socket is exactly what a connect timeout does, so the handler has to
    // outlive the close.
    socket.onerror = (): void => undefined;
    try {
      socket.close();
    } catch {
      /* already gone */
    }
    for (const handler of [...this.rooms.values()]) {
      try {
        handler.onClose?.();
      } catch {
        /* teardown is not optional */
      }
    }
    this.setStatus('disconnected');
  }

  /**
   * One ladder for the whole link, jittered.
   *
   * The rung is chosen by how many attempts have failed since a socket last
   * worked, and the jitter is what stops a share's worth of devices coming back
   * from a network outage in lockstep on every rung.
   */
  private scheduleRetry(): void {
    // No "a retry is already armed" clause here, on purpose: `connect()` owns
    // that rule, refusing to dial while a rung is waiting. Such a clause would
    // be unreachable: this is called from `onClose`, which is guarded on socket
    // identity and fires once per socket, and from a failed dial, which never
    // produced a socket to close.
    if (this.destroyed || !this.shouldConnect) return;
    const rung = this.backoff[Math.min(this.attempt, this.backoff.length - 1)] ?? 1_000;
    this.attempt += 1;
    const spread = rung * this.jitter;
    const delay = Math.max(0, Math.round(rung + (this.random() * 2 - 1) * spread));
    this.retryHandle = this.setTimer(() => {
      this.retryHandle = null;
      this.open();
    }, delay);
  }

  private cancelRetry(): void {
    if (this.retryHandle === null) return;
    this.clearTimer(this.retryHandle);
    this.retryHandle = null;
  }

  // ---------------------------------------------------------- liveness

  /**
   * The liveness watchdog y-websocket runs per provider, run once for the link:
   * `MuxRoom` has none of its own.
   *
   * A socket can be OPEN and dead: bytes stop moving with no FIN and no RST, and
   * `readyState` never moves, so `connected`, `synced` and every caller that
   * branches on them go on saying the vault is fine.
   *
   * Two thresholds, both y-websocket's: at half the timeout the link asks a room
   * to say something the server will answer, and at the full timeout it closes
   * the socket. The ladder does the rest.
   *
   * It is also the whole answer to a peer that says nothing. Silence is not
   * evidence about a peer, so a peer that accepts `/_mux` and never answers is
   * retried rather than condemned. A closure on a route that has never served,
   * after frames have gone out, is reported through `onUnreachable` so the
   * bridge can go and ask, but nothing is concluded from it here.
   */
  private armIdleWatch(): void {
    this.cancelIdleWatch();
    if (this.idleTimeoutMs <= 0) return;
    const poll = Math.max(250, Math.round(this.idleTimeoutMs / 10));
    const tick = (): void => {
      this.idleHandle = null;
      if (this.destroyed || !this.connected) return;
      const quiet = this.now() - this.lastInboundAt;
      if (quiet >= this.idleTimeoutMs) {
        this.stats.idleClosures += 1;
        // Belt and braces. Each half is implied by the rest of the link: any
        // inbound at all makes this route either served (a frame for a
        // subscribed room, and `reportRoute` returns early) or condemned (an
        // old server's greeting, which stops the watchdog); and `MuxRoom`
        // handshakes on every open, so a socket that opened has always written.
        // Both stay, because "asked something and answered nothing" is the only
        // reason this line may report at all.
        const wroteAndHeardNothing = this.stats.framesOut > 0 && this.stats.framesIn === 0;
        this.closeCurrentSocket();
        // Reported, never concluded. It is not evidence about the peer, but it
        // is a reason to ask whether the server answers anywhere else, which
        // only the bridge can do.
        if (wroteAndHeardNothing) this.reportRoute('unanswered');
        return;
      }
      if (quiet >= this.idleTimeoutMs / 2) this.probeOneRoom();
      this.idleHandle = this.armIdleTick(tick, poll);
    };
    this.idleHandle = this.armIdleTick(tick, poll);
  }

  /**
   * Unref'd where the runtime offers it, duck-typed rather than imported.
   *
   * This is the one timer that re-arms itself for as long as the link is up, so
   * it can be the last handle in a process and keep it alive forever. `DocHub`
   * unrefs y-protocols' awareness interval for the same reason. Obsidian's event
   * loop is held open by Obsidian; a test run's is not.
   */
  private armIdleTick(fn: () => void, ms: number): unknown {
    const handle = this.setTimer(fn, ms);
    (handle as { unref?: () => void } | null)?.unref?.();
    return handle;
  }

  private cancelIdleWatch(): void {
    if (this.idleHandle === null) return;
    this.clearTimer(this.idleHandle);
    this.idleHandle = null;
  }

  /**
   * Ask one room to provoke an answer, rotating.
   *
   * One echo is all the proof a socket needs, so this is one frame rather than
   * one per room — and rotating means a single room that the server has stopped
   * serving cannot keep the link looking dead, nor keep it looking alive.
   */
  private probeOneRoom(): void {
    const handlers = [...this.rooms.values()];
    if (handlers.length === 0) return;
    this.probeCursor = (this.probeCursor + 1) % handlers.length;
    try {
      handlers[this.probeCursor]?.onProbe?.();
    } catch {
      /* a room that cannot say hello is not the link's problem */
    }
  }

  /** Close the live socket and let `onClose` schedule the retry. */
  private closeCurrentSocket(): void {
    const socket = this.socket;
    if (socket === null) return;
    try {
      socket.close();
    } catch {
      /* already gone */
    }
    // A transport whose `close()` fires no event would otherwise park the link
    // forever.
    if (this.socket === socket && socket.readyState !== WS_OPEN) this.onClose(socket);
  }

  /**
   * Bound a dial that never opens the socket, whatever the shape.
   *
   * `open()` assigns `this.socket` before the socket opens and `connect()`
   * refuses to dial while one exists, so without this a dial that hangs parks
   * the link forever with no timer armed.
   */
  private armConnectTimeout(socket: MuxSocket): void {
    this.cancelConnectTimeout();
    const deadline = this.dialTimeoutMs;
    if (deadline <= 0) return;
    this.connectHandle = this.setTimer(() => {
      this.connectHandle = null;
      if (this.destroyed || this.socket !== socket || this.socketOpened) return;
      // This client gave up; the path said nothing. `dropSocket` unhooks
      // `onclose` first, so this is the only place an abandoned dial is counted
      // and it can never be mistaken for one the path refused.
      this.dropSocket();
      this.noteFailedDial('unanswered');
      this.scheduleRetry();
    }, deadline);
  }

  private cancelConnectTimeout(): void {
    if (this.connectHandle === null) return;
    this.clearTimer(this.connectHandle);
    this.connectHandle = null;
  }

  /**
   * A dial produced no socket. `cause` is who ended it, and that is the whole of
   * what separates a report the bridge may conclude from one it may only
   * describe.
   *
   * An abandoned dial reports nothing: the deadline elapsing is a reason to dial
   * again and nothing more, since a slow path in front of a healthy server ends
   * dials this way while carrying the connection perfectly well.
   *
   * It breaks the refusal run, because `routeRefused` says "in a row" and has to
   * mean it: a dial this client ended is not the path saying no. A refusal does
   * not reset the ladder's count in return. Patience is about how long to hold a
   * dial open, and shrinking it while dials are still failing would make a 404
   * behind a slow path alternate between a deadline and an answer without ever
   * gathering two answers in a row; and on a path that alternates between
   * refusing and being slow (a proxy in front of a cold-start backend), it would
   * keep the ladder on its first rung, so a slow dial could never open. Pinned by
   * "a REFUSAL does not shrink the ladder back, so an alternating path still
   * climbs".
   */
  private noteFailedDial(cause: MuxRouteEvidence): void {
    this.stats.dialsFailed += 1;
    if (cause === 'refused') {
      this.stats.dialsRefused += 1;
      this.refusedDials += 1;
      if (this.refusedDials >= this.unreachableDials) this.reportRoute('refused');
      return;
    }
    this.stats.dialsAbandoned += 1;
    this.abandonedDials += 1;
    this.refusedDials = 0;
  }

  /**
   * Tell whoever is listening what this route has produced. Never a verdict.
   *
   * A route that has served this link is never reported. Failed dials and
   * silences on such a route are an outage, a slept radio or a proxy restart,
   * and the only honest response to those is the ladder.
   */
  private reportRoute(evidence: MuxRouteEvidence): void {
    if (this.routeEverServed) return;
    for (const handler of [...this.unreachableHandlers]) {
      try {
        handler(evidence);
      } catch {
        /* an observer may not break the link */
      }
    }
  }

  private noteLegacyEvidence(
    reason: MuxUnsupportedReason,
    options: { external?: boolean } = {},
  ): void {
    // `socketSpokeMux` gates the first-message verdict, because a socket that has
    // answered in the framing is not an old server. It does not gate a verdict
    // reached from outside: the bridge concludes `unreachable` from sockets that
    // never opened at all, and there is nothing for this socket to have said.
    if (options.external !== true && this.socketSpokeMux) return;
    if (this.unsupported !== null || this.destroyed) return;
    this.unsupported = reason;
    this.shouldConnect = false;
    this.cancelRetry();
    this.dropSocket();
    const handlers = [...this.unsupportedHandlers];
    this.unsupportedHandlers.clear();
    for (const handler of handlers) {
      try {
        handler(reason);
      } catch {
        /* a fallback that throws must not leave the others unrun */
      }
    }
  }

  private setStatus(next: MuxStatus): void {
    if (this.status === next) return;
    this.status = next;
    for (const handler of [...this.statusHandlers]) {
      try {
        handler(next);
      } catch {
        /* an observer may not break the link */
      }
    }
  }
}

/**
 * Whatever the transport handed us, as a `Uint8Array`, or null for anything that
 * is not binary at all.
 *
 * A Node `Buffer` is a view into a pooled ArrayBuffer at a non-zero byteOffset,
 * so the offset and length have to be respected. `server/mux.js` copies for the
 * same reason and says so.
 */
function toBytes(data: unknown): Uint8Array | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    const view = data as ArrayBufferView;
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  }
  return null;
}
