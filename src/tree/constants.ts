// src/tree/constants.ts
// Single source of truth for the tuning constants. Values are deliberate: where one
// carries a comment, read it before changing the value.

export const RECONCILE_DEBOUNCE_MS = 250;
export const DELETE_COALESCE_MS = 500;
export const TICKET_TTL_MS = 10_000;
export const TREE_SYNC_TIMEOUT_MS = 15_000;
export const NOTE_SYNC_TIMEOUT_MS = 8_000;
export const NODE_WAIT_MS = 3_000;
export const EDITOR_WAIT_MS = 3_000;
export const EDITOR_POLL_MS = 20;
export const PUBLISH_CONCURRENCY = 4;
export const FETCH_CONCURRENCY = 4;
export const PUBLISH_BACKOFF_MS = [5_000, 15_000, 60_000, 300_000];
export const RESURRECT_WINDOW_MS = 300_000; // 5 minutes
export const REMOTE_DELETE_BUDGET = 10;
export const REMOTE_DELETE_WINDOW_MS = 600_000; // 10 minutes
export const LOCAL_BULK_DELETE_THRESHOLD = 25;
export const MAX_REL_PATH_LEN = 400;
export const TREE_SNAPSHOT_DEBOUNCE_MS = 2_000;
export const DEVICE_STATE_DEBOUNCE_MS = 1_000;
export const FOUNDER_GRACE_MS = 2_000;
export const FOUNDER_SETTLE_MS = 1_500;
export const FOUNDER_WAIT_CAP_MS = 15_000;
/**
 * How long the tree must stop changing before a client that lost the founder
 * claim accepts that the founder has finished publishing.
 *
 * A founder mints one node per file, each in its own Yjs transaction, so a tree
 * with a node in it only says the first frame of the burst has arrived.
 * Classifying at that point mints a rival node at every path whose node is still
 * in flight.
 */
export const FOUNDER_QUIET_MS = 500;

/** Vault-root folders owned by ShadowLink. Never synced, never inside the share. */
export const RECOVERED_DIR = 'ShadowLink Recovered';
export const STAGING_DIR = 'ShadowLink Staging';

// ---------------------------------------------------------------- the mux

/**
 * The backoff ladder for the one socket a vault holds.
 *
 * One ladder for the whole link rather than one per room: at 2,000 live rooms,
 * per-room reconnect loops are 2,000 independent timers racing each other onto the
 * same TCP accept queue, and `ECONNREFUSED` has been reproduced at 300
 * simultaneous connects.
 *
 * The ladder exists so that many devices coming back together do not stampede a
 * server, not to make one device wait. A long top rung keeps a device waiting after
 * its server is back, and with `TREE_SYNC_TIMEOUT_MS` at 15 s a bootstrap or
 * reconnect caught in that wait reports "ShadowLink could not reach the workspace"
 * and drops to read-only against a server that is up. One link capped at 5 s is
 * still gentler than y-websocket, whose 2,500 ms cap applies per provider, so N
 * open rooms dial N times per 2.5 s. Anything user-visible also gets
 * `connect({ immediate: true })`, which does not wait for a rung at all.
 */
export const MUX_RECONNECT_BACKOFF_MS = [1_000, 2_000, 3_000, 5_000];

/**
 * How far either side of a backoff rung the next attempt may land, as a fraction.
 *
 * A fleet that went offline together comes back together, and an unjittered ladder
 * turns that into a synchronized retry storm on every rung. ±25% spreads a share's
 * devices across the window without materially changing what the ladder promises.
 */
export const MUX_RECONNECT_JITTER = 0.25;

// There is deliberately no timeout for deciding that a server does not speak the
// mux protocol. Silence on an open socket is not evidence of that: a proxy can pass
// the HTTP 101 through and then hold the server's first frame for seconds on an
// ordinary reconnect. The only detection is positive, in `MuxLink.onMessage`: a
// server that predates the mux sends `[0x00, 0x00, 0x01, 0x00]`, which lands in one
// round trip. Silence is answered by `MUX_IDLE_TIMEOUT_MS` below (close the socket,
// dial again), because a retry is what an absence is worth.

/**
 * How long a connected mux socket may receive nothing at all before the link
 * concludes it is dead and closes it.
 *
 * This is y-websocket's `messageReconnectTimeout`. A socket can be open and dead (a
 * dropped NAT flow, a slept laptop, a wifi handover) without `readyState` ever
 * moving, so nothing that reads it can tell. Without this timer, a link behind a
 * TCP proxy that stopped forwarding without a FIN or an RST reports `connected` and
 * `synced` forever.
 *
 * A healthy idle link is not quiet: every room's awareness re-broadcasts its own
 * state every 15 s and `DocHub` echoes it back to the sender (measured on an idle
 * link against the real server: one inbound message about every 15,030 ms). 30 s
 * is two heartbeats of headroom.
 */
export const MUX_IDLE_TIMEOUT_MS = 30_000;

/**
 * The first rung of the dial-patience ladder: how long the first dial after a
 * socket was open has to open a new one before it is given up on.
 *
 * `MuxLink.open()` assigns `this.socket` before the socket opens and `connect()`
 * refuses to dial while one exists, so without this deadline a dial that hangs (the
 * TCP connection accepted, the HTTP upgrade never answered, as a misconfigured
 * reverse proxy does) parks the link forever with no timer armed.
 *
 * It is never half of a comparison. A dial deadline says how long this client will
 * hold one attempt open; it is not evidence about the path, and nothing that ends a
 * dial at this deadline may condemn the route. On a variable-latency path, a dial
 * that draws 8 s and a probe that draws 1.2 s are the same path.
 */
export const MUX_CONNECT_TIMEOUT_MS = 4_000;

/**
 * How the dial deadline grows over consecutive dials that produced no socket, as
 * multiples of `MUX_CONNECT_TIMEOUT_MS`: 4 s, then 8 s, then 12 s, and then it goes
 * on doubling (24 s, 48 s, 96 s and on) for as long as dials keep running out. The
 * doubling past these rungs is done by the readers, `MuxLink.dialPatience` and
 * `FallbackTreeTransport.probeDialPatience`, which are the same three lines.
 *
 * This is patience, not measurement: nothing is timed or compared. The link holds
 * the next attempt open longer each time the last one ran out, and resets to the
 * first rung on any socket that opens, so a session that once connected never
 * carries a widened deadline into a later outage.
 *
 * A fixed deadline can never complete a dial on a path whose upgrade costs more
 * than it, and a retry carries the same expired deadline, so either reader with a
 * ceiling re-runs the failure forever against a server that is up. There must be no
 * ceiling: a dial that never opened is an absence of evidence, and nothing concludes
 * from it. What bounds a socket that did open and says nothing is
 * `MUX_IDLE_TIMEOUT_MS`.
 *
 * A widened rung never becomes a person's wait: `connect({ immediate: true })` may
 * drop a dial that has already had the first rung, so a bootstrap waits
 * `MUX_CONNECT_TIMEOUT_MS` however far the ladder has climbed.
 */
export const MUX_DIAL_PATIENCE = [1, 2, 3];

/**
 * How many dials in a row the path must refuse before the link reports the route.
 *
 * The other route into the legacy verdict needs a socket that opened, so without
 * this a refused `/_mux` upgrade would reach nothing at all. It is not a verdict on
 * its own, since a server that is merely down fails dials the same way: it is
 * reported rather than latched, and the bridge decides by checking whether the
 * per-room route works.
 *
 * Only a dial the path ended counts: an error, a close, a 404 at the upgrade. A dial
 * this client ended at its own deadline says only that the deadline elapsed. It
 * drives the patience ladder and the retry and reaches nothing else, and it breaks
 * the refusal run, because "in a row" has to mean in a row. Counting it would
 * permanently demote a healthy server behind a proxy that merely delays
 * connections.
 */
export const MUX_UNREACHABLE_DIALS = 2;

// ---------------------------------------------------------------- attachments

/**
 * How far apart the two `stat`s are that decide "this file has stopped being
 * written".
 *
 * Obsidian fires `create` when a file appears, not when it is complete. Publishing
 * in between puts a truncated but verified object in the store and hands it to
 * every peer as the real thing, permanently: content addressing means the truncated
 * bytes hash to exactly the name the tree carries.
 */
export const ATTACHMENT_SETTLE_MS = 400;

/**
 * The largest attachment this device will hold in memory, in either direction.
 *
 * It gates every whole-file allocation, not just downloads: `createBinary` takes a
 * whole buffer, `requestUrl`/`fetch` buffer a whole response, and Web Crypto has no
 * incremental digest API, so there is no streaming path that also runs on a phone.
 * A cap on fetches alone would leave unguarded the two paths most likely to kill a
 * mobile renderer: the first-pass hash sweep, and publishing a screen recording
 * made on that phone.
 */
export const BLOB_MAX_BYTES = 104_857_600;          // 100 MB, desktop
export const BLOB_MAX_BYTES_MOBILE = 33_554_432;    //  32 MB, mobile

/**
 * Attachment publishes run in their own lane, so one video upload cannot occupy
 * all four markdown slots and park every note's publication behind it.
 */
export const BLOB_PUBLISH_CONCURRENCY = 2;

/** Failed attempts in a row before an attachment's upload is reported as failing. */
export const UPLOAD_FAILURES_BEFORE_NOTICE = 3;

/**
 * The largest attachment this device downloads without asking.
 *
 * Far below the memory cap, because the two answer different questions: the cap is
 * "could this device hold the whole file at once", this one is "would the user
 * expect this to arrive on its own". A 40 MB video that syncs silently onto a phone
 * on a hotel connection is not a feature.
 *
 * Above it the node is deferred and the deferral is persisted, so the download
 * button in the note and the download commands both know the file exists and how
 * big it is, without a pass having to be running.
 */
export const AUTOFETCH_MAX_BYTES = 10_485_760;          //  10 MB, desktop
export const AUTOFETCH_MAX_BYTES_MOBILE = 2_097_152;    //   2 MB, mobile

/**
 * How many bytes one session fetches unattended, across every attachment.
 *
 * A per-file ceiling alone is not enough: four thousand files of one megabyte each
 * pass every per-file check and still eat a data plan. Charged only on a completed
 * fetch, so a flaky link cannot burn the allowance retrying one file. Not
 * persisted: it is about this session, not the share, so the next session starts
 * from zero and picks up where this one stopped.
 */
export const AUTOFETCH_SESSION_BUDGET = 536_870_912;        // 512 MB, desktop
export const AUTOFETCH_SESSION_BUDGET_MOBILE = 20_971_520;  //  20 MB, mobile

/**
 * How many bytes one pass may re-hash before it defers the rest.
 *
 * A pass asks "is my copy current?" for every attachment, and answers it from one
 * `stat` whenever the recorded size and mtime still agree. The first pass on a cold
 * share has no recorded mtimes, so without a budget it would hash the whole share
 * at once: gigabytes, in one pass, on a phone. The budget spreads that over several
 * passes, and a deferral is never reported as the file having converged.
 *
 * A pass always hashes at least one file, however large, so a share whose smallest
 * attachment exceeds the budget still makes progress.
 */
export const REHASH_BUDGET_BYTES = 268_435_456;         // 256 MB, desktop
export const REHASH_BUDGET_BYTES_MOBILE = 33_554_432;   //  32 MB, mobile

/**
 * The largest attachment this device will hash purely to decide whether a remote
 * tombstone may remove it.
 *
 * Lower than the memory cap, because the two answer different questions: the cap is
 * "could this device hold the whole file at once", this one is "is answering worth
 * what it costs". Above either, there is no guess: the file is rescued into
 * `ShadowLink Recovered/`.
 */
export const PROVE_HASH_MAX_BYTES = 67_108_864;         //  64 MB

/**
 * How many bytes a batch of remote deletions may carry before the circuit breaker
 * asks a human.
 *
 * A count alone measures the wrong thing for attachments: deleting one 200 MB video
 * is at least as consequential as deleting eleven notes, and the count budget would
 * let it straight through. The total comes from each node's `b` reference, which is
 * already in the tree, so this check costs no I/O.
 */
export const REMOTE_DELETE_BYTES_ALERT = 104_857_600;   // 100 MB

/**
 * How long the modify handler waits before asking for a reconcile.
 *
 * Obsidian fires `modify` while a file is still being written, and an editor that
 * saves in three steps fires it three times. Two seconds of latency on a change
 * nobody else is waiting for saves a hash, and possibly an upload, of bytes that
 * were about to change again.
 */
export const MODIFY_COALESCE_MS = 2_000;

// ---------------------------------------------------------------- the cold tier

/**
 * How many rooms may have an unanswered SyncStep1 on the wire at once while a vault
 * cold-syncs or re-handshakes.
 *
 * The client half of a server bound. The server's `MUX_HARD_BUFFERED_BYTES` is
 * 128 MiB, tested per socket against the frame before the write, and it bounds the
 * burst rather than the link, so the client's pacing decides whether the server
 * buffers one wave or one vault. Measured on a 133.56 MiB vault: unpaced, the socket
 * dies at 1006 and the client sees a bare close; in waves of 200, the peak is
 * 13.23 MiB and all 2,000 rooms arrive byte-correct in 875 ms. Nothing on the server
 * enforces the pacing, which is why the bound has to exist here.
 *
 * It paces both the first subscribe and the reconnect, because a reconnect
 * re-handshakes every subscribed room: the same burst, unannounced.
 */
export const MUX_SUBSCRIBE_WAVE = 200;
export const MUX_SUBSCRIBE_WAVE_MOBILE = 64;

/**
 * How long one wave slot waits for its room's SyncStep2 before the slot is
 * released to the next room.
 *
 * A released slot is flow control and concludes nothing about the room: it stays
 * subscribed, stays unsynced, and asks again on the next connect and on its next
 * probe.
 *
 * Equal to `MUX_IDLE_TIMEOUT_MS` on purpose: a dead link is then always closed by
 * the liveness watchdog, which resets on every frame including other rooms'
 * answers, before any slot can expire. A slot therefore only expires on a live link
 * that answered other rooms and not this one, which is the server's
 * `roomFailed`/`capped` drop (`server/mux.js`), and that heals on the next ask. A
 * shorter slot would fire on a link the watchdog is about to close anyway.
 */
export const MUX_SUBSCRIBE_SLOT_MS = 30_000;

/**
 * How many rooms this client will subscribe on one socket before it refuses, and
 * counts the refusal.
 *
 * A mirror of the server's `MUX_MAX_ROOMS_PER_SOCKET` (8,192, in `server/mux.js`)
 * minus the one the tree holds. The server drops frames past its cap with no reply,
 * so the client cannot learn the cap by hitting it. Without the mirror, a vault past
 * the cap gets dead handlers the link goes on probing, a wave waiting on rooms that
 * will never answer, and quiet idle-closes every few minutes at 20,000 notes. With
 * it, the excess is refused, counted, and named in the tooltip.
 *
 * Being a mirror, it can drift: the client does not import the server, so if the
 * server's cap moves this must move with it. Which rooms are refused follows tree
 * order, which is arbitrary; nothing subscribes open folders first.
 */
export const MUX_SUBSCRIBE_CEILING = 8_191;

/**
 * The largest frame the server accepts, `MAX_FRAME_BYTES` in `server/mux.js`: over
 * it the server closes the socket with 1009. The link refuses a larger frame before
 * sending it. A test holds the two equal.
 */
export const MUX_MAX_FRAME_BYTES = 32 * 1024 * 1024;

/**
 * How many rooms hold a hydrated `Y.Doc` at once.
 *
 * Not enforced, deliberately. A room whose refcount reaches zero is evicted to the
 * ledger, so the hot set is bounded by construction at one session plus
 * `PUBLISH_CONCURRENCY` drains plus one reconciler. Enforcing this number would take
 * an LRU of unleased documents plus a pin list for the ones a flush still needs:
 * two mechanisms and a second copy of the truth about who holds what. Every path
 * that needs a room hot already holds a lease, so a room that must stay pinned is a
 * leased room and no pin list is needed.
 *
 * The mobile figure cannot be met as a bound while `PUBLISH_CONCURRENCY` is 4: one
 * drain holds four leases plus the session.
 */
export const HOT_DOCS_MAX = 16;
export const HOT_DOCS_MAX_MOBILE = 2;

/**
 * How many frames a room may take before its stored bytes are compacted.
 *
 * y-indexeddb's own trim constant. `Y.mergeUpdates` does not garbage-collect:
 * measured on this yjs, 500 sequential append keystrokes merged without a document
 * are 3,884 B against 519 B for the compacted encoding (7.5x), and the gap grows
 * linearly. Without a schedule, a long-lived vault drifts toward 7-10x its budget.
 */
export const LEDGER_COMPACT_FRAMES = 500;

/**
 * How far a room's stored bytes may grow past their last compacted size before
 * they are compacted again.
 *
 * Measured against the last compacted size rather than the room's text, because a
 * cold room has no text without hydrating a document, and not hydrating a document
 * for a closed note is the point of the cold tier: at 2,000 rooms, projecting the
 * text merely to schedule compactions costs ~137 ms and ~173 MB of transient
 * allocation per sweep. The last compacted size is the same order as the text (it
 * is an encoding of exactly that text and its tombstones), and the row already
 * holds it.
 *
 * The trigger is armed only after a first compaction has set a baseline, so a fresh
 * room is not compacted on its first frame against the empty update's two bytes.
 *
 * The ratio is also the heap band. A room sits anywhere up to this multiple of its
 * compacted encoding between compactions, so the steady-state budget is
 * `RATIO x sum(compacted) + pending`, never `1x`.
 */
export const LEDGER_COMPACT_RATIO = 4;

/**
 * How many appended frames may sit unfolded before `append` folds them anyway.
 *
 * Equal to `LEDGER_COMPACT_FRAMES`, because it answers the same question from the
 * other side: `append` is a push, so an unfolded pending list is O(session) in
 * memory and O(session) in the merge that eventually reads it. Bounding it keeps a
 * long typing session at O(1) memory per keystroke on either tier, and it is the
 * bound the per-room heap figure is quoted against.
 *
 * There is no time-based fold: a fold in RAM has nothing to debounce, because the
 * frames it would coalesce are already coalesced by the push.
 *
 * The fold is the hot path's whole remaining cost. Measured on a fragmented 1.4 MB
 * row, the one keystroke in five hundred that crosses this bound costs 22-76 ms and
 * the others 0.01 ms. Lowering this number makes each fold cheaper and more
 * frequent; it does not remove the merge, so measure both halves before changing
 * it.
 */
export const LEDGER_FOLD_PENDING_MAX = LEDGER_COMPACT_FRAMES;
