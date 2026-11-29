// src/sync/LegacyTreeTransport.test.ts
//
// The removal-scheduled bridge to servers that predate the mux.
//
// What is worth testing about a thing scheduled for deletion is the two ways it
// can hurt somebody before it goes:
//
//  * it fires when it should not: a flaky reconnect against a good server tears
//    the whole topology down and tells the user their server is old;
//  * it fires when it should and the plugin does not notice: `Bootstrap` is
//    already inside `connectTree` awaiting a transport that is being replaced
//    under it, so a wait that does not survive the swap reports "the tree never
//    synced", and since the plugin never acts on an unsynced tree it then seeds
//    nothing at all against a server that works and is merely old.
//
// The shipped switcher is what runs here; only the legacy constructor is
// injected, because a `WebsocketProvider` dials a socket in its constructor. The
// real old-server proof runs against a real pre-mux server process in the
// structural suite.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';

import { FakeMux } from './fakes.ts';
import {
  MuxLink, encodeMuxFrame, type MuxSocket, type MuxUnsupportedReason,
} from './MuxLink.ts';
import {
  LEGACY_SERVER_NOTICE, MUX_UNREACHABLE_NOTICE, legacyNoticeFor, openTreeTransport,
  type RouteWitness,
} from './LegacyTreeTransport.ts';
import { TREE_ROOM, type TreeTransport } from './TreeTransport.ts';
import { routeUnserved } from '../ui/format.ts';

/**
 * The sentence, composed the way `main.ts` composes it, at this instant: from
 * the bridge's live probe and the link's own counters, as the status bar does on
 * every poll. There is no stored answer to read back.
 */
function saysUnserved(witness: RouteWitness, link: MuxLink): boolean {
  return routeUnserved({
    serverAnswersElsewhere: witness.serverAnswersElsewhere,
    framesIn: link.stats.framesIn,
    framesOut: link.stats.framesOut,
    condemned: link.unsupportedReason !== null,
  });
}

// ---------------------------------------------------------------- fixtures

const CONFIG = { serverUrl: 'ws://host:1234', serverKey: 'sk', workspaceId: 'ws-1' };

/** Today's topology, without the socket. Only its lifecycle is under test. */
class StubLegacy implements TreeTransport {
  synced = false;
  connected = false;
  connects = 0;
  destroyed = false;
  private readonly handlers = new Set<() => void>();
  private readonly waiters = new Set<(value: boolean) => void>();

  connect(): void { this.connects += 1; }

  whenSynced(ms: number): Promise<boolean> {
    if (this.synced) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const settle = (value: boolean): void => {
        this.waiters.delete(settle);
        clearTimeout(timer);
        resolve(value);
      };
      this.waiters.add(settle);
      const timer = setTimeout(() => settle(this.synced), ms);
      // Unref'd, so a wait that is never answered cannot hold the test process
      // open after its assertions are done.
      (timer as unknown as { unref?: () => void }).unref?.();
    });
  }

  onConnected(handler: () => void): () => void {
    this.handlers.add(handler);
    return () => { this.handlers.delete(handler); };
  }

  destroy(): void { this.destroyed = true; }

  /** The legacy socket completing its own handshake. */
  arrive(): void {
    this.synced = true;
    this.connected = true;
    for (const settle of [...this.waiters]) settle(true);
    for (const handler of [...this.handlers]) handler();
  }

  /**
   * Its window elapsing with no handshake — the per-room route not answering
   * either, which is what a stopped server looks like from the bridge.
   */
  giveUp(): void {
    for (const settle of [...this.waiters]) settle(false);
  }

  /**
   * The socket under a probe that had synced closing: a killed server, a dropped
   * Wi-Fi association, a firewall DROP, a laptop lid.
   *
   * The real provider does this by itself: `y-websocket` clears `synced` in its
   * close handler and again on the reconnecting transition, so the bridge needs
   * no notification and the next render computes a different value.
   */
  goDark(): void {
    this.synced = false;
    this.connected = false;
  }

  /**
   * The socket open and the handshake never completing: a deaf per-room route,
   * the probe's version of the failure `MUX_IDLE_TIMEOUT_MS` exists for.
   *
   * It fires `onConnected`, because the socket did open; what never arrives is
   * the sync, the only thing that lets the probe answer.
   */
  openOnly(): void {
    this.connected = true;
    for (const handler of [...this.handlers]) handler();
  }

  /**
   * Synced, without the `status: connected` transition: the probe answering and
   * nothing else happening.
   *
   * `arrive()` fires the bridge's own `onConnected`, which calls
   * `link.connect({ immediate: true })` and can produce a fresh refused dial in
   * the same synchronous turn, so a test using it cannot tell a verdict reached
   * from that refusal apart from one reached by the probe's answer alone.
   */
  syncOnly(): void {
    this.synced = true;
    this.connected = true;
    for (const settle of [...this.waiters]) settle(true);
  }
}

interface Harness {
  transport: TreeTransport & RouteWitness;
  mux: FakeMux;
  link: MuxLink;
  legacy: StubLegacy;
  notices: MuxUnsupportedReason[];
  dispose(): void;
}

/**
 * The shipped `openTreeTransport`, over a `FakeMux` that is either a current
 * server or one from before the mux. With the old one, the verdict comes from
 * `MuxLink`'s real detector reading the bytes an old server sends.
 */
function harness({ legacy = false } = {}): Harness {
  const mux = new FakeMux(legacy ? { legacy: true } : {});
  const doc = new Y.Doc();
  const link = new MuxLink({
    ...CONFIG,
    openSocket: mux.openSocket,
    setTimer: () => 1,
    clearTimer: () => undefined,
  });
  const stub = new StubLegacy();
  const notices: MuxUnsupportedReason[] = [];
  const transport = openTreeTransport(
    link, doc, CONFIG, (reason) => notices.push(reason), () => stub,
  );
  return {
    transport,
    mux,
    link,
    legacy: stub,
    notices,
    dispose: () => { transport.destroy(); link.destroy(); doc.destroy(); },
  };
}

/**
 * `node:test`'s file-level `after`, reached off the `test` function itself.
 *
 * Not an import: this repo pins `@types/node` at 16, which predates the `after`
 * export, so `import { after }` fails to type-check against a runtime that has
 * it. Node hangs `after`, `before`, `describe` and `it` off the exported `test`,
 * so this is the same hook.
 */
const afterAll = (test as unknown as { after: (fn: () => void) => void }).after;

/** One microtask: what a deferred socket needs to open and greet. */
const settle = (): Promise<void> => Promise.resolve();

// ---------------------------------------------------------------- the good case

test('the tree starts on the mux and stays there against a server that speaks it', () => {
  const h = harness();
  h.transport.connect();
  assert.equal(h.link.connected, true);
  assert.equal(h.transport.synced, true, 'the tree never synced over the mux');
  assert.equal(h.legacy.connects, 0, 'a good server was given the legacy transport anyway');
  assert.deepEqual(h.notices, [], 'the user was told their server is old when it is not');
  assert.equal(h.mux.sockets.length, 1, 'the tree opened more than one socket');
  h.dispose();
});

test('the tree room really is on the link — one socket, one room, this slice', () => {
  const h = harness();
  h.transport.connect();
  assert.deepEqual(h.link.roomNames(), ['_tree']);
  assert.deepEqual(h.mux.sockets[0].openRooms(), ['_tree']);
  h.dispose();
});

// ---------------------------------------------------------------- the switch

test('an old server switches the tree to today\'s topology, and says so once', async () => {
  const h = harness({ legacy: true });
  h.transport.connect();
  await settle();

  assert.deepEqual(h.notices, ['not-a-frame'], 'the user was never told');
  assert.equal(h.legacy.connects, 1, 'the legacy transport was never connected');
  h.dispose();
});

test('a second hostile message after the switch changes nothing', async () => {
  const h = harness({ legacy: true });
  h.transport.connect();
  await settle();
  h.mux.sockets[0].onmessage?.({ data: Uint8Array.from([0xff, 0xff]) });
  assert.deepEqual(h.notices, ['not-a-frame']);
  assert.equal(h.legacy.connects, 1);
  h.dispose();
});

test('the mux room is released by the switch — nothing keeps two transports alive', async () => {
  const h = harness({ legacy: true });
  h.transport.connect();
  assert.equal(h.link.roomCount, 1, 'the tree room was never subscribed');
  await settle();
  assert.equal(h.link.roomCount, 0, 'the mux room survived the switch to legacy');
  h.dispose();
});

test('a switch that lands BEFORE connect does not dial anything unasked', async () => {
  const h = harness({ legacy: true });
  // The link is dialled by `MuxLink` itself only on `connect()`, so provoke the
  // verdict without the plugin having asked for a connection yet.
  h.link.connect();
  await settle();
  assert.equal(h.legacy.connects, 0, 'a transport nobody asked to connect dialled anyway');

  h.transport.connect();
  assert.equal(h.legacy.connects, 1);
  h.dispose();
});

test('a wait in flight SURVIVES the switch — Bootstrap is already inside connectTree', async () => {
  const h = harness({ legacy: true });
  h.transport.connect();
  // The socket has not opened yet (a legacy fake opens on a later turn), so this
  // wait is genuinely pending when the verdict lands.
  const pending = h.transport.whenSynced(2_000);
  await settle();
  assert.deepEqual(h.notices, ['not-a-frame'], 'the switch did not happen');
  h.legacy.arrive();
  assert.equal(await pending, true, 'a wait that spanned the switch reported a failure');
  h.dispose();
});

test('a wait that spans the switch still honours its own deadline', async () => {
  const h = harness({ legacy: true });
  h.transport.connect();
  const started = Date.now();
  const pending = h.transport.whenSynced(120);
  await settle();
  assert.equal(await pending, false, 'a transport nobody answered reported a sync');
  assert.equal(Date.now() - started < 1_500, true, 'the deadline was restarted by the switch');
  h.dispose();
});

test('the reconnect subscription follows the switch, so onReconnect still fires', async () => {
  const h = harness({ legacy: true });
  let reconnects = 0;
  h.transport.onConnected(() => { reconnects += 1; });
  h.transport.connect();
  await settle();
  const before = reconnects;
  h.legacy.arrive();
  assert.equal(
    reconnects, before + 1,
    'the plugin\'s reconnect handler was left on the transport that was thrown away',
  );
  h.dispose();
});

test('destroy releases whichever transport is active', async () => {
  const h = harness({ legacy: true });
  h.transport.connect();
  await settle();
  h.transport.destroy();
  assert.equal(h.legacy.destroyed, true, 'the legacy transport was leaked');
  h.link.destroy();
});

test('a destroyed transport cannot be switched afterwards', async () => {
  const h = harness({ legacy: true });
  h.transport.connect();
  h.transport.destroy();
  await settle();
  assert.equal(h.legacy.connects, 0, 'a torn-down transport still built a legacy one');
  h.link.destroy();
});

// ---------------------------------------------------------------- the notice

test('the notice says what the user can act on, and never names an endpoint', () => {
  assert.match(LEGACY_SERVER_NOTICE, /older than this plugin/);
  assert.match(LEGACY_SERVER_NOTICE, /until you open them/);
  // "_mux" is not something a self-hoster can act on, and naming it would date
  // the message the moment the route is renamed.
  assert.equal(LEGACY_SERVER_NOTICE.includes('_mux'), false);
});

// ---------------------------------------------------------------- removability

test('the bridge is ONE file, and the permanent transport names nothing legacy', async () => {
  // A removal-scheduled bridge, not a second supported mode. The test of that is
  // mechanical: nothing permanent may name it, or the deletion becomes an
  // untangling.
  const { readFileSync } = await import('node:fs');
  const read = (rel: string): string => readFileSync(new URL(rel, import.meta.url), 'utf8');

  // What matters is what would fail to compile, so the check is on import
  // specifiers rather than on prose: a comment may name the bridge.
  const imports = (source: string): string[] => [
    ...source.matchAll(/\bfrom\s*['"]([^'"]+)['"]/g),
  ].map((m) => m[1]);

  for (const permanent of ['./MuxLink.ts', './MuxRoom.ts', './TreeTransport.ts']) {
    const source = read(permanent);
    for (const spec of imports(source)) {
      assert.equal(
        spec.includes('LegacyTreeTransport'), false,
        `${permanent} imports the bridge, so deleting the bridge would not compile`,
      );
      assert.equal(
        spec === 'y-websocket', false,
        `${permanent} imports y-websocket — the mux path must not construct a provider`,
      );
    }
  }

  // The entry point names the bridge module exactly once: the import.
  const main = read('../../main.ts');
  const mentions = main.split('./src/sync/LegacyTreeTransport').length - 1;
  assert.equal(mentions, 1, `main.ts imports the bridge ${mentions} times, expected 1`);
  assert.equal(main.includes('openTreeTransport('), true, 'main.ts no longer uses the factory');
  assert.equal(
    main.includes('new WebsocketProvider('), false,
    'main.ts constructs a provider directly; the tree\'s belongs to the bridge',
  );
});

// ---------------------------------------------------------------- the route that will not open

/**
 * A harness whose ladder can be walked, and which hands out a fresh legacy
 * transport each time the switcher asks for one, because the probe and the
 * transport that eventually wins are separate requests to the same constructor.
 */
function unreachableHarness({ connectTimeoutMs = 0, hang = false } = {}): {
  transport: TreeTransport & RouteWitness;
  mux: FakeMux;
  link: MuxLink;
  made: StubLegacy[];
  notices: MuxUnsupportedReason[];
  fire: () => void;
  dispose(): void;
} {
  const mux = new FakeMux();
  const doc = new Y.Doc();
  const timers: Array<{ fn: () => void } | undefined> = [];
  const link = new MuxLink({
    ...CONFIG,
    // `hang` is the other shape of a route that produces nothing:
    // `FakeMux.refuseConnect` throws, which is the path saying no, while this
    // accepts the connection and never finishes it. That is a black-holed
    // upgrade, and exactly what an arbitrarily slow path looks like until it opens.
    openSocket: hang
      ? (): MuxSocket => ({
        readyState: 0,
        bufferedAmount: 0,
        send: () => undefined,
        close: () => undefined,
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
      })
      : mux.openSocket,
    idleTimeoutMs: 0,
    connectTimeoutMs,
    unreachableDials: 2,
    random: () => 0.5,
    setTimer: (fn) => { timers.push({ fn }); return timers.length - 1; },
    clearTimer: (handle) => { timers[handle as number] = undefined; },
  });
  const made: StubLegacy[] = [];
  const notices: MuxUnsupportedReason[] = [];
  const transport = openTreeTransport(
    link, doc, CONFIG, (reason) => notices.push(reason),
    () => { const stub = new StubLegacy(); made.push(stub); return stub; },
  );
  const fire = (): void => {
    const due = timers.splice(0).filter((t) => t !== undefined);
    for (const timer of due) timer.fn();
  };
  return {
    transport, mux, link, made, notices, fire,
    dispose: () => { transport.destroy(); link.destroy(); doc.destroy(); },
  };
}

test('a route that will not OPEN falls back once the per-room route is proved to work', () => {
  // Every other route into the verdict needs a socket that opened, so without
  // this path a `/_mux` upgrade refused with a 404 reaches no verdict, no notice
  // and a link dialling for ever, while a per-room client on the same path syncs.
  const h = unreachableHarness();
  // Refused from the first dial, which is what a 404 on `/_mux` is: the route has
  // never served this link, so failed dials are still reportable evidence.
  h.mux.refuseConnect = true;
  h.transport.connect();                         // a first dial fails: not evidence yet
  h.fire();                                      // and a second: evidence, not a verdict

  assert.equal(h.made.length, 1, 'the per-room route was never tried');
  assert.equal(h.link.unsupportedReason, null,
    'failed dials condemned the route before anything had been proved');
  assert.deepEqual(h.notices, [], 'the user was told something before it was known');

  // The per-room route works. That is the other half of the evidence.
  h.made[0]?.arrive();
  h.fire();                                      // and the mux still will not open

  assert.equal(h.link.unsupportedReason, 'unreachable');
  assert.deepEqual(h.notices, ['unreachable']);
  assert.equal(h.transport.synced, true, 'the tree did not end up on the route that works');
  assert.equal(h.made.length, 1, 'the probe was thrown away and a second one built');
  assert.equal(h.made[0]?.destroyed, false, 'the transport that won was destroyed');
  h.dispose();
});

test('the adopted probe delivers the connected transition it was already past', () => {
  // This is the only exit from read-only. `main.ts` registers `onConnected` ->
  // `Bootstrap.onReconnect`, which is both the reconnect pass and the one thing
  // that clears `_readOnlyReason`. On the `unreachable` path the adopted probe is
  // already connected, which is the premise of the verdict, so a handler
  // registered after the swap sees nothing at all.
  const h = unreachableHarness();
  let fires = 0;
  h.transport.onConnected(() => { fires += 1; });
  h.mux.refuseConnect = true;
  h.transport.connect();
  h.fire();
  assert.equal(fires, 0, 'something fired before there was anything to fire about');

  h.made[0]?.arrive();
  h.fire();
  assert.equal(h.link.unsupportedReason, 'unreachable', 'the verdict never happened');
  assert.equal(fires, 1, 'the swap left the session with no exit from read-only');
  assert.equal(h.transport.connected, true);
  h.dispose();
});

test('a route that already served this link is never demoted, and no probe is built', () => {
  // The same rule from the other side. `unreachable` needs failed dials, and an
  // outage, a slept radio or a proxy restart produce exactly those on a route
  // that works, so counting them on a route that has served would demote a
  // working session permanently.
  const h = unreachableHarness();
  h.transport.connect();
  assert.equal(h.link.everServed, true, 'the mux route never worked in the first place');

  h.mux.refuseConnect = true;
  h.mux.dropSockets();
  for (let i = 0; i < 8; i += 1) h.fire();

  assert.ok(h.link.stats.dialsFailed >= 2, 'no dial actually failed');
  assert.equal(h.made.length, 0, 'a probe was built against a route that had worked');
  assert.equal(h.link.unsupportedReason, null, 'an outage demoted a working route');
  assert.deepEqual(h.notices, []);
  h.dispose();
});

test('a dial NOBODY refused is never a verdict, however many of them there are', () => {
  // No deadline can tell a slow mux dial from a black-holed one: on a
  // variable-latency path the mux's dial and the probe's are two samples from the
  // same distribution, so any bound comparing them sometimes yields a permanent
  // false `unreachable` against a server serving `/_mux` normally.
  //
  // Here every dial hangs, which is what a black-holed upgrade and an arbitrarily
  // slow path both look like from inside. No number of them may condemn anything.
  const h = unreachableHarness({ connectTimeoutMs: 40, hang: true });
  h.transport.connect();
  for (let i = 0; i < 6; i += 1) h.fire();

  assert.ok(h.link.stats.dialsAbandoned >= 2, 'no dial actually ran out of time');
  assert.equal(h.link.stats.dialsRefused, 0, 'the hanging dial was read as a refusal');
  // And it reaches nothing at all, not a verdict and not a sentence: an abandoned
  // dial has no socket, no frame and no byte behind it, and a healthy server
  // behind a proxy that merely delays each connection produces exactly this. The
  // cost: a black-holed upgrade says only what is true of it, that this device
  // could not reach the workspace.
  assert.equal(h.made.length, 0,
    'the client\'s own deadline sent the bridge looking for something to say');
  assert.equal(saysUnserved(h.transport, h.link), false,
    'a deadline produced a sentence about the route');
  assert.equal(h.link.unsupportedReason, null, 'a stopwatch condemned the route after all');
  assert.deepEqual(h.notices, [], 'the user was told their server was wrong');
  h.dispose();
});

/**
 * A route that upgrades and then says nothing: the socket opens at once and is
 * deaf for ever, the clock is ours, and `refuse` flips the path to ending every
 * dial, which is what a proxy reload, or a server that has stopped, looks like
 * from in here.
 *
 * This is the shape the sentence is built for: a socket that opened and carried
 * frames out is something that happened, where a dial that never opened is only
 * a deadline.
 */
function deafHarness({ hold = false } = {}): {
  transport: TreeTransport & RouteWitness;
  link: MuxLink;
  made: StubLegacy[];
  notices: MuxUnsupportedReason[];
  sockets: MuxSocket[];
  refuse(value: boolean): void;
  run(cycles: number): void;
  dispose(): void;
} {
  const clock = { t: 0 };
  const timers: Array<{ fn: () => void; ms: number } | undefined> = [];
  const sockets: MuxSocket[] = [];
  let refusing = false;
  const link = new MuxLink({
    ...CONFIG,
    openSocket: (): MuxSocket => {
      if (refusing) throw new Error('the path ended this dial');
      const socket: MuxSocket = {
        // `hold` is the black hole, a different shape from `refusing`: the TCP
        // connection is accepted and the upgrade never answered, so the socket
        // sits in CONNECTING until this client's own deadline ends it. No frame
        // goes out, nothing is refused, and nothing the path did is observable.
        readyState: hold ? 0 : 1,                  // OPEN at once unless held, deaf for ever
        bufferedAmount: 0,
        send: () => undefined,
        close: (): void => {
          (socket as { readyState: number }).readyState = 3;
          socket.onclose?.({});
        },
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
      };
      sockets.push(socket);
      return socket;
    },
    connectTimeoutMs: hold ? 4_000 : 0,
    idleTimeoutMs: 30_000,
    unreachableDials: 2,
    random: () => 0.5,
    now: () => clock.t,
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length - 1; },
    clearTimer: (handle) => { timers[handle as number] = undefined; },
  });
  const made: StubLegacy[] = [];
  const doc = new Y.Doc();
  const notices: MuxUnsupportedReason[] = [];
  const transport = openTreeTransport(
    link, doc, CONFIG, (reason) => notices.push(reason),
    () => { const stub = new StubLegacy(); made.push(stub); return stub; },
  );
  return {
    transport, link, made, notices, sockets,
    refuse: (value: boolean): void => { refusing = value; },
    run: (cycles: number): void => {
      for (let i = 0; i < cycles; i += 1) {
        clock.t += 3_000;
        for (const timer of timers.splice(0).filter((t) => t !== undefined)) timer.fn();
      }
    },
    dispose: (): void => { transport.destroy(); link.destroy(); doc.destroy(); },
  };
}

test('what a route producing nothing gets instead is the truth, and one probe', () => {
  // A proxy that upgrades `/_mux` and drops every server frame gives no verdict.
  // What the user gets instead is a probe and what it measures, inferring
  // nothing, rather than "could not reach the workspace" against a server that
  // answers on the per-room route.
  const h = deafHarness();
  h.transport.connect();
  assert.ok(h.link.stats.framesOut > 0, 'the room never asked the route for anything');
  h.run(11);                                     // one full idle cycle of silence
  assert.equal(h.link.stats.idleClosures, 1, 'the deaf socket was never closed');
  assert.equal(h.made.length, 1, 'a deaf route was never even looked into');
  assert.equal(saysUnserved(h.transport, h.link), false,
    'the sentence was said before the probe had answered anything');

  h.made[0]?.syncOnly();                         // the server does answer, elsewhere

  // The sentence is true in the same turn, with nothing re-entering and nothing
  // recorded.
  assert.equal(saysUnserved(h.transport, h.link), true,
    'the one thing measurement establishes here was never said');
  assert.equal(h.link.unsupportedReason, null, 'a fact was allowed to become a verdict');
  assert.deepEqual(h.notices, []);

  // And the probe is kept: it is the evidence, so throwing it away would throw
  // the sentence away with it.
  assert.equal(h.made[0]?.destroyed, false,
    'the evidence the sentence is computed from was destroyed');
  h.dispose();
});

test('the sentence is not remembered, so it does not have to be re-earned', () => {
  // Nothing expires: the probe stays up and the sentence is read off it. An
  // answer that expired would make every report build a fresh
  // `WebsocketProvider` on the tree doc, one per `MUX_IDLE_TIMEOUT_MS` on any
  // dark route; this way a route dark for an hour costs one provider, not 120.
  const h = deafHarness();
  h.transport.connect();
  h.run(11);
  h.made[0]?.syncOnly();
  assert.equal(saysUnserved(h.transport, h.link), true);

  h.run(44);                                     // four more cycles of the same silence
  assert.ok(h.link.stats.idleClosures >= 3, 'the watchdog stopped closing deaf sockets');
  assert.equal(h.made.length, 1,
    `a dark route built ${h.made.length} providers on the tree doc for one question`);
  assert.equal(saysUnserved(h.transport, h.link), true,
    'the sentence lapsed on a route that was still exactly as dark');
  h.dispose();
});

test('the probe does not outlive the transport that owns it', () => {
  // The probe is held, so the three places that end the question have to be the
  // three places that let it go, and `destroy` is the one no shape of the network
  // reaches. Without it a live `WebsocketProvider` and its socket outlive a
  // disposed runtime whenever the plugin is disabled, reloaded or has its share
  // reconfigured, which is the ordinary case.
  const h = deafHarness();
  h.transport.connect();
  h.run(11);
  h.made[0]?.syncOnly();
  assert.equal(saysUnserved(h.transport, h.link), true, 'no probe was ever built to leak');

  h.transport.destroy();
  assert.equal(h.made[0]?.destroyed, true,
    'the probe kept its socket open after the transport holding it was disposed');
  assert.equal(h.transport.serverAnswersElsewhere, false,
    'a destroyed transport still claimed to be watching the server answer');
  h.link.destroy();
});

test('a probe that stops answering ends the sentence, with nothing retracting it', () => {
  // Any retraction would need the link to still be talking: a frame needs a
  // socket, a refused dial needs the path to reject, a condemnation needs a
  // verdict, a re-probe needs a report. A path that drops (a firewall DROP rule,
  // a drained load balancer, a dead VPN, a killed server behind any of them) does
  // none of those, and the bar would go on claiming the server answers.
  //
  // So nothing retracts, because nothing is remembered. The probe's socket
  // closes, `synced` goes false (y-websocket does that itself), and the next
  // render computes a different value. No report, dial or handler is involved,
  // so no shape can be missed.
  const h = deafHarness();
  h.transport.connect();
  h.run(11);
  h.made[0]?.syncOnly();
  assert.equal(saysUnserved(h.transport, h.link), true);
  const refusedBefore = h.link.stats.dialsRefused;
  const closuresBefore = h.link.stats.idleClosures;

  h.made[0]?.goDark();                           // the server, or the path to it, is gone

  assert.equal(saysUnserved(h.transport, h.link), false,
    'the claim outlived the probe it was computed from');
  assert.equal(h.link.stats.dialsRefused, refusedBefore,
    'the sentence needed a refused dial to end, which a dark path never produces');
  assert.equal(h.link.stats.idleClosures, closuresBefore,
    'the sentence needed another liveness cycle, which a closed socket never produces');
  assert.equal(h.link.unsupportedReason, null, 'a value going false became a verdict');
  assert.deepEqual(h.notices, []);

  // And it comes back by itself when the probe does, with nothing re-establishing
  // it: the same three reads, a different answer.
  h.made[0]?.syncOnly();
  assert.equal(saysUnserved(h.transport, h.link), true,
    'a sentence that had stopped being true could never become true again');
  h.dispose();
});

test('a refused dial does not have to end the sentence, and the server dying does', () => {
  // A refused dial is only one of the several shapes that end a server's life.
  // What covers all of them is that the probe rides the same path: a server that
  // is gone stops answering it, whether the path RSTs, 404s or swallows the packet.
  const h = deafHarness();
  h.transport.connect();
  h.run(11);
  h.made[0]?.syncOnly();
  assert.equal(saysUnserved(h.transport, h.link), true);

  h.refuse(true);                                // the path starts refusing every dial
  h.made[0]?.goDark();                           // and the probe on it stops answering
  h.run(14);

  assert.ok(h.link.stats.dialsRefused >= 1, 'no dial was actually refused');
  assert.equal(saysUnserved(h.transport, h.link), false,
    'the bar went on claiming the server answers after everything said otherwise');
  assert.equal(h.link.unsupportedReason, null,
    'a server that is merely gone was condemned as a blocked route');
  assert.deepEqual(h.notices, []);
  h.dispose();
});

test('a route that went deaf and is THEN refused still reaches the verdict', () => {
  // A proxy that upgrades `/_mux` and swallows every server frame, then reloads
  // into 404-ing it and RSTs the live pairs, which is what a proxy reload does.
  // The probe's earlier answer must not latch the bridge shut: nothing may become
  // unreachable for a session because of the order two shapes arrived in.
  const h = deafHarness();
  h.transport.connect();
  h.run(11);
  h.made[0]?.syncOnly();
  assert.equal(saysUnserved(h.transport, h.link), true, 'the deaf phase never reported at all');

  h.refuse(true);                                // the proxy is reloaded: 404 and RST
  h.run(14);                                     // the deaf socket closes and the dials fail

  assert.ok(h.link.routeRefused, 'a run of refusals was not recognised as one');
  assert.equal(h.link.unsupportedReason, 'unreachable',
    'the bridge was latched shut by its own earlier answer');
  assert.deepEqual(h.notices, ['unreachable']);
  assert.equal(h.made.length, 1, 'the verdict needed a second provider to reach');
  assert.equal(h.transport.synced, true, 'the tree did not end up on the route that works');
  assert.equal(saysUnserved(h.transport, h.link), false,
    'a session that had already fallen back was told nothing was syncing');
  h.dispose();
});

test('a refusal run that breaks with no socket ever opening still says something', () => {
  // A proxy that 404s the first `/_mux` upgrades and then black-holes every one
  // after: a backend that is down when the client starts and then comes up
  // listening but not yet answering upgrades, or the slow proxy INSTALL.md sends
  // self-hosters to. Two refusals build the probe, the probe answers, and the run
  // is then broken by a dial this client abandoned. `reportRoute`'s only two
  // callers are a refusal run and a watchdog on an open socket, and neither
  // happens again, so nothing re-enters the decision.
  //
  // Nothing needs to. The probe's lifetime belongs to the question rather than to
  // the report that asked it, so it is still up; and the sentence is computed
  // rather than recorded, so it is true the moment the probe is. That puts the
  // lever in front of a user who is otherwise stuck.
  const h = deafHarness({ hold: true });
  h.transport.connect();

  h.refuse(true);
  h.run(8);                                      // the run of refusals, and the probe
  assert.equal(h.made.length, 1, 'the bridge never went to look');
  assert.equal(h.link.routeRefused, true, 'a run of refusals was not recognised as one');
  h.made[0]?.syncOnly();                         // the server answers on the per-room route

  h.refuse(false);                               // the path stops refusing and starts hanging
  h.run(10);                                     // every dial from here is abandoned

  assert.ok(h.link.stats.dialsAbandoned >= 1, 'no dial was actually abandoned');
  assert.equal(h.link.routeRefused, false, 'the abandoned dial did not break the run');
  assert.equal(h.link.stats.framesOut, 0,
    'a socket carried something, so this is not the shape under test');
  assert.equal(h.link.unsupportedReason, null,
    'a black hole was condemned on refusals gathered before it started');

  // The session is not silent and the provider is not an orphan: it is the
  // evidence, and the sentence it supports names the one lever the user has.
  assert.equal(saysUnserved(h.transport, h.link), true,
    'the session was left with no conclusion of any kind');
  assert.equal(h.made[0]?.destroyed, false, 'the evidence was thrown away');
  assert.equal(h.made.length, 1, 'the stranded probe was joined by a second one');
  h.dispose();
});

test('a socket that OPENS but never speaks does not settle the probe\'s question', () => {
  // An open socket settles nothing here; a frame does. Behind a proxy that
  // upgrades `/_mux` and drops every server frame the socket reopens on every
  // redial, and releasing the probe on each open would destroy it before it could
  // answer and build a fresh `WebsocketProvider` in its place for ever.
  const h = deafHarness();
  h.transport.connect();
  h.run(11);                                     // one full idle cycle of silence

  assert.equal(h.link.stats.idleClosures, 1, 'the deaf socket was never closed');
  assert.equal(h.made.length, 1, 'a deaf route was never even looked into');
  assert.ok(h.sockets.length >= 2, 'the ladder never redialled');
  assert.equal(h.made[0]?.destroyed, false,
    'a socket that merely opened threw the probe away before it could answer');
  h.dispose();
});

test('a REFUSED route still reaches the verdict, and that is the only thing that does', () => {
  // `refuseConnect` throws, which is the path saying no, and that is the only
  // evidence this demotion may rest on. It is also what the structural case 80f
  // in `server/test/harness/muxtree.mjs` drives against a real 404-ing proxy.
  const refused = unreachableHarness();
  refused.mux.refuseConnect = true;
  refused.transport.connect();
  refused.fire();
  refused.made[0]?.arrive();
  refused.fire();
  assert.equal(refused.link.routeRefused, true, 'a run of refusals was not recognised as one');
  assert.equal(refused.link.unsupportedReason, 'unreachable');
  assert.deepEqual(refused.notices, ['unreachable']);
  assert.equal(saysUnserved(refused.transport, refused.link), false,
    'a route with a verdict also got the sentence for routes without one');
  refused.dispose();
});

test('a server that is merely DOWN is not demoted — the per-room route fails too', () => {
  // The reason `MuxLink` reports rather than concludes: a browser `WebSocket`
  // reports a refused upgrade and a dead server as the same bare close, on
  // purpose, so a link that fell back on failed dials alone would demote a whole
  // session every time a server restarted.
  // Bootstrapped while the server is down, so the mux route has never served this
  // link and its failed dials are still reportable evidence. That is the harder
  // half: once the route has served, nothing is reported at all.
  const h = unreachableHarness();
  h.mux.refuseConnect = true;
  h.transport.connect();
  h.fire();
  assert.equal(h.made.length, 1, 'the per-room route was never tried');

  // The probe cannot sync either: nothing is listening.
  for (let i = 0; i < 4; i++) h.fire();
  assert.equal(h.link.unsupportedReason, null, 'a server that is down was called incompatible');
  assert.deepEqual(h.notices, []);

  // The server comes back, on both routes.
  h.mux.refuseConnect = false;
  h.fire();
  assert.equal(h.link.connected, true, 'the ladder never brought the link back');
  assert.equal(h.link.unsupportedReason, null);
  assert.equal(h.made[0]?.destroyed, true, 'the probe was left running beside a working mux');
  assert.deepEqual(h.notices, [], 'an ordinary outage told the user their server is wrong');
  h.dispose();
});

test('the refused branch keeps its probe, so the next refusal has something to decide with',
  async () => {
    // A verdict needs a refusal reported while the probe is answering. The
    // probe's answer alone may not condemn the route, because every refusal
    // behind it was counted before anyone knew the server was up. But letting
    // the probe go at that point means the next refusal arrives with nothing
    // synced to weigh it against, so the bridge builds another provider, which
    // answers and is let go again: a provider per refused dial, and a verdict
    // that lands only by luck.
    //
    // So it waits, and not for long: a path refusing this route refuses the next
    // dial too, and a path that stops refusing breaks the run.
    const h = unreachableHarness();
    h.mux.refuseConnect = true;
    h.transport.connect();
    h.fire();                                    // two refusals: a report, and a probe
    assert.equal(h.made.length, 1, 'the per-room route was never tried');

    h.made[0]?.syncOnly();                       // the probe answers, and only that
    await settle();
    await settle();
    assert.equal(h.link.unsupportedReason, null,
      'refusals counted before the server was known to be up were cashed in');
    assert.equal(h.made[0]?.destroyed, false,
      'the probe was let go while the path was still refusing the route');
    assert.equal(h.made.length, 1, 'a provider was built for a refusal already reported');

    h.fire();                                    // one more refusal, probe still synced
    assert.equal(h.link.unsupportedReason, 'unreachable',
      'a refusal reported while the probe was answering did not decide anything');
    assert.deepEqual(h.notices, ['unreachable']);
    assert.equal(h.made.length, 1, 'the verdict needed a second provider on the tree doc');
    h.dispose();
  });

test('refusals gathered while the server was down are not cashed in by its recovery', async () => {
  // A server stopped before the client starts and restarted later, then serving
  // `/_mux` normally: the probe's answer must not cash in a refusal count
  // gathered entirely while the server was down, or the session is permanently
  // demoted, with a notice blaming a proxy, while the dial about to succeed is
  // still in flight.
  //
  // A verdict is one sentence about one moment: the server answers and this path
  // refuses this route. So the refusal has to be reported while the probe is
  // answering, and a probe that has only just finished its own handshake settles
  // nothing about dials that failed before anyone knew the server was up.
  const timers: Array<{ fn: () => void } | undefined> = [];
  const sockets: MuxSocket[] = [];
  let down = true;
  const link = new MuxLink({
    ...CONFIG,
    openSocket: (): MuxSocket => {
      if (down) throw new Error('the server is not listening');
      // Back, and this dial is in flight: accepted, not yet open. That is the
      // state the recovering path is actually in when the probe answers.
      const socket: MuxSocket = {
        readyState: 0,
        bufferedAmount: 0,
        send: () => undefined,
        close: () => undefined,
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
      };
      sockets.push(socket);
      return socket;
    },
    idleTimeoutMs: 0,
    connectTimeoutMs: 0,
    unreachableDials: 2,
    random: () => 0.5,
    setTimer: (fn) => { timers.push({ fn }); return timers.length - 1; },
    clearTimer: (handle) => { timers[handle as number] = undefined; },
  });
  const made: StubLegacy[] = [];
  const doc = new Y.Doc();
  const notices: MuxUnsupportedReason[] = [];
  const transport = openTreeTransport(
    link, doc, CONFIG, (reason) => notices.push(reason),
    () => { const stub = new StubLegacy(); made.push(stub); return stub; },
  );
  const fire = (): void => {
    for (const timer of timers.splice(0).filter((t) => t !== undefined)) timer.fn();
  };

  transport.connect();
  fire();
  assert.equal(link.routeRefused, true, 'the outage did not produce a run of refused dials');
  assert.equal(made.length, 1, 'the bridge never went to look');

  down = false;                                   // the server is back, on both routes
  made[0]?.arrive();                              // and the probe finally says so
  await settle();
  await settle();

  assert.equal(link.unsupportedReason, null,
    'an outage that ended was read as a route the path refuses');
  assert.deepEqual(notices, [], 'the user was told to reconfigure a proxy that is fine');
  assert.ok(sockets.length >= 1, 'the recovery never produced a dial at all');
  // The sentence is true until the dial in flight lands: the server is answering
  // the probe and the mux route has carried nothing, so saying so is correct.
  // What would be wrong is a verdict, or a record that had to be taken back.
  assert.equal(saysUnserved(transport, link), true,
    'a state that was true of the route at that instant was not said');

  // And the dial that was in flight opens and serves, which ends the question and
  // the sentence together, with nothing retracting either.
  sockets[sockets.length - 1]?.onopen?.();
  assert.equal(link.routeRefused, false, 'an open socket did not clear the run');
  sockets[sockets.length - 1]?.onmessage?.({
    data: encodeMuxFrame(TREE_ROOM, new Uint8Array([0, 0])),
  });
  assert.equal(link.everServed, true, 'the route served and nothing recorded it');
  assert.equal(saysUnserved(transport, link), false,
    'a route that had just delivered a frame still read as delivering nothing');
  assert.equal(made[0]?.destroyed, true, 'the probe was left running beside a working mux');
  assert.equal(link.unsupportedReason, null);
  assert.deepEqual(notices, []);
  transport.destroy(); link.destroy(); doc.destroy();
});

test('the two verdicts get two sentences, and neither says the other one\'s thing', () => {
  // "Update your server" is false for a current server behind a proxy that will
  // not forward the route, and sending somebody to update a server that is
  // already up to date is worse than saying nothing.
  assert.equal(legacyNoticeFor('not-a-frame'), LEGACY_SERVER_NOTICE);
  assert.equal(legacyNoticeFor('unreachable'), MUX_UNREACHABLE_NOTICE);
  assert.notEqual(MUX_UNREACHABLE_NOTICE, LEGACY_SERVER_NOTICE);
  assert.ok(!MUX_UNREACHABLE_NOTICE.includes('older'),
    'the unreachable notice blames the server version for a routing problem');
  for (const notice of [LEGACY_SERVER_NOTICE, MUX_UNREACHABLE_NOTICE]) {
    assert.ok(!notice.includes('_mux'),
      'the notice names an endpoint a self-hoster cannot act on');
  }
  // `startSync()` runs once at layout-ready and the link never re-probes, so
  // "update the server" on its own is an instruction that does not work.
  assert.ok(LEGACY_SERVER_NOTICE.includes('restart Obsidian')
    || LEGACY_SERVER_NOTICE.includes('restart Obsidian.'),
    'the notice promises a repair the running session cannot make');
});

// ------------------------------------------------- the probe's own two bounds

/**
 * A harness whose probe clock is ours as well as the link's.
 *
 * The bridge's timers are injected only here: every case above is about what
 * the bridge decides, and a probe clock would make each of them also a case
 * about how long a probe had been dialling. The cases that leave the seam empty
 * get the link's own constants on a real `setTimeout` that no synchronous test
 * ever reaches.
 */
function boundedHarness({
  connectTimeoutMs = 4_000,
  idleTimeoutMs = 30_000,
}: { connectTimeoutMs?: number; idleTimeoutMs?: number } = {}): {
  transport: TreeTransport & RouteWitness;
  link: MuxLink;
  doc: Y.Doc;
  made: StubLegacy[];
  /** The config each probe was handed, for the one case about what is in it. */
  handed: Array<{ awareness?: unknown }>;
  notices: MuxUnsupportedReason[];
  refuse(value: boolean): void;
  /** Wake the link's own machinery: one liveness cycle's worth of its timers. */
  runLink(cycles: number): void;
  /** Advance the shared clock by `ms`, firing the bridge's watch as it polls. */
  advance(ms: number): void;
  /** The shared clock, for the one case that measures a gap rather than a total. */
  at(): number;
  dispose(): void;
} {
  const clock = { t: 0 };
  const linkTimers: Array<{ fn: () => void } | undefined> = [];
  // A map rather than an array, because the watch re-arms on every poll and an
  // index reused after a splice would let a stale `clearTimer` cancel a timer
  // that has nothing to do with it.
  const watchTimers = new Map<number, () => void>();
  let nextWatchId = 0;
  let refusing = false;
  const link = new MuxLink({
    ...CONFIG,
    openSocket: (): MuxSocket => {
      if (refusing) throw new Error('the path ended this dial');
      const socket: MuxSocket = {
        readyState: 1,                             // OPEN at once, and deaf for ever
        bufferedAmount: 0,
        send: () => undefined,
        close: (): void => {
          (socket as { readyState: number }).readyState = 3;
          socket.onclose?.({});
        },
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
      };
      return socket;
    },
    connectTimeoutMs: 0,
    idleTimeoutMs: 30_000,
    unreachableDials: 2,
    random: () => 0.5,
    now: () => clock.t,
    setTimer: (fn) => { linkTimers.push({ fn }); return linkTimers.length - 1; },
    clearTimer: (handle) => { linkTimers[handle as number] = undefined; },
  });
  const made: StubLegacy[] = [];
  const handed: Array<{ awareness?: unknown }> = [];
  const doc = new Y.Doc();
  const notices: MuxUnsupportedReason[] = [];
  const transport = openTreeTransport(
    link, doc, CONFIG, (reason) => notices.push(reason),
    (config) => {
      handed.push(config);
      const stub = new StubLegacy();
      made.push(stub);
      return stub;
    },
    {
      connectTimeoutMs,
      idleTimeoutMs,
      now: () => clock.t,
      setTimer: (fn) => { nextWatchId += 1; watchTimers.set(nextWatchId, fn); return nextWatchId; },
      clearTimer: (handle) => { watchTimers.delete(handle as number); },
    },
  );
  const firePolls = (): void => {
    const due = [...watchTimers.values()];
    watchTimers.clear();
    for (const fn of due) fn();
  };
  // Disposed even when the test that built it threw: a failing assertion skips
  // the `h.dispose()` at the end of its body and leaves a `MuxTreeTransport` and
  // its room behind, which keeps the file from exiting, so the suite would hang
  // instead of failing. Idempotent, so an explicit dispose still works.
  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    transport.destroy();
    link.destroy();
    doc.destroy();
  };
  afterAll(dispose);
  return {
    transport, link, doc, made, handed, notices,
    refuse: (value: boolean): void => { refusing = value; },
    runLink: (cycles: number): void => {
      for (let i = 0; i < cycles; i += 1) {
        clock.t += 3_000;
        for (const timer of linkTimers.splice(0).filter((t) => t !== undefined)) timer.fn();
        firePolls();
      }
    },
    advance: (ms: number): void => {
      // 250 ms is the watch's own poll floor, so this never steps over one.
      for (let elapsed = 0; elapsed < ms; elapsed += 250) {
        clock.t += 250;
        firePolls();
      }
    },
    at: (): number => clock.t,
    dispose,
  };
}

/** The link reports, the bridge builds a probe, and that probe never opens. */
function wedged(h: ReturnType<typeof boundedHarness>): void {
  h.transport.connect();
  h.runLink(11);
  assert.equal(h.made.length, 1, 'the deaf route was never even looked into');
  assert.equal(h.made[0]?.connected, false, 'the probe opened, so this is not the wedge');
  assert.equal(h.made[0]?.synced, false, 'the probe answered, so this is not the wedge');
}

test('a probe whose dial never completes is REPLACED, not waited on for the session', () => {
  // A socket whose TCP handshake completes and whose upgrade is never answered
  // sits in CONNECTING with `ws` non-null for ever: `y-websocket`'s watchdog is
  // guarded by `wsconnected` and its reconnect runs out of `onclose`, so neither
  // can fire. A probe held like that never syncs, so the session gets no
  // sentence, no verdict, no notice and a tree that never syncs, even after the
  // per-room route heals.
  const h = boundedHarness();
  wedged(h);

  h.advance(4_000);
  assert.equal(h.made.length, 2, 'the wedged probe was held for the life of the session');
  assert.equal(h.made[0]?.destroyed, true, 'the replaced probe kept its socket');
  h.dispose();
});

test('the sentence survives a probe that has to be replaced', () => {
  // The harm is not the provider but what goes down with it. The sentence is a
  // live read of "a probe exists and is synced this instant", so a wedged probe
  // makes it permanently false, and the sentence is what names the compatibility
  // lever to a self-hoster who has no other way out.
  const h = boundedHarness();
  wedged(h);
  assert.equal(saysUnserved(h.transport, h.link), false, 'a wedged probe said something');

  h.advance(4_000);
  h.made[1]?.syncOnly();                         // the replacement reaches the server
  assert.equal(saysUnserved(h.transport, h.link), true,
    'the sentence did not come back on a probe that could answer');
  assert.equal(h.transport.serverAnswersElsewhere, true);
  h.dispose();
});

test('the automatic fallback survives a probe that has to be replaced', () => {
  // The verdict needs its two halves concurrent: a refusal reported just now, and
  // a probe synced in the same turn. A wedged probe can never be the second half,
  // so without replacement the demotion this bridge exists to make is never
  // reached, however many dials are refused.
  const h = boundedHarness();
  wedged(h);
  h.advance(4_000);
  h.made[1]?.syncOnly();

  h.refuse(true);                                // the path starts 404-ing the route
  h.runLink(14);

  assert.ok(h.link.routeRefused, 'a run of refusals was not recognised as one');
  assert.equal(h.link.unsupportedReason, 'unreachable',
    'the verdict was still unreachable behind a probe that had been replaced');
  assert.deepEqual(h.notices, ['unreachable']);
  assert.equal(h.transport.synced, true, 'the tree did not end up on the route that works');
  h.dispose();
});

test('an expired probe is a RETRY, and may never be a conclusion', () => {
  // A session-long verdict reached from an absence is false on any path slower
  // than the guess, and a probe that ran out of its own deadline witnessed
  // nothing at all. So expiry produces a new probe and nothing else: no report,
  // no record, no notice, no demotion.
  const h = boundedHarness();
  wedged(h);

  h.advance(60_000);                             // rung after rung, on a dark route
  assert.ok(h.made.length >= 4, `the probe was retried ${h.made.length - 1} times, not at all`);
  assert.equal(h.link.unsupportedReason, null,
    'a probe that ran out of time condemned the route it was supposed to witness');
  assert.deepEqual(h.notices, [], 'an absence of evidence was put in front of the user');
  assert.equal(saysUnserved(h.transport, h.link), false,
    'a probe that has never answered was allowed to say the server answers');
  assert.equal(h.link.stats.dialsRefused, 0, 'the probe\'s own deadline reached the link');
  h.dispose();
});

test('a probe that is OPEN and never speaks is replaced too', () => {
  // The second bound, `MUX_IDLE_TIMEOUT_MS`, for that constant's own reason: a
  // socket can be open and dead with `readyState` never moving, and a probe that
  // opened but never handshaked answers as little as one that never opened. The
  // link closes such a socket and dials again; so does the bridge, for as long as
  // the question is open.
  const h = boundedHarness();
  wedged(h);
  h.advance(4_000);
  h.made[1]?.openOnly();                         // the socket opens; the sync never comes

  h.advance(20_000);
  assert.equal(h.made.length, 2, 'the silence bound fired before the socket had gone quiet');
  h.advance(12_000);
  assert.equal(h.made.length, 3, 'a probe that opened and said nothing was kept for ever');
  assert.equal(h.made[1]?.destroyed, true, 'the deaf probe kept its socket');
  assert.equal(h.link.unsupportedReason, null, 'silence became a verdict again');
  h.dispose();
});

test('a probe that is ANSWERING is bounded by nothing, because it is the evidence', () => {
  // A bound that also applied to a synced probe would build a fresh provider on
  // the tree doc once per `MUX_IDLE_TIMEOUT_MS` for ever on a dark route, and take
  // the sentence down with it every time it fired.
  const h = boundedHarness();
  wedged(h);
  h.advance(4_000);
  h.made[1]?.syncOnly();
  assert.equal(saysUnserved(h.transport, h.link), true);

  h.advance(600_000);                            // ten minutes of a route still as dark
  assert.equal(h.made.length, 2,
    `a synced probe was rebuilt ${h.made.length - 1} times for one open question`);
  assert.equal(h.made[1]?.destroyed, false, 'the evidence the sentence rests on was destroyed');
  assert.equal(saysUnserved(h.transport, h.link), true,
    'the sentence lapsed on a route that was still exactly as dark');
  h.dispose();
});

test('the dial ladder is the link\'s: reset by a probe that opens, widened by one that does not',
  () => {
    // Patience, never measurement: the deadline says how long this client will
    // hold one attempt open, it is compared with nothing, and it resets on any
    // socket that opens, so a session that once connected never carries a
    // widened deadline into a later outage. `MUX_DIAL_PATIENCE` is [1, 2, 3]:
    // 4 s, then 8 s, then 12 s.
    const h = boundedHarness();
    wedged(h);

    h.advance(4_000);
    assert.equal(h.made.length, 2, 'the first rung was not 4 s');
    h.advance(4_000);
    assert.equal(h.made.length, 2, 'the second rung was not widened at all');
    h.advance(4_000);
    assert.equal(h.made.length, 3, 'the second rung was not 8 s');

    // A socket that opens puts the ladder back on its first rung, even though this
    // one never syncs and is replaced by the other bound.
    // One poll's slack: the phase change is noticed at the next poll, and that is
    // where the silence clock starts. The watch reads state rather than being told.
    h.made[2]?.openOnly();
    h.advance(30_250);
    assert.equal(h.made.length, 4, 'the silence bound did not replace the open probe');
    h.advance(4_000);
    assert.equal(h.made.length, 5, 'a probe that opened did not reset the dial ladder');
    h.dispose();
  });

test('the dial ladder has NO CEILING, so a path slower than its top rung is still witnessed',
  () => {
    // Clamped like `MUX_DIAL_PATIENCE`, the probe would get 4 s, 8 s, 12 s and
    // then 12 s for ever, so a per-room handshake costing more than 12 s could
    // never produce a synced probe, and the sentence, the verdict, the notice and
    // the tree all rest on one that syncs.
    const h = boundedHarness();
    wedged(h);

    // `MUX_DIAL_PATIENCE` is [1, 2, 3] and then the ladder doubles: 4 s, 8 s,
    // 12 s, 24 s, 48 s, 96 s. Each rung is measured as the gap between two
    // replacements rather than as a total, because the report that built the first
    // probe left the clock wherever the link's own cycles put it.
    const step = (): number => {
      const seen = h.made.length;
      const from = h.at();
      while (h.made.length === seen && h.at() - from < 400_000) h.advance(250);
      return h.at() - from;
    };
    step();                                        // to the first replacement
    for (const rung of [8_000, 12_000, 24_000, 48_000, 96_000]) {
      assert.equal(step(), rung,
        `the ladder did not widen to ${rung} ms — the ceiling is back, and a path `
        + 'slower than the top rung can never be witnessed');
    }
    h.dispose();
  });

test('a handshake slower than the old ceiling reaches a SYNCED probe, and the sentence',
  () => {
    // Nothing here is a threshold: the probe is given more patience each time a
    // dial produced nothing, so any finite handshake eventually gets a rung wide
    // enough to contain it.
    const HANDSHAKE = 13_000;                      // longer than the 12 s third rung
    const h = boundedHarness();
    wedged(h);

    // Every probe opens and syncs once it has had HANDSHAKE ms to itself, and is
    // replaced before that if its own rung runs out first, which a 12 s ceiling
    // would make happen for ever.
    let bornAt = 0;
    let count = h.made.length;
    for (let t = 0; t < 120_000 && !h.transport.serverAnswersElsewhere; t += 250) {
      h.advance(250);
      if (h.made.length !== count) { count = h.made.length; bornAt = t + 250; }
      if (t + 250 - bornAt >= HANDSHAKE) h.made[h.made.length - 1]?.syncOnly();
    }

    assert.equal(h.transport.serverAnswersElsewhere, true,
      'a 13 s handshake never produced a synced probe, which is the ceiling back');
    assert.equal(saysUnserved(h.transport, h.link), true,
      'the session syncs and the bar still names nothing');
    assert.equal(h.link.unsupportedReason, null,
      'a slow path was condemned rather than waited for');
    assert.deepEqual(h.notices, []);
    h.dispose();
  });

test('a probe that OPENS puts the ladder back, however wide the rung had become', () => {
  // The widening is patience about a run of failures, and a socket that opens
  // ends the run. The ladder has no ceiling, so without the reset a session that
  // once connected would carry an hour-wide deadline into a later outage.
  const h = boundedHarness();
  wedged(h);
  h.advance(4_000);
  h.advance(8_000);
  h.advance(12_000);
  assert.equal(h.made.length, 4, 'the ladder did not walk its three shipped rungs');

  h.made[3]?.openOnly();                           // a socket opens, and says nothing
  h.advance(30_250);                               // replaced by the silence bound
  assert.equal(h.made.length, 5, 'the silence bound did not replace the open probe');

  h.advance(4_000);
  assert.equal(h.made.length, 6,
    'a probe that opened carried a widened rung into a later run of failures');
  h.dispose();
});

// ------------------------------------------- what the rebuild loop leaves behind

/**
 * `Y.Doc`'s 'destroy' observer count, which is the leak itself.
 *
 * Read off `_observers` because Yjs exposes no other way. `y-protocols`'
 * `Awareness` registers a `doc.on('destroy')` with an anonymous closure it never
 * unregisters, so one `Awareness` per probe is one permanent observer per probe
 * on a doc that lives for the session.
 */
function destroyObservers(doc: Y.Doc): number {
  const holder = doc as unknown as { _observers?: Map<string, Set<unknown>> };
  return holder._observers?.get('destroy')?.size ?? 0;
}

test('every probe is handed ONE Awareness, and it is released with the transport', () => {
  // `WebsocketProvider.destroy()` never destroys the `Awareness` it built, and
  // `LegacyTreeTransport` is the one provider teardown in this plugin handed a
  // doc it does not own, so each rebuilt probe would leave a 'destroy' observer
  // on the tree doc and a live `Timeout` behind. Destroying one `Awareness` per
  // probe releases the timer but not the observer, because the closure is never
  // unregistered; so there is one for the session, handed to every probe through
  // `config.awareness`.
  const h = boundedHarness();
  const before = destroyObservers(h.doc);
  wedged(h);

  h.advance(4_000);
  h.advance(8_000);
  h.advance(12_000);
  assert.ok(h.made.length >= 4, `only ${h.made.length} probes were built`);

  const shared = h.handed[0]?.awareness;
  assert.notEqual(shared, undefined, 'a probe was built with no Awareness to share');
  for (const [i, config] of h.handed.entries()) {
    assert.equal(config.awareness, shared, `probe ${i} was handed an Awareness of its own`);
  }
  assert.equal(destroyObservers(h.doc), before + 1,
    'the doc gained an observer per probe, which is the accrual itself');

  let released = false;
  (shared as { on: (e: string, fn: () => void) => void }).on('destroy', () => { released = true; });
  h.transport.destroy();
  assert.equal(released, true, 'the shared Awareness outlived the transport that made it');
  h.dispose();
});

test('a healthy session builds no Awareness at all, because it builds no probe', () => {
  // The lazy construction is the same property `armProbeWatch` has: `startProbe`
  // is reachable only from a report, so a session whose mux is serving arms no
  // watch, adds no observer to the tree doc and starts no 3-second interval.
  const h = boundedHarness();
  const before = destroyObservers(h.doc);
  h.transport.connect();
  assert.equal(h.made.length, 0, 'a healthy link built a probe');
  assert.equal(h.handed.length, 0);
  assert.equal(destroyObservers(h.doc), before,
    'a session that never needed a probe still paid for one');
  h.dispose();
});

test('the watch does not outlive the probe, and never touches an adopted one', () => {
  // A timer that re-arms itself can outlive everything else. Two ends here: a
  // disposed transport must leave nothing polling, and an adopted probe has
  // stopped being a probe, so replacing it would destroy the tree's own
  // connection out from under the plugin.
  const h = boundedHarness();
  wedged(h);
  h.advance(4_000);
  h.made[1]?.syncOnly();
  h.refuse(true);
  h.runLink(14);
  assert.equal(h.link.unsupportedReason, 'unreachable', 'the verdict never landed');
  const adopted = h.made[1];
  assert.equal(adopted?.destroyed, false, 'the probe was destroyed rather than adopted');

  h.advance(600_000);
  assert.equal(h.made.length, 2, 'the adopted transport was replaced as though still a probe');
  assert.equal(adopted?.destroyed, false,
    'the watch destroyed the transport the tree was syncing over');

  h.transport.destroy();
  const madeAtDispose = h.made.length;
  h.advance(600_000);
  assert.equal(h.made.length, madeAtDispose,
    'a disposed transport went on building providers on a destroyed doc');
  h.dispose();
});

test('destroy releases all THREE registrations it made on the link, not two of them', () => {
  // The constructor takes a disposer from `onUnsupported`, `onUnreachable` and
  // `onServed`. A handler left registered closes over the dead transport until
  // the link is destroyed. Every current wiring destroys link and transport
  // together, so nothing feels it today, but a wiring that rebuilt the transport
  // on a persistent link would retain one dead transport per rebuild: "the other
  // object's lifetime happens to cover ours" is a property of that wiring rather
  // than a guarantee of this one.
  //
  // The counts are read off the link's own sets because the retention is the
  // count and there is no public way to ask.
  type Held = {
    unsupportedHandlers: Set<unknown>;
    unreachableHandlers: Set<unknown>;
    servedHandlers: Set<unknown>;
  };
  const h = boundedHarness();
  const held = h.link as unknown as Held;
  const sizes = (): number[] => [
    held.unsupportedHandlers.size, held.unreachableHandlers.size, held.servedHandlers.size,
  ];

  assert.deepEqual(sizes(), [1, 1, 1],
    'the transport did not register the three handlers this case is about');

  h.transport.destroy();
  assert.deepEqual(sizes(), [0, 0, 0],
    'a destroyed transport is still held by the link through one of its handlers');
  h.dispose();
});
