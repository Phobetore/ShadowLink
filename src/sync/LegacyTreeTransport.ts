// src/sync/LegacyTreeTransport.ts
//
// A removal-scheduled bridge, not a second supported transport. The legacy path
// is kept as a fallback for exactly one minor version, then this file is deleted:
// a permanent compatibility mode would mean two transports, two open paths, two
// freshness semantics, and every bug filed against whichever one the reporter is
// on.
//
// ── HOW TO REMOVE IT ────────────────────────────────────────────────────────
//   1. delete this file and its test;
//   2. in `main.ts`, replace the one `openTreeTransport(...)` call with
//      `new MuxTreeTransport(this.mux, this.tree.doc)` and drop this import;
//   3. delete the `new Notice(...)` line beside it, and the two exported notice
//      strings it names.
//
// Then `MuxLink` has to be untangled, because it carries a verdict surface for
// this bridge to consult. What is left in it after the three steps above,
// serving nothing else: `MuxUnsupportedReason` and `unsupported` /
// `unsupportedHandlers` / `onUnsupported` / `markUnsupported`;
// `MuxRouteEvidence`, `unreachableHandlers` / `onUnreachable` / `reportRoute` and
// the `cause` half of `noteFailedDial` with `refusedDials`, `routeRefused`,
// `unreachableDials` and `routeEverServed`; `servedHandlers` / `onServed`;
// `noteLegacyEvidence` and its `external` option; `socketSpokeMux`;
// `MUX_UNREACHABLE_DIALS` in
// `src/tree/constants.ts`; the legacy assertions in `MuxLink.test.ts`; the
// structural cases 80c / 80f / 80g in `server/test/harness/muxtree.mjs`, and
// `server/test/harness/legacy-server.mjs`
// with `startServer`'s `entry` option. A file deletion plus a few hundred lines
// of unpicking. `everSubscribed` and the frame decoder stay: they are the link's.
//
// `RouteWitness` goes with it. The bar's "the server answers, this route
// delivers nothing" sentence rests on the probe, which is this file's, and it
// should go: without a per-room route nothing can establish that the server
// answers anywhere else. `src/ui/format.ts`'s `unservedLine` and `routeUnserved`
// are then dead and go too. What outlives this file is the compatibility setting
// in `src/types.ts`, which then has no transport to select and should be removed
// on its own, deliberately.
//
// ── WHY DETECTION IS NOT "DID THE SOCKET OPEN" ─────────────────────────────
// A server that predates the mux accepts `ws://…/_mux?t=…&w=…`: `_mux` matches
// its `DOC_RE`, `authorizeUpgrade` is satisfied, and `DocHub` serves the socket
// as an ordinary room literally named `_mux`. It then writes a raw y-websocket
// SyncStep1 (`[0x00, 0x00, 0x01, 0x00]`) and ignores every mux frame it is sent,
// forever, with the socket open.
//
// So the client's evidence is that first message: read as a frame it is a
// zero-length room name, a zero-length payload, and two bytes left over, for a
// room this client never subscribed. `MuxLink.decodeMuxFrame` refuses a trailing
// tail and `MuxLink` refuses an unknown room, and either one settles it inside
// one round trip.
//
// There is no timeout beside it: silence is never a verdict. A peer that accepts
// `/_mux` and does not answer is closed by the liveness watchdog and dialled
// again, for as long as the link is wanted.
//
// ── AND WHY "THE SOCKET NEVER OPENED" IS NOT NOTHING ───────────────────────
// A `/_mux` upgrade that is refused never opens a socket, so neither check above
// sees it. That is the canonical reverse-proxy misconfiguration (a proxy that
// answers 404 on `/_mux` and serves every other route), and INSTALL.md tells
// self-hosters to put a proxy in front without giving them a config.
//
// `MuxLink` cannot conclude it alone. A browser `WebSocket` reports a refused
// upgrade and a server that is simply down as the same bare close, on purpose, so
// a link that fell back on failed dials would demote a whole session every time a
// server restarted. What tells them apart is the per-room route, and this file is
// the only place that has one. So `MuxLink` reports evidence (`onUnreachable`)
// and this bridge decides, by bringing the legacy route up as a probe.
//
// ── AND WHAT THE VERDICT IS ALLOWED TO REST ON ─────────────────────────────
// A refusal, never a deadline. On a path with variable latency the mux's dial and
// the probe's dial are two samples from the same distribution, so any bound
// condemns a working route some of the time, and the user is told to reconfigure
// a proxy that forwards every path. There is no fair threshold. So a dial the
// path ended (an error, a close, a 404) is something the network said and may
// condemn the route; a dial this client abandoned may not.
//
// ── AND WHAT REPLACES IT WHERE NOTHING WAS SAID ────────────────────────────
// A black-holed upgrade and an arbitrarily slow path are one observation, so
// neither gets a verdict. A route that is delivering nothing gets the truth and a
// lever instead: something reports (a deaf socket the watchdog closed, or a run
// of refused dials), the bridge brings the per-room route up as a probe, and for
// as long as that probe is synced the status bar says the two things that are
// then true: the server answers, and this route has carried nothing. Nothing is
// concluded about the server's version, its age or the cause; the sentence names
// the compatibility setting a self-hoster whose deployment does not carry `/_mux`
// can turn on.
//
// A dial that never opened is excluded from the verdict, not from that sentence.
// A run of abandoned dials reports nothing and concludes nothing: the client's
// own deadline is not an observation about the route, and a healthy server
// behind a slow proxy would otherwise be reported as delivering nothing. But
// where a probe is already up and answering, "the server answers and this route
// has carried nothing, in either direction" is true of a black hole whatever
// ended the dials, and it is what points at the lever.
//
// The link also stops reporting the evidence entirely once `/_mux` has served it
// a frame. A route that has worked is never condemned by a later absence.
//
// ── AND NO DERIVED STATEMENT IS STORED AT ALL ──────────────────────────────
// A stored statement needs a retraction, and every retraction needs the link to
// still be talking: a path that goes dark (a firewall DROP, a drained load
// balancer, a dead VPN, a killed server behind any of them) says nothing at all,
// and the statement would stand.
//
// So nothing is stored. "The server answers elsewhere" is a live read of the
// probe's `synced` (`RouteWitness`), the counts are the link's own, and the
// verdict is a message that arrived. A value recomputed where it is rendered
// cannot outlive its evidence.
//
// ── AND THE PROBE IS BOUNDED LIKE THE LINK, BECAUSE IT IS A SOCKET LIKE THE ────
// ── LINK'S ────────────────────────────────────────────────────────────────────
// The probe is a session-long object on the darkest route in the system, and
// `y-websocket` does not cover a socket that never opens: its watchdog is guarded
// by `wsconnected` and its reconnect runs out of `onclose`, so a TCP handshake
// that completes and an upgrade that is never answered park `ws` non-null in
// CONNECTING for ever, which is precisely the state `setupWS` refuses to
// re-enter. Unbounded, such a probe never syncs: no sentence, no verdict (a
// verdict needs a synced probe), no notice, and a tree that never syncs.
//
// So the probe carries two bounds: the dial deadline (`MUX_CONNECT_TIMEOUT_MS`
// on `MUX_DIAL_PATIENCE`'s ladder) and the silence bound once open
// (`MUX_IDLE_TIMEOUT_MS`). On expiry it is discarded and rebuilt: a retry, never
// a conclusion, because a probe that expired witnessed nothing and an absence is
// what this file refuses to conclude from everywhere else. The sentence and the
// fallback both survive the replacement: the sentence is a live read that goes
// true again when a replacement syncs, and the verdict is taken against whichever
// probe is answering at the moment a refusal lands.
//
// They are not the link's two bounds. The link bounds its dial so it can retry;
// the probe exists to witness, and borrowing the link's ceiling would turn a
// per-room handshake slower than the top rung into one that never syncs.
// `probeDialPatience` carries the distinction: the silence bound is the link's,
// and the dial's never stops widening.
//
// A provider that does not own its doc cannot clean up after an `Awareness`.
// `WebsocketProvider.destroy()` never destroys the one it built, and this is the
// plugin's one provider teardown handed a doc that outlives it, so each rebuild
// would leave a 3-second interval and a `Y.Doc` observer behind.
// `LegacyTreeTransport.destroy` and the session-long shared `Awareness` in
// `legacyConfig` prevent it.
//
// The one thing remembered is the verdict, because it is a fact about a message
// rather than a belief about a route: a server that predates the mux said
// `[0,0,1,0]`, or the path refused a run of dials while the probe was answering.
// The `unreachable` verdict needs those two halves to be concurrent, so refusals
// gathered during an outage cannot be cashed in by a recovery.
// No `obsidian` import: the notice is a string this module owns, and `main.ts`
// puts it in front of the user. That keeps the whole bridge headless and
// therefore deletable in one piece.

import type * as Y from 'yjs';
import * as awarenessProtocol from 'y-protocols/awareness';
import { WebsocketProvider } from 'y-websocket';

import {
  MUX_CONNECT_TIMEOUT_MS, MUX_DIAL_PATIENCE, MUX_IDLE_TIMEOUT_MS,
} from '../tree/constants.ts';
import type { MuxLink, MuxRouteEvidence, MuxUnsupportedReason } from './MuxLink.ts';
import { MuxTreeTransport, TREE_ROOM, type TreeTransport } from './TreeTransport.ts';

/**
 * What the user is told, once, when their server is older than their plugin.
 *
 * It names the consequence rather than the mechanism, because "your server has
 * no /_mux endpoint" is not something a self-hoster can act on, and it does not
 * promise a repair this build can make: the fallback is the previous sync mode
 * with an honest banner.
 */
export const LEGACY_SERVER_NOTICE =
  'ShadowLink: your server is older than this plugin, so it is running in the '
  + 'previous sync mode. Everything still syncs, but notes you have not opened '
  + 'will stay out of date until you open them. Update the server, then restart '
  + 'Obsidian.';

/**
 * The other true sentence, for a server that is current but whose multiplexed
 * route cannot be opened, most often behind a proxy that only forwards the routes
 * it was told about.
 *
 * It must not say the server is old, because it is not, and the user would go
 * and update a server that is already up to date.
 */
export const MUX_UNREACHABLE_NOTICE =
  'ShadowLink: your server is reachable but its multiplexed connection is not, '
  + 'so sync is running in the previous mode. Everything still syncs, but notes '
  + 'you have not opened will stay out of date until you open them. A proxy in '
  + 'front of the server usually needs to forward every path, not just the ones '
  + 'it was configured for.';

/** The sentence to put in front of the user for a given verdict. */
export function legacyNoticeFor(reason: MuxUnsupportedReason): string {
  return reason === 'unreachable' ? MUX_UNREACHABLE_NOTICE : LEGACY_SERVER_NOTICE;
}

export interface LegacyTreeConfig {
  serverUrl: string;
  serverKey: string;
  workspaceId: string;
  room?: string;
  /**
   * An `Awareness` to borrow rather than build, because `y-websocket` does not
   * destroy the one it builds: see `LegacyTreeTransport.destroy`.
   *
   * Omitted (`main.ts`, the compatibility lever, the structural harness), the
   * transport builds one and destroys it. Supplied (`FallbackTreeTransport`, for
   * every probe it will ever build), one object serves the whole session.
   */
  awareness?: awarenessProtocol.Awareness;
}

/**
 * The seam the probe's two bounds are driven through, and nothing else.
 *
 * It carries no constant of its own. Both defaults are the link's (the same dial
 * deadline and the same silence bound), because the probe and the link are two
 * sockets to the same server over the same path, and a probe judged on its own
 * numbers would be a second set of thresholds to keep honest. `MuxLinkConfig`
 * has the same fields for the same reason: a test that owns the clock, and a
 * structural case that wants the shape at a tenth of the wall time.
 */
export interface ProbeWatchConfig {
  /** First rung of the probe's dial deadline. Zero disables the dial bound. */
  connectTimeoutMs?: number;
  /** How long a connected probe may stay unsynced. Zero disables that bound. */
  idleTimeoutMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/**
 * The one question only this bridge can answer, asked and answered live.
 *
 * It is a getter rather than a record, because a record needs a retraction and a
 * path that goes dark never delivers one. Reading the probe's `synced` at the
 * moment the bar renders cannot go stale: y-websocket clears `synced` on close,
 * so a killed server, a dropped Wi-Fi association or a firewall DROP all end the
 * claim by making it false, with no code anywhere having to notice.
 */
export interface RouteWitness {
  /**
   * True while a probe on the per-room route exists and is synced at this
   * instant.
   */
  readonly serverAnswersElsewhere: boolean;
}

/**
 * `_tree` over the per-room topology: one `WebsocketProvider` on its own socket,
 * with the same three options `main.ts` has always passed.
 *
 * Byte-for-byte the connection the plugin made before the mux, deliberately: a
 * fallback that behaved slightly differently would be a third thing to support.
 */
export class LegacyTreeTransport implements TreeTransport {
  private readonly provider: WebsocketProvider;

  /**
   * Whether the `Awareness` behind the provider is this object's to destroy, with
   * the same rule as `MuxRoom`'s own `ownsAwareness`.
   */
  private readonly ownsAwareness: boolean;

  constructor(config: LegacyTreeConfig, doc: Y.Doc) {
    this.ownsAwareness = config.awareness === undefined;
    this.provider = new WebsocketProvider(config.serverUrl, config.room ?? TREE_ROOM, doc, {
      connect: true,
      params: { t: config.serverKey, w: config.workspaceId },
      disableBc: true,
      ...(config.awareness === undefined ? {} : { awareness: config.awareness }),
    });
  }

  get synced(): boolean {
    return this.provider.synced;
  }

  get connected(): boolean {
    return this.provider.wsconnected;
  }

  connect(): void {
    try {
      this.provider.connect();
    } catch {
      /* already connecting; `whenSynced` is what decides */
    }
  }

  /** Resolves true only on a genuine provider `sync` event. A timeout is not a sync. */
  whenSynced(ms: number): Promise<boolean> {
    if (this.provider.synced) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (value: boolean): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.provider.off('sync', onSync);
        resolve(value);
      };
      const onSync = (isSynced: boolean): void => { if (isSynced) finish(true); };
      this.provider.on('sync', onSync);
      const timer = setTimeout(() => finish(this.provider.synced), ms);
    });
  }

  onConnected(handler: () => void): () => void {
    const listener = (event: { status?: string }): void => {
      if (event?.status === 'connected') handler();
    };
    this.provider.on('status', listener);
    return () => { this.provider.off('status', listener); };
  }

  /**
   * `WebsocketProvider.destroy()` does not destroy the `Awareness` it built, and
   * this is the one provider teardown in the plugin where that matters.
   *
   * y-websocket clears its own intervals, drops its process exit handler and
   * unhooks its own listeners, and never touches `this.awareness`. The
   * `y-protocols` `Awareness` it constructs when no `awareness` option is passed
   * holds a 3-second `setInterval` and a `doc.on('destroy')` listener. Everywhere
   * else that is harmless, because every other provider in this plugin owns its
   * doc and destroys it, and `doc.destroy()` is what fires the `Awareness`'s own
   * teardown. This one is handed the tree doc, which outlives it by the session,
   * so every build/destroy cycle would leave one timer and one observer behind.
   *
   * Destroying it here fixes only the timer. `y-protocols` registers its
   * `doc.on('destroy')` with an anonymous closure it never unregisters, so an
   * `Awareness` built per probe leaves one observer per probe even when it is
   * destroyed. The other half is `FallbackTreeTransport` handing every probe one
   * `Awareness` through `config.awareness`, which is what `ownsAwareness` reads.
   * This branch is what a `LegacyTreeTransport` built directly needs: the
   * compatibility lever, `fallBack`'s no-probe path, the structural harness.
   */
  destroy(): void {
    try {
      this.provider.destroy();
    } catch {
      /* already gone */
    }
    if (!this.ownsAwareness) return;
    try {
      this.provider.awareness.destroy();
    } catch {
      /* already gone */
    }
  }
}

/**
 * The tree's transport, whichever the server turns out to support.
 *
 * Starts on the mux and switches once, and only ever in that direction. The mux
 * link's own judgement is not permanent: it latches "this peer speaks the
 * protocol" per socket, so a server replaced underneath a reconnect is judged on
 * what the new socket says rather than on what the old one said.
 *
 * `onLegacy` fires at most once, after the switch, with the reason, and the
 * reason picks the sentence: "your server is old" and "your server's multiplexed
 * route is blocked" are different problems with different fixes.
 */
export function openTreeTransport(
  link: MuxLink,
  doc: Y.Doc,
  config: LegacyTreeConfig,
  onLegacy?: (reason: MuxUnsupportedReason) => void,
  // The one seam, because constructing the real thing dials: a
  // `WebsocketProvider` opens a socket in its constructor, so a test about the
  // switch would otherwise have to be a test about y-websocket. The structural
  // suite drives the real one against a real old server; this lets the unit tests
  // drive the shipped switcher rather than a copy of it.
  makeLegacy: (config: LegacyTreeConfig, doc: Y.Doc) => TreeTransport
  = (c, d) => new LegacyTreeTransport(c, d),
  // The probe's two bounds and the clock they are measured on. Empty everywhere
  // but the tests: `main.ts` gets the link's own constants and the real timer.
  watch: ProbeWatchConfig = {},
): TreeTransport & RouteWitness {
  return new FallbackTreeTransport(link, doc, config, onLegacy, makeLegacy, watch);
}

class FallbackTreeTransport implements TreeTransport, RouteWitness {
  private active: TreeTransport;
  private legacy = false;
  private destroyed = false;
  private wantsConnect = false;

  /**
   * The legacy route, brought up to answer one question: is the server reachable
   * at all? Null until a dial has failed often enough to make that worth asking.
   */
  private probe: TreeTransport | null = null;
  private releaseProbe: (() => void) | null = null;

  /**
   * One `Awareness` for every probe this object will ever build, and for the
   * legacy transport if it ends up building one.
   *
   * Destroying one `Awareness` per probe would still leave one `doc.on('destroy')`
   * closure per probe behind, because y-protocols never unregisters it (see
   * `LegacyTreeTransport.destroy`). One object for the session leaves one,
   * whatever the route does.
   *
   * Lazy, so a healthy session pays nothing. It is built by `legacyConfig()`,
   * which is reached only from `startProbe` and `fallBack`, and `startProbe` is
   * reachable only from a report, so a session whose mux is serving never
   * constructs an `Awareness`, arms no interval and adds no observer to the tree
   * doc, exactly as it never arms a watch.
   */
  private probeAwareness: awarenessProtocol.Awareness | null = null;

  /**
   * The probe's own dial deadline and silence bound. Without them a probe whose
   * TCP handshake completed and whose upgrade is never answered sits in
   * CONNECTING for ever (see the file header), and the sentence, the verdict, the
   * notice and the tree's sync all wait on a probe that never syncs.
   */
  private probeWatchHandle: unknown = null;

  /** When the probe's current phase began, which is what both bounds measure. */
  private probeWatchSince = 0;

  /** The phase that stamp belongs to, so a change of phase restarts its clock. */
  private probePhase: 'dialing' | 'open' | 'synced' = 'dialing';

  /**
   * How many of the probe's dials in a row produced no open socket. It indexes
   * `MUX_DIAL_PATIENCE` while it is on it and then keeps going: see
   * `probeDialPatience`.
   *
   * It is patience, never measurement: a deadline this client chose is a
   * statement about its own patience and is not evidence about the path. Nothing
   * here is compared with anything, and nothing here reaches a verdict.
   *
   * It is put back to zero by a probe that opens, in `probeTick`, exactly as
   * `noteSocketOpen` does for the link: patience belongs to a run of failures and
   * is never carried into a later one. The other end a run can have, a frame on
   * `/_mux`, needs no reset; the reason is at `onServed`.
   */
  private probeDialRung = 0;

  private readonly releaseUnreachable: () => void;
  private readonly releaseServed: () => void;

  /**
   * Released in `destroy` and nowhere else, deliberately. `fallBack` releases the
   * other three because each of them can still fire afterwards; this one cannot.
   * `noteLegacyEvidence` latches `unsupported` and returns early for ever, so the
   * handler is dispatched at most once per link, and a transport that has fallen
   * back is alive rather than dead: there is nothing being retained.
   *
   * It is released at all because a wiring that rebuilt the transport on a
   * persistent link would otherwise retain one dead transport per rebuild.
   */
  private readonly releaseUnsupported: () => void;

  /** Handlers the plugin registered, re-registered on the transport that wins. */
  private readonly connectedHandlers = new Set<() => void>();
  private releaseConnected: () => void;

  /** Woken when the transport is swapped, so an in-flight `whenSynced` re-asks. */
  private readonly swapWaiters = new Set<() => void>();

  /** The probe's two bounds and its clock, defaulted to the link's own. */
  private readonly probeDialMs: number;
  private readonly probeIdleMs: number;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  constructor(
    private readonly link: MuxLink,
    private readonly doc: Y.Doc,
    private readonly config: LegacyTreeConfig,
    private readonly onLegacy: ((reason: MuxUnsupportedReason) => void) | undefined,
    private readonly makeLegacy: (config: LegacyTreeConfig, doc: Y.Doc) => TreeTransport,
    watch: ProbeWatchConfig,
  ) {
    this.probeDialMs = watch.connectTimeoutMs ?? MUX_CONNECT_TIMEOUT_MS;
    this.probeIdleMs = watch.idleTimeoutMs ?? MUX_IDLE_TIMEOUT_MS;
    this.now = watch.now ?? Date.now;
    this.setTimer = watch.setTimer ?? ((fn, ms): unknown => setTimeout(fn, ms));
    this.clearTimer = watch.clearTimer
      ?? ((handle): void => { clearTimeout(handle as ReturnType<typeof setTimeout>); });
    this.active = new MuxTreeTransport(link, doc, config.room ?? TREE_ROOM);
    this.releaseConnected = this.active.onConnected(() => { this.fireConnected(); });
    this.releaseUnsupported = link.onUnsupported((reason) => { this.fallBack(reason); });
    this.releaseUnreachable = link.onUnreachable((evidence) => { this.decide(evidence); });
    // A frame settles the question the probe was asking, not a socket that merely
    // opened: against a proxy that upgrades `/_mux` and then drops every server
    // frame, keying off the socket would destroy the probe on each redial before
    // it could answer.
    // `probeDialRung` needs no reset here. `MuxLink.reportRoute` opens with
    // `if (this.routeEverServed) return`, and `routeEverServed` is the flag this
    // handler runs behind and that no reconnect clears. So the route that releases
    // the probe can never report again, `decide` is never re-entered, and
    // `startProbe` has no second caller. The only two ways into a probe are the
    // first report of a session, where the rung is already zero, and
    // `replaceProbe`, which is the run the rung is counting.
    this.releaseServed = link.onServed(() => { this.discardProbe(); });
  }

  get synced(): boolean {
    return this.active.synced;
  }

  get connected(): boolean {
    return this.active.connected;
  }

  /**
   * Does the server answer on the per-room route, right now?
   *
   * Two live reads and no memory: a probe exists, and it is synced this instant.
   * A probe whose socket has closed reports `synced` false (y-websocket sets it
   * on both the close and the reconnecting transition), so the answer follows the
   * server rather than trailing it. Once the mux serves a frame, or a verdict
   * lands, the probe is released and this is false because there is nothing left
   * to ask.
   */
  get serverAnswersElsewhere(): boolean {
    return this.probe !== null && this.probe.synced;
  }

  connect(options: { immediate?: boolean } = {}): void {
    this.wantsConnect = true;
    this.active.connect(options);
  }

  /**
   * Survives the switch. A bootstrap that started waiting on the mux while the
   * server was still being classified must not report "the tree never synced":
   * the legacy transport that replaced it is answering the same question, and
   * whatever is left of the deadline belongs to it.
   */
  async whenSynced(ms: number): Promise<boolean> {
    const deadline = Date.now() + ms;
    for (;;) {
      const transport = this.active;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return transport.synced;
      let wake = (): void => undefined;
      const swapped = new Promise<'swapped'>((resolve) => {
        wake = (): void => { resolve('swapped'); };
        this.swapWaiters.add(wake);
      });
      const result = await Promise.race([transport.whenSynced(remaining), swapped]);
      this.swapWaiters.delete(wake);
      if (result !== 'swapped') return result;
      if (this.destroyed) return false;
    }
  }

  onConnected(handler: () => void): () => void {
    this.connectedHandlers.add(handler);
    return () => { this.connectedHandlers.delete(handler); };
  }

  destroy(): void {
    this.destroyed = true;
    this.releaseUnsupported();
    this.releaseUnreachable();
    this.releaseServed();
    this.discardProbe();
    this.releaseConnected();
    this.active.destroy();
    // After `active`, never before. On the `unreachable` path `active` is the
    // adopted probe, and it is holding this object's `Awareness`: destroying the
    // shared one first would pull it out from under a provider that has not shut
    // down yet. Nothing else on this branch owns it, so this is where it ends.
    const awareness = this.probeAwareness;
    this.probeAwareness = null;
    try {
      awareness?.destroy();
    } catch {
      /* already gone */
    }
    this.connectedHandlers.clear();
    this.wakeSwapWaiters();
  }

  /**
   * The mux route has produced nothing, and `MuxLink` says what that looked like.
   *
   * The first report only starts the probe, whatever its evidence: on its own a
   * report says nothing, because a server that is down produces exactly the same
   * one. What the probe answers is the single question `MuxLink` cannot put: does
   * this server answer at all, on the route that has always worked?
   *
   * The answer forks on what ended the dials, not on how long they took.
   * `link.routeRefused` is true only when the path ended them (a 404 at the
   * upgrade, an RST, a refused connection), which is the network saying this
   * route is not served, and is the last thing left that may condemn it.
   * Everything else is a socket that opened and never spoke, which is
   * indistinguishable from a path that is merely slow. There is no fair
   * threshold, so there is no threshold.
   *
   * The verdict needs the two halves to be concurrent, which is what `trigger` is
   * for. A verdict says "the server answers and this path refuses this route":
   * one sentence about one moment. `'refused'` means a refusal was reported just
   * now, and the probe's `synced` is read in the same turn; a verdict taken at any
   * other moment would cash in refusals counted before anybody knew whether the
   * server was even up, and a server that was down when the client started and
   * then came back serving `/_mux` normally would be permanently demoted, with
   * the proxy-blaming notice.
   *
   * Nothing else is decided here. The sentence is read live off
   * `serverAnswersElsewhere` at render time, so it appears the instant the probe
   * syncs and ends the instant the probe stops being synced.
   *
   * The last two guards are belt and braces. `reportRoute` only ever delivers
   * `'refused'` while `routeRefused` holds (the run is what emits it) and only
   * ever delivers `'unanswered'` from a socket that opened, which reset
   * `refusedDials` to zero, so each clause implies the other. Without both, a
   * deaf route would be condemned on the report that is supposed to describe it.
   */
  private decide(trigger: MuxRouteEvidence): void {
    if (this.legacy || this.destroyed) return;
    if (this.probe === null) {
      this.startProbe();
      return;
    }
    if (trigger !== 'refused') return;
    if (!this.probe.synced) return;
    if (!this.link.routeRefused) return;
    this.link.markUnsupported('unreachable');
  }

  /**
   * Bring the per-room route up, and keep it up while the question is open.
   *
   * Its lifetime belongs to the question, not to the report that asked it. A
   * report can be the last one: after refusals build and sync the probe, a dial
   * this client abandoned breaks the run and nothing can report again
   * (`reportRoute`'s two callers are a refusal run and a watchdog on an open
   * socket). A probe tied to the report would then be a live, synced provider
   * nobody owned.
   *
   * It is released by the three things that actually end the question: a frame on
   * `/_mux` (`onServed`), a verdict (`fallBack` adopts it), and `destroy`. Nothing
   * else lets go of it, so no path can strand it, and while it is up it is not an
   * orphan but the evidence the sentence is computed from.
   *
   * The cost: on a route that stays dark this is one held provider on the tree doc
   * for the session.
   *
   * Session-long is not unbounded. A probe stuck on a half-open socket is doing
   * nothing and will never stop, so `armProbeWatch` leaves a probe that answers
   * alone and replaces one that stops being able to answer. Never concluded from:
   * see `replaceProbe`.
   */
  private startProbe(): void {
    const probe = this.makeLegacy(this.legacyConfig(), this.doc);
    this.probe = probe;
    this.releaseProbe = probe.onConnected(() => {
      if (this.destroyed || this.legacy) return;
      // The server is reachable. Give the mux route an immediate attempt rather
      // than letting it sit out a backoff rung and lose by default.
      this.link.connect({ immediate: true });
    });
    this.probePhase = 'dialing';
    this.probeWatchSince = this.now();
    probe.connect();
    // `connect` can fire `onConnected` in this turn, which dials the link, which
    // can reach a verdict, which adopts this probe, so the watch is armed only
    // if the object is still a probe by the time the dial returns.
    if (this.probe === probe) this.armProbeWatch();
  }

  /** The legacy config plus the one `Awareness` every provider here shares. */
  private legacyConfig(): LegacyTreeConfig {
    this.probeAwareness ??= new awarenessProtocol.Awareness(this.doc);
    return { ...this.config, awareness: this.probeAwareness };
  }

  /**
   * Two bounds, read off the only two things a `TreeTransport` shows.
   *
   * A `dialing` probe is one whose socket has not opened: it gets
   * `MUX_CONNECT_TIMEOUT_MS` on `MUX_DIAL_PATIENCE`'s rungs and then on
   * `probeDialPatience`'s doubling, reset by any socket that opens. That is the
   * link's ladder without the link's ceiling. An `open` probe that has not
   * handshaked is `MuxLink`'s deaf socket exactly, and gets the same
   * `MUX_IDLE_TIMEOUT_MS` with no widening at all. A `synced` probe is answering
   * the question it was built to answer and is bounded by nothing: it is the
   * evidence.
   *
   * One poll rather than two armed timers, as `MuxLink.armIdleWatch` does: the
   * phase can change under a timer without anything telling this object
   * (`y-websocket` closes and redials on its own), so a deadline armed for the
   * phase that was true when it was set would be measuring a phase that has since
   * ended. The stamp moves with the phase, so every bound is measured from the
   * moment its own phase began.
   */
  private armProbeWatch(): void {
    this.cancelProbeWatch();
    const bounds = [this.probeDialMs, this.probeIdleMs].filter((ms) => ms > 0);
    if (bounds.length === 0) return;
    const poll = Math.max(250, Math.round(Math.min(...bounds) / 10));
    // Unref'd, as `MuxLink.armIdleTick` is. This re-arms itself for as long as a
    // dark route holds a probe, so it can be the last handle in a process and keep
    // it alive for ever. Obsidian's loop is held open by Obsidian; a test run's is
    // not.
    const handle = this.setTimer(() => { this.probeTick(); }, poll);
    (handle as { unref?: () => void } | null)?.unref?.();
    this.probeWatchHandle = handle;
  }

  private probeTick(): void {
    this.probeWatchHandle = null;
    const probe = this.probe;
    if (this.destroyed || this.legacy || probe === null) return;
    const phase = probe.synced ? 'synced' : probe.connected ? 'open' : 'dialing';
    if (phase !== this.probePhase) {
      this.probePhase = phase;
      this.probeWatchSince = this.now();
      // A socket that opened starts the ladder over, exactly as `noteSocketOpen`
      // does for the link: patience belongs to a run of failures and is never
      // carried into a later one.
      if (phase !== 'dialing') this.probeDialRung = 0;
    }
    const bound = this.boundFor(phase);
    if (bound > 0 && this.now() - this.probeWatchSince >= bound) {
      if (phase === 'dialing') this.probeDialRung += 1;
      this.replaceProbe();
      return;
    }
    this.armProbeWatch();
  }

  /** How long the probe may stay in `phase`. Zero means "as long as it likes". */
  private boundFor(phase: 'dialing' | 'open' | 'synced'): number {
    if (phase === 'synced') return 0;
    if (phase === 'open') return this.probeIdleMs;
    return this.probeDialMs * this.probeDialPatience();
  }

  /**
   * The ladder, continued rather than clamped.
   *
   * The link and the probe do not have the same job. The link bounds its dial so
   * that it can stop waiting and retry; a dial it gives up on costs it a rung of
   * backoff and nothing else, because the route it wants is still there to be
   * dialled again. The probe exists to witness whether the other route answers,
   * and the sentence, the verdict, the notice and the tree itself all rest on a
   * probe that syncs. Clamped like `MUX_DIAL_PATIENCE` (4 s, 8 s, 12 s and then
   * 12 s for ever), a per-room handshake costing more than the top rung could
   * never produce a synced probe at all: behind a proxy that 404s `/_mux` and
   * forwards every other route 13 s late (a tether, a cold-start backend, a
   * captive portal), the tree would never sync, where a plain per-room transport
   * on the same path simply takes 13 s.
   *
   * So the two bounds part company, along the line this file already draws:
   *
   *  * a socket that opened and delivers nothing is positive evidence of
   *    uselessness, and keeps `MUX_IDLE_TIMEOUT_MS` unchanged;
   *  * a dial that has never opened is the absence of evidence, which this file
   *    concludes nothing from, so its bound has no ceiling. A bound is still
   *    needed, because `y-websocket` cannot un-park a socket whose TCP handshake
   *    completed and whose upgrade was never answered; it simply never stops
   *    widening, so a wedged probe is replaced promptly at first and less eagerly
   *    as the evidence for "this path is merely slow" accumulates.
   *
   * The ladder walks `MUX_DIAL_PATIENCE` and then doubles: 4 s, 8 s, 12 s, 24 s,
   * 48 s, 96 s and on. Doubling rather than adding one more rung each time,
   * because the total wait before a path costing D is witnessed is then O(D)
   * rather than O(D² / `MUX_CONNECT_TIMEOUT_MS`): at a 60 s handshake that is
   * the difference between a couple of minutes and most of an hour. No new
   * constant: the shipped rungs are still exactly `MUX_DIAL_PATIENCE`.
   *
   * The multiplier is finite at every rung anything can reach: the rung only
   * advances when a bound has elapsed, so arriving at one whose bound is not a
   * finite number of milliseconds would take longer than every bound before it
   * put together.
   */
  private probeDialPatience(): number {
    const top = MUX_DIAL_PATIENCE.length - 1;
    if (this.probeDialRung <= top) return MUX_DIAL_PATIENCE[this.probeDialRung] ?? 1;
    return (MUX_DIAL_PATIENCE[top] ?? 1) * 2 ** (this.probeDialRung - top);
  }

  /**
   * The probe ran out of its bound: throw it away and build another.
   *
   * A retry, and it may never be anything else. A probe that expired witnessed
   * nothing, and an absence of evidence is what this file refuses to conclude
   * from: `decide` forks on what ended a dial rather than on how long one took.
   * So nothing here reports, records, condemns or calls `markUnsupported`:
   * `serverAnswersElsewhere` simply reads false while there is no synced probe,
   * which is true, and goes true again the moment a replacement answers.
   *
   * The cost: a route that is dark in this particular way builds a provider on
   * the tree doc at 4 s, 8 s, 12 s, 24 s, 48 s, 96 s and on (`MUX_DIAL_PATIENCE`
   * and then `probeDialPatience`'s doubling). About eight in the first ten
   * minutes, and a handful an hour after that. It is churn rather than a leak
   * because of two things, neither of them here: `LegacyTreeTransport.destroy`
   * releases an `Awareness` it built, and `legacyConfig` hands every probe one
   * for the whole session, so the observer y-protocols never unregisters is added
   * once rather than per probe.
   */
  private replaceProbe(): void {
    this.discardProbe();
    if (this.destroyed || this.legacy) return;
    this.startProbe();
  }

  /**
   * The `cancelProbeWatch()` below is redundant today, and it stays.
   *
   * Every path out of here covers it somewhere else: on the rebuild path
   * `startProbe` calls `armProbeWatch`, which cancels the stale handle itself; on
   * the `onServed` and `destroy` paths `probeTick` returns early (`probe === null`,
   * `destroyed`) and does not re-arm, so the stale watch fires once, unref'd, and
   * stops. That is a property of three other methods rather than a guarantee, and
   * what it would leave behind is a live timer holding a reference to a transport
   * this object has let go of.
   */
  private discardProbe(): void {
    this.cancelProbeWatch();
    const probe = this.probe;
    this.probe = null;
    this.releaseProbe?.();
    this.releaseProbe = null;
    if (probe === null || probe === this.active) return;
    try {
      probe.destroy();
    } catch {
      /* already gone */
    }
  }

  private cancelProbeWatch(): void {
    if (this.probeWatchHandle === null) return;
    this.clearTimer(this.probeWatchHandle);
    this.probeWatchHandle = null;
  }

  private fallBack(reason: MuxUnsupportedReason): void {
    if (this.legacy || this.destroyed) return;
    this.legacy = true;
    this.releaseUnreachable();
    this.releaseServed();
    this.releaseConnected();
    // Adopt the probe rather than build a second provider. Two of them on one
    // `Y.Doc` is not a correctness problem (Yjs converges), but it is two
    // sockets, two handshakes and two things to tear down for one job.
    //
    // The watch goes first. An adopted probe stops being a probe: it is the
    // transport now, its lifetime is the session's, and replacing it under the
    // plugin would destroy the tree's own connection. `probeTick` also returns
    // early once `legacy` is set, so this line is redundant today; it stays
    // because a timer still polling a transport that has been handed to the
    // plugin must not exist, and that early return is a property of another
    // method rather than a guarantee of this one.
    this.cancelProbeWatch();
    const adopted = this.probe;
    this.probe = null;
    this.releaseProbe?.();
    this.releaseProbe = null;
    this.active.destroy();
    this.active = adopted ?? this.makeLegacy(this.legacyConfig(), this.doc);
    this.releaseConnected = this.active.onConnected(() => { this.fireConnected(); });
    if (this.wantsConnect) this.active.connect();
    this.wakeSwapWaiters();
    this.onLegacy?.(reason);
    // The transition the adopted probe already made, delivered by hand.
    // `onConnected` fires on a transition into connected, and on the `unreachable`
    // path the adopted probe is by construction already connected: that is the
    // premise of the verdict. So the handler registered above would never see
    // anything, and `Bootstrap.onReconnect` is both the reconnect pass and the
    // only exit from read-only: a client that had gone read-only before the swap
    // would stay there against a server that was answering.
    //
    // Every path into read-only needs an exit, and the exit has to be reachable
    // from the state the path actually produces.
    if (this.active.connected) this.fireConnected();
  }

  private fireConnected(): void {
    for (const handler of [...this.connectedHandlers]) {
      try {
        handler();
      } catch (err) {
        console.error('[ShadowLink] a tree reconnect handler threw', err);
      }
    }
  }

  private wakeSwapWaiters(): void {
    for (const wake of [...this.swapWaiters]) wake();
  }
}
