// server/test/harness/rooms.mjs
// `RoomRegistry` against real processes: both consumers over one socket, and the
// fallback that keeps an old server's notes syncing.
//
// These are structural cases rather than unit cases because two of the three
// claims here are about things a double cannot have:
//
//  * The socket count. It is taken at the socket factory, the one place a socket
//    can come into existence, with real `ws` sockets against the real
//    `server/index.js`. `FakeMux` counts its own sockets honestly, but "one
//    socket" against a real accept path, HTTP upgrade and `DocHub` is a different
//    claim.
//  * The old server. A server that predates the mux accepts
//    `ws://…/_mux?t=…&w=…` and serves it as an ordinary room named `_mux`, so a
//    flag proves nothing here. The link carries the note rooms as well, and a
//    link that server condemns makes `connect()` a permanent no-op for every one
//    of them, so "an old server does not lose note sync" has to be asked of that
//    server's own bytes.
//
// The third: one document for one room, two consumers, and a peer reading what
// they wrote through a connection neither of them owns.

import * as Y from 'yjs';
import { WebSocket } from 'ws';
import { WebsocketProvider } from 'y-websocket';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { test, assert } from './runner.mjs';
import { startServer } from './server.mjs';
import { DocLink, sleep } from './net.mjs';
import { MuxLink, decodeMuxFrame } from '../../../src/sync/MuxLink.ts';
import { MuxRoomTransport } from '../../../src/sync/MuxRoomTransport.ts';
import { LegacyRoomTransport } from '../../../src/sync/ObsidianDocPort.ts';
import {
  RegistryDocPort, RegistryProviderPort, RoomRegistry,
} from '../../../src/sync/RoomRegistry.ts';
import { openTreeTransport } from '../../../src/sync/LegacyTreeTransport.ts';
import { DeviceState } from '../../../src/sync/DeviceState.ts';
import { FakeEditorBinding, FakeVault } from '../../../src/sync/fakes.ts';
import { WorkspaceSession } from '../../../src/sync/WorkspaceSession.ts';
import { TreeDoc } from '../../../src/tree/TreeDoc.ts';

// The same override `muxtree.mjs` makes, for the same reason: Node's
// global (undici) `WebSocket` never fires `close` on a refused connection, so the
// per-room fallback would be a one-shot under it. Obsidian is Chromium, which
// behaves as `ws` does.
global.WebSocket = WebSocket;

const HERE = dirname(fileURLToPath(import.meta.url));
const LEGACY_ENTRY = join(HERE, 'legacy-server.mjs');

const ROOM = 'n_AbCdEfGhIjKlMnOpQrStUv';
/** A second room, so a case can keep the vault socket alive after the note goes. */
const KEEP = 'n_KeepTheVaultSocketAliv';

/** What `WorkspaceSession.doOpen` announces, in the shape it announces it. */
const ADA = { name: 'Ada', color: '#ff0000', colorLight: '#ff000033' };

/** The share root the session's fake vault is rooted at. */
const SHARE = 'Shared';
/** A fixed clock, so a tree node's `c` is not a source of variance. */
const NOW = 1_700_000_000_000;

async function until(predicate, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await sleep(20);
  }
  return predicate();
}

/**
 * A `MuxLink` over real `ws` sockets, counting every one it opens, and every
 * frame that arrives on one, by room.
 *
 * The per-room count is taken at the socket, not from `link.stats`. 81g counts
 * frames for a room this client has left, and the link's own counters cannot
 * express that: `framesIn` is every room together, and `droppedInbound`
 * deliberately excludes a straggler for a room we once subscribed, which is
 * exactly what those frames are.
 */
function realLink(server, workspace, opts = {}) {
  const opened = [];
  const perRoom = new Map();
  const link = new MuxLink({
    serverUrl: `ws://127.0.0.1:${server.port}`,
    serverKey: server.serverKey,
    workspaceId: workspace,
    openSocket: (url) => {
      const socket = new WebSocket(url);
      opened.push(socket);
      socket.addEventListener('message', (event) => {
        const data = event.data;
        let bytes = null;
        if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
        else if (ArrayBuffer.isView(data)) {
          bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        }
        if (bytes === null) return;
        const frame = decodeMuxFrame(bytes);
        if (frame === null) return;
        perRoom.set(frame.room, (perRoom.get(frame.room) ?? 0) + 1);
      });
      return socket;
    },
    ...opts,
  });
  return {
    link,
    opened,
    socketCount: () => opened.length,
    framesFor: (room) => perRoom.get(room) ?? 0,
  };
}

/** What `main.ts` builds, in the same order and with the same one switch. */
function runtime(server, workspace, opts = {}) {
  const config = {
    serverUrl: `ws://127.0.0.1:${server.port}`,
    serverKey: server.serverKey,
    workspaceId: workspace,
  };
  const { link, socketCount, framesFor } = realLink(server, workspace, opts);
  const registry = new RoomRegistry(new MuxRoomTransport(link));
  // The second switch, wired as `main.ts` wires it. Without it a server
  // that cannot serve `/_mux` keeps its tree through the bridge and loses every
  // note room, because a condemned link's `connect()` is a permanent no-op.
  const switched = [];
  link.onUnsupported((reason) => {
    switched.push(reason);
    registry.switchTransport(new LegacyRoomTransport(config));
  });
  const docs = new RegistryDocPort(registry, { syncTimeoutMs: 8_000 });
  const providers = new RegistryProviderPort(registry);
  return {
    config,
    link,
    registry,
    docs,
    providers,
    switched,
    socketCount,
    framesFor,
    destroy() {
      docs.destroy();
      registry.destroy();
      link.destroy();
    },
  };
}

/**
 * The same two consumers over the compatibility route: one `WebsocketProvider`
 * per room, the control every measurement here is read against.
 */
function compatRuntime(config) {
  const registry = new RoomRegistry(new LegacyRoomTransport(config));
  const docs = new RegistryDocPort(registry, { syncTimeoutMs: 8_000 });
  const providers = new RegistryProviderPort(registry);
  return {
    config,
    link: null,
    registry,
    docs,
    providers,
    socketCount: () => -1,
    destroy() {
      docs.destroy();
      registry.destroy();
    },
  };
}

/** `DeviceState`'s port, in a Map. Nothing here reaches a disk. */
class MemoryStatePort {
  #store = new Map();
  async read(key) {
    const value = this.#store.get(key);
    return value === undefined ? null : value;
  }
  async write(key, data) {
    this.#store.set(key, data);
  }
}

/**
 * A runtime with the real `WorkspaceSession` on top of it.
 *
 * The other `81x` cases drive `RegistryProviderPort` directly and call
 * `announcePresence` themselves, which pins the registry's half. The session
 * makes its own announcement, and an announcement that writes nothing against
 * the null a previous departure left looks right to every local object. With
 * this the question is asked of a real peer, across a real server, with the
 * session doing its own open and its own close.
 *
 * Everything the session needs that is not the network is a fake, as the unit
 * harness builds it: the vault, the editor (which keeps a real `EditorState` and
 * runs the shipped `CodeMirrorBinding` over it), the tree and the device state.
 * The network, the part a fake cannot settle, is the caller's `rt`, on either
 * route.
 */
function sessionRuntime(rt, over = {}) {
  const vault = new FakeVault();
  const state = new DeviceState(
    new MemoryStatePort(), 'device-1', rt.config.workspaceId, () => NOW, 0,
  );
  const tree = new TreeDoc();
  const editor = new FakeEditorBinding(vault);
  const notices = [];
  const active = { path: null };
  vault.seed(SHARE, 'd');

  const session = new WorkspaceSession({
    vault,
    state,
    tree,
    providers: rt.providers,
    editor,
    shareRoot: () => SHARE,
    activePath: () => active.path,
    userName: ADA.name,
    userColor: ADA.color,
    notice: (msg) => { notices.push(msg); },
    // Real waits, because the sync on the far side of them is a real one.
    nodeWaitMs: 3_000,
    syncTimeoutMs: 8_000,
    ...over,
  });

  return {
    ...rt,
    vault,
    state,
    tree,
    editor,
    session,
    notices,
    active,
    /** Mint a live file node, put it on disk, and open a leaf showing it. */
    add(name, text, opts = {}) {
      const id = tree.createNode({ k: 'f', d: '', n: name, ...(opts.s ? { s: 1 } : {}) }, NOW);
      const path = `${SHARE}/${name}`;
      vault.seed(path, 'f', text);
      editor.openLeaf(path, text, { initialized: true });
      state.data.materialized[id] = path;
      if (opts.owned) state.data.owned[id] = true;
      active.path = path;
      return id;
    },
    async destroy() {
      await session.destroy();
      rt.destroy();
      tree.doc.destroy();
    },
  };
}

/** Read a room off the server through a connection nothing under test owns. */
async function textOnServer(server, room, workspace) {
  const observer = new Y.Doc();
  const check = new DocLink(server.url(room, workspace), observer);
  check.connect();
  const synced = await check.waitSync(5_000);
  const text = observer.getText('content').toString();
  check.destroy();
  observer.destroy();
  return { synced, text };
}

export function registerRoomCases(getServer, basePort) {
  let legacy = null;

  test('81a the session and the queue share one document, one room and one socket', async () => {
    // Case 80d measures that a second room costs no second socket; this measures
    // that a second consumer costs no second anything: no socket, no handshake,
    // no `Y.Doc`.
    const server = getServer();
    const workspace = 'rooms81a';
    const rt = runtime(server, workspace);
    try {
      rt.link.connect();

      // The editing session's half.
      const bound = rt.providers.connect(ROOM);
      // The headless publish path's half, on the same room.
      const opened = await rt.docs.openHeadless(ROOM);

      assert.equal(opened.synced, true, 'the room never handshaked over the mux');
      const third = rt.registry.acquire(ROOM);
      assert.equal(bound.doc, third.doc, 'two documents for one room');
      third.release();
      assert.equal(rt.registry.liveDocs(ROOM), 1);
      assert.equal(rt.registry.docsBuilt(ROOM), 1, 'a second document was built');
      assert.equal(rt.link.roomCount, 1, `one room became ${rt.link.roomCount}`);
      assert.equal(rt.socketCount(), 1, `two consumers opened ${rt.socketCount()} sockets`);

      // The queue seeds from the file; the editor's document is the one that
      // gains the bytes, because there is only one.
      assert.equal(await rt.docs.insertIfEmpty(opened.handle, 'seeded from the file'), true);
      assert.equal(bound.doc.getText('content').toString(), 'seeded from the file',
        'the seed did not reach the document the editor is bound through');
      assert.equal(await rt.docs.flush(opened.handle), true, 'the server never acknowledged it');

      // And the guard that seeds only an empty document, asked of the one
      // document that exists.
      assert.equal(await rt.docs.insertIfEmpty(opened.handle, 'again'), false);

      const read = await textOnServer(server, ROOM, workspace);
      assert.equal(read.synced, true, 'the observer never synced');
      assert.equal(read.text, 'seeded from the file',
        'the server does not hold what the two consumers wrote');
      assert.equal(rt.socketCount(), 1, 'the link opened a second socket while running');

      rt.docs.close(opened.handle);
      bound.provider.destroy();
    } finally {
      rt.destroy();
    }
  });

  test('81b the room goes when the LAST consumer lets go, against the real server', async () => {
    // The room closes when its refcount reaches zero, and not while the other
    // consumer still holds it. Asked of a real socket and a real `DocHub`.
    const server = getServer();
    const workspace = 'rooms81b';
    const rt = runtime(server, workspace);
    try {
      rt.link.connect();
      const bound = rt.providers.connect(ROOM);
      const opened = await rt.docs.openHeadless(ROOM);
      assert.equal(opened.synced, true);
      bound.doc.getText('content').insert(0, 'typed into the editor');
      assert.equal(await rt.docs.flush(opened.handle), true);

      // The leaf closes. The room must not go: the queue is still publishing.
      bound.provider.destroy();
      assert.equal(rt.registry.liveDocs(ROOM), 1, 'the room went while the queue held it');
      assert.equal(rt.link.roomCount, 1, 'and its subscription with it');
      assert.equal(await rt.docs.flush(opened.handle), true,
        'the surviving consumer could no longer confirm a write (I17)');

      // Now the last one.
      rt.docs.close(opened.handle);
      assert.equal(rt.registry.liveDocs(ROOM), 0);
      assert.equal(rt.link.roomCount, 0, 'the subscription outlived every borrower');
      assert.equal(rt.socketCount(), 1, 'and the socket is still the one socket');

      const read = await textOnServer(server, ROOM, workspace);
      assert.equal(read.text, 'typed into the editor',
        'the bytes did not survive the room being released');
    } finally {
      rt.destroy();
    }
  });

  test('81c a server that predates the mux keeps its NOTE sync, not only its tree', async () => {
    // Against a real server process that predates the mux, because such a server
    // accepts the `/_mux` upgrade and serves it as an ordinary room: the failure
    // this case exists for is silent, and a flag would prove nothing.
    //
    // Without the second switch, the bridge moves `_tree` to the per-room route,
    // the link is condemned, and every note room sits on a link whose `connect()`
    // is a permanent no-op. The document survives, the socket never comes back,
    // and nothing the user types is ever published.
    const workspace = 'rooms81c';
    const rt = runtime(legacy, workspace);
    const tree = new TreeDoc();
    const treeLink = openTreeTransport(rt.link, tree.doc, rt.config, () => undefined);
    try {
      // A room taken before the verdict, which is the ordinary case: the plugin
      // opens a note while the link is still being judged.
      const bound = rt.providers.connect(ROOM);
      const doc = bound.doc;
      doc.getText('content').insert(0, 'typed before the verdict');

      treeLink.connect();

      assert.equal(await until(() => rt.switched.length > 0, 10_000), true,
        'the link was never condemned by a server that cannot serve it');
      assert.deepEqual(rt.switched, ['not-a-frame'],
        `expected the first-message verdict, got ${JSON.stringify(rt.switched)}`);
      assert.equal(rt.link.connected, false);
      assert.equal(rt.registry.connectionsReplaced, 1, 'the live room was not moved');

      // The document did not move, and neither did a byte of it.
      assert.equal(bound.doc, doc, 'the fallback handed the editor a different document');
      assert.equal(doc.getText('content').toString(), 'typed before the verdict');
      assert.equal(rt.registry.docsBuilt(ROOM), 1, 'the fallback built a second document');

      // And the note reaches the old server, on that server's own topology.
      const opened = await rt.docs.openHeadless(ROOM);
      assert.equal(opened.synced, true, 'the note room never synced on the fallback route');
      doc.getText('content').insert(doc.getText('content').length, ', and after it');
      assert.equal(await rt.docs.flush(opened.handle), true,
        'the old server never acknowledged the note');

      const read = await textOnServer(legacy, ROOM, workspace);
      assert.equal(read.synced, true);
      assert.equal(read.text, 'typed before the verdict, and after it',
        'the note never reached a server the tree was reaching perfectly well');

      // The tree syncs too.
      assert.equal(await treeLink.whenSynced(8_000), true, 'the fallback never synced the tree');

      rt.docs.close(opened.handle);
      bound.provider.destroy();
    } finally {
      treeLink.destroy();
      rt.destroy();
      tree.doc.destroy();
    }
  });

  test('81d a room acquired AFTER the verdict opens on the route that works', async () => {
    // The other order, and not the same code path: 81c exercises
    // `switchTransport` moving a live room, this one the registry having taken the
    // new transport as its default.
    const workspace = 'rooms81d';
    const rt = runtime(legacy, workspace);
    const tree = new TreeDoc();
    const treeLink = openTreeTransport(rt.link, tree.doc, rt.config, () => undefined);
    try {
      treeLink.connect();
      assert.equal(await until(() => rt.switched.length > 0, 10_000), true,
        'the link was never condemned');

      const opened = await rt.docs.openHeadless(ROOM);
      assert.equal(opened.synced, true, 'a room opened after the verdict never synced');
      assert.equal(await rt.docs.insertIfEmpty(opened.handle, 'published on the old route'), true);
      assert.equal(await rt.docs.flush(opened.handle), true);

      const read = await textOnServer(legacy, ROOM, workspace);
      assert.equal(read.text, 'published on the old route');
      rt.docs.close(opened.handle);
    } finally {
      treeLink.destroy();
      rt.destroy();
      tree.doc.destroy();
    }
  });

  test('81e the cursor set through a lease reaches a peer on EITHER route', async () => {
    // The awareness has to be the registry's on both routes, and a transport that
    // builds its own looks healthy from inside: `lease.awareness` exists,
    // `setLocalStateField` succeeds, and the object it wrote into is one nothing
    // sends. The failure is every remote cursor disappearing, with no error
    // anywhere, and on the compatibility route it would appear only after a
    // fallback, on somebody else's deployment. A `WebsocketProvider` building its
    // own `Awareness` is that failure, so it is asked the way a user would notice
    // it: a second client, on the same room, on the same server.
    const server = getServer();
    const workspace = 'rooms81e';
    const config = {
      serverUrl: `ws://127.0.0.1:${server.port}`,
      serverKey: server.serverKey,
      workspaceId: workspace,
    };
    const registry = new RoomRegistry(new LegacyRoomTransport(config));
    const providers = new RegistryProviderPort(registry);
    const peerDoc = new Y.Doc();
    const peer = new WebsocketProvider(config.serverUrl, ROOM, peerDoc, {
      connect: true,
      params: { t: config.serverKey, w: config.workspaceId },
      disableBc: true,
    });
    try {
      const { provider } = providers.connect(ROOM);
      assert.equal(await until(() => peer.synced, 8_000), true, 'the peer never synced');

      provider.announcePresence(ADA);

      const seen = async () => [...peer.awareness.getStates().values()]
        .some((s) => s?.user?.name === 'Ada');
      assert.equal(await until(seen, 8_000), true,
        'the cursor never left the room the registry opened — the transport is '
        + 'broadcasting an Awareness the session never wrote into');

      provider.destroy();
    } finally {
      registry.destroy();
      peer.destroy();
      peer.awareness.destroy();
      peerDoc.destroy();
    }
  });

  test('81f a departed cursor leaves a peer AT ONCE, on either route and whoever else holds the room', async () => {
    // The departure side of 81e, measured rather than asserted, because the
    // failure it exists for is not "the cursor never goes" but "the cursor goes
    // thirty seconds later".
    //
    // Two causes give that symptom. If nothing tells the server this client left
    // the room, the peer drops the cursor only at the awareness protocol's own
    // staleness sweep, about 30 s later. And the `Awareness` is the registry's,
    // shared by both consumers, so the session's state outlives the leaf whenever
    // the publish queue still holds the same room; `y-protocols` renews a live
    // local state every 15 s, so the peer's 30 s sweep never fires at all.
    const server = getServer();
    for (const route of ['mux', 'compat']) {
      for (const holding of [false, true]) {
        const workspace = `rooms81f${route}${holding ? 'h' : ''}`;
        const config = {
          serverUrl: `ws://127.0.0.1:${server.port}`,
          serverKey: server.serverKey,
          workspaceId: workspace,
        };
        const rt = route === 'mux'
          ? runtime(server, workspace)
          : compatRuntime(config);
        const peerDoc = new Y.Doc();
        const peer = new WebsocketProvider(config.serverUrl, ROOM, peerDoc, {
          connect: true,
          params: { t: config.serverKey, w: config.workspaceId },
          disableBc: true,
        });
        const where = `${route}${holding ? ' with the queue still holding it' : ''}`;
        try {
          if (rt.link !== null) rt.link.connect();
          const bound = rt.providers.connect(ROOM);
          assert.equal(await until(() => bound.provider.synced, 8_000), true,
            `${where}: the session never synced`);
          assert.equal(await until(() => peer.synced, 8_000), true,
            `${where}: the peer never synced`);

          // The publish queue borrowing the same room, which is the case a leave
          // frame cannot reach: the room does not go, so nothing closes it.
          const held = holding ? await rt.docs.openHeadless(ROOM) : null;

          bound.provider.announcePresence(ADA);
          const holdsAda = () => [...peer.awareness.getStates().values()]
            .some((s) => s?.user?.name === 'Ada');
          assert.equal(await until(holdsAda, 8_000), true,
            `${where}: the cursor never reached the peer`);

          const at = Date.now();
          bound.provider.destroy();                            // the leaf closes
          const gone = await until(() => !holdsAda(), 8_000);
          const took = Date.now() - at;
          assert.equal(gone, true,
            `${where}: a peer is still showing the cursor of a user who left the note `
            + `${took} ms ago — before the leave and the departure announcement this `
            + 'was 29.8 s when the room went, and unbounded when it did not');
          // Generous against a loopback measurement of 0-1 ms: what is being
          // pinned is the difference between one round trip and half a minute.
          assert.equal(took < 2_000, true, `${where}: the departure took ${took} ms`);

          if (held !== null) rt.docs.close(held.handle);
        } finally {
          rt.destroy();
          peer.destroy();
          peer.awareness.destroy();
          peerDoc.destroy();
        }
      }
    }
  });

  test('81g a room this client has left stops arriving on its socket', async () => {
    // The fan-out leak, against a real `DocHub`. Without a leave on the wire the
    // server keeps this client registered in every room it ever opened, for the
    // life of the vault socket: every peer edit arrives for the departed room, is
    // dropped client-side and counted nowhere, since a straggler for a room we
    // once subscribed is deliberately not evidence of anything. That grows with
    // every note a session opens, and it defeats `DocHub`'s flush when the last
    // peer leaves.
    const server = getServer();
    const workspace = 'rooms81g';
    const rt = runtime(server, workspace);
    const peerDoc = new Y.Doc();
    const peer = new WebsocketProvider(`ws://127.0.0.1:${server.port}`, ROOM, peerDoc, {
      connect: true,
      params: { t: server.serverKey, w: workspace },
      disableBc: true,
    });
    try {
      rt.link.connect();
      // The tree's room, so the vault socket lives on: the leak's precondition is
      // a socket that outlives the note.
      const tree = rt.providers.connect(KEEP);
      const bound = rt.providers.connect(ROOM);
      assert.equal(await until(() => bound.provider.synced, 8_000), true);
      assert.equal(await until(() => peer.synced, 8_000), true, 'the peer never synced');

      bound.provider.destroy();
      assert.equal(rt.registry.liveDocs(ROOM), 0);
      assert.equal(rt.link.stats.leavesSent, 1, 'nothing went on the wire');

      await sleep(300);
      const mark = rt.framesFor(ROOM);
      const droppedBefore = rt.link.stats.droppedInbound;
      for (let i = 0; i < 20; i++) {
        const text = peerDoc.getText('content');
        text.insert(text.length, `edit ${i}\n`);
        await sleep(25);
      }
      await sleep(600);

      const arrived = rt.framesFor(ROOM) - mark;
      assert.equal(arrived, 0,
        `${arrived} frames arrived for a room this client left — the server still `
        + 'has it registered on the vault socket');
      assert.equal(rt.link.stats.droppedInbound - droppedBefore, 0,
        'frames for a departed room are being counted as evidence about the peer');

      // The room that is still held is unaffected, and so is the socket.
      tree.doc.getText('content').insert(0, 'the tree moved');
      assert.equal(await rt.docs.flush((await rt.docs.openHeadless(KEEP)).handle), true,
        'leaving one room broke the vault socket for the rooms that stayed');
      assert.equal(rt.socketCount(), 1, 'a leave cost a second socket');
      tree.provider.destroy();
    } finally {
      rt.destroy();
      peer.destroy();
      peer.awareness.destroy();
      peerDoc.destroy();
    }
  });

  test('81h a note REOPENED while another consumer holds the room is visible to a peer again', async () => {
    // The arrival side of 81f, and the case 81f cannot reach: open a room, close
    // it and open it again, which is the ordinary thing a user does and the one
    // sequence in which the departure and the announcement have to agree about
    // what they are writing into.
    //
    // The failure is client-side and nothing on the wire shows it. A departure
    // nulls the shared local state, and `y-protocols` makes `setLocalStateField`
    // a no-op when the state is null, so a reopen announced that way leaves the
    // user editing normally while every peer believes they left, for the life of
    // the room entry. Only a peer's view can see it; the local objects all look
    // right.
    const server = getServer();
    for (const route of ['mux', 'compat']) {
      const workspace = `rooms81h${route}`;
      const config = {
        serverUrl: `ws://127.0.0.1:${server.port}`,
        serverKey: server.serverKey,
        workspaceId: workspace,
      };
      const rt = route === 'mux' ? runtime(server, workspace) : compatRuntime(config);
      const peerDoc = new Y.Doc();
      const peer = new WebsocketProvider(config.serverUrl, ROOM, peerDoc, {
        connect: true,
        params: { t: config.serverKey, w: config.workspaceId },
        disableBc: true,
      });
      const holdsAda = () => [...peer.awareness.getStates().values()]
        .some((s) => s?.user?.name === 'Ada');
      try {
        if (rt.link !== null) rt.link.connect();
        assert.equal(await until(() => peer.synced, 8_000), true, `${route}: the peer never synced`);

        // The publish queue takes the room first and never lets go, which is what
        // closing a note actually schedules, so the entry survives the close and
        // the reopen lands on the very same shared `Awareness`.
        const held = await rt.docs.openHeadless(ROOM);
        assert.equal(held.synced, true, `${route}: the queue's handle never synced`);

        const first = rt.providers.connect(ROOM);
        assert.equal(await until(() => first.provider.synced, 8_000), true,
          `${route}: the session never synced`);
        first.provider.announcePresence(ADA);
        assert.equal(await until(holdsAda, 8_000), true,
          `${route}: the cursor never reached the peer on the FIRST open`);

        first.provider.destroy();                                  // the leaf closes
        assert.equal(await until(() => !holdsAda(), 8_000), true,
          `${route}: the departed cursor never left`);
        assert.equal(rt.registry.liveDocs(ROOM), 1,
          `${route}: the room went; the queue was meant to be holding it`);

        // The same note, reopened onto the entry the queue kept alive.
        const at = Date.now();
        const again = rt.providers.connect(ROOM);
        assert.equal(await until(() => again.provider.synced, 8_000), true,
          `${route}: the reopened session never synced`);
        assert.equal(again.doc, first.doc, `${route}: a second document for one room`);
        again.provider.announcePresence(ADA);

        const back = await until(holdsAda, 8_000);
        const took = Date.now() - at;
        assert.equal(back, true,
          `${route}: a peer cannot see a user who reopened their own note ${took} ms ago — `
          + 'they are editing, and invisible, for as long as this room entry lives');
        assert.equal(took < 2_000, true, `${route}: the re-announcement took ${took} ms`);

        again.provider.destroy();
        rt.docs.close(held.handle);
      } finally {
        rt.destroy();
        peer.destroy();
        peer.awareness.destroy();
        peerDoc.destroy();
      }
    }
  });

  test('81j the SESSION\'s own arrive / leave / arrive is visible to a real peer, on either route', async () => {
    // The half 81h cannot reach. 81h drives `RegistryProviderPort` and calls
    // `announcePresence` itself, so what it pins is the registry's write. The
    // session's `doOpen` makes its own announcement, and one made with
    // `provider.awareness.setLocalStateField('user', …)` is a silent no-op against
    // the null a previous departure left on a shared `Awareness`, while every
    // local object looks right.
    //
    // So the session does the whole thing (open the note, close it, open it
    // again) and a real peer, on a real server, is asked whether it can see the
    // user, on both routes.
    //
    // A pin on current behaviour, passing against the shipped registry: a change
    // that makes it fail is the finding.
    const server = getServer();
    for (const route of ['mux', 'compat']) {
      const workspace = `rooms81j${route}`;
      const config = {
        serverUrl: `ws://127.0.0.1:${server.port}`,
        serverKey: server.serverKey,
        workspaceId: workspace,
      };
      const base = route === 'mux' ? runtime(server, workspace) : compatRuntime(config);
      const rt = sessionRuntime(base);
      const peerDoc = new Y.Doc();
      let peer = null;
      try {
        if (rt.link !== null) rt.link.connect();

        const id = rt.add('note.md', 'first body', { s: 1, owned: true });
        const room = `n_${id}`;

        // The publish queue takes the room first and never lets go, which is
        // what closing a note actually schedules, so the entry survives the
        // close and the reopen lands on the very same shared `Awareness`. Without
        // a second holder the entry is destroyed at refcount zero and the
        // `Awareness` is rebuilt with a `{}` local state, which even
        // `setLocalStateField` writes into, so the failure could not show.
        const held = await rt.docs.openHeadless(room);
        assert.equal(held.synced, true, `${route}: the queue's handle never synced`);
        assert.equal(await rt.docs.insertIfEmpty(held.handle, 'first body'), true,
          `${route}: the room refused its first bytes`);

        peer = new WebsocketProvider(config.serverUrl, room, peerDoc, {
          connect: true,
          params: { t: config.serverKey, w: config.workspaceId },
          disableBc: true,
        });
        assert.equal(await until(() => peer.synced, 8_000), true, `${route}: the peer never synced`);
        const holdsAda = () => [...peer.awareness.getStates().values()]
          .some((s) => s?.user?.name === 'Ada');

        // ---- arrive
        await rt.session.open(`${SHARE}/note.md`);
        assert.equal(rt.session.openNodeId(), id,
          `${route}: the session never bound the note — ${rt.notices.join(' | ')}`);
        assert.equal(await until(holdsAda, 8_000), true,
          `${route}: the session's FIRST arrival never reached the peer`);

        // ---- leave
        await rt.session.open(null);
        assert.equal(rt.session.openNodeId(), null, `${route}: the session did not close`);
        assert.equal(await until(() => !holdsAda(), 8_000), true,
          `${route}: the departed cursor never left`);
        assert.equal(rt.registry.liveDocs(room), 1,
          `${route}: the room went; the queue was meant to be holding it`);

        // ---- and arrive again, onto the entry the queue kept alive
        const at = Date.now();
        await rt.session.open(`${SHARE}/note.md`);
        assert.equal(rt.session.openNodeId(), id,
          `${route}: the reopen never bound — ${rt.notices.join(' | ')}`);
        const back = await until(holdsAda, 8_000);
        const took = Date.now() - at;
        assert.equal(back, true,
          `${route}: a peer cannot see a user whose own session reopened their note `
          + `${took} ms ago — they are editing, and invisible, for as long as this room `
          + 'entry lives, and every local object looks right');
        assert.equal(took < 2_000, true, `${route}: the re-announcement took ${took} ms`);

        rt.docs.close(held.handle);
      } finally {
        await rt.destroy();
        if (peer !== null) {
          peer.destroy();
          peer.awareness.destroy();
        }
        peerDoc.destroy();
      }
    }
  });

  return {
    async start() {
      legacy = await startServer({ port: basePort, entry: LEGACY_ENTRY });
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
