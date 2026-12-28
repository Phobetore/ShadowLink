// server/test/harness/muxtree.mjs
// The shipped client mux against real server processes.
//
// `MuxLink.test.ts` and `MuxRoom.test.ts` drive the same classes against
// `FakeMux`. What only a real process can settle is here:
//
//  * the frame codec agrees with `server/mux.js`'s. Both files write
//    `varString(room) + varUint8Array(payload)` and neither imports the other,
//    so a drift would leave every unit test green and address the wrong room;
//  * `ProviderAck` holds over the mux. Its guarantee is that DocHub processes
//    one socket's frames in order, and only the real DocHub can show that;
//  * the fallback fires against a server that genuinely has no endpoint:
//    `legacy-server.mjs`, `server/index.js` from before the mux, run as its own
//    process on its own port. A flag would prove nothing, because an old server
//    accepts the socket.
//
// The socket count is measured rather than asserted from the design. See case 80d.

import * as Y from 'yjs';
import * as awarenessProtocol from 'y-protocols/awareness';
import net from 'node:net';
import { WebSocket } from 'ws';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { test, assert } from './runner.mjs';
import { startServer } from './server.mjs';
import { DocLink, sleep } from './net.mjs';
import { MuxLink } from '../../../src/sync/MuxLink.ts';
import { MuxRoom } from '../../../src/sync/MuxRoom.ts';
import {
  LegacyTreeTransport, MUX_UNREACHABLE_NOTICE, legacyNoticeFor, openTreeTransport,
} from '../../../src/sync/LegacyTreeTransport.ts';
import { TreeDoc } from '../../../src/tree/TreeDoc.ts';
import { routeUnserved, statusLine } from '../../../src/ui/format.ts';
import { TREE_SYNC_TIMEOUT_MS } from '../../../src/tree/constants.ts';

// The probe has to run on a WebSocket that behaves like the shipped one.
// `LegacyTreeTransport` is a `WebsocketProvider`, whose reconnect loop runs out of
// `onclose`, and Node 22's global (undici) `WebSocket` fires `error` on a refused
// connection and never fires `close`: under it the probe makes one attempt and
// stays at `wsconnecting true / wsUnsuccessfulReconnects 0 / ws non-null` even
// after the path comes back. Obsidian is Chromium, which fires
// error-then-close(1006) exactly as `ws` does.
global.WebSocket = WebSocket;

const HERE = dirname(fileURLToPath(import.meta.url));
export const LEGACY_ENTRY = join(HERE, 'legacy-server.mjs');

/** Poll `predicate` until it holds or `ms` elapses. */
async function until(predicate, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(20);
  }
  return predicate();
}

/**
 * A `MuxLink` over real `ws` sockets, counting every one it opens.
 *
 * The count is taken at the factory, the one place a socket can come into
 * existence, rather than inferred from the server.
 */
function realLink(server, workspace, opts = {}) {
  const opened = [];
  const link = new MuxLink({
    serverUrl: `ws://127.0.0.1:${server.port}`,
    serverKey: server.serverKey,
    workspaceId: workspace,
    openSocket: (url) => {
      const socket = new WebSocket(url);
      opened.push(socket);
      return socket;
    },
    ...opts,
  });
  return { link, opened, socketCount: () => opened.length };
}

/**
 * A TCP proxy in front of the real server that refuses the `/_mux` upgrade
 * (404 at the HTTP layer) and forwards every other path untouched.
 *
 * It is the shipped server with one route unreachable, which is what a reverse
 * proxy configured only for the routes somebody knew about produces.
 * `mode: 'blackhole'` is the other half of the same misconfiguration: the TCP
 * connection is accepted and the upgrade is never answered.
 */
function hostileProxy({ listen, target, mode }) {
  const held = [];
  const live = [];
  // Mutable so a case can start with the route working and take it away later.
  const state = { mode };
  const server = net.createServer((client) => {
    client.on('error', () => undefined);
    client.once('data', (first) => {
      const head = first.toString('latin1').split('\r\n')[0] ?? '';
      if (head.includes(' /_mux') && state.mode !== 'forward') {
        if (state.mode === 'blackhole') { held.push(client); return; }
        client.write('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
        client.end();
        return;
      }
      const up = net.connect(target, '127.0.0.1', () => { up.write(first); });
      live.push({ client, up });
      up.on('error', () => undefined);
      client.pipe(up);
      up.pipe(client);
      const bye = () => {
        try { client.destroy(); } catch { /* gone */ }
        try { up.destroy(); } catch { /* gone */ }
      };
      client.on('close', bye);
      up.on('close', bye);
    });
  });
  return {
    start: () => new Promise((resolve) => server.listen(listen, '127.0.0.1', resolve)),
    /** Change what `/_mux` gets from here on: 'forward', 'refuse' or 'blackhole'. */
    setMode(next) { state.mode = next; },
    /** One ordinary RST on every pair the proxy is carrying. */
    cutAll() {
      for (const { client, up } of live) {
        try { client.destroy(); } catch { /* gone */ }
        try { up.destroy(); } catch { /* gone */ }
      }
      live.length = 0;
    },
    async stop() {
      for (const client of held) { try { client.destroy(); } catch { /* gone */ } }
      for (const { client, up } of live) {
        try { client.destroy(); } catch { /* gone */ }
        try { up.destroy(); } catch { /* gone */ }
      }
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/**
 * A TCP proxy that can stop forwarding without closing anything: no FIN, no RST.
 *
 * That is the only way to make a socket that is open and dead, and it is what a
 * dropped NAT flow, a slept laptop and a wifi handover do. Calling a close method
 * instead would test the close path. While frozen it does not propagate a close
 * either: on a frozen path nothing moves in either direction, including the news
 * that something died.
 */
function freezableProxy({ listen, target }) {
  const state = { frozen: false, pairs: [] };
  const server = net.createServer((client) => {
    const up = net.connect(target, '127.0.0.1');
    state.pairs.push({ client, up });
    client.on('error', () => undefined);
    up.on('error', () => undefined);
    client.on('data', (b) => { if (!state.frozen) up.write(b); });
    up.on('data', (b) => { if (!state.frozen) client.write(b); });
    const bye = () => {
      if (state.frozen) return;
      try { client.destroy(); } catch { /* gone */ }
      try { up.destroy(); } catch { /* gone */ }
    };
    client.on('close', bye);
    up.on('close', bye);
  });
  return {
    async start() {
      await new Promise((resolve) => server.listen(listen, '127.0.0.1', resolve));
      return `ws://127.0.0.1:${listen}`;
    },
    freeze() { state.frozen = true; },
    thaw() { state.frozen = false; },
    async stop() {
      state.frozen = false;
      for (const { client, up } of state.pairs) {
        try { client.destroy(); } catch { /* gone */ }
        try { up.destroy(); } catch { /* gone */ }
      }
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/**
 * A TCP proxy that is slow and nothing else: every connection on every route
 * waits `delayMs` before a byte moves, then both directions are forwarded
 * untouched.
 *
 * Nothing is refused and nothing is blocked. This is a radio wake, a cold reverse
 * proxy, a tunnel, a VPN re-key: the paths that self-hosters, whom INSTALL.md
 * sends to a reverse proxy, actually have. A client that demotes its transport
 * here is reporting the shape of its own timeout.
 */
function slowProxy({ listen, target, delayMs }) {
  const live = [];
  const server = net.createServer((client) => {
    client.on('error', () => undefined);
    client.pause();
    const timer = setTimeout(() => {
      const up = net.connect(target, '127.0.0.1');
      live.push({ client, up });
      up.on('error', () => undefined);
      client.pipe(up);
      up.pipe(client);
      client.resume();
      const bye = () => {
        try { client.destroy(); } catch { /* gone */ }
        try { up.destroy(); } catch { /* gone */ }
      };
      client.on('close', bye);
      up.on('close', bye);
    }, delayMs);
    client.on('close', () => clearTimeout(timer));
  });
  return {
    async start() {
      await new Promise((resolve) => server.listen(listen, '127.0.0.1', resolve));
      return `ws://127.0.0.1:${listen}`;
    },
    async stop() {
      for (const { client, up } of live) {
        try { client.destroy(); } catch { /* gone */ }
        try { up.destroy(); } catch { /* gone */ }
      }
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/**
 * A TCP proxy that passes the HTTP 101 through untouched and then holds the
 * server's first WebSocket frame for `holdMs`, on the Nth connection only.
 *
 * The upgrade succeeds. The socket is open, the peer is the real current server,
 * and it has simply not been heard from yet. On a route that has already
 * answered, that state must not become "your server is older than this plugin".
 */
function holdFirstFrameProxy({ listen, target, holdMs, onlyNth }) {
  const live = [];
  let seen = 0;
  const server = net.createServer((client) => {
    seen += 1;
    const mine = seen;
    const up = net.connect(target, '127.0.0.1');
    live.push({ client, up });
    client.on('error', () => undefined);
    up.on('error', () => undefined);
    client.on('data', (b) => { try { up.write(b); } catch { /* gone */ } });

    let upgraded = false;
    let holding = false;
    const parked = [];
    const release = () => {
      holding = false;
      for (const chunk of parked.splice(0)) {
        try { client.write(chunk); } catch { /* gone */ }
      }
    };
    up.on('data', (b) => {
      if (!upgraded) {
        const text = b.toString('latin1');
        const end = text.indexOf('\r\n\r\n');
        if (text.startsWith('HTTP/1.1 101') && end >= 0) {
          upgraded = true;
          const headEnd = end + 4;
          try { client.write(b.subarray(0, headEnd)); } catch { /* gone */ }
          if (mine === onlyNth) {
            holding = true;
            if (b.length > headEnd) parked.push(b.subarray(headEnd));
            setTimeout(release, holdMs);
          } else if (b.length > headEnd) {
            try { client.write(b.subarray(headEnd)); } catch { /* gone */ }
          }
          return;
        }
      }
      if (holding) { parked.push(b); return; }
      try { client.write(b); } catch { /* gone */ }
    });
    const bye = () => {
      try { client.destroy(); } catch { /* gone */ }
      try { up.destroy(); } catch { /* gone */ }
    };
    client.on('close', bye);
    up.on('close', bye);
  });
  return {
    async start() {
      await new Promise((resolve) => server.listen(listen, '127.0.0.1', resolve));
      return `ws://127.0.0.1:${listen}`;
    },
    /** One ordinary RST on every live pair: a network cut, not a close handshake. */
    cutAll() {
      for (const { client, up } of live) {
        try { client.destroy(); } catch { /* gone */ }
        try { up.destroy(); } catch { /* gone */ }
      }
      live.length = 0;
    },
    async stop() {
      for (const { client, up } of live) {
        try { client.destroy(); } catch { /* gone */ }
        try { up.destroy(); } catch { /* gone */ }
      }
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/**
 * A TCP proxy that upgrades `/_mux` for real and is then deaf on it: the HTTP 101
 * is written through untouched, and every byte the server writes after it is
 * swallowed. No FIN, no RST, nothing to observe. Every other path is forwarded.
 *
 * It is what a proxy that upgrades a socket and then forwards nothing on it does,
 * and it is indistinguishable from a working server whose answer is merely late,
 * which is why the client may not guess.
 */
function deafMuxProxy({ listen, target }) {
  const live = [];
  // Sockets whose TCP handshake completed and which will never be answered. Kept
  // so `stop()` can close them, and counted because case 80u measures how many
  // half-open sockets this path has produced and how many it has since served.
  const held = [];
  const counts = { others: 0, othersHeld: 0, othersForwarded: 0 };
  // Mutable, because a proxy reload can turn a route that was deaf a moment ago
  // into a refused one, and the cases need that ordering.
  const state = {
    refusing: false, holdingOthers: false, holdingAll: false,
    holdingMux: false, refusalsLeft: 0,
  };
  const server = net.createServer((client) => {
    client.on('error', () => undefined);
    client.once('data', (first) => {
      const head = first.toString('latin1').split('\r\n')[0] ?? '';
      const isMux = head.includes(' /_mux');
      // The path going dark, which is a different thing from the path saying no.
      // Every new TCP connection is accepted and never answered: a firewall DROP
      // rule, a drained load balancer, a dead VPN, a captive portal. Nothing is
      // refused, so no dial reports, so nothing on the link can notice.
      if (state.holdingAll) return;
      if (!isMux) counts.others += 1;
      // Every other route held, with `/_mux` still upgraded and still deaf. It
      // isolates the retraction that has nothing to do with a refused dial: the
      // per-room probe the sentence rests on stops being able to answer, with the
      // mux route behaving exactly as it did before.
      //
      // It is also the half-open socket itself. The TCP handshake completed
      // (`net.createServer` accepted this connection) and nothing else ever will:
      // no upstream connect, no byte, no FIN, no RST. A `WebSocket` on it stays in
      // CONNECTING for ever, a state `y-websocket` has no way to leave. Case 80u
      // heals the path afterwards, to prove something redials.
      if (!isMux && state.holdingOthers) {
        counts.othersHeld += 1;
        held.push(client);
        return;
      }
      if (!isMux) counts.othersForwarded += 1;
      // A refusal run with an end to it. Counted rather than latched, because the
      // shape case 80t needs is 404-then-black-hole: the run is gathered, the
      // probe is built, and then the path stops refusing without ever opening.
      if (isMux && state.refusalsLeft > 0) {
        state.refusalsLeft -= 1;
        client.write('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
        client.end();
        return;
      }
      if (isMux && state.holdingMux) return;
      if (isMux && state.refusing) {
        client.write('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
        client.end();
        return;
      }
      const up = net.connect(target, '127.0.0.1', () => { up.write(first); });
      live.push({ client, up });
      up.on('error', () => undefined);
      client.on('data', (b) => { try { up.write(b); } catch { /* gone */ } });
      let upgraded = false;
      up.on('data', (b) => {
        if (isMux && upgraded) return;                 // every frame dies here
        const text = b.toString('latin1');
        const end = text.indexOf('\r\n\r\n');
        if (isMux && !upgraded && text.startsWith('HTTP/1.1 101') && end >= 0) {
          upgraded = true;
          try { client.write(b.subarray(0, end + 4)); } catch { /* gone */ }
          return;
        }
        try { client.write(b); } catch { /* gone */ }
      });
      const bye = () => {
        try { client.destroy(); } catch { /* gone */ }
        try { up.destroy(); } catch { /* gone */ }
      };
      client.on('close', bye);
      up.on('close', bye);
    });
  });
  return {
    /** What this path has done to the per-room route, for the cases that count it. */
    counts,
    async start() {
      await new Promise((resolve) => server.listen(listen, '127.0.0.1', resolve));
      return `ws://127.0.0.1:${listen}`;
    },
    /** From here on, 404 the `/_mux` upgrade instead of upgrading it and going deaf. */
    refuseMux() { state.refusing = true; },
    /** 404 the next `n` `/_mux` upgrades and then stop refusing. */
    refuseMuxTimes(n) { state.refusalsLeft = n; },
    /** From here on, accept every `/_mux` connection and never answer it. */
    holdMux() { state.holdingMux = true; },
    /** From here on, accept every other route's connection and never answer it. */
    holdOthers() { state.holdingOthers = true; },
    /**
     * The per-room route works again, and the sockets already half-open on it are
     * left half-open, because a firewall rule that stops matching does not go back
     * and finish the connections it swallowed. The client is never told, so only
     * its own bound can notice.
     */
    releaseOthers() { state.holdingOthers = false; },
    /** From here on the path is dark: every connection accepted, none ever answered. */
    holdAll() { state.holdingAll = true; },
    /** One ordinary RST on every pair the proxy is carrying, `/_mux` included. */
    cutAll() {
      for (const { client, up } of live) {
        try { client.destroy(); } catch { /* gone */ }
        try { up.destroy(); } catch { /* gone */ }
      }
      live.length = 0;
    },
    async stop() {
      for (const client of held) { try { client.destroy(); } catch { /* gone */ } }
      held.length = 0;
      for (const { client, up } of live) {
        try { client.destroy(); } catch { /* gone */ }
        try { up.destroy(); } catch { /* gone */ }
      }
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/**
 * A TCP proxy that 404s `/_mux` and forwards every other route in full, `delayMs`
 * late: a tether, a cold-start backend, a captive portal in front of a reverse
 * proxy that was never told about the multiplexed path.
 *
 * A ceiling on the probe's patience turns this shape from slow into dead. Nothing
 * here is broken: every byte of the per-room route arrives, and a plain
 * `LegacyTreeTransport` on this path costs `delayMs`. Whether the session syncs
 * at all depends on the probe being given a dial deadline wide enough to contain
 * that handshake, which is what case 80v asks.
 */
function slowRoomProxy({ listen, target, delayMs }) {
  const live = [];
  const counts = { mux: 0, others: 0, othersOpened: 0 };
  // `/_mux` starts deaf rather than refused, and the ordering is the reason. A
  // route that 404s from the first dial has a refusal run standing the whole
  // time, so the verdict lands in the same turn the replacement probe syncs and
  // the probe is adopted before anything can read the sentence off it, and the
  // case flakes. Deaf first (which reports, and so builds a probe, without a
  // refusal run) and refused afterwards, as case 80u sequences it.
  const state = { refusing: false };
  const server = net.createServer((client) => {
    client.on('error', () => undefined);
    client.once('data', (first) => {
      const head = first.toString('latin1').split('\r\n')[0] ?? '';
      const isMux = head.includes(' /_mux');
      if (isMux) {
        counts.mux += 1;
        if (state.refusing) {
          client.write('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
          client.end();
          return;
        }
        const up = net.connect(target, '127.0.0.1', () => { up.write(first); });
        live.push({ client, up });
        up.on('error', () => undefined);
        client.on('data', (b) => { try { up.write(b); } catch { /* gone */ } });
        let upgraded = false;
        up.on('data', (b) => {
          if (upgraded) return;                    // every server frame dies here
          const text = b.toString('latin1');
          const end = text.indexOf('\r\n\r\n');
          if (text.startsWith('HTTP/1.1 101') && end >= 0) {
            upgraded = true;
            try { client.write(b.subarray(0, end + 4)); } catch { /* gone */ }
            return;
          }
          try { client.write(b); } catch { /* gone */ }
        });
        const byeMux = () => {
          try { client.destroy(); } catch { /* gone */ }
          try { up.destroy(); } catch { /* gone */ }
        };
        client.on('close', byeMux);
        up.on('close', byeMux);
        return;
      }
      counts.others += 1;
      // Held rather than dropped: the bytes the client already sent are replayed
      // upstream when the connection is finally made, so the handshake is late
      // and never damaged.
      const queued = [first];
      let up = null;
      client.on('data', (b) => {
        if (up === null) { queued.push(b); return; }
        try { up.write(b); } catch { /* gone */ }
      });
      const timer = setTimeout(() => {
        up = net.connect(target, '127.0.0.1', () => {
          counts.othersOpened += 1;
          for (const b of queued.splice(0)) { try { up.write(b); } catch { /* gone */ } }
        });
        live.push({ client, up });
        up.on('error', () => undefined);
        up.on('data', (b) => { try { client.write(b); } catch { /* gone */ } });
        const bye = () => {
          try { client.destroy(); } catch { /* gone */ }
          try { up.destroy(); } catch { /* gone */ }
        };
        client.on('close', bye);
        up.on('close', bye);
      }, delayMs);
      client.on('close', () => clearTimeout(timer));
    });
  });
  return {
    counts,
    async start() {
      await new Promise((resolve) => server.listen(listen, '127.0.0.1', resolve));
      return `ws://127.0.0.1:${listen}`;
    },
    /** From here on, 404 the `/_mux` upgrade — the verdict's other half. */
    refuseMux() { state.refusing = true; },
    async stop() {
      for (const { client, up } of live) {
        try { client.destroy(); } catch { /* gone */ }
        try { up.destroy(); } catch { /* gone */ }
      }
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/**
 * A TCP proxy that forwards every route in full (nothing 404s, nothing is
 * dropped, every byte arrives) and only delays the upstream connection of
 * `/_mux` by `delayMs`. Every other route connects at once. The server behind it
 * is the shipped one, serving the multiplexed path normally.
 *
 * Case 80q uses it to make an ordering deterministic that is otherwise a race:
 * the bridge's per-room probe finishing its handshake while a mux dial is still
 * in flight and a refusal count gathered during an outage is still standing.
 * Against a plain restart that ordering depends on where y-websocket's own
 * backoff happens to be.
 *
 * Case 80y uses it as the shape a ceiling on the link's patience would turn from
 * slow into dead and silent. Above a top rung every dial runs out and the retry
 * carries the same expired deadline, so the link never opens a socket; and
 * because an abandoned dial may not condemn and breaks the refusal run,
 * `routeRefused` never fires, no probe is built and the user is told nothing.
 *
 * `counts` tells a passing run from a vacuous one. The `clearTimeout` keeps it
 * honest: a dial the client abandoned must not go on to open an upstream
 * connection nobody is holding any more.
 */
function slowMuxProxy({ listen, target, delayMs }) {
  const live = [];
  const counts = { mux: 0, muxOpened: 0, others: 0, othersOpened: 0 };
  const server = net.createServer((client) => {
    client.on('error', () => undefined);
    client.once('data', (first) => {
      const head = first.toString('latin1').split('\r\n')[0] ?? '';
      const isMux = head.includes(' /_mux');
      if (isMux) counts.mux += 1; else counts.others += 1;
      const wait = isMux ? delayMs : 0;
      const queued = [first];
      let up = null;
      client.on('data', (b) => {
        if (up === null) { queued.push(b); return; }
        try { up.write(b); } catch { /* gone */ }
      });
      const timer = setTimeout(() => {
        up = net.connect(target, '127.0.0.1', () => {
          if (isMux) counts.muxOpened += 1; else counts.othersOpened += 1;
          for (const b of queued.splice(0)) { try { up.write(b); } catch { /* gone */ } }
        });
        live.push({ client, up });
        up.on('error', () => undefined);
        up.on('data', (b) => { try { client.write(b); } catch { /* gone */ } });
        const bye = () => {
          try { client.destroy(); } catch { /* gone */ }
          try { up.destroy(); } catch { /* gone */ }
        };
        client.on('close', bye);
        up.on('close', bye);
      }, wait);
      client.on('close', () => clearTimeout(timer));
    });
  });
  return {
    counts,
    async start() {
      await new Promise((resolve) => server.listen(listen, '127.0.0.1', resolve));
      return `ws://127.0.0.1:${listen}`;
    },
    async stop() {
      for (const { client, up } of live) {
        try { client.destroy(); } catch { /* gone */ }
        try { up.destroy(); } catch { /* gone */ }
      }
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/**
 * The bar, exactly as `main.ts` composes it, for a session in this state.
 *
 * `compatibility` is three facts, not the setting. `main.ts` reads the setting
 * once, when it builds the transport, so `active` is what is carrying the tree,
 * `chosen` is what the setting said when that happened, and `requested` is what it
 * says now. The last two disagree from the moment the setting is changed until
 * the plugin is reloaded.
 */
function barFor(link, {
  paused = null,
  ready = false,
  witness = null,
  compatibility = { active: false, requested: false, chosen: false },
} = {}) {
  return statusLine({
    paused,
    ready,
    offline: false,
    attachmentFailure: null,
    busy: false,
    pending: 0,
    parked: [],
    synced: () => ({ text: 'ShadowLink: synced', tooltip: 'Sharing Shared' }),
    route: factsFor(link, witness),
    compatibility,
    tooLarge: [],
  });
}

/**
 * The four facts `main.ts` hands the bar, read at this instant.
 *
 * The cases recompute the sentence from the bridge's live probe and the link's
 * own counters, as the status bar does on every poll; nothing is remembered to
 * read back. A route with no bridge in front of it (the compatibility branch) has
 * nothing to say and gets the all-false shape.
 */
function factsFor(link, witness) {
  if (link === null) {
    return { serverAnswersElsewhere: false, framesIn: 0, framesOut: 0, condemned: false };
  }
  return {
    serverAnswersElsewhere: witness !== null && witness.serverAnswersElsewhere,
    framesIn: link.stats.framesIn,
    framesOut: link.stats.framesOut,
    condemned: link.unsupportedReason !== null,
  };
}

/** The sentence itself, for the cases that poll on it rather than read the bar. */
function saysUnserved(link, witness) {
  return routeUnserved(factsFor(link, witness));
}

export function registerMuxTreeCases(getServer, legacyPort) {
  let legacy = null;
  // Derived rather than plumbed: one env var already names this block, and each
  // extra one would be another thing to keep in step with the CI invocation.
  const refusePort = legacyPort + 1;
  const swapPort = legacyPort + 2;
  const freezePort = legacyPort + 3;
  const slowPort = legacyPort + 4;
  const holdPort = legacyPort + 5;
  const blockPort = legacyPort + 6;
  const deafPort = legacyPort + 7;
  const holePort = legacyPort + 8;
  const leverPort = legacyPort + 9;
  const killPort = legacyPort + 10;
  const killProxyPort = legacyPort + 11;
  const reloadPort = legacyPort + 12;
  const outagePort = legacyPort + 13;
  const outageProxyPort = legacyPort + 14;
  const holdOtherPort = legacyPort + 15;
  const darkPort = legacyPort + 16;
  const strandPort = legacyPort + 17;
  const wedgePort = legacyPort + 18;
  const slowRoomPort = legacyPort + 19;
  const accruePort = legacyPort + 20;
  const slowMuxPort = legacyPort + 21;

  test('80a the shipped MuxLink carries _tree over the real server, and converges', async () => {
    const server = getServer();
    const workspace = 'muxtree80a';
    const ann = new Y.Doc();
    const bob = new Y.Doc();
    const a = realLink(server, workspace);
    const b = realLink(server, workspace);
    const annRoom = new MuxRoom(a.link, '_tree', ann);
    const bobRoom = new MuxRoom(b.link, '_tree', bob);
    try {
      a.link.connect();
      b.link.connect();
      assert.equal(await annRoom.whenSynced(5_000), true, 'the mux tree never synced');
      assert.equal(await bobRoom.whenSynced(5_000), true, 'the second client never synced');

      ann.getMap('nodes').set('n1', { k: 'f', p: 'a.md' });
      assert.equal(
        await until(() => bob.getMap('nodes').get('n1')?.p === 'a.md', 5_000), true,
        'the tree edit never crossed the mux',
      );

      // Back the other way, and read off the server with a connection neither
      // client owns — the shipped per-room route, onto the same document.
      bob.getMap('nodes').set('n2', { k: 'd', p: 'folder' });
      assert.equal(
        await until(() => ann.getMap('nodes').get('n2')?.p === 'folder', 5_000), true,
        'the reply never came back',
      );

      const observer = new Y.Doc();
      const link = new DocLink(server.url('_tree', workspace), observer);
      link.connect();
      assert.equal(await link.waitSync(5_000), true, 'the observer never synced');
      assert.equal(observer.getMap('nodes').get('n1')?.p, 'a.md',
        'the server does not hold what the mux client wrote');
      assert.equal(observer.getMap('nodes').get('n2')?.p, 'folder');
      link.destroy();
      observer.destroy();
    } finally {
      annRoom.destroy(); bobRoom.destroy();
      a.link.destroy(); b.link.destroy();
      ann.destroy(); bob.destroy();
    }
  });

  test('80b a flush over the mux is confirmed by DocHub, not by the socket draining', async () => {
    // `ProviderAck` writes a SyncStep1 behind the updates it wants acknowledged;
    // only a server that processed them in order can answer it. This case shows
    // DocHub does, over the mux.
    const server = getServer();
    const workspace = 'muxtree80b';
    const doc = new Y.Doc();
    const { link } = realLink(server, workspace);
    const room = new MuxRoom(link, 'n_AbCdEfGhIjKlMnOpQrStUv', doc);
    try {
      link.connect();
      assert.equal(await room.whenSynced(5_000), true);
      doc.getText('content').insert(0, 'confirmed over one socket');
      assert.equal(await room.flush(5_000), true, 'a real round trip was not confirmed');

      // The confirmation is only worth anything if the bytes are really there.
      const observer = new Y.Doc();
      const check = new DocLink(server.url('n_AbCdEfGhIjKlMnOpQrStUv', workspace), observer);
      check.connect();
      assert.equal(await check.waitSync(5_000), true);
      assert.equal(observer.getText('content').toString(), 'confirmed over one socket',
        'flush confirmed content the server does not hold');
      check.destroy();
      observer.destroy();
    } finally {
      room.destroy(); link.destroy(); doc.destroy();
    }
  });

  test('80c a client whose server predates the mux falls back and still syncs the tree', async () => {
    // Against a real pre-mux server process. Such a server accepts `/_mux` and
    // serves it as an ordinary room, so the connection succeeding tells the
    // client nothing.
    const workspace = 'muxtree80c';
    const tree = new TreeDoc();
    const { link, socketCount } = realLink(legacy, workspace);
    const notices = [];
    const transport = openTreeTransport(
      link,
      tree.doc,
      {
        serverUrl: `ws://127.0.0.1:${legacy.port}`,
        serverKey: legacy.serverKey,
        workspaceId: workspace,
      },
      (reason) => notices.push(reason),
    );
    const peer = new Y.Doc();
    const peerLink = new DocLink(legacy.url('_tree', workspace), peer);
    try {
      transport.connect();

      // The verdict, from the old server's own first message.
      assert.equal(await until(() => notices.length > 0, 8_000), true,
        'a server with no /_mux route was never detected');
      assert.deepEqual(notices, ['not-a-frame'],
        `expected the first-message verdict, got ${JSON.stringify(notices)}`);
      assert.equal(link.unsupportedReason, 'not-a-frame');
      assert.equal(link.connected, false, 'the mux link stayed up on a server that cannot serve it');

      // And the tree works anyway, over the per-room route.
      assert.equal(await transport.whenSynced(8_000), true,
        'the fallback never synced the tree');
      tree.doc.getMap('nodes').set('n1', { k: 'f', p: 'legacy.md' });

      peerLink.connect();
      assert.equal(await peerLink.waitSync(5_000), true);
      assert.equal(
        await until(() => peer.getMap('nodes').get('n1')?.p === 'legacy.md', 5_000), true,
        'the fallback client never reached the old server',
      );

      // Exactly one mux socket was ever dialled, and it is closed: the fallback
      // does not keep retrying a route that will never exist.
      assert.equal(socketCount(), 1, `the link kept dialling: ${socketCount()} sockets`);
      await sleep(300);
      assert.equal(socketCount(), 1, 'the link re-dialled a server already known to be old');
    } finally {
      transport.destroy();
      link.destroy();
      peerLink.destroy();
      peer.destroy();
      tree.doc.destroy();
    }
  });

  test('80d one socket carries _tree AND a note room — the count the slice is about', async () => {
    // A second room costs no second socket. Two rooms on the per-room route are
    // two WebSocketProviders and two sockets; here they are two rooms on one
    // socket, both converging.
    const server = getServer();
    const workspace = 'muxtree80d';
    const tree = new Y.Doc();
    const note = new Y.Doc();
    const { link, socketCount } = realLink(server, workspace);
    const treeRoom = new MuxRoom(link, '_tree', tree);
    const noteRoom = new MuxRoom(link, 'n_AbCdEfGhIjKlMnOpQrStUv', note);
    try {
      link.connect();
      assert.equal(await treeRoom.whenSynced(5_000), true);
      assert.equal(await noteRoom.whenSynced(5_000), true);
      assert.equal(socketCount(), 1, `two rooms opened ${socketCount()} sockets`);
      assert.equal(link.roomCount, 2);

      tree.getMap('nodes').set('n1', { k: 'f', p: 'both.md' });
      note.getText('content').insert(0, 'and the note too');
      assert.equal(await treeRoom.flush(5_000), true);
      assert.equal(await noteRoom.flush(5_000), true);

      for (const [room, read, expected] of [
        ['_tree', (d) => d.getMap('nodes').get('n1')?.p, 'both.md'],
        ['n_AbCdEfGhIjKlMnOpQrStUv', (d) => d.getText('content').toString(), 'and the note too'],
      ]) {
        const observer = new Y.Doc();
        const check = new DocLink(server.url(room, workspace), observer);
        check.connect();
        assert.equal(await check.waitSync(5_000), true, `${room} observer never synced`);
        assert.equal(read(observer), expected, `${room} did not reach the server`);
        check.destroy();
        observer.destroy();
      }
      assert.equal(socketCount(), 1, 'the link opened a second socket while running');
    } finally {
      treeRoom.destroy(); noteRoom.destroy();
      link.destroy(); tree.destroy(); note.destroy();
    }
  });

  test('80e reconnect re-handshakes every room on the one socket, and nothing is lost', async () => {
    const server = getServer();
    const workspace = 'muxtree80e';
    const tree = new Y.Doc();
    const note = new Y.Doc();
    const { link, opened, socketCount } = realLink(server, workspace, {
      backoffMs: [20],
      jitter: 0,
    });
    const treeRoom = new MuxRoom(link, '_tree', tree);
    const noteRoom = new MuxRoom(link, 'n_ZyXwVuTsRqPoNmLkJiHgFe', note);
    try {
      link.connect();
      assert.equal(await treeRoom.whenSynced(5_000), true);
      assert.equal(await noteRoom.whenSynced(5_000), true);

      // The socket dies under both rooms at once: one drop is every room's drop.
      opened[0].terminate();
      // `terminate()` moves `readyState` to CLOSED in this tick while the close
      // event lands on a later one, so a room's `synced` has to be the
      // conjunction of a completed handshake and a live link.
      assert.equal(
        await until(() => !treeRoom.synced && !noteRoom.synced, 3_000), true,
        'a dead socket left a room claiming to be synced',
      );
      assert.equal(link.connected, false, 'the link never noticed');

      // Edits made while it was down go up as real Yjs deltas on reconnect.
      tree.getMap('nodes').set('n1', { k: 'f', p: 'offline.md' });
      note.getText('content').insert(0, 'written while offline');

      assert.equal(await until(() => link.connected, 8_000), true, 'the ladder never reconnected');
      assert.equal(await treeRoom.whenSynced(5_000), true, 'the tree never re-synced');
      assert.equal(await noteRoom.whenSynced(5_000), true, 'the note never re-synced');
      assert.equal(await treeRoom.flush(5_000), true);
      assert.equal(await noteRoom.flush(5_000), true);
      assert.equal(socketCount(), 2, `one reconnect dialled ${socketCount()} sockets in total`);

      const observer = new Y.Doc();
      const check = new DocLink(server.url('n_ZyXwVuTsRqPoNmLkJiHgFe', workspace), observer);
      check.connect();
      assert.equal(await check.waitSync(5_000), true);
      assert.equal(observer.getText('content').toString(), 'written while offline',
        'the offline edit never reached the server after reconnect');
      check.destroy();
      observer.destroy();
    } finally {
      treeRoom.destroy(); noteRoom.destroy();
      link.destroy(); tree.destroy(); note.destroy();
    }
  });


  test('80f a server whose /_mux upgrade is REFUSED still gets a verdict, and the tree', async () => {
    // Against a real server behind a proxy that answers 404 on `/_mux` and
    // forwards every other path: the canonical reverse-proxy misconfiguration,
    // and INSTALL.md tells self-hosters to put a proxy in front without giving
    // them a config. A refused upgrade never produces an open socket, so the
    // verdict cannot rest on one, while a plain per-room client on the same path
    // syncs.
    const server = getServer();
    const workspace = 'muxtree80f';
    const proxy = hostileProxy({ listen: refusePort, target: server.port, mode: 'refuse' });
    await proxy.start();
    const url = `ws://127.0.0.1:${refusePort}`;
    const tree = new TreeDoc();
    const opened = [];
    const link = new MuxLink({
      serverUrl: url,
      serverKey: server.serverKey,
      workspaceId: workspace,
      openSocket: (u) => { const s = new WebSocket(u); s.on('error', () => undefined); opened.push(s); return s; },
    });
    const notices = [];
    const transport = openTreeTransport(
      link, tree.doc,
      { serverUrl: url, serverKey: server.serverKey, workspaceId: workspace },
      (reason) => notices.push(reason),
    );
    // The only exit from read-only, registered where `main.ts` registers it.
    // `Bootstrap.onReconnect` is both the reconnect pass and the one thing that
    // clears `_readOnlyReason`, and the adopted probe is already connected when
    // the swap happens, so a bridge that only waited for the next transition
    // would hand the session no way out.
    const connects = [];
    transport.onConnected(() => connects.push(Date.now()));
    const peer = new Y.Doc();
    const peerLink = new DocLink(server.url('_tree', workspace), peer);
    try {
      const started = Date.now();
      transport.connect();

      assert.equal(await transport.whenSynced(TREE_SYNC_TIMEOUT_MS), true,
        'a blocked /_mux route left the tree unsynced against a server that works');
      const took = Date.now() - started;
      assert.ok(took < TREE_SYNC_TIMEOUT_MS,
        `the fallback took ${took}ms, past the tree's own ${TREE_SYNC_TIMEOUT_MS}ms deadline`);

      assert.deepEqual(notices, ['unreachable'],
        `expected the route verdict, got ${JSON.stringify(notices)}`);
      assert.equal(link.unsupportedReason, 'unreachable');
      // And the sentence must not be the other one: this server is current.
      assert.equal(legacyNoticeFor('unreachable'), MUX_UNREACHABLE_NOTICE);

      tree.doc.getMap('nodes').set('n1', { k: 'f', p: 'blocked-route.md' });
      peerLink.connect();
      assert.equal(await peerLink.waitSync(5_000), true, 'the observer never synced');
      assert.equal(
        await until(() => peer.getMap('nodes').get('n1')?.p === 'blocked-route.md', 5_000), true,
        'the fallback never reached the server through the route that does work',
      );

      assert.equal(connects.length, 1,
        `the swap delivered ${connects.length} connected transitions, so a session that`
        + ' had gone read-only before it has no way back');
      assert.equal(transport.connected, true);

      const dialled = opened.length;
      await sleep(300);
      assert.equal(opened.length, dialled, 'the link kept dialling a route already refused');
    } finally {
      transport.destroy(); link.destroy();
      peerLink.destroy(); peer.destroy(); tree.doc.destroy();
      await proxy.stop();
    }
  });

  test('80g a server rolled back to a pre-P3 build is demoted, and the tree keeps syncing', async () => {
    // Against two real processes on the same port and the same data dir. The
    // legacy check latches per socket, not per link, so the replacement server is
    // examined on what it says. A link-wide latch would stall the session
    // silently until Obsidian restarts.
    const workspace = 'muxtree80g';
    let current = await startServer({ port: swapPort });
    const dir = current.dir;
    const key = current.serverKey;
    const url = `ws://127.0.0.1:${swapPort}`;
    const tree = new TreeDoc();
    const link = new MuxLink({
      serverUrl: url, serverKey: key, workspaceId: workspace,
      openSocket: (u) => { const s = new WebSocket(u); s.on('error', () => undefined); return s; },
      backoffMs: [50], jitter: 0,
    });
    const notices = [];
    const transport = openTreeTransport(
      link, tree.doc, { serverUrl: url, serverKey: key, workspaceId: workspace },
      (reason) => notices.push(reason),
    );
    let rolled = null;
    const peer = new Y.Doc();
    let peerLink = null;
    try {
      transport.connect();
      assert.equal(await transport.whenSynced(8_000), true, 'the tree never synced on the mux');
      assert.equal(link.unsupportedReason, null);

      await current.stop();
      rolled = await startServer({ port: swapPort, dir, entry: LEGACY_ENTRY });
      assert.equal(rolled.serverKey, key, 'the rolled-back server has a different key');

      assert.equal(await until(() => link.unsupportedReason !== null, 15_000), true,
        'the replacement server was never examined');
      assert.deepEqual(notices, ['not-a-frame'],
        `expected the first-message verdict, got ${JSON.stringify(notices)}`);

      assert.equal(await transport.whenSynced(TREE_SYNC_TIMEOUT_MS), true,
        'the tree never synced against the server it was rolled back to');
      tree.doc.getMap('nodes').set('n1', { k: 'f', p: 'after-rollback.md' });

      peerLink = new DocLink(rolled.url('_tree', workspace), peer);
      peerLink.connect();
      assert.equal(await peerLink.waitSync(5_000), true);
      assert.equal(
        await until(() => peer.getMap('nodes').get('n1')?.p === 'after-rollback.md', 5_000), true,
        'the edit never reached the rolled-back server',
      );
    } finally {
      transport.destroy(); link.destroy();
      peerLink?.destroy(); peer.destroy(); tree.doc.destroy();
      if (rolled !== null) { await rolled.stop(); rolled.cleanup(); }
      else { await current.stop(); current.cleanup(); }
    }
  });

  test('80h a socket that is OPEN and dead is noticed, and the ladder brings the room back', async () => {
    // The path is really frozen: a TCP proxy that stops forwarding in both
    // directions with no FIN and no RST. `readyState` never moves, so nothing
    // that reads it can tell.
    //
    // The timeout here is short so the suite stays fast; the shipped 30 s is
    // pinned by the unit test. What only a real socket can settle is that a
    // frozen path really does look alive until something asks.
    const server = getServer();
    const workspace = 'muxtree80h';
    const proxy = freezableProxy({ listen: freezePort, target: server.port });
    const url = await proxy.start();
    const doc = new Y.Doc();
    const opened = [];
    const link = new MuxLink({
      serverUrl: url,
      serverKey: server.serverKey,
      workspaceId: workspace,
      openSocket: (u) => { const s = new WebSocket(u); s.on('error', () => undefined); opened.push(s); return s; },
      idleTimeoutMs: 1_500,
      backoffMs: [50],
      jitter: 0,
    });
    const room = new MuxRoom(link, '_tree', doc);
    try {
      link.connect();
      assert.equal(await room.whenSynced(5_000), true, 'the room never synced');

      proxy.freeze();
      doc.getMap('nodes').set('n1', { k: 'f', p: 'written-into-the-void.md' });
      // The socket is still open by every measure the platform offers.
      assert.equal(link.rawSocket?.readyState, 1, 'the frozen socket reported itself closed');

      assert.equal(await until(() => !room.synced, 6_000), true,
        'a room on a dead-but-open socket went on reporting itself synced');
      assert.equal(link.stats.idleClosures >= 1, true, 'nothing closed the dead socket');

      proxy.thaw();
      assert.equal(await until(() => link.connected && room.synced, 10_000), true,
        'the ladder never brought the room back once the path recovered');
      assert.equal(await room.flush(5_000), true, 'the recovered room could not confirm a flush');

      const observer = new Y.Doc();
      const check = new DocLink(server.url('_tree', workspace), observer);
      check.connect();
      assert.equal(await check.waitSync(5_000), true);
      assert.equal(observer.getMap('nodes').get('n1')?.p, 'written-into-the-void.md',
        'the edit made while the path was frozen never went up');
      check.destroy();
      observer.destroy();
    } finally {
      room.destroy(); link.destroy(); doc.destroy();
      await proxy.stop();
    }
  });

  test('80i a path that is merely SLOW keeps the mux — a demotion is not a stopwatch', async () => {
    // `MuxLink` bounds a dial, so on a path whose upgrade is slower than the bound
    // a verdict would only be a statement about the bound. Two rules prevent
    // that, and this case holds both. A dial the client abandoned may not condemn
    // anything, so no number of them is a verdict; and the deadline is a patience
    // ladder that widens on its own until the path is reachable, then resets on
    // the socket that opens. Neither measures anything.
    //
    // The bound and the delay are short so the suite stays fast; what matters is
    // that the first rung is under what the path costs. The shipped 4 s is pinned
    // by the unit tests.
    const server = getServer();
    const workspace = 'muxtree80i';
    const proxy = slowProxy({ listen: slowPort, target: server.port, delayMs: 1_200 });
    const url = await proxy.start();
    const tree = new TreeDoc();
    const link = new MuxLink({
      serverUrl: url,
      serverKey: server.serverKey,
      workspaceId: workspace,
      openSocket: (u) => { const s = new WebSocket(u); s.on('error', () => undefined); return s; },
      connectTimeoutMs: 500,                      // first rung, well under the path's cost
      unreachableDials: 2,
    });
    const notices = [];
    const transport = openTreeTransport(
      link, tree.doc,
      { serverUrl: url, serverKey: server.serverKey, workspaceId: workspace },
      (reason) => notices.push(reason),
    );
    const peer = new Y.Doc();
    const peerLink = new DocLink(server.url('_tree', workspace), peer);
    try {
      transport.connect({ immediate: true });

      assert.equal(await transport.whenSynced(TREE_SYNC_TIMEOUT_MS), true,
        'a slow path left the tree unsynced against a server that answers on it');
      assert.deepEqual(notices, [],
        `a slow path demoted a working session: ${JSON.stringify(notices)}`);
      assert.equal(link.unsupportedReason, null, 'the route was condemned for being slow');
      // And it is really the mux that is carrying it, not the legacy fallback
      // quietly winning: the route served frames on this link.
      assert.equal(link.everServed, true, 'the mux route never opened at all');
      assert.ok(link.stats.framesIn > 0, 'nothing ever came back over /_mux');
      assert.equal(transport.connected, true,
        'the transport cannot say it is in the state its own onConnected announces');
      // Both halves of the ladder, against a real path: the fixed first rung really
      // was too tight here, and the deadline went back to it once a socket opened.
      assert.ok(link.stats.dialsAbandoned >= 1,
        'the first rung was not actually under what this path costs, so this proves nothing');
      assert.equal(link.dialTimeoutMs, 500,
        `the widened deadline outlived the trouble that raised it (${link.dialTimeoutMs}ms)`);
      assert.equal(saysUnserved(link, transport), false,
        'a path that merely took its time was described as delivering nothing');

      tree.doc.getMap('nodes').set('n1', { k: 'f', p: 'slow-path.md' });
      peerLink.connect();
      assert.equal(await peerLink.waitSync(5_000), true, 'the observer never synced');
      assert.equal(
        await until(() => peer.getMap('nodes').get('n1')?.p === 'slow-path.md', 5_000), true,
        'the edit never reached the server over the route that was kept',
      );
    } finally {
      transport.destroy(); link.destroy();
      peerLink.destroy(); peer.destroy(); tree.doc.destroy();
      await proxy.stop();
    }
  });

  test('80j a route that has answered is not condemned by a silence after a cut', async () => {
    // Silence is never a verdict. The proxy passes the HTTP 101 through untouched
    // and holds the server's first frame on the second connection only, so the
    // redial after an ordinary RST is open, written to, and quiet. A route that
    // has answered must not be condemned for that.
    //
    // The hold is longer than ten seconds on purpose, so that a timer condemning
    // a quiet socket after ten seconds would be caught.
    const server = getServer();
    const workspace = 'muxtree80j';
    const proxy = holdFirstFrameProxy({
      listen: holdPort, target: server.port, holdMs: 12_000, onlyNth: 2,
    });
    const url = await proxy.start();
    const doc = new Y.Doc();
    const link = new MuxLink({
      serverUrl: url,
      serverKey: server.serverKey,
      workspaceId: workspace,
      openSocket: (u) => { const s = new WebSocket(u); s.on('error', () => undefined); return s; },
      backoffMs: [50],
      jitter: 0,
    });
    const notices = [];
    link.onUnsupported((reason) => notices.push(reason));
    const room = new MuxRoom(link, '_tree', doc);
    try {
      link.connect();
      assert.equal(await room.whenSynced(5_000), true, 'the room never synced');
      assert.ok(link.stats.framesIn > 0, 'the route never proved it speaks the protocol');

      const dialsBefore = link.stats.socketsOpened;
      proxy.cutAll();
      doc.getMap('nodes').set('n1', { k: 'f', p: 'held-frame.md' });

      assert.equal(await until(() => link.stats.socketsOpened > dialsBefore, 8_000), true,
        'the ladder never redialled after the cut');
      assert.equal(await until(() => link.connected, 8_000), true,
        'the redial never opened its socket');
      const framesAtRedial = link.stats.framesIn;

      // Eleven seconds of an open socket that has been written to and has said
      // nothing.
      await sleep(11_000);
      assert.equal(link.stats.framesIn, framesAtRedial,
        'the proxy released the held frame early, so this proves nothing');
      assert.equal(link.rawSocket?.readyState, 1, 'the quiet socket was not even open');
      assert.equal(room.synced, false, 'the room claimed a handshake it never completed');
      assert.deepEqual(notices, [],
        `a quiet socket on a proven route was condemned: ${JSON.stringify(notices)}`);
      assert.equal(link.unsupportedReason, null);

      assert.equal(await until(() => room.synced && link.connected, 20_000), true,
        'the room never came back once the held frame was released');
      assert.deepEqual(notices, [], 'a verdict landed while the frame was merely late');
      assert.equal(await room.flush(5_000), true, 'the recovered room could not confirm a flush');

      const observer = new Y.Doc();
      const check = new DocLink(server.url('_tree', workspace), observer);
      check.connect();
      assert.equal(await check.waitSync(5_000), true);
      assert.equal(observer.getMap('nodes').get('n1')?.p, 'held-frame.md',
        'the edit written while the answer was held never went up');
      check.destroy();
      observer.destroy();
    } finally {
      room.destroy(); link.destroy(); doc.destroy();
      await proxy.stop();
    }
  });

  test('80k a route blocked AFTER it has served is retried, not condemned', async () => {
    // The other half of "silence is never a verdict". The evidence behind
    // `unreachable` is a run of dials that produced no socket, which is exactly
    // what an outage, a slept radio, a proxy restart or a tunnel re-key produce on
    // a route that works. So a route that has served this link is retried, not
    // condemned.
    //
    // Here the proxy forwards `/_mux` until the link has proved the route, then
    // 404s it. The ladder is fast so the case is fast; the dials are real.
    const server = getServer();
    const workspace = 'muxtree80k';
    const proxy = hostileProxy({ listen: blockPort, target: server.port, mode: 'forward' });
    await proxy.start();
    const url = `ws://127.0.0.1:${blockPort}`;
    const tree = new TreeDoc();
    const link = new MuxLink({
      serverUrl: url,
      serverKey: server.serverKey,
      workspaceId: workspace,
      openSocket: (u) => { const s = new WebSocket(u); s.on('error', () => undefined); return s; },
      backoffMs: [150],
      jitter: 0,
      unreachableDials: 2,
    });
    const notices = [];
    const transport = openTreeTransport(
      link, tree.doc,
      { serverUrl: url, serverKey: server.serverKey, workspaceId: workspace },
      (reason) => notices.push(reason),
    );
    try {
      transport.connect({ immediate: true });
      assert.equal(await transport.whenSynced(TREE_SYNC_TIMEOUT_MS), true,
        'the tree never synced over the forwarded /_mux route');
      assert.equal(link.everServed, true, 'the route never proved itself');

      // The route goes away underneath a session that has already used it.
      proxy.setMode('refuse');
      proxy.cutAll();
      const failedBefore = link.stats.dialsFailed;
      assert.equal(await until(() => link.stats.dialsFailed >= failedBefore + 4, 8_000), true,
        'the ladder stopped dialling a route it should be retrying');
      assert.deepEqual(notices, [],
        `a route that had served this link was condemned: ${JSON.stringify(notices)}`);
      assert.equal(link.unsupportedReason, null, 'a blocked route demoted a proven session');

      // And it comes back on its own when the route does.
      proxy.setMode('forward');
      assert.equal(await until(() => link.connected && transport.synced, 10_000), true,
        'the ladder never brought the mux back once the route returned');
      assert.equal(link.unsupportedReason, null);
      assert.deepEqual(notices, []);
    } finally {
      transport.destroy(); link.destroy(); tree.doc.destroy();
      await proxy.stop();
    }
  });

  test('80l a route that upgrades and then says NOTHING is reported, in words, to the user',
    async () => {
      // The user must be told, and not with "ShadowLink could not reach the
      // workspace", which is the one claim a control client on the same path
      // disproves.
      //
      // Nothing here infers a cause. The probe establishes that the server answers;
      // the link's own counters say nothing has come back; the bar says both and
      // names the setting. The idle timeout is short so the case is fast; the
      // shipped 30 s is pinned by the unit tests.
      const server = getServer();
      const workspace = 'muxtree80l';
      const proxy = deafMuxProxy({ listen: deafPort, target: server.port });
      const url = await proxy.start();
      const tree = new TreeDoc();
      const link = new MuxLink({
        serverUrl: url,
        serverKey: server.serverKey,
        workspaceId: workspace,
        openSocket: (u) => { const s = new WebSocket(u); s.on('error', () => undefined); return s; },
        idleTimeoutMs: 1_500,
        backoffMs: [100],
        jitter: 0,
        unreachableDials: 2,
      });
      const notices = [];
      const transport = openTreeTransport(
        link, tree.doc,
        { serverUrl: url, serverKey: server.serverKey, workspaceId: workspace },
        (reason) => notices.push(reason),
      );
      const peer = new Y.Doc();
      const peerLink = new DocLink(`${url}/_tree?t=${encodeURIComponent(server.serverKey)}&w=${workspace}`, peer);
      try {
        transport.connect({ immediate: true });

        // The route really is deaf, and really is open: frames go out and the
        // upgrade succeeded.
        assert.equal(await until(() => link.stats.framesOut > 0, 8_000), true,
          'nothing was ever written into the route, so it was never asked anything');
        assert.equal(link.stats.framesIn, 0, 'the proxy let something through, so this proves nothing');

        assert.equal(await until(() => saysUnserved(link, transport), 20_000), true,
          'a route that upgrades and answers nothing produced no statement at all');
        assert.equal(link.unsupportedReason, null,
          'a silence was turned into a verdict about the server');
        assert.deepEqual(notices, [],
          `the user was told something about their server: ${JSON.stringify(notices)}`);
        assert.equal(link.stats.framesIn, 0);
        // On the first closure, not the second. The report that builds the probe
        // arrives before the probe has connected, so the decision has to be retaken
        // when the probe can answer rather than at the next report, which at the
        // shipped 30 s watchdog would double the wait.
        assert.equal(link.stats.idleClosures, 1,
          `the statement waited ${link.stats.idleClosures} liveness cycles for evidence that`
          + ' was complete after one');

        // What a user actually sees, composed the way `main.ts` composes it, with
        // the read-only sentence a bootstrap would have produced already up.
        const bar = barFor(link, {
          witness: transport,
          paused: 'ShadowLink could not reach the workspace. Editing locally; sync is paused.',
        });
        assert.equal(bar.text, 'ShadowLink: not syncing');
        assert.match(bar.tooltip, /can reach your server/);
        assert.match(bar.tooltip, /none have come back/);
        assert.match(bar.tooltip, /"Use the compatibility connection"/,
          'the one remedy the user has was not named where they are looking');
        assert.equal(bar.tooltip.includes('could not reach'), false,
          'the bar repeated the claim this case disproves');

        // And the claim is true: the server answers on the route that works.
        peerLink.connect();
        assert.equal(await peerLink.waitSync(8_000), true,
          'the control client could not sync either, so "can reach your server" is false');

        // It is a state, not a latch: the link goes on retrying, and nothing decides.
        const sockets = link.stats.socketsOpened;
        await sleep(2_500);
        assert.ok(link.stats.socketsOpened > sockets, 'the link stopped retrying the route');
        assert.equal(link.unsupportedReason, null);
        assert.equal(saysUnserved(link, transport), true);
        assert.deepEqual(notices, []);
      } finally {
        transport.destroy(); link.destroy();
        peerLink.destroy(); peer.destroy(); tree.doc.destroy();
        await proxy.stop();
      }
    });

  test('80m a black-holed /_mux upgrade says only what is true of it: nothing', async () => {
    // This shape gets no verdict, no statement and no probe, and that costs the
    // automatic fallback here. Every dial on it is one the client ended, and a
    // variable-latency path serving `/_mux` normally produces dials of exactly
    // the same shape: a deadline is not an observation about the route in either
    // direction. A verdict from it would permanently demote a healthy server
    // behind a slow proxy; a statement from it would tell that user nothing is
    // coming back.
    //
    // What the user sees is the read-only sentence, which is true: this device
    // could not reach the workspace. The lever is in Settings under "This
    // device", and 80n proves it works on exactly this shape.
    const server = getServer();
    const workspace = 'muxtree80m';
    const proxy = hostileProxy({ listen: holePort, target: server.port, mode: 'blackhole' });
    await proxy.start();
    const url = `ws://127.0.0.1:${holePort}`;
    const tree = new TreeDoc();
    const link = new MuxLink({
      serverUrl: url,
      serverKey: server.serverKey,
      workspaceId: workspace,
      openSocket: (u) => { const s = new WebSocket(u); s.on('error', () => undefined); return s; },
      connectTimeoutMs: 400,
      backoffMs: [100],
      jitter: 0,
      unreachableDials: 2,
    });
    const notices = [];
    const transport = openTreeTransport(
      link, tree.doc,
      { serverUrl: url, serverKey: server.serverKey, workspaceId: workspace },
      (reason) => notices.push(reason),
    );
    try {
      transport.connect({ immediate: true });

      // Long enough for four rungs of the ladder on this proxy.
      assert.equal(await until(() => link.stats.dialsAbandoned >= 4, 20_000), true,
        'no dial actually ran out of time, so this proves nothing');
      assert.equal(link.stats.dialsRefused, 0, 'the path refused something after all');
      assert.equal(link.routeRefused, false);
      assert.equal(link.unsupportedReason, null,
        'a run of the client\'s own deadlines condemned the route');
      assert.equal(saysUnserved(link, transport), false,
        'a run of the client\'s own deadlines produced a sentence about the route');
      assert.deepEqual(notices, [],
        `the user was told about their server from a stopwatch: ${JSON.stringify(notices)}`);
      assert.equal(link.stats.socketsOpened > 0, true, 'no dial was ever made');
      assert.equal(link.stats.framesOut, 0, 'a socket opened, so this is the wrong shape');

      // And what the user sees is the read-only sentence, unimproved and true.
      const paused = 'ShadowLink could not reach the workspace. Editing locally; sync is paused.';
      const bar = barFor(link, { witness: transport, paused });
      assert.equal(bar.text, 'ShadowLink: paused');
      assert.equal(bar.tooltip, paused);
    } finally {
      transport.destroy(); link.destroy(); tree.doc.destroy();
      await proxy.stop();
    }
  });

  test('80n the compatibility connection syncs the tree on the route that defeated the mux',
    async () => {
      // The lever, on the shape it is for, and the reason 80l and 80m may end
      // with an unsynced tree. `main.ts` builds exactly this when
      // `useCompatibilityConnection` is on: the mux is never dialled, and the
      // transport is the per-room `LegacyTreeTransport`.
      const server = getServer();
      const workspace = 'muxtree80n';
      const proxy = deafMuxProxy({ listen: leverPort, target: server.port });
      const url = await proxy.start();
      const tree = new TreeDoc();
      const transport = new LegacyTreeTransport(
        { serverUrl: url, serverKey: server.serverKey, workspaceId: workspace },
        tree.doc,
      );
      const peer = new Y.Doc();
      const peerLink = new DocLink(server.url('_tree', workspace), peer);
      try {
        transport.connect();
        assert.equal(await transport.whenSynced(TREE_SYNC_TIMEOUT_MS), true,
          'the one remedy the status bar names does not work on the shape it names it for');
        assert.equal(transport.connected, true);

        tree.doc.getMap('nodes').set('n1', { k: 'f', p: 'compatibility.md' });
        peerLink.connect();
        assert.equal(await peerLink.waitSync(5_000), true, 'the observer never synced');
        assert.equal(
          await until(() => peer.getMap('nodes').get('n1')?.p === 'compatibility.md', 5_000), true,
          'the compatibility connection never reached the server',
        );

        // And it says so, on every state, including this one.
        const bar = barFor(null, {
          ready: true,
          compatibility: { active: true, requested: true, chosen: true },
        });
        assert.equal(bar.text, 'ShadowLink: synced');
        assert.match(bar.tooltip, /using the compatibility connection/);
        assert.match(bar.tooltip, /Turn it off/);

        // And the instant after the toggle, the bar says what is actually running.
        // The transport is chosen once, when the plugin loads, so the setting is an
        // intention until the reload, and this session is still on the connection
        // it built, whichever way the toggle has just gone.
        const justTurnedOff = barFor(null, {
          ready: true,
          compatibility: { active: true, requested: false, chosen: true },
        });
        assert.match(justTurnedOff.tooltip, /still using the compatibility connection/,
          'a session still on the compatibility connection stopped disclosing it');
        assert.match(justTurnedOff.tooltip, /Reload the plugin/);

        const justTurnedOn = barFor(null, {
          ready: true,
          compatibility: { active: false, requested: true, chosen: false },
        });
        assert.match(justTurnedOn.tooltip, /still using the multiplexed connection/,
          'a session still on the mux claimed the fix was already in force');
        assert.match(justTurnedOn.tooltip, /Reload the plugin to apply it/);
      } finally {
        transport.destroy();
        peerLink.destroy(); peer.destroy(); tree.doc.destroy();
        await proxy.stop();
      }
    });

  test('80o the sentence is retracted when the server it claims is reachable dies',
    async () => {
      // The ordinary case rather than an exotic one: a server restarting, a laptop
      // closing, a Wi-Fi association dropping. With `/_mux` deaf the bar says
      // "ShadowLink can reach your server, but nothing is coming back"; once the
      // server process dies that claim is false, and because it outranks
      // `paused` it would hide the sentence that has just become true. This case
      // owns its own server because it kills it.
      const own = await startServer({ port: killPort });
      const workspace = 'muxtree80o';
      const proxy = deafMuxProxy({ listen: killProxyPort, target: killPort });
      const url = await proxy.start();
      const tree = new TreeDoc();
      const link = new MuxLink({
        serverUrl: url,
        serverKey: own.serverKey,
        workspaceId: workspace,
        openSocket: (u) => { const s = new WebSocket(u); s.on('error', () => undefined); return s; },
        idleTimeoutMs: 1_500,
        backoffMs: [100],
        jitter: 0,
        unreachableDials: 2,
      });
      const notices = [];
      const transport = openTreeTransport(
        link, tree.doc,
        { serverUrl: url, serverKey: own.serverKey, workspaceId: workspace },
        (reason) => notices.push(reason),
      );
      try {
        transport.connect({ immediate: true });
        assert.equal(await until(() => saysUnserved(link, transport), 20_000), true,
          'the deaf route never produced the statement this case is about retracting');

        const paused = 'ShadowLink could not reach the workspace. Editing locally; sync is paused.';
        assert.equal(barFor(link, { witness: transport, paused }).text, 'ShadowLink: not syncing');

        // The server goes away. Nothing about the route changes; what changes is
        // that the claim the sentence rests on has stopped being true.
        await own.stop();

        assert.equal(await until(() => link.stats.dialsRefused > 0, 20_000), true,
          'the dead server produced no refused dial, so this proves nothing');
        assert.equal(await until(() => !saysUnserved(link, transport), 10_000), true,
          'the bar went on claiming a dead server was reachable');
        assert.equal(link.unsupportedReason, null,
          'a server that is merely gone was condemned as a blocked route');
        assert.deepEqual(notices, [],
          `the user was told about their deployment: ${JSON.stringify(notices)}`);

        // And the sentence that is true is no longer suppressed.
        const bar = barFor(link, { witness: transport, paused });
        assert.equal(bar.text, 'ShadowLink: paused');
        assert.equal(bar.tooltip, paused);
      } finally {
        transport.destroy(); link.destroy(); tree.doc.destroy();
        await proxy.stop();
        await own.stop();
        own.cleanup();
      }
    });

  test('80p a route that went deaf and is THEN refused still reaches the verdict', async () => {
    // Deaf first, then refused: the ordering a proxy reload produces, nothing
    // exotic. The deaf phase's answer must not shut the bridge against the
    // verdict the refused phase earns. Nothing may become unreachable for a
    // session because of the order two shapes arrived in.
    const server = getServer();
    const workspace = 'muxtree80p';
    const proxy = deafMuxProxy({ listen: reloadPort, target: server.port });
    const url = await proxy.start();
    const tree = new TreeDoc();
    const link = new MuxLink({
      serverUrl: url,
      serverKey: server.serverKey,
      workspaceId: workspace,
      openSocket: (u) => { const s = new WebSocket(u); s.on('error', () => undefined); return s; },
      idleTimeoutMs: 1_500,
      backoffMs: [100],
      jitter: 0,
      unreachableDials: 2,
    });
    const notices = [];
    const transport = openTreeTransport(
      link, tree.doc,
      { serverUrl: url, serverKey: server.serverKey, workspaceId: workspace },
      (reason) => notices.push(reason),
    );
    try {
      transport.connect({ immediate: true });
      assert.equal(await until(() => saysUnserved(link, transport), 20_000), true,
        'the deaf phase never reported, so the ordering this case is about never happened');

      // The proxy is reloaded into the other misconfiguration: 404 on `/_mux`,
      // every other path still forwarded, and the live pairs RST.
      proxy.refuseMux();
      proxy.cutAll();

      assert.equal(await until(() => link.unsupportedReason === 'unreachable', 20_000), true,
        'a route the path is now refusing could not be condemned, because an earlier '
        + 'answer had shut the only door to the verdict');
      assert.deepEqual(notices, ['unreachable']);
      assert.ok(link.stats.dialsRefused >= 2, 'the verdict rested on something else');
      assert.equal(await until(() => transport.synced, 20_000), true,
        'the tree never reached the route that works');
      assert.equal(saysUnserved(link, transport), false,
        'a session that had already fallen back was still told nothing was syncing');
      // Read where the user reads it: after the fallback the mux is not what
      // carries the tree, so "nothing is syncing" would be false.
      const bar = barFor(link, { witness: transport, ready: true });
      assert.equal(bar.text, 'ShadowLink: synced');
      assert.equal(bar.tooltip.includes('nothing is coming back'), false,
        'a synced session was told its multiplexed connection was delivering nothing');
    } finally {
      transport.destroy(); link.destroy(); tree.doc.destroy();
      await proxy.stop();
    }
  });

  test('80q a server that was down when the client started is not demoted for it', async () => {
    // A plain restart: a real `server/index.js` stopped before the client starts
    // and restarted later, then serving `/_mux` normally for the rest of the run.
    // Refusals counted while the server was down must not become `unreachable`
    // and the proxy-blaming notice once it is back, even while the dial that is
    // about to succeed is still in flight.
    //
    // A verdict is one sentence about one moment: the server answers and this path
    // refuses this route. Nothing here ever observes both at once.
    const workspace = 'muxtree80q';
    const first = await startServer({ port: outagePort });
    const { serverKey, dir } = first;
    // The per-room route comes back at once and `/_mux` takes two seconds, which
    // makes the ordering this case needs happen every time rather than when
    // y-websocket's backoff lands right. See `slowMuxProxy`.
    const proxy = slowMuxProxy({ listen: outageProxyPort, target: outagePort, delayMs: 2_000 });
    const url = await proxy.start();
    await first.stop();                          // down before the client starts

    const tree = new TreeDoc();
    const link = new MuxLink({
      serverUrl: url,
      serverKey,
      workspaceId: workspace,
      openSocket: (u) => { const s = new WebSocket(u); s.on('error', () => undefined); return s; },
      backoffMs: [150],
      jitter: 0,
      unreachableDials: 2,
    });
    const notices = [];
    const transport = openTreeTransport(
      link, tree.doc, { serverUrl: url, serverKey, workspaceId: workspace },
      (reason) => notices.push(reason),
    );
    let second = null;
    try {
      transport.connect({ immediate: true });
      assert.equal(await until(() => link.routeRefused, 20_000), true,
        'the outage produced no run of refused dials, so this proves nothing');

      second = await startServer({ port: outagePort, dir });
      // The probe answers first, on a route that is up; the mux dial that is going
      // to succeed is still in flight; and the refusals behind it were all counted
      // while nobody knew whether the server existed.
      assert.equal(await until(() => link.everServed, 30_000), true,
        'the mux never came back on a server that is serving /_mux normally');
      assert.equal(link.unsupportedReason, null,
        'refusals gathered while the server was down were cashed in by its recovery');
      assert.deepEqual(notices, [],
        `the user was told to reconfigure a proxy that is fine: ${JSON.stringify(notices)}`);
      assert.equal(await until(() => transport.synced, 20_000), true,
        'the tree never synced over the route that works');
      assert.equal(saysUnserved(link, transport), false,
        'a working route was described as delivering nothing');
      assert.equal(barFor(link, { witness: transport, ready: true }).text, 'ShadowLink: synced');
    } finally {
      transport.destroy(); link.destroy(); tree.doc.destroy();
      await proxy.stop();
      if (second !== null) await second.stop();
      first.cleanup();
    }
  });

  test('80r the sentence ends when the route it rests on stops answering, refused or not',
    async () => {
      // The shape no refused dial covers, isolated. The mux route behaves exactly
      // as it did when the sentence first became true (it still upgrades, it is
      // still deaf, and nothing is refused) while the per-room route the claim
      // "ShadowLink can reach your server" rests on stops answering. There is no
      // retraction to fire: the sentence is computed from the probe's live
      // `synced`, which y-websocket clears on the close, so the claim ends with
      // the socket.
      const server = getServer();
      const workspace = 'muxtree80r';
      const proxy = deafMuxProxy({ listen: holdOtherPort, target: server.port });
      const url = await proxy.start();
      const tree = new TreeDoc();
      const link = new MuxLink({
        serverUrl: url,
        serverKey: server.serverKey,
        workspaceId: workspace,
        openSocket: (u) => { const s = new WebSocket(u); s.on('error', () => undefined); return s; },
        idleTimeoutMs: 1_500,
        backoffMs: [100],
        jitter: 0,
        unreachableDials: 2,
      });
      const notices = [];
      const transport = openTreeTransport(
        link, tree.doc,
        { serverUrl: url, serverKey: server.serverKey, workspaceId: workspace },
        (reason) => notices.push(reason),
      );
      const paused = 'ShadowLink could not reach the workspace. Editing locally; sync is paused.';
      try {
        transport.connect({ immediate: true });
        assert.equal(await until(() => saysUnserved(link, transport), 20_000), true,
          'the deaf route never produced the statement this case is about retracting');
        assert.equal(barFor(link, { witness: transport, paused }).text, 'ShadowLink: not syncing');

        // The link redials a deaf route after each silence. A dial cut before it
        // opened counts as refused, so the cut waits for a socket that is open.
        assert.equal(await until(() => link.connected, 20_000), true, 'the deaf route never opened again');
        const refusedBefore = link.stats.dialsRefused;
        // The per-room route goes dark and the live pairs are RST, which is what a
        // proxy reloaded into a config that has stopped forwarding it does. The mux
        // pair is cut too, but that socket had opened, so nothing is refused.
        proxy.holdOthers();
        proxy.cutAll();

        assert.equal(await until(() => !saysUnserved(link, transport), 20_000), true,
          'the bar went on claiming a server that had stopped answering was reachable');
        assert.equal(link.stats.dialsRefused, refusedBefore,
          'the route was refused after all, so this proves a different thing entirely');
        assert.equal(link.unsupportedReason, null, 'a retraction became a verdict');
        assert.deepEqual(notices, []);

        const bar = barFor(link, { witness: transport, paused });
        assert.equal(bar.text, 'ShadowLink: paused');
        assert.equal(bar.tooltip, paused);
      } finally {
        transport.destroy(); link.destroy(); tree.doc.destroy();
        await proxy.stop();
      }
    });

  test('80s a path that goes DARK ends the sentence, with nothing refused and nothing closed',
    async () => {
      // A path that drops rather than rejects: a firewall DROP rule, a drained
      // load balancer, a dead VPN, a captive portal, a server killed behind any
      // of them. It produces no frame, no refused dial, no condemnation and no
      // re-probe report, so a sentence that needed the link to still be talking
      // would outrank the true one for as long as the path stayed dark.
      //
      // The two counters this case pins are what make it the dark shape rather
      // than one of the covered ones: no dial was refused (80o's retraction) and
      // no socket was closed by the watchdog (the re-probe's). Only the probe's
      // own liveness is left, and it is enough.
      const server = getServer();
      const workspace = 'muxtree80s';
      const proxy = deafMuxProxy({ listen: darkPort, target: server.port });
      const url = await proxy.start();
      const tree = new TreeDoc();
      const link = new MuxLink({
        serverUrl: url,
        serverKey: server.serverKey,
        workspaceId: workspace,
        openSocket: (u) => { const s = new WebSocket(u); s.on('error', () => undefined); return s; },
        idleTimeoutMs: 1_500,
        backoffMs: [100],
        jitter: 0,
        unreachableDials: 2,
      });
      const notices = [];
      const transport = openTreeTransport(
        link, tree.doc,
        { serverUrl: url, serverKey: server.serverKey, workspaceId: workspace },
        (reason) => notices.push(reason),
      );
      const paused = 'ShadowLink could not reach the workspace. Editing locally; sync is paused.';
      try {
        transport.connect({ immediate: true });
        assert.equal(await until(() => saysUnserved(link, transport), 20_000), true,
          'the deaf route never produced the sentence this case is about ending');
        assert.equal(barFor(link, { witness: transport, paused }).text, 'ShadowLink: not syncing');

        // As in 80r: a dial cut before it opened would count as refused.
        assert.equal(await until(() => link.connected, 20_000), true, 'the deaf route never opened again');
        const refusedBefore = link.stats.dialsRefused;
        const closuresBefore = link.stats.idleClosures;
        proxy.holdAll();                           // every new connection accepted, none answered
        proxy.cutAll();                            // and the live ones dropped

        assert.equal(await until(() => !saysUnserved(link, transport), 20_000), true,
          'the sentence outlived the path it was computed from');
        assert.equal(link.stats.dialsRefused, refusedBefore,
          'a dial was refused, so this is 80o\'s shape rather than the dark one');
        assert.equal(link.unsupportedReason, null, 'a path going quiet became a verdict');
        assert.deepEqual(notices, []);

        // And the one sentence that IS true of a device with no path is the one on
        // the bar, rather than being outranked by a claim nothing can still support.
        const bar = barFor(link, { witness: transport, paused });
        assert.equal(bar.text, 'ShadowLink: paused');
        assert.equal(bar.tooltip, paused);
        assert.equal(bar.tooltip.includes('can reach your server'), false);
        // The watchdog is what the other retraction needs, and this case proves it
        // never ran: the mux socket was RST rather than closed for being deaf.
        assert.ok(link.stats.idleClosures <= closuresBefore + 1,
          'the liveness watchdog did the work, so the dark path was never isolated');
      } finally {
        transport.destroy(); link.destroy(); tree.doc.destroy();
        await proxy.stop();
      }
    });

  test('80t a refusal run that breaks with no socket ever opening still says something',
    async () => {
      // A proxy that 404s the first two `/_mux` upgrades and then black-holes every
      // one after: a backend that is down when the client starts and then comes up
      // listening but not yet answering upgrades (a proxy mid-reload, a restarting
      // backend, the slow proxy INSTALL.md sends self-hosters to). Every other
      // route is forwarded untouched throughout, so the server is reachable the
      // whole time.
      //
      // Two refusals build the probe; the probe answers; the run is then broken by
      // a dial this client abandoned; and `reportRoute`'s only two callers are a
      // refusal run (never again here) and the watchdog on an open socket (never
      // again here). So nothing may depend on re-entering a decision. The probe's
      // lifetime belongs to the question rather than to the report that asked it,
      // so it is still up; and the sentence is computed from it, so it is true
      // while it is true.
      const server = getServer();
      const workspace = 'muxtree80t';
      const proxy = deafMuxProxy({ listen: strandPort, target: server.port });
      const url = await proxy.start();
      proxy.refuseMuxTimes(2);
      proxy.holdMux();
      const tree = new TreeDoc();
      const link = new MuxLink({
        serverUrl: url,
        serverKey: server.serverKey,
        workspaceId: workspace,
        openSocket: (u) => { const s = new WebSocket(u); s.on('error', () => undefined); return s; },
        idleTimeoutMs: 1_500,
        connectTimeoutMs: 700,
        backoffMs: [100],
        jitter: 0,
        unreachableDials: 2,
      });
      const notices = [];
      const transport = openTreeTransport(
        link, tree.doc,
        { serverUrl: url, serverKey: server.serverKey, workspaceId: workspace },
        (reason) => notices.push(reason),
      );
      const paused = 'ShadowLink could not reach the workspace. Editing locally; sync is paused.';
      try {
        transport.connect({ immediate: true });

        // The run is gathered and then broken by this client's own deadline, with
        // no socket ever having opened.
        assert.equal(await until(() => link.stats.dialsAbandoned >= 2, 20_000), true,
          'the black hole never produced an abandoned dial, so this is another shape');
        assert.equal(link.stats.dialsRefused, 2, 'the refusal run was not what this case needs');
        assert.equal(link.routeRefused, false, 'the abandoned dial did not break the run');
        assert.equal(link.stats.framesOut, 0, 'a socket opened, so this is 80l\'s shape');
        assert.equal(link.stats.idleClosures, 0, 'the watchdog ran, so a report was still possible');

        // And the session is not stuck: the sentence is true and it names the one
        // lever this user has.
        assert.equal(await until(() => saysUnserved(link, transport), 20_000), true,
          'the session was left with no conclusion of any kind');
        assert.equal(link.unsupportedReason, null,
          'a black hole was condemned on refusals gathered before it started');
        assert.deepEqual(notices, []);

        const bar = barFor(link, { witness: transport, paused });
        assert.equal(bar.text, 'ShadowLink: not syncing');
        assert.match(bar.tooltip, /can reach your server/);
        // The zero-message clause. This is the shape that reaches it in the shipped
        // wiring, and the shape a real self-hoster behind a slow proxy is in.
        assert.match(bar.tooltip, /not carried a single message, in either direction/);
        assert.match(bar.tooltip, /"Use the compatibility connection"/,
          'the one remedy the user has was not named where they are looking');
        assert.equal(bar.tooltip.includes('could not reach'), false,
          'the bar repeated the claim the plugin\'s own live provider disproves');
      } finally {
        transport.destroy(); link.destroy(); tree.doc.destroy();
        await proxy.stop();
      }
    });

  test('80u a probe wedged on a half-open socket is replaced, and the session recovers',
    async () => {
      // The probe lives for the session, so the sentence can be computed from it
      // rather than remembered, and it needs a bound on its own dial. A per-room
      // socket whose TCP handshake completes and whose upgrade is never answered
      // (a firewall that swallows the SYN-ACK's successor, a proxy mid-reload, a
      // backend listening but not yet serving) sits in CONNECTING for ever:
      // `y-websocket`'s watchdog is guarded by `wsconnected` and its reconnect
      // runs out of `onclose`, so neither can fire, and `setupWS` refuses to run
      // again while `ws` is non-null. Without the bound, the sentence and the
      // automatic fallback both go down with a wedged probe.
      //
      // With it, the probe is rebuilt after `MUX_CONNECT_TIMEOUT_MS`, and the
      // sentence, then the verdict, the notice and a synced tree follow.
      const server = getServer();
      const workspace = 'muxtree80u';
      const proxy = deafMuxProxy({ listen: wedgePort, target: server.port });
      const url = await proxy.start();
      // The per-room route is a black hole before the probe is ever built, so the
      // probe's very first dial is the wedged one.
      proxy.holdOthers();
      const tree = new TreeDoc();
      const link = new MuxLink({
        serverUrl: url,
        serverKey: server.serverKey,
        workspaceId: workspace,
        openSocket: (u) => { const s = new WebSocket(u); s.on('error', () => undefined); return s; },
        idleTimeoutMs: 1_500,
        backoffMs: [100],
        jitter: 0,
        unreachableDials: 2,
      });
      const notices = [];
      const transport = openTreeTransport(
        link, tree.doc,
        { serverUrl: url, serverKey: server.serverKey, workspaceId: workspace },
        (reason) => notices.push(reason),
        undefined,
        // The probe's dial bound at a tenth of its shipped value, for the same
        // reason every case here shortens the link's: the shape is what is under
        // test, and 80a-80t would take four minutes at shipped constants.
        { connectTimeoutMs: 700 },
      );
      const paused = 'ShadowLink could not reach the workspace. Editing locally; sync is paused.';
      try {
        transport.connect({ immediate: true });

        // The deaf `/_mux` route reports, the bridge builds its probe, and that
        // probe's socket is accepted and then abandoned by the path.
        assert.equal(await until(() => proxy.counts.othersHeld >= 1, 20_000), true,
          'the probe never dialled the per-room route, so nothing is wedged');
        assert.equal(proxy.counts.othersForwarded, 0,
          'the per-room route answered, so this is not the half-open shape');

        // And now the path is fine again. Nothing tells the client: the wedged
        // socket is still open, still connecting, and still silent.
        proxy.releaseOthers();

        assert.equal(await until(() => saysUnserved(link, transport), 20_000), true,
          'the wedged probe took the sentence down with it for the life of the run');
        assert.ok(proxy.counts.othersForwarded >= 1,
          'the sentence appeared without the probe ever having been replaced');
        assert.equal(link.unsupportedReason, null,
          'a probe that ran out of its own deadline condemned the route');
        assert.deepEqual(notices, [],
          'an absence of evidence was put in front of the user as a verdict');

        const bar = barFor(link, { witness: transport, paused });
        assert.equal(bar.text, 'ShadowLink: not syncing');
        assert.match(bar.tooltip, /can reach your server/);
        assert.match(bar.tooltip, /"Use the compatibility connection"/,
          'the one remedy the user has was not named where they are looking');

        // And the automatic fallback is alive too. The verdict needs a refusal
        // reported while a probe is synced, so a wedged probe would make the
        // demotion unreachable for the session. The replacement is a probe like
        // any other, and the refusal run lands on it.
        proxy.refuseMux();
        assert.equal(await until(() => link.unsupportedReason !== null, 30_000), true,
          'the demotion this bridge exists to make was still unreachable');
        assert.equal(link.unsupportedReason, 'unreachable');
        assert.deepEqual(notices, ['unreachable']);
        assert.equal(await until(() => transport.synced, 20_000), true,
          'the tree never reached the route that was working the whole time');
        assert.equal(saysUnserved(link, transport), false,
          'a session that had already fallen back was told nothing was syncing');
      } finally {
        transport.destroy(); link.destroy(); tree.doc.destroy();
        await proxy.stop();
      }
    });

  test('80v a per-room handshake slower than the top rung still reaches a synced probe',
    async () => {
      // The probe's dial bound must not have a ceiling. If its ladder stopped at
      // `MUX_DIAL_PATIENCE`'s top rung (12 s shipped), a per-room handshake costing
      // more could never produce a synced probe, and the sentence, the verdict,
      // the notice and the tree all rest on one that syncs. The probe exists to
      // witness, and a witness that is always interrupted witnesses nothing.
      //
      // This case is that shape at a tenth of the dial bound, the way every case
      // here shortens the link's: 700 ms rungs give a top shipped rung of 2,100 ms,
      // and the path costs 2,600 ms, outside it and reachable only because the
      // ladder goes on doubling.
      const server = getServer();
      const workspace = 'muxtree80v';
      const proxy = slowRoomProxy({
        listen: slowRoomPort, target: server.port, delayMs: 2_600,
      });
      const url = await proxy.start();
      const tree = new TreeDoc();
      const link = new MuxLink({
        serverUrl: url,
        serverKey: server.serverKey,
        workspaceId: workspace,
        openSocket: (u) => { const s = new WebSocket(u); s.on('error', () => undefined); return s; },
        idleTimeoutMs: 1_500,
        backoffMs: [100],
        jitter: 0,
        unreachableDials: 2,
      });
      const notices = [];
      const transport = openTreeTransport(
        link, tree.doc,
        { serverUrl: url, serverKey: server.serverKey, workspaceId: workspace },
        (reason) => notices.push(reason),
        undefined,
        { connectTimeoutMs: 700 },
      );
      const paused = 'ShadowLink could not reach the workspace. Editing locally; sync is paused.';
      try {
        transport.connect({ immediate: true });

        assert.equal(await until(() => saysUnserved(link, transport), 40_000), true,
          'a per-room route that answers in 2,600 ms never produced a synced probe — '
          + 'the ceiling clamps the dial bound at 2,100 ms and the session dies slow. '
          + `dials=${proxy.counts.others} opened=${proxy.counts.othersOpened} `
          + `mux404=${proxy.counts.mux} verdict=${link.unsupportedReason}`);
        assert.ok(proxy.counts.othersOpened >= 1,
          'the sentence appeared without the per-room route ever having been served');
        assert.ok(proxy.counts.others >= 4,
          `only ${proxy.counts.others} per-room dials — the ladder never walked past its `
          + 'shipped rungs, so this run did not test the ceiling at all');

        const bar = barFor(link, { witness: transport, paused });
        assert.equal(bar.text, 'ShadowLink: not syncing');
        assert.match(bar.tooltip, /can reach your server/);
        assert.match(bar.tooltip, /"Use the compatibility connection"/,
          'the lever was not named to a user whose only route is the slow one');

        // And the automatic fallback lands on the replacement, exactly as it does
        // for the wedge: the verdict needs a refusal reported while a probe is
        // synced, and until now this path has been deaf rather than refusing.
        proxy.refuseMux();
        assert.equal(await until(() => link.unsupportedReason !== null, 30_000), true,
          'the demotion was unreachable on a path that is merely slow');
        assert.equal(link.unsupportedReason, 'unreachable');
        assert.deepEqual(notices, ['unreachable']);
        assert.equal(await until(() => transport.synced, 20_000), true,
          'the tree never reached the route that was answering all along');
      } finally {
        transport.destroy(); link.destroy(); tree.doc.destroy();
        await proxy.stop();
      }
    });

  test('80y a mux handshake slower than the top rung still opens, and says nothing untrue',
    async () => {
      // The same rule as 80v, for the link. A retry carries the deadline of its
      // rung, so with a ceiling a `/_mux` upgrade costing more than the top rung
      // could never complete a dial, and the ladder would re-run the same failure
      // for ever.
      //
      // And it would fail silently. An abandoned dial may not condemn and it
      // breaks the refusal run, so `routeRefused` never fires, `decide` is never
      // reached, no probe is ever built, and there is no verdict, no notice and no
      // sentence.
      //
      // The proxy delays `/_mux` alone and forwards every other route instantly,
      // so a healthy per-room route sits right there and is never dialled
      // (`others` 0): the thing that would dial it is a refusal run, which a run
      // of abandoned dials can never produce. The tree has to arrive over the mux.
      //
      // This case is that shape at a tenth of the link's dial bound, the way 80v
      // shortens the probe's: 700 ms rungs put the top shipped rung at 2,100 ms and
      // the path costs 2,600 ms, so it opens only because the ladder goes on
      // doubling into a 4,200 ms rung.
      const server = getServer();
      const workspace = 'muxtree80y';
      const proxy = slowMuxProxy({
        listen: slowMuxPort, target: server.port, delayMs: 2_600,
      });
      const url = await proxy.start();
      const tree = new TreeDoc();
      const link = new MuxLink({
        serverUrl: url,
        serverKey: server.serverKey,
        workspaceId: workspace,
        openSocket: (u) => { const s = new WebSocket(u); s.on('error', () => undefined); return s; },
        connectTimeoutMs: 700,
        backoffMs: [200],
        jitter: 0,
        unreachableDials: 2,
      });
      const notices = [];
      let probes = 0;
      const transport = openTreeTransport(
        link, tree.doc,
        { serverUrl: url, serverKey: server.serverKey, workspaceId: workspace },
        (reason) => notices.push(reason),
        (config, doc) => { probes += 1; return new LegacyTreeTransport(config, doc); },
        {},
      );
      const paused = 'ShadowLink could not reach the workspace. Editing locally; sync is paused.';
      try {
        transport.connect({ immediate: true });

        // What it says while it waits, sampled throughout. A slow path must not be
        // described as a broken one, and the bar may not name the compatibility
        // lever for a route that is about to work. The sentence is recomputed each
        // poll from the link's own counters and the probe's live `synced`, and on
        // this path there is no probe at all, so it is false because it has
        // nothing to rest on.
        const untrue = [];
        const watching = (async () => {
          while (!transport.synced) {
            if (saysUnserved(link, transport)) untrue.push(`sentence at ${link.stats.dialsAbandoned} dials`);
            const bar = barFor(link, { witness: transport, paused });
            if (bar.text !== 'ShadowLink: paused') untrue.push(`bar said ${bar.text}`);
            await new Promise((resolve) => { setTimeout(resolve, 40); });
          }
        })();

        assert.equal(await until(() => transport.synced, 40_000), true,
          'a healthy CURRENT server serving /_mux, behind a path that merely costs '
          + '2,600 ms, never opened a socket at all — the ceiling clamps the dial '
          + `bound at 2,100 ms and the session dies silent. mux=${proxy.counts.mux} `
          + `opened=${proxy.counts.muxOpened} abandoned=${link.stats.dialsAbandoned} `
          + `refused=${link.stats.dialsRefused} probes=${probes}`);
        await watching;

        assert.ok(proxy.counts.muxOpened >= 1, 'the tree synced without the mux ever opening');
        assert.ok(link.stats.framesIn > 0, 'the link opened but carried nothing');
        assert.ok(link.stats.dialsAbandoned >= 3,
          `only ${link.stats.dialsAbandoned} dials ran out — the ladder never walked past `
          + 'its shipped rungs, so this run did not test the ceiling at all');

        // Nothing was condemned, and nothing was said. A path that is merely slow
        // produces no evidence about the route, and the client concludes nothing
        // from an absence of evidence.
        assert.equal(link.stats.dialsRefused, 0, 'the path was blamed for this client\'s deadline');
        assert.equal(link.routeRefused, false, 'a run of deadlines became a run of refusals');
        assert.equal(link.unsupportedReason, null, 'a slow path was condemned');
        assert.deepEqual(notices, [], 'a slow path produced a user-facing notice');
        assert.equal(probes, 0, 'a probe was built for a route that was merely slow');
        assert.equal(proxy.counts.others, 0,
          'the per-room route was dialled, so this run reached the tree by the '
          + 'fallback rather than by the mux the ladder was supposed to open');
        assert.deepEqual(untrue, [],
          `the bar said something untrue while the slow path was still connecting: ${untrue.join('; ')}`);

        // And once it is up it is an ordinary healthy session: the ladder is back at
        // its first rung, so the wait is paid once rather than carried.
        assert.equal(link.dialTimeoutMs, 700, 'the open socket did not reset the ladder');
        assert.equal(barFor(link, { witness: transport, ready: true }).text, 'ShadowLink: synced');
      } finally {
        transport.destroy(); link.destroy(); tree.doc.destroy();
        await proxy.stop();
      }
    });

  test('80w rebuilt probes accrue nothing on the tree doc — one Awareness for the session',
    async () => {
      // `WebsocketProvider.destroy()` clears its own intervals and listeners and
      // never calls `this.awareness.destroy()`; the `y-protocols` `Awareness` it
      // builds holds a 3-second `setInterval` and a `doc.on('destroy')` listener.
      // Everywhere else in this plugin that is harmless, because every other
      // provider owns its doc and destroys it, which fires the `Awareness`'s own
      // teardown. `LegacyTreeTransport` is the one provider handed a doc it does
      // not own (the shared tree doc, which lives for the session), so each probe
      // teardown would leave both behind, and rebuilt probes would accrue them.
      //
      // Destroying one `Awareness` per probe only fixes the timer. y-protocols
      // registers that `doc.on('destroy')` with an anonymous closure it never
      // unregisters, so an `Awareness` built per probe leaves one observer per
      // probe even when it is destroyed. Hence one object for the session, handed
      // to every probe, which is the identity this case checks first.
      const server = getServer();
      const workspace = 'muxtree80w';
      const proxy = deafMuxProxy({ listen: accruePort, target: server.port });
      const url = await proxy.start();
      proxy.holdOthers();                          // the per-room route never answers
      const tree = new TreeDoc();
      // Yjs exposes no observer count, so the leak is read where it lives. The
      // live-`Timeout` count beside it is public API, and is the half a user feels.
      const observers = () => tree.doc._observers?.get('destroy')?.size ?? 0;
      const timers = () => process.getActiveResourcesInfo().filter((h) => h === 'Timeout').length;
      const link = new MuxLink({
        serverUrl: url,
        serverKey: server.serverKey,
        workspaceId: workspace,
        openSocket: (u) => { const s = new WebSocket(u); s.on('error', () => undefined); return s; },
        idleTimeoutMs: 1_500,
        backoffMs: [100],
        jitter: 0,
        unreachableDials: 2,
      });
      const handed = [];
      const beforeTimers = timers();
      const transport = openTreeTransport(
        link, tree.doc,
        { serverUrl: url, serverKey: server.serverKey, workspaceId: workspace },
        () => undefined,
        (config, doc) => { handed.push(config.awareness); return new LegacyTreeTransport(config, doc); },
        { connectTimeoutMs: 300 },
      );
      // Sampled after construction and before any probe: `MuxTreeTransport` builds
      // a `MuxRoom`, which owns an `Awareness` of its own on this doc and adds the
      // observer that goes with it. What this case measures is what the probes add
      // on top of that, which must not depend on how many of them there are.
      const beforeObservers = observers();
      try {
        transport.connect({ immediate: true });
        assert.equal(await until(() => handed.length >= 5, 40_000), true,
          `only ${handed.length} probes were built, so nothing accrued to measure`);
        for (const [i, awareness] of handed.entries()) {
          assert.equal(awareness === handed[0], true,
            `probe ${i} was handed an Awareness of its own rather than the session's`);
        }
        assert.equal(observers() - beforeObservers, 1,
          `${handed.length} probes added ${observers() - beforeObservers} 'destroy' observers `
          + 'to a doc that lives for the session — one per probe is the accrual itself');
      } finally {
        transport.destroy(); link.destroy();
      }
      await sleep(500);
      const leakedTimers = timers() - beforeTimers;
      assert.ok(leakedTimers <= 2,
        `${handed.length} rebuilt probes left ${leakedTimers} live Timeouts behind after `
        + 'teardown — the provider was destroyed and the Awareness it built was not');
      assert.equal(observers() - beforeObservers, 1,
        'the session Awareness was not the only thing left on the doc');
      tree.doc.destroy();
      await proxy.stop();
    });

  test('80x the Awareness is released by whoever BUILT it, and by nobody else',
    async () => {
      // The branch 80w cannot reach. Through the bridge every probe is handed the
      // session's `Awareness`, so `ownsAwareness` is false on that path and its
      // teardown never runs. The branch is entered where a `LegacyTreeTransport`
      // is built directly, which is the compatibility lever in `main.ts` and case
      // 80n above. That leaks one per session rather than one per probe, but a
      // class that only cleans up after itself when somebody else remembers to
      // share an object with it will leak the moment it is reused.
      //
      // Six real providers, one shared doc, a real server, and the count that is
      // public API.
      const server = getServer();
      const workspace = 'muxtree80x';
      const tree = new TreeDoc();
      const timers = () => process.getActiveResourcesInfo().filter((h) => h === 'Timeout').length;
      const before = timers();
      try {
        for (let i = 0; i < 6; i += 1) {
          const transport = new LegacyTreeTransport(
            {
              serverUrl: `ws://127.0.0.1:${server.port}`,
              serverKey: server.serverKey,
              workspaceId: workspace,
            },
            tree.doc,
          );
          transport.connect();
          assert.equal(await transport.whenSynced(TREE_SYNC_TIMEOUT_MS), true,
            `provider ${i} never synced, so this run measured nothing`);
          transport.destroy();
        }
        await sleep(500);
        const leaked = timers() - before;
        assert.ok(leaked <= 2,
          `six built-and-destroyed providers left ${leaked} live Timeouts on a doc they do `
          + 'not own — WebsocketProvider.destroy() does not destroy the Awareness it built');

        // And the other side of the same flag: a borrowed `Awareness` must survive
        // the transport that borrowed it, because on the shipped path it is the
        // session's and the next probe is about to be handed the very same object.
        // Without this, `ownsAwareness = true` survives every suite: the tree does
        // not need awareness to sync, so a probe quietly tearing down the
        // session's one shows up nowhere until something starts using it.
        const shared = new awarenessProtocol.Awareness(tree.doc);
        let released = false;
        shared.on('destroy', () => { released = true; });
        try {
          for (let i = 0; i < 2; i += 1) {
            const borrower = new LegacyTreeTransport(
              {
                serverUrl: `ws://127.0.0.1:${server.port}`,
                serverKey: server.serverKey,
                workspaceId: workspace,
                awareness: shared,
              },
              tree.doc,
            );
            borrower.connect();
            assert.equal(await borrower.whenSynced(TREE_SYNC_TIMEOUT_MS), true,
              `borrower ${i} never synced, so this run measured nothing`);
            borrower.destroy();
            assert.equal(released, false,
              `borrower ${i} destroyed an Awareness it was lent — the next probe would be `
              + 'handed one whose heartbeat has been stopped');
          }
        } finally {
          shared.destroy();
        }
        assert.equal(released, true, 'the owner could not release it either');
      } finally {
        tree.doc.destroy();
      }
    });

  return {
    async start() {
      legacy = await startServer({ port: legacyPort, entry: LEGACY_ENTRY });
      return legacy;
    },
    async stop() {
      if (legacy === null) return;
      await legacy.stop();
      legacy.cleanup();
      legacy = null;
    },
  };
}
