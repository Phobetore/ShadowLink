// src/sync/MuxLink.ts
// The client half of the P3 mux (spec §1.1, §2): ONE WebSocket per vault,
// carrying many rooms, with ONE backoff loop behind it.
//
// WHY THIS FILE EXISTS AT ALL. y-websocket bakes the room into the URL at
// construction — `this.url = serverUrl + '/' + roomname + …` at the installed
// 1.5.4 — so a vault with 2,000 live rooms needs 2,000 sockets, 2,000 awareness
// objects, 2,000 `process.on('exit')` handlers and 2,000 independent reconnect
// loops. That is what makes continuous sync of unopened notes unaffordable, and
// it is why the spec refused the `WebSocketPolyfill` shim (§Rejected 11): tunnelling
// N providers down one socket keeps all N of everything else. This is one link,
// and rooms are subscriptions on it.
//
// WHAT IT IS NOT. It knows nothing about Yjs. A frame is a room name and an
// opaque payload; `MuxRoom` is what puts the y-websocket protocol inside one.
// Keeping the split means the link can be tested for delivery, partition and
// reconnect without a single document, and the protocol can be tested without a
// socket.
//
// THE FRAME, byte-for-byte the server's: `varString(room) + varUint8Array(payload)`
// where the payload is the standard y-websocket message. `server/mux.js` exports
// the same codec; this is the second implementation of it and the structural
// suite is what keeps the two honest, because a codec that drifts is a codec that
// silently addresses the wrong room.
//
// THE ONE FRAME THAT IS NOT A PAYLOAD: an EMPTY payload is a LEAVE. It is the
// verb this protocol shipped without, and its absence was measured rather than
// noticed — see `MuxSubscription.unsubscribe`. The grammar is unchanged; what
// carries the meaning is a length no y-websocket message can have.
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
 * It is a plain docId on purpose: the pre-P3 upgrade's `DOC_RE` already accepts
 * it, so the route needed no grammar change — which is exactly why an old server
 * accepts this URL instead of refusing it, and why detection cannot be "did the
 * socket open". See `legacyEvidence` below.
 */
export const MUX_DOC_ID = '_mux';

/** `WebSocket.OPEN`, spelled out so this module needs no DOM constant at runtime. */
const WS_OPEN = 1;

/** The close code a server sends for a message over its size limit. */
const CLOSE_TOO_BIG = 1009;

/**
 * The leave, as bytes: a frame with NO payload.
 *
 * The server half spells the same thing out in `server/mux.js`
 * (`MUX_LEAVE_PAYLOAD_BYTES`, `encodeMuxLeave`). It is deliberately not a new
 * field, a new tag or a new codec — the frame grammar is untouched, and what
 * carries the meaning is a payload length no correct y-websocket message can
 * have, because every one of those begins with a varuint message type.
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
 * The inverse, returning NULL rather than throwing on anything that is not
 * exactly one frame.
 *
 * ⚠ TRAILING BYTES ARE A DECODE FAILURE, and that is not pedantry — it is half
 * the legacy detector. Measured against a server checked out from before the P3
 * work: it accepts the `/_mux` upgrade, serves it as an ordinary room, and sends
 * a raw y-websocket SyncStep1 of `[0x00, 0x00, 0x01, 0x00]`. Read as a frame
 * that is a zero-length room name, a zero-length payload — and two bytes left
 * over. Without this check the client would take a pre-P3 server's first message
 * as a well-formed frame for a room called `""`.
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
 * `WebSocket`, by Obsidian's, and by `ws` — and small enough that `FakeMux`
 * supplies one with no network at all.
 *
 * Handlers are ASSIGNED rather than added, which is y-websocket's own shape and
 * the reason `ProviderAck` had to document that it sits alongside them: assigning
 * is what makes "this link owns this socket" unambiguous.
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
   * Leave this room: tell the SERVER, then stop delivering and forget it.
   * Idempotent.
   *
   * ⚠ IT USED TO PUT NOTHING ON THE WIRE, and that was the missing half of the
   * protocol. `server/mux.js` learned no room could ever be left, so `DocHub`
   * kept this client registered in every room it had ever opened for the life of
   * the vault socket. Two things were measured falling out of that against a real
   * server: frames for a departed room going on arriving and being dropped
   * client-side, counted nowhere (20 of them after 20 peer edits, with
   * `droppedInbound` reading 0); and a departed user's cursor sitting on every
   * peer's screen for 29.8 s — the awareness protocol's staleness sweep — against
   * 0-1 ms on the per-room route, because `DocHub._closeConn`'s awareness removal
   * only ever ran when a socket died, and on the mux the socket does not die when
   * a note closes.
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
   * The room's job is to write something the SERVER will answer. It has to be the
   * room's job because the link knows no protocol: a frame is a name and opaque
   * bytes. `MuxRoom` touches its own awareness, which `DocHub` echoes back to the
   * sender — the same heartbeat y-websocket's watchdog is fed by, driven from the
   * link's one timer instead of one interval per room.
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
  /**
   * The FIRST rung of the dial-patience ladder. Zero disables the connect
   * timeout altogether, and that is true again: nothing raises this any more.
   */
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
 * Why the client concluded the peer is not a mux server. Reported so the fallback
 * can say something true, and so a test can tell the two apart rather than
 * asserting on "it fell back somehow".
 *
 * ⚠ SILENCE IS NEVER A VERDICT, and there used to be a third member here that
 * was one. `'silent'` fired when a connected socket had been written to and had
 * said nothing for ten seconds. It condemned the route for the whole session and
 * showed the user "your server is older than this plugin" — measured FALSE and
 * reachable on any reconnect: the shipped server behind a proxy that passes the
 * 101 through and holds the server's first frame for 12 s on the second
 * connection only. The link synced over `/_mux` in 11 ms with two frames in, one
 * ordinary RST followed, and 11,299 ms later the route the server had just
 * proved it speaks was condemned for the session.
 *
 * ⚠ AND NEITHER IS A STOPWATCH. The other absence-shaped verdict was reached
 * from dials that ran out of time, and three rounds of arithmetic could not make
 * that fair: a fixed 4 s bound demoted any path slower than 4 s, and a bound
 * widened to twice the legacy probe's own connect still demoted a
 * variable-latency path — measured, a server serving `/_mux` normally behind a
 * proxy drawing 75% of its connections from 5.5–8.5 s and 25% from 1.2–2.2 s
 * reached a permanent false `unreachable` at 14,527 ms. There is no fair
 * threshold, because the dial that draws 8 s and the probe that draws 1.2 s are
 * the same path. A dial that THIS CLIENT ended may no longer condemn anything.
 *
 * A route may be condemned only by POSITIVE evidence — the peer or the path said
 * something that proves this route is not served. Everything else is a retry, and
 * the retry for a socket that is open and saying nothing is the liveness
 * watchdog, which closes it at `MUX_IDLE_TIMEOUT_MS` and lets the ladder dial
 * again. This is the same rule as the invariant the project already lives by,
 * that absence of evidence is never a delete, applied to a transport.
 */
export type MuxUnsupportedReason =
  /** A message arrived that is not a well-formed frame for a room we subscribed. */
  | 'not-a-frame'
  /**
   * The `/_mux` route was REFUSED, repeatedly, while the server itself answers on
   * the per-room route. A 404 at the upgrade, a proxy that only knows the routes
   * it was configured for.
   *
   * ⚠ REFUSED, not merely unanswered, and the difference is the whole of what
   * this round changed. The evidence under this reason is a run of dials the PATH
   * ended — an error or a close on a socket that never opened — which is
   * something the network said about this route. A dial the client abandoned at
   * its own deadline is not evidence and is not counted: a black-holed upgrade
   * and an arbitrarily slow path are the same observation, and one of them is a
   * working server.
   *
   * ⚠ Only the BRIDGE may conclude this one, and only once it has proved the
   * per-room route works — `MuxLink` cannot tell a refused upgrade from a server
   * that is down, because a browser `WebSocket` deliberately reports both as a
   * bare close. `MuxLink` reports the evidence (`onUnreachable`); it never
   * latches this reason by itself, and it stops reporting it entirely once the
   * route has served this link a frame.
   */
  | 'unreachable';

/**
 * What a report on `onUnreachable` is made of.
 *
 * Both kinds ask the bridge to go and LOOK — ignorance is a reason to gather
 * evidence, which is what deleting the last absence-verdict took away and what
 * this restores. Only one of them may end in a verdict.
 */
export type MuxRouteEvidence =
  /** Dials the PATH ended without opening: an error, a close, a 404 upgrade. */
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
  /** The FIRST rung of the dial-patience ladder. Nothing may raise it. */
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
   * ⚠ Not the same set as `rooms`, and the difference is a correctness rule.
   * A frame naming a room we never subscribed is evidence the peer is not a mux
   * server (a pre-P3 server's first message decodes as room `""`). A frame for a
   * room we subscribed and then dropped is an ordinary in-flight straggler and
   * says nothing at all. Testing the live map would turn every unsubscribe into a
   * race that can tear the whole topology down.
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
   * TRUE once THIS socket has answered in the frame protocol.
   *
   * ⚠ PER SOCKET, not per link, and the difference is a measured one. It used to
   * latch for the life of the link, on the argument that a flaky reconnect must
   * not rebuild the whole topology as the legacy one. That argument is right and
   * this still serves it — a genuine mux server re-proves itself in one round
   * trip on every reconnect — but a link-wide latch cannot tell a flaky reconnect
   * from a DIFFERENT SERVER on the other end. Measured: a current server, then
   * stopped, then a pre-P3 server started on the same port and the same data dir;
   * the ladder reconnected in 180 ms, the client stayed in mux mode, the bridge
   * built for exactly that server sat unused, and nothing ever synced again,
   * silently, until Obsidian was restarted.
   *
   * Judging each socket on its own behaviour separates the two: a reconnect to a
   * server that still speaks mux latches again immediately, and a reconnect to
   * one that does not is detected in the same round trip a first connect is.
   */
  private socketSpokeMux = false;

  /**
   * TRUE once ANY socket on this link has answered in the frame protocol.
   *
   * ⚠ LINK-LIFETIME, and it is the other half of "silence is never a verdict".
   * `socketSpokeMux` is per socket because the peer may be a different process
   * after a reconnect, and that is right for the POSITIVE `not-a-frame` verdict:
   * a rolled-back server says `[0,0,1,0]` on the new socket and is caught in one
   * round trip. But the ABSENCE of an answer says nothing about the peer, so once
   * this route has served this link even once, no later silence and no later run
   * of failed dials may condemn it. Measured: a 4.5 s-delay proxy in front of the
   * shipped server serving `/_mux` normally demoted the session at 14,952 ms,
   * with a sentence blaming a proxy that was forwarding every path.
   */
  private routeEverServed = false;

  /**
   * ⚠ A `serverAnswersElsewhere` FLAG USED TO LIVE HERE, AND DELETING IT IS THIS
   * ROUND. The bridge proved the server answers on the per-room route, this link
   * wrote that down, and `routeUnserved` read it back out — a BELIEF ABOUT THE
   * ROUTE, stored, and therefore something that could outlive what justified it.
   *
   * Five rounds were spent completing its retractions. Each round found a real
   * one, added it, and left the same defect in a new fork, because every
   * retraction needed the link to still be TALKING: a frame needs a socket, a
   * refused dial needs the path to actively reject, a condemnation needs a
   * verdict. When the link simply goes dark — a firewall DROP, a drained load
   * balancer, a dead VPN — nothing retracts. Measured on the previous branch
   * through a real proxy in front of a real server: statement earned at
   * 45,170 ms, the path black-holed and RST at 45,188 ms, and at 105,236 ms the
   * bar still read "ShadowLink can reach your server … 11 message(s) have gone
   * out" with `dialsRefused` 0 and `idleClosures` frozen at 1, while a control
   * client on the same path could not reach the server at all.
   *
   * So there is nothing stored any more. The sentence is COMPUTED where it is
   * rendered, from facts that are true now — this link's own frame counts, its
   * verdict, and whether the bridge's probe is answering AT THIS INSTANT
   * (`FallbackTreeTransport.serverAnswersElsewhere`, a live read straight through
   * to the provider's `synced`, which y-websocket clears on close). A value
   * recomputed from current facts cannot outlive its evidence: there is nothing
   * remembered to go stale, and retraction stops being a mechanism that can be
   * incomplete and becomes a consequence of the value changing.
   *
   * What is left on this link is what it has always been able to say about
   * itself: `stats.framesIn` / `stats.framesOut`, `unsupported`, `routeRefused`.
   * Counts of messages that arrived are facts, not beliefs.
   */

  /** When the current socket last received ANYTHING. Zero while it is down. */
  private lastInboundAt = 0;

  /**
   * Dials in a row the PATH ended without opening. Reset by any open, and by any
   * dial this client abandoned.
   *
   * ⚠ Separate from `abandonedDials` because only this one may reach a verdict.
   */
  private refusedDials = 0;

  /**
   * Dials in a row this client ended at its own deadline. Reset by any open.
   *
   * ⚠ IT DRIVES THE LADDER AND NOTHING ELSE. It is the rung index `dialPatience`
   * reads — `MUX_DIAL_PATIENCE` while it is on it, and then the doubling past its
   * top — and it is published as `stats.dialsAbandoned`, which is a
   * current state anyone may read. It reaches no handler, no report and no
   * sentence: an expired deadline may make this client wait longer and try again,
   * and may be looked at, but it may not leave a conclusion about the route
   * behind it.
   */
  private abandonedDials = 0;

  /** When the dial in flight was started, so `immediate` knows what it has had. */
  private dialStartedAt = 0;

  /** Which room `onProbe` goes to next, so one dead room cannot mask a live link. */
  private probeCursor = 0;

  /** Whether the CURRENT socket ever reached OPEN. Read once, on its close. */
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
     * Frames for a room this link HAS subscribed at some point and is not
     * holding a handler for right now — unsubscribed while the frame was in
     * flight.
     *
     * ⚠ DELIBERATELY NOT `droppedInbound`, AND THAT SEPARATION IS THE WHOLE
     * POINT OF THE COUNTER. `droppedInbound` is the one number `noteLegacyEvidence`
     * reads: a message that is not a frame at all, or names a room nothing ever
     * asked for, is the positive evidence that condemns a route. A frame for a
     * room this client subscribed and has since let go is the opposite — proof
     * the peer speaks the protocol perfectly — and folding it into that number
     * would make every ordinary unsubscribe a race that can tear the transport
     * down. §4 SILENCE IS NEVER A VERDICT, and neither is a straggler.
     *
     * It exists because from slice 4 this sink is meant to be UNREACHABLE for a
     * subscribed room: the link's map entry is written once at subscribe and
     * deleted once at tombstone, and a hydrate/evict switchover never touches
     * it. A number that stays zero is how "the subscription survived the switch"
     * stops being indistinguishable from "it was rebuilt and happened to work".
     */
    droppedNoHandler: 0,
    /**
     * Frames a room's handler THREW on. The link swallows the throw — one room
     * may not take the socket down — and until this counter the swallow left no
     * trace anywhere, which is exactly how a hydrate that throws loses a frame
     * invisibly.
     *
     * ⚠ Also never evidence about the peer, and for a stronger reason than the
     * one above: the throw came from THIS client's own code.
     */
    handlerThrew: 0,
    /** Sends made while the link was down. */
    droppedOutbound: 0,
    /** Frames not sent because their room has a frame over the server's limit. */
    framesTooLarge: 0,
    /**
     * Rooms this link told the server it was leaving.
     *
     * Counted because "nothing went on the wire" is exactly the defect this
     * replaces, and a count is the only thing that can tell a leave that was sent
     * from a leave that was never owed. A teardown while the link is down sends
     * none and increments nothing: the server closed those rooms when the socket
     * did.
     */
    leavesSent: 0,
    reconnects: 0,
    /** Dials that never produced an open socket, of either kind. */
    dialsFailed: 0,
    /** …of which the PATH ended: an error, a close, a refused upgrade. */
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
   * `${serverUrl}/_mux?t=…&w=…` — the SAME query the per-room route takes, because
   * the socket is authenticated once by the same `authorizeUpgrade` every other
   * socket faces (spec §4). Strictly fewer auth checks than today, same guarantee.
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

  /** NULL while the link is still viable; the reason once it is not. */
  get unsupportedReason(): MuxUnsupportedReason | null {
    return this.unsupported;
  }

  /** TRUE once this route has answered this link in the framing, ever. */
  get everServed(): boolean {
    return this.routeEverServed;
  }

  /**
   * TRUE while enough dials IN A ROW have been ended by the path, on a route that
   * has never served. The one thing the bridge may turn into a verdict.
   *
   * ⚠ IN A ROW MEANS IN A ROW. The run is broken by a socket that opens and by a
   * dial this client abandoned, so what this reports is a contiguous stretch of
   * the path saying no — not a tally of refusals with the client's own deadlines
   * interleaved through it.
   */
  get routeRefused(): boolean {
    return !this.routeEverServed && this.refusedDials >= this.unreachableDials;
  }

  /**
   * How long the dial in flight — or the next one — has to produce an OPEN
   * socket. A rung of the patience ladder, never a measurement of anything.
   */
  get dialTimeoutMs(): number {
    if (this.connectTimeoutMs <= 0) return 0;
    return this.connectTimeoutMs * this.dialPatience();
  }

  /**
   * THE LADDER, CONTINUED RATHER THAN CLAMPED — the same correction the probe's
   * `probeDialPatience` took a round earlier, arriving here one level down.
   *
   * ⚠ THE CEILING TURNED SLOW INTO DEAD, AND IT DID IT SILENTLY. This ladder used
   * to clamp at its top rung — 4 s, 8 s, 12 s and then 12 s for ever — on the
   * argument that a dial the link gives up on costs it a rung of backoff and
   * nothing else, "because the route it wants is still there to be dialled again".
   * That argument is false above the ceiling: the retry carries the SAME expired
   * deadline, so a path whose upgrade costs more than the top rung can never
   * complete one, and the ladder just re-runs the failure for ever.
   *
   * Measured at fully shipped constants against a real, healthy, CURRENT
   * `server/index.js` — one that serves `/_mux` perfectly — behind a real TCP
   * proxy that forwards every byte of every route and merely delays each
   * connection: a 5 s path synced at 10,174 ms; a 13 s path was DEAD across 90 s.
   * Six abandoned dials, `framesIn` 0, no probe built, no verdict, no notice, and
   * a tree that never synced. And because an abandoned dial may not condemn
   * (fifth round, correctly) and breaks the refusal run, `routeRefused` never
   * fires, so the bridge is never asked and there is nothing to tell the user.
   * Dead and silent, on a server that is up.
   *
   * It was also a REGRESSION AGAINST MASTER on exactly the shape a tether, a
   * cold-start backend or a captive portal produces: a pre-slice-2 per-room
   * transport on that same 13 s path simply cost 13,244 ms.
   *
   * So the two bounds part company here exactly as they do in the bridge:
   *
   *  * a socket that OPENED and delivers nothing is POSITIVE evidence of
   *    uselessness, and `MUX_IDLE_TIMEOUT_MS` still bounds it with no widening at
   *    all — the liveness watchdog is untouched;
   *  * a dial that has NEVER opened is the ABSENCE of evidence, which this file
   *    concludes nothing from — so its bound has no ceiling. A bound is still
   *    needed, because `open()` assigns `this.socket` before the socket opens and
   *    a hung upgrade would otherwise park the link for ever with no timer armed;
   *    it simply never stops widening, so a black hole is redialled promptly at
   *    first and less eagerly as the evidence for "merely slow" accumulates.
   *
   * The ladder walks `MUX_DIAL_PATIENCE` and then DOUBLES: 4 s, 8 s, 12 s, 24 s,
   * 48 s, 96 s and on — the probe's shape, for the probe's reason. Doubling rather
   * than adding a rung, because the total wait before a path costing D is
   * witnessed is then O(D) rather than O(D² / `MUX_CONNECT_TIMEOUT_MS`). No new
   * constant: the shipped rungs are still exactly `MUX_DIAL_PATIENCE`.
   *
   * ⚠ AND AN UNBOUNDED RUNG DOES NOT MAKE A HEAL UNWITNESSABLE, which is the one
   * property this change had to keep. Three things bound it, and none of them is
   * a ceiling. Only an ABANDONED dial advances the rung, so a route that REFUSES
   * — a 404, an RST, a drained load balancer — redials on
   * `MUX_RECONNECT_BACKOFF_MS` every ≤5 s at whatever rung, for ever; any socket
   * that opens puts the ladder back to the first rung, so a wide rung costs
   * nothing on a path that works; and `connect({ immediate: true })` drops a dial
   * that has had the first rung however wide the current one has grown, so
   * anything user-visible waits `MUX_CONNECT_TIMEOUT_MS` and not a rung. What is
   * left is the half-open unborn-socket shape alone — a TCP connection accepted
   * and an upgrade never answered — where the wait is the current rung.
   *
   * Measured at shipped constants against a real server behind a path dark in
   * exactly that way for five minutes, sitting on a 192 s rung, then healed. What
   * the heal does to the socket already parked on that rung is what decides the
   * answer, so all three were run rather than argued:
   *
   *  * the heal DROPS the parked connection — a proxy restarting, a captive portal
   *    releasing, a load balancer draining back in: the close is a REFUSAL, which
   *    redials on the backoff ladder and not on the rung. Tree synced **4,280 ms**
   *    after the path came back;
   *  * the heal COMPLETES the parked upgrade: **22 ms**, because the socket the
   *    link is already holding is the one that opens;
   *  * the heal forwards only NEW dials and leaves the parked one parked for ever
   *    — the worst case, and the only one that pays the rung: **109,941 ms**, the
   *    remainder of the 192 s rung it was sitting on.
   *
   * So the cost is real, it is bounded by the current rung, and it is paid only by
   * a route that has been dark for minutes and heals in the one way that strands
   * the socket. The clamped alternative, on the same rig, measured NEVER — at
   * every rung, for as long as the session ran.
   *
   * The multiplier is finite at every rung anything can reach: a rung only
   * advances when a bound has ELAPSED, so arriving at one whose bound is not a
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
   * subscribed room (I24) rather than a special case somebody has to remember.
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
        // Only if it is still OURS: a resubscribe of the same name after this
        // one was dropped must not be unsubscribed by the old handle — and it
        // must not be LEFT by it either, which is why the leave sits inside this
        // clause rather than beside it.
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
   * ⚠ A frame over the limit is not sent, because the server would close the whole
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
   * Tell the server this client is done with `room` — a frame with an EMPTY
   * payload, which `server/mux.js` reads as the leave.
   *
   * ⚠ ONLY WHILE THE LINK IS UP, and the guard is not politeness. When the socket
   * is down, every room on it has ALREADY been closed by the server's own fan-out
   * on that socket's close, so there is nothing left to leave — and going through
   * `send` anyway would count a `droppedOutbound` for a frame that was never owed,
   * turning a counter that means "a write was lost" into one that ticks on every
   * ordinary teardown.
   *
   * A leave that is refused mid-flight is not retried and does not need to be:
   * the only way it can be refused is the socket going, and the socket going does
   * the same job.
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
   * The server does not speak the mux. Fires AT MOST ONCE per link, and the link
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
   * repeatedly, never latches, and NEVER stops the ladder.
   *
   * It is evidence, not a verdict: a refused `/_mux` upgrade and a server that is
   * simply down are the same bare close through a browser `WebSocket`. Only
   * something that can also try the per-room route — the bridge — can tell them
   * apart, which is why this reports rather than concludes.
   *
   * ⚠ TWO SHAPES REACH IT, AND BOTH ARE SOMETHING THAT HAPPENED. A run of dials
   * the path REFUSED, which carries `'refused'` and is the only one that may end
   * in a verdict; and a socket that OPENED, was written to and was closed by the
   * liveness watchdog having said nothing, on a route that has never served,
   * which carries `'unanswered'` and may only ever be described.
   *
   * ⚠ A THIRD USED TO, AND IT WAS A BACK DOOR. A run of dials this client
   * abandoned at its own deadline reported here too, and through the bridge it
   * reached a permanent user-facing sentence about the route with no socket, no
   * frame and no byte behind it. See `noteFailedDial` for what that measured
   * against a healthy server behind 13 s of latency. Nothing an expired deadline
   * touches reports here any more.
   */
  onUnreachable(handler: (evidence: MuxRouteEvidence) => void): () => void {
    this.unreachableHandlers.add(handler);
    return () => { this.unreachableHandlers.delete(handler); };
  }

  /**
   * This route DELIVERED something. Fires at most once per link, immediately for
   * a handler registered after the fact.
   *
   * ⚠ THE SETTLING EVENT IS A FRAME, NOT AN OPEN SOCKET, and that distinction
   * cost a real defect. The bridge used to throw its probe away the moment the
   * mux status went `connected`, on the argument that an open socket settles the
   * question the probe was asking. It does not: a route can upgrade and then
   * carry nothing, which is the exact shape the probe exists to describe.
   * Measured against a real server behind a proxy that upgrades `/_mux` and drops
   * every frame — the socket opened every 1.6 s, each open destroyed the probe
   * before it could answer, and a fresh `WebsocketProvider` was built in its
   * place for ever while the user was told nothing.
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
   * `immediate` cancels whatever rung is waiting and dials NOW, and it exists
   * because the ladder was protecting the wrong thing. The rung stops the RETRY
   * LOOP from hammering a server that is down; it has no business making a
   * person wait. Measured before it existed: a 30-second outage cost the mux
   * 52,703 ms to resync where a `WebsocketProvider` on the same server took
   * 649 ms, which is past `TREE_SYNC_TIMEOUT_MS` and therefore a read-only
   * banner against a server that is up.
   *
   * `Bootstrap.connectTree` is the caller that passes it: somebody is waiting.
   * The loop itself never does.
   *
   * ⚠ IT ALSO JUMPS A DIAL THAT HAS ALREADY HAD THE FIRST RUNG, and without that
   * clause it was inert exactly when it mattered. `open()` assigns `this.socket`
   * before the socket opens and this method returns early while one exists, so a
   * dial parked on a widened deadline swallowed every immediate request behind
   * it: measured on the previous round, where the deadline could reach a minute,
   * an eight-second black hole left a client read-only for 48,037 ms of which
   * 40,063 ms were after the path had fully recovered.
   *
   * The FIRST rung is left alone on purpose. A dial that has not yet had the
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
   * Conclude, from OUTSIDE, that this link's route is not served.
   *
   * The bridge calls this once it has proved the per-room route works while
   * `/_mux` will not open. It runs the same teardown the two first-message
   * verdicts do, so there is one way the link dies and one way the fallback is
   * armed.
   */
  markUnsupported(reason: MuxUnsupportedReason): void {
    this.noteLegacyEvidence(reason, { external: true });
  }

  /**
   * ⚠ `noteRouteUnserved` AND `forgetRouteUnserved` WERE HERE, and they are gone
   * with the flag they wrote. They were the two halves of a stored belief: one
   * told this link the server answers elsewhere, the other took it back, and the
   * whole of the last five rounds was spent trying to enumerate the moments the
   * second one had to be called. Nothing else on this link ever branched on it.
   *
   * Nothing calls in from outside any more except `markUnsupported`, which
   * carries something the server SAID. The status bar reads the bridge's live
   * probe and this link's own counters at the moment it renders, so there is no
   * record to keep in step and no retraction to remember to fire.
   */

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
      // other — and it is a REFUSAL, not a deadline: something said no, at once.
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
    // ⚠ BOTH COUNTS, and the second is what keeps the patience ladder from
    // outliving the trouble that raised it. A session that connects once is back
    // at the first rung, so a slow start never becomes a widened deadline carried
    // into a later outage — which is exactly the defect a permanent raise had.
    this.refusedDials = 0;
    this.abandonedDials = 0;
    this.socketOpened = true;
    this.cancelConnectTimeout();
    this.lastInboundAt = this.now();
    // ⚠ AND THIS IS WHY THE UNCAPPED LADDER CANNOT REACH THE SILENCE BOUND. Three
    // lines above is the only reset, and this is `armIdleWatch`'s ONLY caller — so
    // `abandonedDials` is provably 0 at every instant the idle watch is armed, and
    // `MUX_IDLE_TIMEOUT_MS` is multiplied by nothing however far the dial ladder
    // had climbed. A sweep mutant that widened the silence bound by `dialPatience()`
    // survived every suite, and it survived because it is EQUIVALENT: at this call
    // site that factor is exactly 1 and can be nothing else. The two bounds are
    // separate by construction and not merely by convention.
    this.armIdleWatch();
    // A refused room tries again on a new socket: one that has shrunk goes through,
    // one that has not is refused by its first frame.
    this.refused.clear();
    // Every subscribed room re-handshakes, in subscription order. I24: the room
    // asks from the state vector of the bytes it holds, and nothing is marked
    // synced on a handshake that did not complete.
    for (const handler of [...this.rooms.values()]) {
      try {
        handler.onOpen?.();
      } catch {
        /* one room's handshake may not abort the others' */
      }
    }
    // ⚠ AFTER the handshakes, and the order is load-bearing twice over. A room
    // builds its fresh `ProviderAck` socket view inside `onOpen`, and the ack
    // re-reads that view from the status transition — announcing first would
    // point it at the view of the socket that just died. And `main.ts` runs
    // `onReconnect` from this transition, which should find the tree already
    // asking rather than about to.
    this.setStatus('connected');
  }

  private onMessage(socket: MuxSocket, event: { data?: unknown }): void {
    if (socket !== this.socket) return;
    const bytes = toBytes(event.data);
    if (bytes === null) return;
    // ⚠ BEFORE the decode, and deliberately: liveness is a question about the
    // PATH, not about the protocol. Bytes arriving prove the socket is not one of
    // the dead-but-open ones, whatever they turn out to say.
    this.lastInboundAt = this.now();
    this.stats.framesIn += 1;
    this.stats.bytesIn += bytes.byteLength;

    const frame = decodeMuxFrame(bytes);
    if (frame === null || !this.everSubscribed.has(frame.room)) {
      this.stats.droppedInbound += 1;
      // ⚠ THE DETECTOR, and it is a positive test rather than a timeout. A
      // pre-P3 server accepts this upgrade and immediately writes a raw
      // y-websocket SyncStep1, which is not a frame for anything we asked for.
      // Measured against a server checked out from before the P3 work: it opens,
      // sends `[0,0,1,0]`, and then ignores every frame we send, forever.
      //
      // The two clauses above are BELT AND BRACES, and that is measured rather
      // than hoped: mutating out either one on its own leaves structural case 80c
      // green — `[0,0,1,0]` has a two-byte tail AND names a room nothing
      // subscribed — while mutating out both makes it fail. With both gone there
      // is NO fallback at all any more: the ten-second backstop that used to
      // catch it was a verdict reached from silence, and it has been removed.
      // These two clauses are now the whole of what may condemn a peer.
      this.noteLegacyEvidence('not-a-frame');
      return;
    }

    // THIS SOCKET's peer answered in the framing. From here a malformed message
    // on THIS socket is a network fault, never an old server — and the next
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
      //
      // ⚠ Counted, and that is the only thing that changed here. The swallow
      // stays — it is the containment promise — but a swallow that leaves no
      // number behind is a frame that vanished, which is slice 3's class of
      // defect. Neither this nor `droppedNoHandler` reaches
      // `noteLegacyEvidence`: see their declarations.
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
    // A close on a socket that never reached OPEN is a failed DIAL, not a dropped
    // connection — and it is the ONLY shape a refused `/_mux` upgrade has, which
    // is why nothing downstream could see one before this counter existed.
    //
    // ⚠ AND IT IS THE PATH THAT ENDED IT, which is the half that may still reach
    // a verdict. Getting here at all means an error or a close arrived: a 404 at
    // the upgrade, an RST, a refused connection. The client's own deadline never
    // lands here — `armConnectTimeout` unhooks this handler through `dropSocket`
    // before it closes, precisely so the two cannot be confused.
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
    // ⚠ A NO-OP, never null, and the connect timeout is what made this reachable.
    // `ws` emits a bare `error` when `close()` lands on a socket that is still
    // CONNECTING, and an `error` with no handler is an unhandled event that takes
    // the process down. Closing a still-connecting socket is exactly what a
    // connect timeout does, so the handler has to outlive the close.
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
   * ONE ladder for the whole link (spec §2), jittered.
   *
   * The rung is chosen by how many attempts have failed since a socket last
   * worked, and the jitter is what stops a share's worth of devices coming back
   * from a network outage in lockstep on every rung.
   */
  private scheduleRetry(): void {
    // ⚠ No "a retry is already armed" clause here, and its absence is deliberate.
    // `connect()` owns that invariant — it refuses to dial while a rung is
    // waiting, which is what stops `Bootstrap.connectTree` from hammering a server
    // that is down. A second clause here was unreachable: this is called from
    // `onClose`, which is guarded on socket identity and fires once per socket,
    // and from a failed dial, which never produced a socket to close. A mutation
    // probe deleted it with the whole suite green, so it went the way slice 1's
    // fifth unkillable guard went.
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
   * THE WATCHDOG y-websocket has and `MuxRoom` gave away.
   *
   * A socket can be OPEN and dead: bytes stop moving with no FIN and no RST, and
   * `readyState` never moves, so `connected`, `synced` and every caller that
   * branches on them go on saying the vault is fine. `MuxRoom`'s header removed
   * the 30-second check on the argument that "liveness is the link's business and
   * only the link's" — correct, and this is that business.
   *
   * Two thresholds, both y-websocket's: at HALF the timeout the link asks a room
   * to say something the server will answer, and at the full timeout it closes
   * the socket. The ladder does the rest, which is why this is the whole fix.
   *
   * ⚠ IT IS ALSO THE WHOLE ANSWER TO A PEER THAT SAYS NOTHING. There used to be a
   * second, faster timer beside this one that turned ten seconds of silence into
   * a session-long verdict against the route. Silence is not evidence about a
   * peer, so the response to it is what it is here: close the socket and dial
   * again, for as long as the link is wanted. A peer that accepts `/_mux` and
   * never answers is therefore retried rather than condemned, and the bridge's
   * `unreachable` — which needs the path to have REFUSED the route — is the only
   * thing that may end the session's mux.
   *
   * ⚠ AND IT NOW SAYS SO OUT LOUD. Retrying for ever in silence is what left the
   * user with nothing to act on, so a closure here on a route that has never
   * served, after frames have gone out, reports through `onUnreachable` — which
   * gathers evidence rather than concluding from its absence.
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
        // ⚠ BELT AND BRACES, MEASURED. Each half is implied by the rest of the
        // link and neither is killable on its own: any inbound at all makes this
        // route either SERVED (a frame for a subscribed room) or CONDEMNED (a
        // pre-P3 greeting), and `reportRoute` returns early on the first while the
        // second stops the watchdog entirely; and `MuxRoom` handshakes on every
        // open, so a socket that opened has always written. Mutated out one at a
        // time the suites stay green. Both stay, because what they say — this
        // socket was asked something and answered nothing — is the whole reason
        // this line is allowed to report at all.
        const wroteAndHeardNothing = this.stats.framesOut > 0 && this.stats.framesIn === 0;
        this.closeCurrentSocket();
        // ⚠ REPORTED, NEVER CONCLUDED, and this is the shape the previous round
        // left with nothing at all. A socket that opened, carried frames out and
        // was closed for hearing nothing, on a route that has never served, is
        // not evidence about the peer — but it IS a reason to go and ask whether
        // the server answers anywhere else, which is the question only the bridge
        // can put. Measured on the parent branch through a proxy that upgrades
        // `/_mux` for real and drops every server frame: 70 s, 18 frames out, 0
        // in, no probe ever built, and a status bar saying "could not reach the
        // workspace" against a server a control client synced with.
        if (wroteAndHeardNothing) this.reportRoute('unanswered');
        return;
      }
      if (quiet >= this.idleTimeoutMs / 2) this.probeOneRoom();
      this.idleHandle = this.armIdleTick(tick, poll);
    };
    this.idleHandle = this.armIdleTick(tick, poll);
  }

  /**
   * ⚠ UNREF'd where the runtime offers it, duck-typed rather than imported.
   *
   * This is the one timer that re-arms itself for as long as the link is up, so
   * it is the one timer that can be the last handle in a process and keep it
   * alive for ever. `DocHub` unrefs y-protocols' awareness interval for exactly
   * this reason and says so. Obsidian's event loop is held open by Obsidian; a
   * test run's is not, and a watchdog that hangs the suite would be removed
   * again within the week.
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
   * Ask ONE room to provoke an answer, rotating.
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
    // for ever, which is the failure this whole section exists to end.
    if (this.socket === socket && socket.readyState !== WS_OPEN) this.onClose(socket);
  }

  /**
   * A dial that never opens the socket, whatever the shape.
   *
   * `MuxLink.open()` assigns `this.socket` before the socket opens and `connect()`
   * refuses to dial while one exists, so a dial that HANGS parked the link for
   * ever with no timer armed. Measured against a black-holed upgrade: one dial,
   * zero timers, still one dial forty-five seconds later.
   */
  private armConnectTimeout(socket: MuxSocket): void {
    this.cancelConnectTimeout();
    const deadline = this.dialTimeoutMs;
    if (deadline <= 0) return;
    this.connectHandle = this.setTimer(() => {
      this.connectHandle = null;
      if (this.destroyed || this.socket !== socket || this.socketOpened) return;
      // ⚠ THIS CLIENT gave up; the path said nothing. `dropSocket` unhooks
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
   * A dial produced no socket. `cause` is WHO ended it, and that is the whole of
   * what separates a report the bridge may conclude from one it may only
   * describe.
   *
   * ⚠ AN ABANDONED DIAL REACHES NOTHING AT ALL FROM HERE, and that deletion is
   * this round's. It used to count towards the same threshold and call
   * `reportRoute('unanswered')`, which is a permanent user-facing statement about
   * the route reached with no socket, no frame and no byte — only this client's
   * own expired deadlines. That is the mechanism the previous round was created to
   * remove, taking a back door one level down. Measured against a HEALTHY shipped
   * server serving `/_mux` correctly, behind a transparent proxy forwarding every
   * byte of every route and merely delaying each connection by 13 s: the bar
   * latched permanently at 26,177 ms to "nothing is coming back on its multiplexed
   * connection", with `dialsRefused` 0, `dialsAbandoned` 5 and a route that was
   * carrying the connection perfectly well. The deadline elapsing is a reason to
   * dial again — nothing more.
   *
   * ⚠ AND IT BREAKS THE REFUSAL RUN, because `routeRefused` says "in a row" and
   * has to mean it. A dial this client ended is not the path saying no, so it
   * interrupts the evidence exactly as a successful open does. The ladder's own
   * count is deliberately NOT reset by a refusal in return: patience is about how
   * long to hold a dial open, and shrinking it back while dials are still failing
   * is what makes a 404 behind nine seconds of latency alternate for ever between
   * a deadline and an answer without ever gathering two answers in a row.
   *
   * ⚠ THAT ASYMMETRY MATTERS MORE NOW THAN WHEN IT WAS WRITTEN, and a mutation
   * sweep found it uncovered. With the ceiling gone, the ladder is the only thing
   * that lets a slow path open at all — so on a path that ALTERNATES between
   * refusing and being slow, which is the ordinary shape of a proxy in front of a
   * cold-start backend, a refusal that reset the rung would keep the ladder on its
   * first rung for ever and the dead-and-silent session would be back with the fix
   * still in the file. It is pinned now, by "a REFUSAL does not shrink the ladder
   * back, so an alternating path still climbs".
   */
  private noteFailedDial(cause: MuxRouteEvidence): void {
    this.stats.dialsFailed += 1;
    if (cause === 'refused') {
      this.stats.dialsRefused += 1;
      this.refusedDials += 1;
      // ⚠ A RETRACTION USED TO BE HERE, and it went with the belief it retracted.
      // A refused dial dropped the "the server answers elsewhere" flag, which was
      // the fastest of four retractions and still not enough: it needs the path to
      // ACTIVELY REJECT, and a path that merely goes dark refuses nothing. The
      // sentence is now recomputed from the probe's live `synced`, so a dead
      // server ends it whether the path RSTs, 404s or swallows the connection —
      // and it ends it without this line having to think of the case.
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
   * ⚠ A ROUTE THAT HAS SERVED THIS LINK IS NEVER REPORTED. Failed dials and
   * silences on such a route are an outage, a slept radio or a proxy restart, and
   * the only honest response to those is the ladder. Measured before this clause:
   * five seconds of `/_mux`-only trouble on an otherwise-working server demoted
   * the session permanently, 3/3, and a flaky path demoted one that had already
   * synced over the mux at 28,115 ms.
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
    // `socketSpokeMux` gates the FIRST-MESSAGE verdict, because a socket that has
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
 * Whatever the transport handed us, as a `Uint8Array` — or NULL for anything that
 * is not binary at all.
 *
 * A Node `Buffer` is a view into a POOLED ArrayBuffer at a non-zero byteOffset,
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
