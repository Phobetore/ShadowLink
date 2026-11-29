// server/mux.js
// The `_mux` upgrade route: one WebSocket carrying many rooms.
//
// y-websocket bakes the room into the URL at construction (1.5.4:
// `this.url = serverUrl + '/' + roomname + …`), so a vault with 2,000 live notes
// would need 2,000 sockets. This file is the server half of the multiplexing.
//
// It never interprets a payload. A frame carries a room name and an opaque blob;
// the blob goes to `DocHub` exactly as it arrived, and `DocHub` is not modified
// (`server/tools/check-dochub.mjs` pins its hash and CI runs it). The one
// exception is a frame whose payload is empty, which is a leave: see
// `MUX_LEAVE_PAYLOAD_BYTES`.
//
// Security. One authentication unlocks many rooms instead of one, so the check
// that makes a room name safe to use as a snapshot filename (`DOC_RE`) runs on
// every frame, through the same predicate (`isValidDocId`). The workspace is fixed
// at upgrade and a frame cannot name one, so `${workspaceId}/${room}` is the only
// docName a socket can reach: a socket authenticated for W cannot touch W'.

import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { isValidDocId } from './upgradeAuth.js';

/** The docId that selects this route. Already matched by the upgrade's `DOC_RE`. */
export const MUX_DOC_ID = '_mux';

/**
 * The largest WebSocket message the server accepts, on either route; over it the
 * sender sees close code 1009. A client's largest frame is one room's whole state:
 * measured, about 1.2 MiB for a 2,000-note tree at the path length limit, about
 * 4.7 MiB at the room cap, and for a note its UTF-8 text plus about 50 B. The client
 * refuses a larger frame before sending it (`MUX_MAX_FRAME_BYTES`, held equal by a
 * test).
 */
export const MAX_FRAME_BYTES = 32 * 1024 * 1024;

/**
 * A frame whose payload is empty means "I am done with this room". The frame is
 * still `varString(room) + varUint8Array(payload)`, `isValidDocId` still runs on
 * the name first, and the workspace still comes from the upgrade. Without a
 * leave, a client that closes a note stays in that room for the life of its vault
 * socket: it keeps receiving the room's frames, and its cursor stays on every
 * peer's screen.
 *
 * An empty payload is a free slot, not a grammar change: every y-websocket
 * message begins with a varuint message type, so no legitimate payload is shorter
 * than one byte. An older server handed one opens the room if needed and passes
 * the empty bytes to `DocHub._onMessage`, where `readVarUint` throws and
 * `handleConnection`'s own try/catch swallows it.
 *
 * It may not open a room. The leave is handled before the lazy open, so a leave
 * naming a room this socket does not hold is dropped and counted; otherwise a
 * leave would be a way to make `DocHub` build a document, and an authenticated
 * socket must gain no capability through this route. A leave can only close a
 * room this same socket opened.
 *
 * It is not paced like the close fan-out (`MUX_CLOSE_FANOUT_CONCURRENCY`): one
 * leave is one room, like a per-room socket's close. Awaiting a gate would make
 * `onMessage` asynchronous, which reorders frames, and acknowledgement
 * (`ProviderAck`) relies on frames being processed in arrival order. The snapshot
 * write the leave triggers is still bounded by `governSnapshotWrites`.
 */
export const MUX_LEAVE_PAYLOAD_BYTES = 0;

/** The leave frame for `room`. Exported so the client and the tests write the same bytes. */
export function encodeMuxLeave(room) {
  const enc = encoding.createEncoder();
  encoding.writeVarString(enc, room);
  encoding.writeVarUint8Array(enc, new Uint8Array(0));
  return encoding.toUint8Array(enc);
}

/**
 * Bounds a hostile fan-out: through the mux, a hostile key costs one frame per
 * room rather than one socket per room. 8,192 is four times the largest vault this
 * is sized for (2,000 notes plus `_tree`), so a legitimate client never reaches it.
 */
export const MUX_MAX_ROOMS_PER_SOCKET = 8_192;

/**
 * The bound. A frame is written only if `bufferedAmount + frame.byteLength` stays
 * within this, checked before `ws.send`; otherwise the socket is terminated
 * instead of written to. No grace, no reset, no averaging.
 *
 * Checked before the write because one message is one room's whole state, and
 * nothing caps a room's state (`maxFileSizeMb` and `maxTotalStorageGb` bound the
 * blob store; there is no document-size limit), so a check after the write would
 * let the client choose the overshoot.
 *
 * What it promises: `bufferedAmount` is never observed above the bound, on any
 * socket, plus whatever control frames the transport sends on its own (a pong is
 * at most 131 B and is not sized by the peer). What it does not promise is that a
 * large room is deliverable: a frame that cannot fit on an empty buffer
 * terminates the socket with `overflowReason === 'oversized'`, and does so again
 * on every reconnect (see `stats.refusedFrame`). This caps a socket, not a
 * document.
 *
 * It exists for a client that subscribes to everything and never reads. Such a
 * client can also ask for a room's full state again and again with an empty state
 * vector, so the bytes queued toward it are not bounded by the workspace's size.
 * Without this bound such a socket reached 1.63 GB in ten seconds.
 *
 * It bounds mux sockets only. The per-room route has no bound: `DocHub._send`
 * never reads `bufferedAmount`, and there is no heartbeat and no idle reaper.
 * Measured: one per-room socket holding one 5 MiB room, re-requesting full state
 * 300 times, buffered 1,490 MiB and stayed open. Size a host as
 * `mux sockets x 128 MiB + per-room sockets x unbounded`.
 *
 * Why 128 MiB. The server writes every full-state answer before any peer can
 * drain it, so the peak is the burst, not the link: at 2.10, 11.48 and 114.48 MiB
 * of vault state, a client draining as fast as loopback allows peaked exactly
 * where a stalled one did (1.99, 11.41 and 114.28 MiB). The constant must clear
 * the largest wave of state a client asks for at once. 2,000 notes at 6.04 KB of
 * history each, asked for at once, peak at 11.41 MiB, which 128 MiB clears 11.2x.
 *
 * Where it stops working: a client that asks for everything in one wave cannot
 * cold-sync a vault whose total state passes this constant, on any link, and
 * fails the same way on every reconnect. Measured: 114.48 MiB syncs; 133.56 MiB
 * is terminated with 3 of 2,000 rooms delivered. Divided by
 * `MUX_MAX_ROOMS_PER_SOCKET` this is 16 KiB of state per room, only 2.7x the
 * 6.04 KB average, so the two numbers are not independent.
 *
 * The client pacing itself removes that wall: `MUX_SUBSCRIBE_WAVE` (200) makes the
 * burst one wave rather than one vault. The same 133.56 MiB vault in waves of 200
 * peaks at 13.23 MiB and syncs all 2,000 rooms. Nothing on the server enforces the
 * pacing; this bound is what a client that ignores it meets.
 *
 * Terminate, not close: a graceful close waits for a handshake the peer is by
 * definition not reading, so it would keep the memory it was meant to release.
 */
export const MUX_HARD_BUFFERED_BYTES = 128 * 1024 * 1024;

/**
 * The sustained ceiling, a courtesy rather than a bound. A buffer that stays above
 * this for `MUX_BACKPRESSURE_GRACE_MS` without once falling back under belongs to
 * a peer that has stopped reading, so the socket is terminated. The check runs
 * inside `sendFrame` and there is no heartbeat, so it fires on the next send
 * toward that peer, and never if the workspace goes quiet: a socket parked at
 * 49 MiB for 75 s against a 60 s grace stayed open. The hard bound caps it
 * regardless.
 *
 * It resets on a single dip under the ceiling, so a peer that reads one byte per
 * grace window never trips it; that is why it cannot be the bound on its own.
 *
 * It is worth keeping because a cold storm of a 2,000-note vault peaks at
 * 11.41 MiB, well under it, so a peer parked between it and the hard bound holds
 * memory nobody is using. A bigger vault asked for in one wave passes this ceiling
 * on a healthy link, because the peak is the burst: this tier catches a peer that
 * stopped reading, not a large request.
 */
export const MUX_MAX_BUFFERED_BYTES = 32 * 1024 * 1024;

/** How long the buffer must stay over the sustained ceiling before the socket goes. */
export const MUX_BACKPRESSURE_GRACE_MS = 60_000;

/**
 * Rooms the close fan-out may be closing at once, across the whole process. This
 * bounds the fan-out only; snapshot writes from every path are bounded by
 * `MUX_SNAPSHOT_WRITE_CONCURRENCY`.
 *
 * Dropping a mux socket closes every room on it, and `DocHub`'s
 * flush-on-last-peer-left turns each close into a snapshot write. Issued all at
 * once that is one open file descriptor per room, and descriptors are a
 * process-wide limit: unbounded, one socket dropping 8,192 rooms hit EMFILE and
 * lost the tail of three rooms, and twenty sockets dropping 500 rooms each lost
 * 1,811 of 10,000.
 *
 * The budget is shared by every socket rather than held per socket: twenty
 * fan-outs of 64 would be 1,280 descriptors, past the 1,024 a stock Linux
 * `ulimit -n` allows.
 *
 * 64 costs nothing in wall clock: the work is serialized by `DocHub._persistChain`
 * per room and by libuv's thread pool across rooms long before 64 is reached.
 * Measured, bounded was faster than unbounded: 4.35 s against 5.06 s for 8,192
 * rooms, 3.43 s against 5.29 s for 10,000 over twenty sockets.
 */
export const MUX_CLOSE_FANOUT_CONCURRENCY = 64;

/**
 * Snapshot writes any path may have in flight at once, across the whole process.
 *
 * `DocHub` arms one debounce timer per resident doc, and nothing governs them
 * firing together. Through the mux, 8,192 resident docs cost one frame per room
 * on one authenticated socket instead of 8,192 sockets, which makes that storm
 * reachable: one socket, 8,192 rooms, one update each, with nothing closed, put
 * 8,147 `_writeSnapshot` calls in flight at once. A stock Linux `ulimit -n` of
 * 1,024 would hit EMFILE, and the loss would be silent.
 *
 * Governed from outside `DocHub`, whose bytes `server/tools/check-dochub.mjs`
 * pins: `governSnapshotWrites` wraps the hub's own `_writeSnapshot`, which every
 * write path goes through (debounce, flush, fan-out), so the bound is on open
 * descriptors rather than on one caller. `flushAllSync` is synchronous and
 * deliberately untouched: the SIGINT path stays serial.
 *
 * 64 for the same reason as the fan-out, but a separate budget: the fan-out holds
 * one of its slots while waiting for the write, so one gate serving both would
 * deadlock once the limit was reached.
 */
export const MUX_SNAPSHOT_WRITE_CONCURRENCY = 64;

// `ws` readyState: CONNECTING 0, OPEN 1, CLOSING 2, CLOSED 3. `DocHub._send`
// branches on these numbers, so a virtual connection must use them.
const OPEN = 1;
const CLOSED = 3;

/**
 * The counting semaphore both process-wide budgets are built from: the close
 * fan-out's and the snapshot writes'. Two gates, never one: the fan-out holds a
 * slot while it waits for the write it caused, so a single gate serving both
 * would deadlock at its limit.
 *
 * `acquire()` returns `null` when it took a free slot synchronously, and a promise
 * otherwise. So while the budget is not exhausted a fan-out runs to completion in
 * one turn: dropping a socket carrying a handful of rooms stays a synchronous
 * event that a test can assert on directly. Only a fan-out large enough to matter
 * is staged.
 *
 * A factory so a test can use a gate with a small limit, and can hand two sockets
 * the same gate to show the budget is shared.
 */
export function createFanoutGate(limit = MUX_CLOSE_FANOUT_CONCURRENCY) {
  let inFlight = 0;
  let peakInFlight = 0;
  const waiting = [];
  return {
    get limit() { return limit; },
    get inFlight() { return inFlight; },
    /** The most slots ever held at once. Diagnostic, and what a test asserts on. */
    get peakInFlight() { return peakInFlight; },
    acquire() {
      if (inFlight < limit) {
        inFlight += 1;
        if (inFlight > peakInFlight) peakInFlight = inFlight;
        return null;
      }
      return new Promise((resolve) => { waiting.push(resolve); });
    },
    release() {
      // Hand a freed slot straight to the next waiter rather than releasing it
      // and letting the waiter re-take it: the count must never dip, or a burst
      // of releases would let more than `limit` writers through together.
      const next = waiting.shift();
      if (next !== undefined) { next(); return; }
      inFlight -= 1;
    },
  };
}

/** The process-wide close fan-out budget, for every socket not given its own. */
const SHARED_FANOUT_GATE = createFanoutGate();

/** The process-wide snapshot-write budget. Descriptors are a process resource. */
const SHARED_WRITE_GATE = createFanoutGate(MUX_SNAPSHOT_WRITE_CONCURRENCY);

/**
 * Marks a hub whose snapshot writes are already governed, so attaching a second
 * socket does not wrap the wrapper. `Symbol.for` rather than a fresh symbol: two
 * copies of this module in one process must still see one governor per hub.
 */
const WRITE_GOVERNOR = Symbol.for('shadowlink.mux.snapshotWriteGovernor');

/**
 * Workspaces whose 1009 has been logged, per hub. An older client sends the same
 * frame again on every reconnect, so one line per workspace is what an operator
 * can read.
 */
const LOGGED_TOO_LARGE = new WeakMap();

function logTooLarge(hub, workspaceId, bytes) {
  let logged = LOGGED_TOO_LARGE.get(hub);
  if (logged === undefined) {
    logged = new Set();
    LOGGED_TOO_LARGE.set(hub, logged);
  }
  if (logged.has(workspaceId)) return;
  logged.add(workspaceId);
  const frame = typeof bytes === 'number' ? `a ${bytes}-byte frame` : 'a frame';
  console.error(
    `[mux] workspace ${workspaceId}: ${frame} was over the size limit, so its socket was`
    + ' closed with 1009; later ones from this workspace are not logged',
  );
}

/** The write governor installed on `hub`, or undefined. Test/diagnostic. */
export function snapshotWriteGovernor(hub) {
  return hub?.[WRITE_GOVERNOR];
}

/**
 * Bound the snapshot writes `hub` may have in flight, without changing `hub`.
 *
 * `DocHub._writeSnapshot` is the one place every snapshot write passes through
 * (the 2 s debounce, `flush` and the close fan-out all reach it through
 * `_enqueueWrite`), so wrapping it bounds the resource rather than one caller,
 * and leaves the CI-pinned bytes of `DocHub.js` untouched.
 *
 * Idempotent. The wrapper delegates through a mutable `inner`, so a test
 * instrument can sit under the budget (and count writes actually running)
 * whichever was installed first. A hub double with no `_writeSnapshot`
 * (`FlakyHub`) is not governed.
 */
export function governSnapshotWrites(hub, { gate = SHARED_WRITE_GATE } = {}) {
  const existing = hub?.[WRITE_GOVERNOR];
  if (existing !== undefined) return existing;
  if (typeof hub?._writeSnapshot !== 'function') return undefined;

  const inner = { fn: hub._writeSnapshot.bind(hub) };
  const governor = {
    gate,
    get inner() { return inner.fn; },
    set inner(fn) { inner.fn = fn; },
  };
  hub._writeSnapshot = async (docName, doc) => {
    const slot = gate.acquire();
    if (slot !== null) await slot;
    try {
      return await inner.fn(docName, doc);
    } finally {
      // Released whether the write landed or threw: a failing disk must not
      // retire the budget one slot at a time.
      gate.release();
    }
  };
  Object.defineProperty(hub, WRITE_GOVERNOR, { value: governor, configurable: true });
  return governor;
}

/**
 * Whatever `ws` handed us, as a plain `Uint8Array` starting at offset zero.
 *
 * A Node `Buffer` is a view into a pooled ArrayBuffer at a non-zero byteOffset,
 * which a decoder built over it would have to respect. Copying once here means
 * nothing downstream has to.
 */
function toBytes(data) {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data));
  return new Uint8Array(data);
}

/**
 * One room's view of a shared socket: the object `DocHub.handleConnection` is
 * handed in place of a `ws`.
 *
 * `DocHub` uses exactly `on('message'|'close'|'error')`, `send`, `close` and
 * `readyState`, so that is the whole surface. Duck-typed so that `DocHub`, whose
 * bytes are pinned, never has to know about multiplexing.
 */
class VirtualConn {
  constructor(room, sendFrame, onGone, onError) {
    this.room = room;
    this.readyState = OPEN;
    this._sendFrame = sendFrame;
    this._onGone = onGone;
    this._onError = onError;
    this._handlers = { message: [], close: [], error: [] };
  }

  on(event, handler) {
    const list = this._handlers[event];
    if (list !== undefined) list.push(handler);
    return this;
  }

  /**
   * A send into a room that has already ended is dropped, the way a real `ws`
   * refuses one after its close.
   *
   * Not reachable through `DocHub` as written: `DocHub._send` checks `readyState`
   * itself, and `_closeConn` removes a connection from `state.conns` before
   * calling `conn.close()`, so the hub never holds a closed conn to write to.
   * That makes the `check-dochub.mjs` pin load-bearing for isolation too. Tested
   * against a hub that does write after a close, in "a send into a room that has
   * already closed never reaches the wire".
   */
  send(message) {
    if (this.readyState !== OPEN) return;
    this._sendFrame(this.room, message);
  }

  /**
   * `DocHub._closeConn` calls this after removing the connection from its own
   * map, so re-entering through the close handlers is a no-op there. It must not
   * touch the shared socket: the other rooms are still using it.
   */
  close() {
    this.shutdown();
  }

  /**
   * Deliver one payload to this room. One room's throw stays in this room.
   *
   * Both guards are reachable, and each has a test that fails without it:
   *
   * - The readyState check. Backpressure can drop the socket from inside the
   *   first send of a room that is still being opened; on a transport whose close
   *   is synchronous the fan-out then closes and flushes that room before
   *   `onMessage` gets back here, and delivering would write into a room `DocHub`
   *   has already flushed and forgotten ("a room the fan-out already closed is
   *   not delivered into, even mid-open").
   * - The per-handler try/catch. `DocHub` wraps its own message handler in a
   *   try/catch, so nothing it registers throws out of here. A handler that does
   *   throw must take neither the socket, nor the handlers after it, nor the
   *   other rooms with it ("a message handler that throws stays in its room, and
   *   the next handler still runs").
   */
  deliver(payload) {
    if (this.readyState !== OPEN) return;
    for (const handler of [...this._handlers.message]) {
      try {
        handler(payload);
      } catch (err) {
        this._onError(err);
      }
    }
  }

  /**
   * End this room. Fires `DocHub`'s close handler, which runs its
   * flush-on-last-peer-left, so a mux socket dropping is, per room, the same
   * event as a per-room socket dropping.
   *
   * The idempotence guard is hit on every room of every fan-out:
   * `DocHub._closeConn` calls `conn.close()` from inside the close handler this
   * loop is running, which re-enters here. A real `ws` fires its close event
   * once, so a virtual one must too; without the guard every close handler runs
   * twice ("a virtual connection fires its close handlers exactly once").
   *
   * `_onGone` is the only thing that removes this room from the socket's map,
   * including during the close fan-out.
   */
  shutdown() {
    if (this.readyState === CLOSED) return;
    this.readyState = CLOSED;
    this._onGone(this.room);
    for (const handler of [...this._handlers.close]) {
      try {
        handler();
      } catch (err) {
        // One room's teardown may not abort the fan-out for the others.
        this._onError(err);
      }
    }
  }
}

/**
 * Attach the mux protocol to an authenticated socket.
 *
 * @param ws           the upgraded WebSocket. Authenticated ONCE, already.
 * @param hub          the shared, unmodified `DocHub`.
 * @param workspaceId  fixed at upgrade time. A frame can never name another.
 * @returns a handle whose counters say what the socket did and what it refused.
 *          `server/index.js` ignores it; the tests are what read it, and they
 *          read it instead of reading the log, because a drop that is only a
 *          `return` is a drop no test can tell from a message that was relayed.
 */
export function attachMux(ws, {
  hub,
  workspaceId,
  maxRooms = MUX_MAX_ROOMS_PER_SOCKET,
  hardBufferedBytes = MUX_HARD_BUFFERED_BYTES,
  maxBufferedBytes = MUX_MAX_BUFFERED_BYTES,
  backpressureGraceMs = MUX_BACKPRESSURE_GRACE_MS,
  // The process-wide close fan-out budget. Injectable so a test can pin the bound
  // at a small number, and so two sockets can be handed the same gate to show the
  // budget is not per socket.
  fanoutGate = SHARED_FANOUT_GATE,
  // The process-wide snapshot-write budget. Separate from the fan-out's, and
  // injectable for the same two reasons.
  writeGate = SHARED_WRITE_GATE,
  // Injectable so a test can tell "over the ceiling, then drained in time" from
  // "over the ceiling and stayed there" without depending on timing.
  now = Date.now,
} = {}) {
  if (writeGate === fanoutGate) {
    // The fan-out holds one of its slots while it waits for the write that close
    // caused, so one gate serving both stops dead once the limit is reached.
    throw new TypeError('mux: the close fan-out and the snapshot write budget must be separate gates');
  }
  // Installed here, by the route that makes the write storm reachable (see
  // `MUX_SNAPSHOT_WRITE_CONCURRENCY`), so every deployment that exposes it is
  // governed, `server/index.js` included, with one budget for the whole process.
  governSnapshotWrites(hub, { gate: writeGate });

  /** room → VirtualConn, created lazily on the first frame that names it. */
  const rooms = new Map();
  const stats = {
    framesIn: 0,
    framesOut: 0,
    bytesIn: 0,
    bytesOut: 0,
    roomsOpened: 0,
    /**
     * Rooms this socket closed because the client sent a leave, while the vault
     * was still connected, rather than because the socket went.
     */
    roomsLeft: 0,
    /** Every reason a frame did not reach a room. Each one is a refusal. */
    dropped: {
      malformed: 0,      // the frame did not decode
      badRoom: 0,        // the room name failed the same check the URL faces
      capped: 0,         // MUX_MAX_ROOMS_PER_SOCKET
      afterClose: 0,     // the socket is gone; nothing may resurrect a room
      roomFailed: 0,     // hub.handleConnection threw for this room
      /**
       * A leave for a room this socket does not hold. Dropped rather than opened
       * (see `MUX_LEAVE_PAYLOAD_BYTES`), and counted so that a client leaving
       * rooms it never joined can be seen.
       */
      leaveUnknown: 0,
    },
    /**
     * The highest `ws.bufferedAmount` this socket ever reached: the measurement
     * `MUX_MAX_BUFFERED_BYTES` is set from.
     */
    peakBufferedBytes: 0,
    /** When the buffer first went over the sustained ceiling, or null. */
    overCeilingSince: null,
    /** True once backpressure terminated the socket. */
    overflowed: false,
    /**
     * Which rule fired:
     * - 'hard'      — this frame would have pushed the buffer over the bound.
     *                 The peer is not draining; it may do better next time.
     * - 'oversized' — this frame does not fit under the bound on an empty
     *                 buffer. That is a property of the room, not of the link,
     *                 so it recurs on every reconnect until the room shrinks.
     * - 'sustained' — the courtesy ceiling, held for the grace window.
     */
    overflowReason: null,
    /**
     * The frame the bound refused, as `{ room, bytes }`. With 'oversized' it
     * names the room that can no longer be delivered to anyone, and is the only
     * record that this happened.
     */
    refusedFrame: null,
    /**
     * Rooms whose close-fan-out snapshot never reached the disk, read from
     * `DocHub.lastPersistError`. A room here lost its tail.
     */
    snapshotsFailed: 0,
    /** The write error behind the last one of those. */
    lastSnapshotError: null,
    /**
     * The most of the shared close fan-out budget ever occupied while this
     * socket's fan-out was running: its own rooms and every other socket's
     * together, because that is the number the file-descriptor limit answers to.
     */
    peakFanoutInFlight: 0,
    /** Last contained error, for diagnostics. Never thrown at a caller. */
    lastError: null,
    /** The size of a frame `ws` refused with 1009, as its header declared it, or null. */
    frameTooLarge: null,
  };

  let closed = false;

  const record = (err) => { stats.lastError = err; };

  const notePeak = (buffered) => {
    if (buffered > stats.peakBufferedBytes) stats.peakBufferedBytes = buffered;
  };

  const sendFrame = (room, payload) => {
    if (closed || ws.readyState !== OPEN) return;
    const enc = encoding.createEncoder();
    encoding.writeVarString(enc, room);
    encoding.writeVarUint8Array(enc, payload);
    const frame = encoding.toUint8Array(enc);

    // A peer that has stopped reading turns every broadcast into resident
    // memory; `bufferedAmount` measures it, and is a property read, not a
    // syscall. Read here rather than on a timer, because the buffer only grows
    // when we write.
    const buffered = ws.bufferedAmount ?? 0;
    notePeak(buffered);
    if (stats.overflowed) return;

    // The bound, first and without conditions, tested against the frame before
    // it is written (see `MUX_HARD_BUFFERED_BYTES`): whatever else is true of
    // this socket, it holds no more than this.
    if (hardBufferedBytes > 0 && buffered + frame.byteLength > hardBufferedBytes) {
      stats.refusedFrame = { room, bytes: frame.byteLength };
      // A frame that does not fit on an empty buffer is not a slow peer; it is a
      // room no socket can be given under this bound. Named apart so an operator
      // can tell an undeliverable room from a peer that stopped reading.
      terminate(frame.byteLength > hardBufferedBytes ? 'oversized' : 'hard');
      return;
    }

    try {
      ws.send(frame);
    } catch (err) {
      // A send that throws is this socket's problem, not this room's: swallow it
      // here and let the socket's own close event run the fan-out.
      record(err);
      return;
    }
    stats.framesOut += 1;
    stats.bytesOut += frame.byteLength;

    const settled = ws.bufferedAmount ?? 0;
    notePeak(settled);

    // Under the bound, a sustained stall is still memory nobody is using, so
    // reclaim it. One dip under the ceiling resets the clock, because a slow
    // link is not an attack; that is why this tier is never the bound.
    if (maxBufferedBytes <= 0) return;
    if (settled <= maxBufferedBytes) {
      stats.overCeilingSince = null;              // it drained
      return;
    }
    const at = now();
    if (stats.overCeilingSince === null) { stats.overCeilingSince = at; return; }
    if (at - stats.overCeilingSince < backpressureGraceMs) return;
    terminate('sustained');
  };

  /**
   * Drop the socket for exceeding a buffer rule. Terminate rather than close: a
   * graceful close waits for a handshake the peer is by definition not reading.
   *
   * Asynchronous by construction in `ws` (the close event follows the socket's),
   * so this cannot re-enter a DocHub broadcast loop mid-iteration.
   */
  const terminate = (reason) => {
    stats.overflowed = true;
    stats.overflowReason = reason;
    try {
      if (typeof ws.terminate === 'function') ws.terminate();
      else ws.close();
    } catch (err) {
      record(err);
    }
  };

  const forget = (room) => { rooms.delete(room); };

  const onMessage = (data) => {
    // A frame that arrives after the socket is gone may not resurrect a room:
    // its `DocHub` connections have already been closed and flushed.
    if (closed) { stats.dropped.afterClose += 1; return; }

    stats.framesIn += 1;
    let room;
    let payload;
    try {
      const bytes = toBytes(data);
      stats.bytesIn += bytes.byteLength;
      const dec = decoding.createDecoder(bytes);
      room = decoding.readVarString(dec);
      payload = decoding.readVarUint8Array(dec);
    } catch {
      // Truncated, mis-framed, or not a mux frame at all. Dropped, never guessed
      // at — and never fatal to the socket, which is carrying other rooms.
      stats.dropped.malformed += 1;
      return;
    }

    // The per-frame check: the same predicate the URL faces at upgrade. A name
    // that fails is dropped, not sanitized: a sanitizer turns a hostile name into
    // some other room's name, which is worse than silence.
    if (!isValidDocId(room)) { stats.dropped.badRoom += 1; return; }

    // The leave, before the lazy open on purpose: it may close a room this socket
    // holds and do nothing else (see `MUX_LEAVE_PAYLOAD_BYTES`).
    //
    // `shutdown()` is the same call the close fan-out makes per room, so this is
    // `DocHub`'s ordinary departure path: `_closeConn` removes the awareness
    // states this connection registered, broadcasts the removal to the room's
    // remaining peers, and flushes the snapshot when the last of them has gone.
    if (payload.byteLength === MUX_LEAVE_PAYLOAD_BYTES) {
      const leaving = rooms.get(room);
      if (leaving === undefined) { stats.dropped.leaveUnknown += 1; return; }
      // `shutdown` contains its own errors and removes the room from the map
      // through `_onGone` before any close handler runs, so a room that throws on
      // the way out cannot leave itself behind.
      leaving.shutdown();
      stats.roomsLeft += 1;
      return;
    }

    let vconn = rooms.get(room);
    if (vconn === undefined) {
      if (rooms.size >= maxRooms) { stats.dropped.capped += 1; return; }
      vconn = new VirtualConn(room, sendFrame, forget, record);
      rooms.set(room, vconn);
      try {
        // The workspace comes from the upgrade, never from the frame. This
        // template literal is the workspace boundary.
        hub.handleConnection(vconn, `${workspaceId}/${room}`);
        stats.roomsOpened += 1;
      } catch (err) {
        // A room that cannot be opened — an unreadable snapshot, a full disk —
        // is one room's failure. `shutdown` unwinds whatever `handleConnection`
        // managed to register before it threw, and the socket carries on.
        record(err);
        stats.dropped.roomFailed += 1;
        vconn.shutdown();
        return;
      }
    }
    vconn.deliver(payload);
  };

  /**
   * When the snapshot write that closing `room` triggered has landed.
   *
   * `DocHub._closeConn` fires it as `void this.flush(docName)` and keeps no
   * handle, so the only signal that the write finished is the per-docName
   * promise chain the hub keeps. Reading that private field is the price of
   * leaving `DocHub.js` unmodified; calling `hub.flush()` again instead would
   * write the same bytes twice. The chain never rejects (`_enqueueWrite`
   * attaches its own catch), and a hub with no chain (a test double) does not
   * pace us.
   */
  const roomWriteSettled = (room) => {
    const chain = hub._persistChain;
    if (!(chain instanceof Map)) return Promise.resolve();
    return chain.get(`${workspaceId}/${room}`) ?? Promise.resolve();
  };

  /** The hub's own last write error for a room, if it keeps one. */
  const writeErrorFor = (room) => {
    const errors = hub.lastPersistError;
    return errors instanceof Map ? errors.get(`${workspaceId}/${room}`) : undefined;
  };

  /**
   * Close fan-out. Every room fires its own close, so `DocHub`'s
   * flush-on-last-peer-left runs per room, untouched.
   *
   * Staged rather than a plain loop: one socket per vault means the flush fires
   * for the whole share at once, and a plain loop puts one snapshot write, one
   * open file descriptor, in flight per room (see
   * `MUX_CLOSE_FANOUT_CONCURRENCY`). So rooms are closed against a budget shared
   * by every socket in the process, because descriptors are. While the budget is
   * not exhausted `acquire()` returns synchronously and this runs to completion
   * in one turn.
   *
   * `rooms` is not cleared at the end: every `VirtualConn` removes itself through
   * `_onGone` before its close handlers run, and clearing the map afterwards
   * would hide a break in that path from the tests that assert `roomCount === 0`.
   */
  const drain = async () => {
    const pending = [...rooms.values()];
    const settling = [];
    for (const vconn of pending) {
      const slot = fanoutGate.acquire();
      if (slot !== null) await slot;
      if (fanoutGate.inFlight > stats.peakFanoutInFlight) {
        stats.peakFanoutInFlight = fanoutGate.inFlight;
      }
      const errorBefore = writeErrorFor(vconn.room);
      // `shutdown` contains its own errors (every close handler is individually
      // caught and `_onGone` is a map delete), so one room cannot abort the rest.
      vconn.shutdown();
      settling.push(roomWriteSettled(vconn.room).then(() => {
        const errorAfter = writeErrorFor(vconn.room);
        if (errorAfter !== undefined && errorAfter !== errorBefore) {
          stats.snapshotsFailed += 1;
          stats.lastSnapshotError = errorAfter;
        }
        fanoutGate.release();
      }));
    }
    await Promise.all(settling);
    if (stats.snapshotsFailed > 0) {
      // Content loss, said out loud: the hub only records it in `lastPersistError`.
      console.error(
        `[mux] ${stats.snapshotsFailed} of ${pending.length} snapshots failed to write`
        + ` when a socket for workspace ${workspaceId} closed`,
        stats.lastSnapshotError,
      );
    }
  };

  /**
   * Every room on this socket is closed and its snapshot has been written, or has
   * failed and been counted. Replaced by the one fan-out this socket ever runs.
   */
  let drained = Promise.resolve();

  const shutdown = () => {
    if (closed) return drained;
    closed = true;
    // A throw would otherwise surface as an unhandled rejection: `drain` awaits,
    // so its caller is the event loop rather than `ws.emit('close')`.
    drained = drain().catch(record);
    return drained;
  };

  ws.on('message', onMessage);
  ws.on('close', shutdown);
  ws.on('error', (err) => {
    if (err?.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') {
      // `ws` has no public read of the length the frame header declared.
      stats.frameTooLarge = ws._receiver?._totalPayloadLength ?? null;
      logTooLarge(hub, workspaceId, stats.frameTooLarge);
    }
    shutdown();
  });

  return {
    workspaceId,
    stats,
    /** Rooms currently live on this socket. */
    get roomCount() { return rooms.size; },
    roomNames() { return [...rooms.keys()].sort(); },
    /** Test/diagnostic: the docName a given room resolves to on this socket. */
    docNameFor(room) { return `${workspaceId}/${room}`; },
    /** Resolves once the close fan-out has finished. Never rejects. */
    get drained() { return drained; },
    shutdown,
  };
}

/**
 * The frame codec, exported so a client (and every test) speaks exactly what the
 * server reads rather than a second, hand-rolled copy of it.
 * Frame = `varString(room) + varUint8Array(payload)`.
 */
export function encodeMuxFrame(room, payload) {
  const enc = encoding.createEncoder();
  encoding.writeVarString(enc, room);
  encoding.writeVarUint8Array(enc, payload);
  return encoding.toUint8Array(enc);
}

/** The inverse. Throws on a frame that does not decode; callers drop those. */
export function decodeMuxFrame(bytes) {
  const dec = decoding.createDecoder(toBytes(bytes));
  const room = decoding.readVarString(dec);
  const payload = decoding.readVarUint8Array(dec);
  return { room, payload };
}
