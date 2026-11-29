// src/tree/constants.ts
// Single source of truth for P1 tuning constants (spec §10 "Constants").
// Values are deliberate; changing one without re-reading the spec section that
// justifies it is a bug.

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
 * How long the tree must stop changing before a client that LOST the founder
 * claim accepts that the founder has finished publishing (spec §4.5 step 5).
 *
 * A founder mints one node per file, each in its own Yjs transaction, so "the
 * tree has a node in it" is a statement about the first frame of a burst, not
 * about the burst being over. Classifying then is what mints a rival node at
 * every path whose node was still in flight.
 */
export const FOUNDER_QUIET_MS = 500;

/** Vault-root folders owned by ShadowLink. Never synced, never inside the share. */
export const RECOVERED_DIR = 'ShadowLink Recovered';
export const STAGING_DIR = 'ShadowLink Staging';

// ---------------------------------------------------------------- the mux (P3 spec §8.1)

/**
 * The backoff ladder for the ONE socket a vault holds (P3 spec §2, §8.1).
 *
 * One ladder for the whole link rather than one per room is the entire point of
 * the mux on the client side: at 2,000 live rooms, per-room reconnect loops are
 * 2,000 independent timers racing each other onto the same TCP accept queue, and
 * this machine already reproduces `ECONNREFUSED` at 300 simultaneous connects.
 *
 * ⚠ THE TOP RUNG USED TO BE 60 SECONDS, AND IT WAS PROTECTING THE WRONG THING.
 * The ladder exists so that N DEVICES coming back together do not stampede a
 * server; it is not a reason to make one device wait. Measured against a real
 * server stopped for thirty seconds and restarted on the same port and data dir:
 * a `WebsocketProvider` on that server resynced in 649 ms, the mux link in
 * 52,703 ms. `TREE_SYNC_TIMEOUT_MS` is 15 s, so any bootstrap or reconnect
 * landing in that window reported "ShadowLink could not reach the workspace" and
 * dropped the plugin to read-only against a server that was up.
 *
 * The mux already removed the pressure the long tail was buying: y-websocket
 * capped at 2,500 ms PER PROVIDER, so a vault with N open rooms dialled N times
 * per 2.5 s. One link at a 5 s cap is strictly gentler than the topology this
 * replaces, and 12× faster to recover than 60 s. Anything user-visible also gets
 * `connect({ immediate: true })`, which does not wait for a rung at all.
 */
export const MUX_RECONNECT_BACKOFF_MS = [1_000, 2_000, 3_000, 5_000];

/**
 * How far either side of a backoff rung the next attempt may land, as a fraction.
 *
 * A fleet that went offline together comes back together, and an unjittered
 * ladder turns that into a synchronized retry storm on every rung — the thundering
 * herd the ladder exists to avoid. ±25% is enough to smear a share's worth of
 * devices across the window without materially changing what the ladder promises.
 */
export const MUX_RECONNECT_JITTER = 0.25;

// ⚠ `MUX_DETECT_TIMEOUT_MS` WAS HERE, AND IT WAS DELETED RATHER THAN RETUNED.
// It bounded how long a connected mux socket could stay silent before the client
// concluded the server does not speak the protocol — a session-long verdict
// reached from the ABSENCE of an answer. Measured false and reachable on an
// ordinary reconnect: the shipped server behind a proxy that passes the HTTP 101
// through untouched and then holds the server's first frame for 12 s on the
// second connection only. The link had synced over `/_mux` in 11 ms with frames
// in — the peer is provably a current mux server — one RST followed, and
// 11,299 ms later the route was condemned for the session with "your server is
// older than this plugin" in front of the user.
//
// The detection that survives is the POSITIVE one, in `MuxLink.onMessage`: a
// pre-P3 server SAYS `[0x00, 0x00, 0x01, 0x00]`, which is a two-byte tail and a
// room nothing subscribed, and that lands in one round trip. Silence is answered
// by `MUX_IDLE_TIMEOUT_MS` below — close the socket, dial again — because a
// retry is what an absence is worth.

/**
 * How long a CONNECTED mux socket may receive nothing at all before the link
 * concludes it is dead and closes it (P3 spec §2 "Liveness").
 *
 * ⚠ THIS IS y-websocket's `messageReconnectTimeout`, restored. A socket can be
 * OPEN and dead — a dropped NAT flow, a slept laptop, a wifi handover — and
 * `readyState` never moves, so nothing that reads it can tell. Measured through a
 * TCP proxy that stops forwarding without a FIN or an RST: a `WebsocketProvider`
 * on the frozen path noticed at 30,266 ms; a link without this timer reported
 * `connected` and `synced` for the whole 78 s the probe watched, and would have
 * done so for ever.
 *
 * 30 s is not arbitrary. A healthy idle link is NOT quiet: every room's awareness
 * re-broadcasts its own state every 15 s and `DocHub` echoes it back to the
 * sender, which is what feeds y-websocket's watchdog too. Measured on a healthy
 * idle mux link against the real server: six inbound messages in 95 s, gaps of
 * 15029/15030/15040/15040/15041/15036 ms. 30 s is two heartbeats of headroom.
 */
export const MUX_IDLE_TIMEOUT_MS = 30_000;

/**
 * The FIRST rung of the dial-patience ladder: how long the first dial after an
 * open socket has to produce another one before it is given up on.
 *
 * `MuxLink.open()` assigns `this.socket` before the socket opens and `connect()`
 * refuses to dial while one exists, so a dial that HANGS — the TCP connection
 * accepted and the HTTP upgrade never answered, which is what a misconfigured
 * reverse proxy does — parked the link for ever with no timer armed. Measured: 1
 * dial, 0 timers, still 1 dial 45 s later. That is the whole job.
 *
 * ⚠ IT IS NOT, AND MAY NEVER AGAIN BE, HALF OF A COMPARISON. A dial deadline is
 * a statement about how long this client is willing to hold one attempt open; it
 * is not evidence about the path, and nothing that ends a dial at this deadline
 * may condemn the route. Two rounds spent it that way — first as a fixed bound
 * against an unbounded probe, then as a bound widened to twice the probe's own
 * connect — and a variable-latency path defeated both, because the dial that
 * draws 8 s and the probe that draws 1.2 s are the same path.
 */
export const MUX_CONNECT_TIMEOUT_MS = 4_000;

/**
 * How the dial deadline grows over consecutive dials that produced no socket, as
 * multiples of `MUX_CONNECT_TIMEOUT_MS`: 4 s, then 8 s, then 12 s — and then it
 * goes on DOUBLING, 24 s, 48 s, 96 s and on, for as long as dials keep running
 * out. These are the rungs; the continuation past them is the readers' own —
 * `MuxLink.dialPatience` and `FallbackTreeTransport.probeDialPatience`, which are
 * the same three lines for the same reason.
 *
 * ⚠ THIS IS PATIENCE, NOT MEASUREMENT, and the distinction is the round. Nothing
 * is timed and nothing is compared: the link simply holds the next attempt open
 * longer each time the last one ran out, exactly as `MUX_RECONNECT_BACKOFF_MS`
 * waits longer each time. It resets to the first rung on any socket that opens,
 * so a session that once connected never carries a widened deadline into a later
 * outage — which is the defect that made the previous round's raise permanent.
 *
 * It exists because a fixed 4 s deadline is unreachable on a path whose upgrade
 * costs more than that, and a route that can never open is a route that can never
 * be used. Measured through a proxy delaying every connection on every route by
 * 4.5 s, against the shipped server serving `/_mux` normally: at a fixed 4 s the
 * mux never opened at all.
 *
 * ⚠ AND THIS LIST USED TO BE READ WITH A CEILING — `[…][min(n, len - 1)]`, so
 * 12 s for ever — which reintroduced the very defect it was written to fix, one
 * order of magnitude up. A path costing more than the top rung can never complete
 * a dial, and the retry carries the same expired deadline, so the ladder just
 * re-runs the failure. Measured at these shipped constants against a healthy,
 * current server behind a proxy that merely delayed each connection: 5 s synced
 * at 10,174 ms and 13 s was DEAD across 90 s — six abandoned dials, no frame, no
 * probe, no verdict, no notice, on a server that was up, where pre-slice-2 master
 * on the same path simply cost 13,244 ms. There is no ceiling on either reader
 * now, and there may not be one again: a dial that never opened is the ABSENCE of
 * evidence, and nothing on this branch concludes from that. What bounds a socket
 * that DID open and says nothing is `MUX_IDLE_TIMEOUT_MS`, which is positive
 * evidence and is unchanged.
 *
 * A widened rung never becomes a person's wait: `connect({ immediate: true })`
 * may drop a dial that has already had the first rung, so a bootstrap waits
 * `MUX_CONNECT_TIMEOUT_MS` however far the ladder has climbed.
 */
export const MUX_DIAL_PATIENCE = [1, 2, 3];

/**
 * How many dials in a row must produce no OPEN socket before the link says so out
 * loud (P3 spec §4).
 *
 * The other route into the legacy verdict needs a socket that opened, so a
 * refused or black-holed `/_mux` upgrade reached nothing at all. This is the
 * signal that covers it. It is NOT a verdict on its own — a server that is merely
 * down fails dials the same way — so it is reported rather than latched, and the
 * bridge is what decides, by checking whether the per-room route works.
 *
 * ⚠ WHAT ENDED THE DIAL IS PART OF THE EVIDENCE. A dial the PATH ended — an
 * error, a close, a 404 at the upgrade — is something the network said, and
 * enough of those IN A ROW on a route that has never served is what the bridge
 * may still turn into a verdict. A dial THIS CLIENT ended at its own deadline
 * says only that the deadline elapsed, and may never condemn anything: measured,
 * a path drawing 75% of its connections from 5.5–8.5 s and 25% from 1.2–2.2 s
 * produced a permanent false demotion against a server serving `/_mux` normally,
 * at 14,527 ms, with a sentence blaming a proxy that was forwarding every path.
 *
 * ⚠ AND ONLY ONE KIND COUNTS HERE NOW. Abandoned dials used to count towards
 * this threshold too, on the argument that ignorance is a reason to gather
 * evidence. It is — but the evidence-gathering ended in a permanent sentence
 * about the route, so the argument bought a second stopwatch a level down.
 * Measured against a healthy server serving `/_mux` correctly behind a proxy that
 * forwarded every byte and merely delayed each connection by 13 s: a permanent
 * "nothing is coming back on its multiplexed connection" at 26,177 ms, with zero
 * refused dials and a route that carried the connection perfectly. An abandoned
 * dial now drives the ladder and the retry, and reaches nothing else; it also
 * BREAKS the refusal run, because "in a row" has to mean in a row.
 */
export const MUX_UNREACHABLE_DIALS = 2;

// ---------------------------------------------------------------- attachments (spec §7.4)

/**
 * How long the two `stat`s that decide "this file has stopped being written" are
 * separated by (spec §3.2).
 *
 * Obsidian fires `create` when a file APPEARS, not when it is complete. Publishing
 * between those two moments puts a truncated-but-verified object in the store and
 * hands it to every peer as the real thing — content addressing makes that
 * permanent, because the corrupt bytes hash to exactly the name the tree carries.
 */
export const ATTACHMENT_SETTLE_MS = 400;

/**
 * The largest attachment this device will hold in memory, in either direction.
 *
 * It gates every WHOLE-FILE allocation, not just downloads: `createBinary` takes a
 * whole buffer, `requestUrl`/`fetch` buffer a whole response, and Web Crypto has no
 * incremental digest API, so there is no honest streaming path that also runs on a
 * phone. A cap applied only to fetches leaves the two paths that most reliably kill
 * a mobile renderer — the first-pass hash sweep and publishing a screen recording
 * made on that phone — completely unguarded.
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
 * The largest attachment this device downloads WITHOUT ASKING (spec §7.2).
 *
 * Deliberately far below the memory cap, because the two answer different
 * questions: the cap is "could this device hold the whole file at once", this one
 * is "would the user expect this to arrive on its own". A 40 MB video that syncs
 * silently onto a phone on a hotel connection is not a feature.
 *
 * Above it the node is deferred and the deferral is PERSISTED, so the download
 * button in the note and the download commands both know the file exists and how
 * big it is, without a pass having to be running.
 */
export const AUTOFETCH_MAX_BYTES = 10_485_760;          //  10 MB, desktop
export const AUTOFETCH_MAX_BYTES_MOBILE = 2_097_152;    //   2 MB, mobile

/**
 * How many bytes one SESSION fetches unattended, across every attachment (§7.2).
 *
 * The second gate, and the reason a per-file ceiling alone is not enough: four
 * thousand files of one megabyte each pass every per-file check that has ever
 * been written and still eat a data plan. Charged only on a COMPLETED fetch, so a
 * flaky link cannot burn the whole allowance retrying one file, and deliberately
 * NOT persisted — it is a statement about this afternoon, not about the share, so
 * the next session starts from zero and picks up where this one stopped.
 */
export const AUTOFETCH_SESSION_BUDGET = 536_870_912;        // 512 MB, desktop
export const AUTOFETCH_SESSION_BUDGET_MOBILE = 20_971_520;  //  20 MB, mobile

/**
 * How many bytes one pass may re-hash before it defers the rest (spec §3.5).
 *
 * Step 2.5 asks "is my copy current?" for every attachment, and answers it from
 * one `stat` whenever the recorded size and mtime still agree. The first pass on
 * a cold share has no recorded mtimes at all, so it would otherwise hash the
 * whole share at once — three gigabytes of scans, in one pass, on a phone.
 * Charging each hash against a per-pass budget amortizes that over several
 * passes instead, and a deferral is exactly that: never a report that the file
 * converged.
 *
 * A pass always hashes at least one file, however large, so a share whose
 * smallest attachment exceeds the budget still makes progress.
 */
export const REHASH_BUDGET_BYTES = 268_435_456;         // 256 MB, desktop
export const REHASH_BUDGET_BYTES_MOBILE = 33_554_432;   //  32 MB, mobile

/**
 * The largest attachment this device will hash purely to decide whether a remote
 * tombstone may remove it (spec §5.1).
 *
 * Deliberately lower than the memory cap, and the gap between them is the point:
 * the memory cap answers "could this device hold the whole file at once", this
 * one answers "is answering worth what it costs". Above either, there is no
 * guess — the file is rescued into `ShadowLink Recovered/`, which is what this
 * module does with every other form of ignorance.
 */
export const PROVE_HASH_MAX_BYTES = 67_108_864;         //  64 MB

/**
 * How many BYTES a batch of remote deletions may carry before the circuit
 * breaker asks a human (spec §5.3).
 *
 * A count alone measures the wrong thing for attachments: deleting one 200 MB
 * video is at least as consequential as deleting eleven notes, and the count
 * budget would wave it straight through. The total comes from each node's `b`
 * reference, which is already in the tree, so this condition costs no I/O at all.
 */
export const REMOTE_DELETE_BYTES_ALERT = 104_857_600;   // 100 MB

/**
 * How long the modify handler waits before asking for a reconcile (spec §3.5).
 *
 * Obsidian fires `modify` while a file is still being written, and an editor that
 * saves in three steps fires it three times. Coalescing costs two seconds of
 * latency on a change nobody else is waiting for, and saves a hash (and possibly
 * an upload) of bytes that were about to change again.
 */
export const MODIFY_COALESCE_MS = 2_000;

// ---------------------------------------------------------------- the cold tier (P3 spec §8.1)

/**
 * How many rooms may have an unanswered SyncStep1 on the wire at once while a
 * vault cold-syncs or re-handshakes (spec §8.1, §4).
 *
 * ⚠ LOAD-BEARING, AND IT IS THE CLIENT HALF OF A SERVER BOUND. The server's
 * `MUX_HARD_BUFFERED_BYTES` is 128 MiB, tested against the frame BEFORE the write,
 * per socket, and it bounds the BURST rather than the link — so a client that
 * subscribes to a whole vault at once is what decides whether the server has to
 * buffer one wave or one vault. Measured on a 133.56 MiB vault: unpaced, the
 * socket dies at 1006 and the client sees a bare close; in waves of 200, peak
 * 13.23 MiB — 0.99x of one wave, 0.099x of the vault — and 2,000 of 2,000 rooms
 * byte-correct in 875 ms. Nothing on the server enforces the pacing, which is
 * exactly why the bound has to exist here.
 *
 * It paces BOTH the first subscribe and the reconnect, because a reconnect
 * re-handshakes every subscribed room and is therefore the same burst arriving
 * unannounced.
 */
export const MUX_SUBSCRIBE_WAVE = 200;
export const MUX_SUBSCRIBE_WAVE_MOBILE = 64;

/**
 * How long one wave slot waits for its room's SyncStep2 before the slot is
 * released to the next room.
 *
 * ⚠ IT CONDEMNS NOTHING AND MARKS NOTHING (I1). A released slot is flow control:
 * the room stays subscribed, stays unsynced, and re-asks on the next connect and
 * on its next probe. Nothing about the room is concluded from the silence.
 *
 * Derived rather than measured, and the derivation is why it is its own constant
 * rather than a reuse: it is EQUAL to `MUX_IDLE_TIMEOUT_MS`, so a DEAD link is
 * always closed by the liveness watchdog — which resets on every frame, including
 * the frames the other rooms in the wave are answering with — before any slot can
 * expire. A slot therefore only ever expires on a LIVE link that answered other
 * rooms and not this one, which is the server's `roomFailed`/`capped` drop
 * (`server/mux.js`), and that heals by itself on the next ask. A shorter one would
 * buy a timer that fires on a link the watchdog is about to close anyway.
 */
export const MUX_SUBSCRIBE_SLOT_MS = 30_000;

/**
 * How many rooms this client will subscribe on one socket before it refuses, and
 * counts the refusal.
 *
 * A documented MIRROR of the server's `MUX_MAX_ROOMS_PER_SOCKET` (8,192, in
 * `server/mux.js`) minus the one the tree holds, and a mirror is what it has to
 * be: the server drops the 8,193rd room's frames with NO REPLY, so the client
 * cannot learn the cap by hitting it. Without the mirror, a vault past the cap
 * gets dead handlers the link goes on probing and a wave waiting on a cohort that
 * will never answer — quiet idle-closes every few minutes at 20,000 notes. With
 * it, the excess is refused, counted, and named in the tooltip.
 *
 * ⚠ IT IS A MIRROR, SO IT CAN DRIFT. If the server's cap moves, this moves with
 * it; the two are not derived from one another, because the client does not import
 * the server.
 *
 * Which rooms are refused is tree order, which is arbitrary. Priority subscription
 * (open folders first) is P4's, and a vault over the cap gets an honest number
 * rather than a choice.
 */
export const MUX_SUBSCRIBE_CEILING = 8_191;

/**
 * The largest frame the server accepts, `MAX_FRAME_BYTES` in `server/mux.js`: over
 * it the server closes the socket with 1009. The link refuses a larger frame before
 * sending it. A test holds the two equal.
 */
export const MUX_MAX_FRAME_BYTES = 32 * 1024 * 1024;

/**
 * How many rooms hold a hydrated `Y.Doc` at once (spec §8.1).
 *
 * ⚠ REPORTED AT SLICE 4, NOT ENFORCED, and that is a decision rather than an
 * omission. Enforcing it means an LRU of UNLEASED documents plus a pin list for
 * the ones a flush still needs — two mechanisms and a second copy of the truth
 * about who holds what. At slice 4 refcount-to-zero evicts to the ledger instead,
 * so the hot set is bounded BY CONSTRUCTION at one session plus
 * `PUBLISH_CONCURRENCY` drains plus one reconciler, and there is no constant being
 * tuned. §8.1's "bound + unflushed rooms pinned" reads, on this shape, as "a
 * pinned room is a leased room" — every path that needs a room hot already holds a
 * lease — so the pin list dissolves rather than being built. The LRU belongs to
 * the slice that first wants a WARM document; until then the census reports
 * `hotPeak` against this number and says when it was passed.
 *
 * ⚠ AND THE MOBILE FIGURE CANNOT BE MET AS A BOUND while `PUBLISH_CONCURRENCY` is
 * 4: one drain holds four leases plus the session. That it is reported rather than
 * enforced is what makes the number honest instead of aspirational.
 */
export const HOT_DOCS_MAX = 16;
export const HOT_DOCS_MAX_MOBILE = 2;

/**
 * How many frames a room may take before its stored bytes are compacted (I26).
 *
 * y-indexeddb's own trim constant, adopted rather than invented. `Y.mergeUpdates`
 * does not garbage-collect: measured on this yjs, 500 sequential append keystrokes
 * merged doc-free are 3,884 B against 519 B for the compacted encoding — 7.5x, and
 * linear, forever. Without a schedule, a long-lived vault drifts toward 7-10x its
 * budget.
 */
export const LEDGER_COMPACT_FRAMES = 500;

/**
 * How far a room's stored bytes may grow past their LAST COMPACTED SIZE before
 * they are compacted again (I26).
 *
 * ⚠ A RECORDED DEVIATION FROM I26 AS WRITTEN, and it is the cold tier's own
 * premise. I26 says "bytes exceed `LEDGER_COMPACT_RATIO` x its PROJECTED TEXT",
 * and a cold room has no projected text: projecting it means hydrating a document,
 * and not hydrating a document for a closed note is the entire point of the tier.
 * At 2,000 rooms, projecting merely to SCHEDULE a compaction costs ~137 ms and
 * ~173 MB of transient allocation per sweep — spending the slice's thesis to
 * decide whether to spend it. The last compacted size is the same order as the
 * projected text (it is an encoding of exactly that text and its tombstones) and
 * it is a number the row already holds.
 *
 * The trigger is armed only AFTER a first compaction has established a baseline,
 * so a fresh room is not compacted on its first frame against EMPTY's two bytes.
 *
 * ⚠ THE RATIO IS ALSO THE HEAP BAND. A room sits anywhere up to this multiple of
 * its compacted encoding between compactions, so the honest steady-state budget is
 * `RATIO x sum(compacted) + pending`, and never `1x`.
 */
export const LEDGER_COMPACT_RATIO = 4;

/**
 * How many appended frames may sit unfolded before `append` folds them anyway.
 *
 * Equal to `LEDGER_COMPACT_FRAMES`, because it answers the same question from the
 * other side: `append` is a push, so an unfolded pending list is O(session) in
 * memory and O(session) in the merge that eventually reads it. Bounding it is what
 * makes a long typing session O(1) memory per keystroke on either tier, and it is
 * the bound the per-room heap figure is quoted against.
 *
 * ⚠ AND IT IS THE ONLY HALF OF THE FOLD WINDOW THAT EXISTS. The spec's §8.1 window
 * is "frames OR a debounce, whichever comes first" and there is no debounce here:
 * `LEDGER_APPEND_DEBOUNCE_MS` was defined, used by nothing, and has been deleted
 * rather than left as a constant that reads like a shipped control. The timer half
 * belongs to the slice where the ledger gains a FILE and the debounce is what it
 * batches writes to disk with; a RAM fold has nothing to debounce, because the
 * frames it would coalesce are already coalesced by the push.
 *
 * ⚠ THE FOLD IS ALSO THE HOT PATH'S WHOLE REMAINING COST. Measured on a fragmented
 * 1.4 MB row, the one keystroke in five hundred that crosses this bound costs
 * 22-76 ms and the other 4,999 cost 0.01 ms — ten keystrokes over 10 ms in a
 * 5,000-keystroke session. Lowering this number makes each fold cheaper and makes
 * them more frequent; it does not remove the merge. Whoever changes it should
 * measure both halves.
 */
export const LEDGER_FOLD_PENDING_MAX = LEDGER_COMPACT_FRAMES;
