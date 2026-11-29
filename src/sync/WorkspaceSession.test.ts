// src/sync/WorkspaceSession.test.ts
//
// The session is the one component that binds a shared document into the live
// editor, so every test below is about a way that goes wrong:
//
//  - seeding a document whose provider never synced doubles it on reconnect.
//  - seeding a document this device did not create concatenates two copies of
//    the note into every peer's editor.
//  - mounting the wrong document into the wrong leaf, which the (up to ~11 s)
//    wait window makes reachable whenever the user switches notes.
//  - marking a node published before the server acknowledged the write, or
//    recording a watermark for bytes this device does not hold.
//
// `EditorState` needs no DOM, so `CodeMirrorBinding` is driven directly at the
// bottom of this file, and the session runs against `FakeEditorBinding`, which
// keeps a real document per leaf and runs the same shipped binding over it. A
// fake binding with no document cannot tell a mount that left the editor unequal
// to the shared document from a correct one. Only whether Obsidian saves the
// buffer the mount dirtied, and how soon, is GUI-only.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as Y from 'yjs';
import { history, historyField, isolateHistory, redo, undo, undoDepth } from '@codemirror/commands';
import { Compartment, EditorState, Transaction } from '@codemirror/state';
import type { Extension, TransactionSpec } from '@codemirror/state';
import { keymap } from '@codemirror/view';
import type { EditorView } from '@codemirror/view';

import { RECOVERED_DIR } from '../tree/constants.ts';
import { forkName, hashOf } from '../tree/paths.ts';
import { TreeDoc } from '../tree/TreeDoc.ts';
import { DeviceState, type StatePort } from './DeviceState.ts';
import type { DocHandle, DocPort } from './DocPort.ts';
import {
  DESKTOP_MEMORY_CAP, FakeBlobs, FakeEditorBinding, FakeVault,
} from './fakes.ts';
import { PublishQueue } from './PublishQueue.ts';
import type { Kind, VaultPort } from './VaultPort.ts';
import {
  CodeMirrorBinding,
  WorkspaceSession,
  affixEdit,
  decide,
  retains,
  vouches,
  type MountResult,
  type ProviderPort,
  type SessionRoom,
  type SessionAwareness,
  type SessionProvider,
  type WorkspaceSessionDeps,
} from './WorkspaceSession.ts';

// ---------------------------------------------------------------- fixtures

const SHARE = 'Shared';
const NOW = 1_700_000_000_000;

class MemoryStatePort implements StatePort {
  private readonly store = new Map<string, string>();
  async read(key: string): Promise<string | null> {
    const v = this.store.get(key);
    return v === undefined ? null : v;
  }
  async write(key: string, data: string): Promise<void> {
    this.store.set(key, data);
  }
}

interface RoomConfig {
  /** 'immediate' syncs inside `connect`; 'manual' waits for `emitSync()`. */
  mode: 'immediate' | 'manual';
  /** What the server already holds, applied to the doc when the room syncs. */
  remote: string;
  /**
   * The same content as a Yjs update, for the tests where the shared history
   * matters.
   *
   * `remote` inserts a string locally, so two rooms configured with one string
   * hold two disjoint Yjs insertions: the right model for "two devices seeded
   * the same doc" and the wrong one for "two devices received the same doc".
   * Convergence after a concurrent repair is only a question in the second case.
   */
  remoteUpdate: Uint8Array | null;
  /** What `flush()` resolves to. False models "the update never came back". */
  flushConfirmed: boolean;
  /** When set, `flush()` blocks until the test releases it. */
  gateFlush: boolean;
}

/**
 * `y-protocols`' local-state semantics, which are the reason this fake exists.
 *
 * `setLocalStateField` does nothing when the local state is null, exactly as the
 * real `Awareness` does (`if (state !== null) { … }`). A fake that accepted every
 * write would pass a session that re-announces itself through the field setter
 * while a real peer sees no cursor: once a departure has nulled the state, the
 * field setter cannot write it back.
 *
 * One of these is shared by every provider for a room, as in `RoomRegistry`: the
 * `Awareness` is the room's, not the mount's. A fake with one per provider cannot
 * express a note closed and reopened onto an entry somebody else kept alive.
 */
class FakeAwareness implements SessionAwareness {
  /** null is a state a departure removed. A fresh `Awareness` constructs `{}`. */
  state: Record<string, unknown> | null = {};

  /** The one holder allowed to withdraw, mirroring `RoomEntry.presenceHolder`. */
  private holder: object | null = null;

  /** Every local state that actually went out, in order. Presence is an event. */
  readonly writes: Array<Record<string, unknown> | null> = [];

  setLocalStateField(field: string, value: unknown): void {
    if (this.state === null) return;                        // y-protocols' own guard
    this.setLocalState({ ...this.state, [field]: value });
  }

  setLocalState(state: Record<string, unknown> | null): void {
    this.state = state;
    this.writes.push(state);
  }

  claim(holder: object, user: unknown): void {
    this.holder = holder;
    this.setLocalState({ user });
  }

  withdraw(holder: object): void {
    if (this.holder !== holder) return;
    this.holder = null;
    this.setLocalState(null);
  }

  /** What a peer would be able to read off this state. */
  get fields(): Map<string, unknown> {
    return new Map(Object.entries(this.state ?? {}));
  }
}

class FakeProvider implements SessionProvider {
  synced = false;
  destroyed = false;
  flushes = 0;
  readonly awareness: FakeAwareness;

  /** Resolved by `releaseFlush()` when the room is configured to gate flushes. */
  private flushGate: (() => void) | null = null;
  private readonly handlers = new Set<(isSynced: boolean) => void>();

  constructor(
    readonly room: string,
    readonly doc: Y.Doc,
    private readonly config: RoomConfig,
    private readonly rooms: Rooms | null = null,
    private readonly giveBack: () => void = () => undefined,
    awareness: FakeAwareness = new FakeAwareness(),
  ) {
    this.awareness = awareness;
  }

  on(_event: 'sync', handler: (isSynced: boolean) => void): void {
    this.handlers.add(handler);
  }

  off(_event: 'sync', handler: (isSynced: boolean) => void): void {
    this.handlers.delete(handler);
  }

  async flush(): Promise<boolean> {
    this.flushes += 1;
    if (this.config.gateFlush) {
      await new Promise<void>((resolve) => { this.flushGate = resolve; });
    }
    return this.config.flushConfirmed;
  }

  /**
   * This session is in the room. Announced through the provider and written
   * whole, which is what makes a mount onto a room somebody else kept alive work:
   * see `FakeAwareness`.
   */
  announcePresence(user: { name: string; color: string; colorLight: string }): void {
    this.awareness.claim(this, user);
  }

  /**
   * The session is done with the room: a reference given back, not a socket
   * closed. The room's document may outlive this provider, because the publish
   * queue may be holding the same one.
   *
   * It takes back the presence this provider announced and no other's, which is
   * `LeaseProvider.destroy`'s rule.
   */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.awareness.withdraw(this);
    this.giveBack();
  }

  /**
   * Deliver the server's state and announce a genuine sync.
   *
   * With a `Rooms` in play nothing is applied: `this.doc` is
   * `rooms.doc(this.room)`, the one document the session and the queue both
   * write, so there is no second copy to relay into.
   */
  emitSync(): void {
    if (this.rooms === null) {
      if (this.config.remoteUpdate !== null) {
        Y.applyUpdate(this.doc, this.config.remoteUpdate);
      } else if (this.config.remote.length > 0 && this.doc.getText('content').length === 0) {
        this.doc.getText('content').insert(0, this.config.remote);
      }
    }
    this.synced = true;
    for (const handler of [...this.handlers]) handler(true);
  }

  releaseFlush(): void {
    this.flushGate?.();
    this.flushGate = null;
  }

  /** The server coming back: every later `flush()` confirms. */
  confirmFlushes(): void {
    this.config.flushConfirmed = true;
  }

  get flushPending(): boolean {
    return this.flushGate !== null;
  }
}

/**
 * One `Y.Doc` per room, which is what a room is.
 *
 * The session reaches a content document through `ProviderPort`; the publish
 * queue reaches the same document through `DocPort`. Modelling those as two
 * registries that agree on the room name makes every question about their
 * ordering unaskable: whichever one writes, the other cannot see it, so a test
 * learns nothing about what a peer would receive.
 *
 * `Rooms` is the `DocPort` the queue publishes through, and a `FakeProviders`
 * constructed over it hands the session the same object, so `insertIfEmpty`'s
 * refusal to seed twice is asked of the one document that exists, and a double
 * seed shows up as the concatenation it is.
 */
class Rooms implements DocPort {
  readonly docs = new Map<string, Y.Doc>();

  doc(room: string): Y.Doc {
    let doc = this.docs.get(room);
    if (doc === undefined) {
      doc = new Y.Doc();
      this.docs.set(room, doc);
    }
    return doc;
  }

  text(room: string): string {
    return this.doc(room).getText('content').toString();
  }

  // ---------------------------------------------------------- DocPort

  async openHeadless(room: string): Promise<{ text: string; synced: boolean; handle: DocHandle }> {
    return { text: this.text(room), synced: true, handle: { room } };
  }

  async insertIfEmpty(handle: DocHandle, text: string): Promise<boolean> {
    const content = this.doc(handle.room).getText('content');
    if (content.length !== 0) return false;                      // never a second seed
    content.insert(0, text);
    return true;
  }

  async flush(): Promise<boolean> {
    return true;
  }

  close(): void { /* nothing to release */ }
}

/**
 * `RoomRegistry`'s refcounting, in the shape a fake needs it.
 *
 * It hands the document out rather than taking one, as the port does: there is
 * no parameter through which the session could supply a second document for a
 * room. Two providers on one room name get one document, and it goes when the
 * second of them is released, as with `RoomRegistry.acquire`/`release`.
 */
class FakeProviders implements ProviderPort {
  readonly created: FakeProvider[] = [];
  private readonly configs = new Map<string, RoomConfig>();
  /** One `Y.Doc` per room name while anybody holds it. */
  private readonly held = new Map<string, { doc: Y.Doc; refs: number }>();
  /**
   * One `Awareness` per room name, and it outlives every provider for it.
   *
   * Deliberately longer-lived than the real one, which the registry rebuilds
   * when a room falls to zero refs. Keeping it lets a session-level test ask what
   * a real peer asks, "reopen the note; can I see you?", without modelling a
   * publish queue holding the room. A fake harder to satisfy than production is
   * the safe direction: one that threw the shared object away would hide a
   * reopen that never re-announced.
   */
  private readonly presence = new Map<string, FakeAwareness>();

  /** When set, every room is backed by the shared `Rooms` document. */
  constructor(private readonly rooms: Rooms | null = null) {}

  configure(room: string, over: Partial<RoomConfig>): void {
    this.configs.set(room, { ...this.configOf(room), ...over });
  }

  connect(room: string): SessionRoom {
    const config = this.configOf(room);
    let entry = this.held.get(room);
    if (entry === undefined) {
      entry = { doc: this.rooms?.doc(room) ?? new Y.Doc(), refs: 0 };
      this.held.set(room, entry);
    }
    const held = entry;
    held.refs += 1;
    let shared = this.presence.get(room);
    if (shared === undefined) {
      shared = new FakeAwareness();
      this.presence.set(room, shared);
    }
    const provider = new FakeProvider(room, held.doc, config, this.rooms, () => {
      held.refs -= 1;
      if (held.refs <= 0 && this.held.get(room) === held) this.held.delete(room);
    }, shared);
    this.created.push(provider);
    if (config.mode === 'immediate') provider.emitSync();
    return { doc: held.doc, provider };
  }

  /** Live documents for `room`: zero or one, and never anything else. */
  liveDocs(room: string): number {
    return this.held.has(room) ? 1 : 0;
  }

  /** The room's one `Awareness` — what a peer would be reading. */
  presenceOn(room: string): FakeAwareness | undefined {
    return this.presence.get(room);
  }

  forRoom(room: string): FakeProvider[] {
    return this.created.filter((p) => p.room === room);
  }

  private configOf(room: string): RoomConfig {
    return this.configs.get(room)
      ?? {
        mode: 'immediate', remote: '', remoteUpdate: null, flushConfirmed: true, gateFlush: false,
      };
  }
}

/**
 * `FakeVault` with one operation parked until the test releases it, so an open
 * can be superseded at a precise await point rather than by luck of scheduling.
 */
class GatedVault implements VaultPort {
  /** One-shot: the next call of each listed op blocks. */
  readonly gates = new Set<'read' | 'create'>();
  /** When true, the parked call rejects once released. */
  rejectOnRelease = false;

  private waiting: (() => void) | null = null;

  constructor(private readonly inner: FakeVault) {}

  get parked(): boolean {
    return this.waiting !== null;
  }

  release(): void {
    const resume = this.waiting;
    this.waiting = null;
    resume?.();
  }

  private async gate(op: 'read' | 'create'): Promise<void> {
    if (!this.gates.delete(op)) return;
    await new Promise<void>((resolve) => { this.waiting = resolve; });
    if (this.rejectOnRelease) throw new Error('gated failure');
  }

  list(): Array<{ path: string; kind: Kind }> { return this.inner.list(); }
  exists(path: string): Promise<boolean> { return this.inner.exists(path); }
  listDir(path: string): Promise<string[]> { return this.inner.listDir(path); }
  async read(path: string): Promise<string> {
    await this.gate('read');
    return this.inner.read(path);
  }
  async create(path: string, data: string): Promise<void> {
    await this.gate('create');
    return this.inner.create(path, data);
  }
  readBinary(path: string): Promise<Uint8Array> { return this.inner.readBinary(path); }
  createBinary(path: string, data: Uint8Array): Promise<void> {
    return this.inner.createBinary(path, data);
  }
  stat(path: string): ReturnType<VaultPort['stat']> { return this.inner.stat(path); }
  createFolder(path: string): Promise<void> { return this.inner.createFolder(path); }
  rename(from: string, to: string): Promise<void> { return this.inner.rename(from, to); }
  trashLocal(path: string): Promise<void> { return this.inner.trashLocal(path); }
  isOpenInLeaf(path: string): boolean { return this.inner.isOpenInLeaf(path); }
}

/**
 * A vault whose `create` always fails: a full disk, a read-only volume, a
 * permission the user revoked. The failure must not abort the open and must not
 * be silent, and it must not be followed by a bind, because a bind lets Obsidian
 * save the shared text over bytes nothing holds.
 */
class RefusingCreate implements VaultPort {
  constructor(private readonly inner: FakeVault) {}

  create(): Promise<void> {
    return Promise.reject(new Error('the disk is full'));
  }

  exists(path: string): Promise<boolean> { return this.inner.exists(path); }
  list(): Array<{ path: string; kind: Kind }> { return this.inner.list(); }
  listDir(path: string): Promise<string[]> { return this.inner.listDir(path); }
  read(path: string): Promise<string> { return this.inner.read(path); }
  readBinary(path: string): Promise<Uint8Array> { return this.inner.readBinary(path); }
  createBinary(path: string, data: Uint8Array): Promise<void> {
    return this.inner.createBinary(path, data);
  }
  stat(path: string): ReturnType<VaultPort['stat']> { return this.inner.stat(path); }
  createFolder(path: string): Promise<void> { return this.inner.createFolder(path); }
  rename(from: string, to: string): Promise<void> { return this.inner.rename(from, to); }
  trashLocal(path: string): Promise<void> { return this.inner.trashLocal(path); }
  isOpenInLeaf(path: string): boolean { return this.inner.isOpenInLeaf(path); }
}

interface Harness {
  vault: FakeVault;
  state: DeviceState;
  tree: TreeDoc;
  providers: FakeProviders;
  editor: FakeEditorBinding;
  session: WorkspaceSession;
  notices: string[];
  active: { path: string | null };
  /**
   * Mint a live file node at `Shared/<name>`, put `text` on disk, and open a leaf
   * showing it. The leaf holds the file's bytes, because that is what Obsidian
   * puts in an editor, and they may differ from the shared document.
   */
  add(name: string, text: string, over?: { s?: 1; owned?: boolean; initialized?: boolean }): string;
  /** Every path under `ShadowLink Recovered/`, with its contents. */
  stashes(): Array<[string, string]>;
}

function makeHarness(
  over: Partial<WorkspaceSessionDeps> = {},
  opts: { wrapVault?: (inner: FakeVault) => VaultPort; rooms?: Rooms } = {},
): Harness {
  const vault = new FakeVault();
  const state = new DeviceState(new MemoryStatePort(), 'device-1', 'ws-1', () => NOW, 0);
  const tree = new TreeDoc();
  const providers = new FakeProviders(opts.rooms ?? null);
  const editor = new FakeEditorBinding(vault);
  const notices: string[] = [];
  const active: { path: string | null } = { path: null };
  vault.seed(SHARE, 'd');

  const session = new WorkspaceSession({
    vault: opts.wrapVault ? opts.wrapVault(vault) : vault,
    state,
    tree,
    providers,
    editor,
    shareRoot: () => SHARE,
    activePath: () => active.path,
    userName: 'Ada',
    userColor: '#ff0000',
    notice: (msg) => { notices.push(msg); },
    // Short waits: every timeout below is a real timer, so the suite must not
    // sit through the production 3 s / 8 s windows.
    nodeWaitMs: 20,
    syncTimeoutMs: 20,
    editorWaitMs: 20,
    ...over,
  });

  return {
    vault, state, tree, providers, editor, session, notices, active,
    add(name, text, opts = {}) {
      const id = tree.createNode({ k: 'f', d: '', n: name, ...(opts.s ? { s: 1 } : {}) }, NOW);
      vault.seed(`${SHARE}/${name}`, 'f', text);
      editor.openLeaf(`${SHARE}/${name}`, text, { initialized: opts.initialized ?? true });
      state.data.materialized[id] = `${SHARE}/${name}`;
      if (opts.owned) state.data.owned[id] = true;
      active.path = `${SHARE}/${name}`;
      return id;
    },
    stashes() {
      return Object.entries(vault.snapshot()).filter(([p]) => p.startsWith(`${RECOVERED_DIR}/`));
    },
  };
}

/** Let queued microtasks and 0 ms timers run. */
function tick(ms = 0): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Spin the event loop until `cond` holds.
 *
 * A fixed number of ticks is a bet on how many awaits a code path contains, and
 * the bet goes stale the moment one is added or removed. This waits for the
 * condition and says what it was waiting for when it never arrives.
 */
async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 500; i++) {
    if (cond()) return;
    await tick();
  }
  throw new Error(`timed out waiting for ${what}`);
}

function mutations(vault: FakeVault): number {
  return vault.calls.filter(
    (c) => c.op === 'create' || c.op === 'createFolder' || c.op === 'rename' || c.op === 'trashLocal',
  ).length;
}

// ================================================================ openNodeId

test('openNodeId is null before an open, the bound node while open, and null after close', async () => {
  const h = makeHarness();
  assert.equal(h.session.openNodeId(), null);

  const id = h.add('a.md', 'body', { s: 1, owned: true });
  h.providers.configure(`n_${id}`, { remote: 'body' });
  await h.session.open(`${SHARE}/a.md`);

  assert.equal(h.session.openNodeId(), id, 'the reconciler and the publish queue read this (I7)');

  await h.session.open(null);
  assert.equal(h.session.openNodeId(), null);
  assert.equal(h.editor.unmounts, 1);
});

test('destroy tears the session down and releases the provider', async () => {
  const h = makeHarness();
  const id = h.add('a.md', 'body', { s: 1, owned: true });
  h.providers.configure(`n_${id}`, { remote: 'body' });
  await h.session.open(`${SHARE}/a.md`);

  await h.session.destroy();

  assert.equal(h.session.openNodeId(), null);
  assert.equal(h.providers.created[0].destroyed, true);
  assert.equal(h.editor.unmounts, 1);
});

test('a throw anywhere in the open still gives the room back', async () => {
  // `open()` swallows a throw in its own `.catch`, so a reference not given back
  // on the throwing path leaks until the plugin unloads: on the mux, a room the
  // server keeps registered and keeps fanning out to, and a cursor that never
  // leaves it. `editor.apply` is a dependency, so it is the one made to throw.
  const h = makeHarness();
  const id = h.add('a.md', 'body', { s: 1, owned: true });
  h.providers.configure(`n_${id}`, { remote: 'body' });
  h.editor.apply = (): never => { throw new Error('the leaf went away mid-mount'); };

  await h.session.open(`${SHARE}/a.md`);

  assert.equal(h.providers.created.length, 1, 'the room was never taken');
  assert.equal(h.providers.created[0].destroyed, true,
    'a throw in the open leaked the room reference');
  assert.equal(h.providers.liveDocs(`n_${id}`), 0, 'and the document with it');
  assert.equal(h.session.openNodeId(), null, 'a failed open left a session behind');
  assert.ok(h.notices.some((n) => n.includes('went away mid-mount')), h.notices.join('|'));
});

test('a throw AFTER the session takes the room does not give it back underneath it', async () => {
  // A bare `finally` would get this half wrong: past the hand-off the session
  // owns the room, and `closeActive` is what returns it. Releasing here would
  // leave `this.active` holding a destroyed provider, a bound editor writing into
  // a document nothing is connected to, which is worse than the leak.
  const h = makeHarness();
  const id = h.add('a.md', 'body', { s: 1, owned: true });
  h.providers.configure(`n_${id}`, { remote: 'body' });
  const boom = new Error('the disk went away after the mount');
  h.state.schedulePersist = (): never => { throw boom; };

  await h.session.open(`${SHARE}/a.md`);

  assert.equal(h.session.openNodeId(), id, 'the session lost a room it had bound');
  assert.equal(h.providers.created[0].destroyed, false,
    'the room was released out from under a bound editor');
  assert.equal(h.providers.liveDocs(`n_${id}`), 1);

  await h.session.destroy();
  assert.equal(h.providers.created[0].destroyed, true, 'and it still goes on close');
});

// ================================================================ room resolution

test('a path with no node yet falls back to local-only editing, never a guessed room', async () => {
  const h = makeHarness();
  h.vault.seed(`${SHARE}/orphan.md`, 'f', 'local body');
  h.active.path = `${SHARE}/orphan.md`;

  await h.session.open(`${SHARE}/orphan.md`);

  assert.equal(h.providers.created.length, 0, 'no room was guessed');
  assert.equal(h.editor.mounts.length, 0);
  assert.equal(h.session.openNodeId(), null);
  assert.ok(h.notices.some((n) => n.includes('locally only')), h.notices.join('|'));
});

test('a node that appears while the open is waiting is picked up', async () => {
  const h = makeHarness({ nodeWaitMs: 500 });
  h.vault.seed(`${SHARE}/late.md`, 'f', 'body');
  h.editor.openLeaf(`${SHARE}/late.md`, 'body');
  h.active.path = `${SHARE}/late.md`;

  const opening = h.session.open(`${SHARE}/late.md`);
  await tick();
  const id = h.tree.createNode({ k: 'f', d: '', n: 'late.md', s: 1 }, NOW);
  h.providers.configure(`n_${id}`, { remote: 'body' });
  await opening;

  assert.equal(h.session.openNodeId(), id);
  assert.equal(h.providers.created[0].room, `n_${id}`);
});

test('a path outside the share never resolves a room', async () => {
  const h = makeHarness();
  h.tree.createNode({ k: 'f', d: '', n: 'a.md', s: 1 }, NOW);
  h.vault.seed('Elsewhere/a.md', 'f', 'body');
  h.active.path = 'Elsewhere/a.md';

  await h.session.open('Elsewhere/a.md');

  assert.equal(h.providers.created.length, 0);
  assert.equal(h.editor.mounts.length, 0);
});

test('a sibling path that lines up with the share root by length resolves nothing', async () => {
  // The classic prefix trap. `SharedXnotes/x.md` is not inside `Shared`, but it
  // is exactly one character longer, so slicing off `root.length + 1` characters
  // yields `notes/x.md` — the share-relative path of a real node. Only the '/'
  // boundary test tells the two apart, and without it this unrelated file would
  // be bound to another note's document and its bytes published into it.
  const h = makeHarness();
  h.tree.createNode({ k: 'd', d: '', n: 'notes' }, NOW);
  h.tree.createNode({ k: 'f', d: 'notes', n: 'x.md', s: 1 }, NOW);
  h.vault.seed(`${SHARE}/notes/x.md`, 'f', 'shared body');
  h.vault.seed('SharedXnotes/x.md', 'f', 'unrelated body');
  h.active.path = 'SharedXnotes/x.md';

  await h.session.open('SharedXnotes/x.md');

  assert.equal(h.providers.created.length, 0, 'no room was borrowed from the share');
  assert.deepEqual(h.vault.callsTo('read'), [], 'resolution stopped before anything was read');
  assert.equal(h.editor.mounts.length, 0);
});

test('the shared folder itself is never a note (I14)', async () => {
  const h = makeHarness();
  h.tree.createNode({ k: 'f', d: '', n: 'a.md', s: 1 }, NOW);
  h.active.path = SHARE;

  await h.session.open(SHARE);

  assert.equal(h.providers.created.length, 0);
  assert.equal(h.session.openNodeId(), null);
});

test('a directory node is never mistaken for a note', async () => {
  // Folders may legitimately be named like notes ("2024.Q1", "Notes.md"), and a
  // folder node carries no content doc at all.
  const h = makeHarness();
  h.tree.createNode({ k: 'd', d: '', n: 'Notes.md' }, NOW);
  h.vault.seed(`${SHARE}/Notes.md`, 'd');
  h.active.path = `${SHARE}/Notes.md`;

  await h.session.open(`${SHARE}/Notes.md`);

  assert.equal(h.providers.created.length, 0, 'a folder has no room');
  assert.deepEqual(h.vault.callsTo('read'), [], 'resolution stopped before anything was read');
  assert.equal(h.editor.mounts.length, 0);
  assert.equal(h.session.openNodeId(), null);
});

test('the room is the node id, so a rename cannot change it', async () => {
  const h = makeHarness();
  const id = h.add('a.md', 'body', { s: 1, owned: true });
  h.providers.configure(`n_${id}`, { remote: 'body' });

  await h.session.open(`${SHARE}/a.md`);
  assert.equal(h.providers.created[0].room, `n_${id}`);

  // The reconciler renames the file; the node id is untouched.
  h.tree.patchNode(id, { n: 'b.md' });
  await h.vault.rename(`${SHARE}/a.md`, `${SHARE}/b.md`);
  h.state.data.materialized[id] = `${SHARE}/b.md`;
  h.active.path = `${SHARE}/b.md`;
  h.vault.resetCalls();

  await h.session.open(`${SHARE}/b.md`);
  assert.equal(h.providers.created[1].room, `n_${id}`, 'same room after a rename');
});

// ================================================================ sync

test('a provider that never syncs is torn down and seeds nothing (I4)', async () => {
  const h = makeHarness();
  const id = h.add('a.md', 'local body', { owned: true });
  h.providers.configure(`n_${id}`, { mode: 'manual' });

  await h.session.open(`${SHARE}/a.md`);

  const provider = h.providers.created[0];
  assert.equal(provider.destroyed, true, 'the unsynced provider was released');
  assert.equal(provider.doc.getText('content').toString(), '', 'nothing was seeded (I4)');
  assert.equal(h.editor.mounts.length, 0, 'and nothing was mounted');
  assert.equal(h.session.openNodeId(), null);
  assert.equal(h.tree.get(id)?.s, undefined, 's was not set');
  assert.ok(h.notices.some((n) => n.includes('not syncing')), h.notices.join('|'));
});

// ================================================================ presence

test('reopening the SAME note puts the user back in the room, not silently nowhere', async () => {
  // The room's `Awareness` outlives the mount. Closing the note nulls this
  // client's local state, and `y-protocols`' `setLocalStateField` returns without
  // writing when the state is null, so a reopen through it sends nothing: the
  // user edits a note every peer believes they left, for the life of the room
  // entry, since the 15 s renewal re-sends only a state that is not null. Closing
  // a note schedules its publish, so the queue holding the room across a quick
  // reopen is the ordinary sequence, not a race.
  const h = makeHarness();
  const id = h.add('a.md', 'the real bytes', { owned: true });
  h.providers.configure(`n_${id}`, { remote: 'the real bytes' });

  await h.session.open(`${SHARE}/a.md`);
  await h.session.open(null);                              // the leaf closes
  const shared = h.providers.presenceOn(`n_${id}`)!;
  assert.equal(shared.state, null, 'the departure left nothing for a peer to sweep');

  await h.session.open(`${SHARE}/a.md`);                    // and the same note again

  assert.deepEqual(shared.fields.get('user'), {
    name: 'Ada', color: '#ff0000', colorLight: '#ff000033',
  }, 'the reopened note is bound and editing, and no peer can see the user');
  assert.deepEqual(shared.writes.at(-1), {
    user: { name: 'Ada', color: '#ff0000', colorLight: '#ff000033' },
  }, 'the announcement never reached the wire');
  assert.equal(h.session.openNodeId(), id, 'the note did not reopen at all');
});

test('the departure is the mount\'s own, so an earlier one cannot silence a later', async () => {
  // A provider withdraws only the presence it announced. `doOpen` releases its
  // lease in a `finally` on every path it does not keep, and a superseded open
  // reaches that `finally` after the open that superseded it has announced.
  const h = makeHarness();
  const id = h.add('a.md', 'the real bytes', { owned: true });
  h.providers.configure(`n_${id}`, { remote: 'the real bytes' });

  await h.session.open(`${SHARE}/a.md`);
  const bound = h.providers.forRoom(`n_${id}`).at(-1)!;
  const shared = h.providers.presenceOn(`n_${id}`)!;

  // A second provider for the same room — what a superseded open leaves behind —
  // torn down after the live one announced.
  const stale = h.providers.connect(`n_${id}`).provider;
  stale.destroy();

  assert.equal(shared.state === null, false, 'a provider that announced nothing wiped the cursor');
  assert.deepEqual(shared.fields.get('user'), {
    name: 'Ada', color: '#ff0000', colorLight: '#ff000033',
  });
  assert.equal(bound.destroyed, false, 'the bound provider went with it');
});

// ================================================================ owner gate

test('a device that does not own an unseeded node never seeds it (I5)', async () => {
  const h = makeHarness();
  const id = h.add('a.md', 'my local copy');           // no owned[] entry
  h.providers.configure(`n_${id}`, { remote: '' });

  await h.session.open(`${SHARE}/a.md`);

  const provider = h.providers.created[0];
  assert.equal(provider.doc.getText('content').toString(), '', 'the doc stays empty (I5)');
  assert.equal(provider.destroyed, true);
  assert.equal(h.editor.mounts.length, 0, 'a stub is never mounted (I6)');
  assert.equal(h.tree.get(id)?.s, undefined);
  assert.ok(h.notices.some((n) => n.includes('author')), h.notices.join('|'));
});

test('the owner seeds an empty unseeded doc from the file being opened, then marks it seeded', async () => {
  const h = makeHarness();
  const id = h.add('a.md', 'the real bytes', { owned: true });
  h.providers.configure(`n_${id}`, { remote: '' });

  await h.session.open(`${SHARE}/a.md`);

  const provider = h.providers.created[0];
  assert.equal(provider.doc.getText('content').toString(), 'the real bytes');
  assert.equal(h.tree.get(id)?.s, 1, 's is set once the flush confirmed (I17)');
  assert.equal(h.editor.current?.notePath, `${SHARE}/a.md`);
  assert.equal(h.editor.current?.text, provider.doc.getText('content'));
  assert.deepEqual(provider.awareness.fields.get('user'), {
    name: 'Ada', color: '#ff0000', colorLight: '#ff000033',
  }, 'peers can see this cursor');
  assert.equal(provider.awareness.writes.length, 1,
    'the announcement was a local mutation rather than something a peer receives');

  // The seed came from the path being opened, not from an ambient editor.
  const reads = h.vault.callsTo('read').map((c) => c.args[0]);
  assert.deepEqual(reads, [`${SHARE}/a.md`]);

  const hash = await hashOf('the real bytes');
  assert.deepEqual(h.state.data.contentHash[id], { sha256: hash, len: 14 }, 'I17 watermark');
});

test('an unconfirmed flush leaves the node unseeded (I17)', async () => {
  const h = makeHarness();
  const id = h.add('a.md', 'bytes', { owned: true });
  h.providers.configure(`n_${id}`, { remote: '', flushConfirmed: false });

  await h.session.open(`${SHARE}/a.md`);

  assert.equal(h.tree.get(id)?.s, undefined, 'an unconfirmed flush is a retry, never a completion');
  assert.equal(h.session.openNodeId(), id, 'the user still edits their own note');
  assert.equal(h.state.data.contentHash[id], undefined, 'and no watermark advanced');
});

test('an already-seeded empty document is never re-seeded, and the empty doc wins', async () => {
  const h = makeHarness();
  const id = h.add('a.md', 'local leftovers', { s: 1, owned: true });
  h.providers.configure(`n_${id}`, { remote: '' });

  await h.session.open(`${SHARE}/a.md`);

  const provider = h.providers.created[0];
  assert.equal(provider.flushes, 0, 'no seed was attempted');
  assert.equal(provider.doc.getText('content').toString(), '');
  assert.equal(h.editor.current?.notePath, `${SHARE}/a.md`);
  // The shared (empty) doc wins and the local bytes are preserved out of the
  // way. The editor taking the empty doc is what stops the next open finding the
  // same divergence and stashing again.
  assert.equal(h.editor.document(`${SHARE}/a.md`), '', 'the shared (empty) doc wins in the editor');
  assert.deepEqual(h.stashes().map(([, text]) => text), ['local leftovers'], 'and the bytes are kept');
});

// ================================================================ publishing
//
// `s` is the whole definition of "published" for a note, and the session is the
// first of its writers to run: Obsidian's "New note" is a 0-byte file that
// Obsidian then opens. Flushing an empty document round-trips and confirms
// perfectly, and confirms nothing; marking it published tells every peer to
// materialize content that does not exist. A 0-byte file on the canonical path
// looks correct, gets deleted by hand, and that deletion is a tombstone that
// propagates to everybody, the author included.

test('an empty new note is not published just because Obsidian opened it (I6)', async () => {
  const h = makeHarness();
  const id = h.add('Untitled.md', '', { owned: true });
  const path = `${SHARE}/Untitled.md`;
  h.providers.configure(`n_${id}`, { remote: '' });

  await h.session.open(path);
  await h.session.open(null);
  await h.session.open(path);

  assert.equal(h.tree.get(id)?.s, undefined, 'nothing has been published, because nothing exists');
  assert.equal(h.state.data.contentHash[id], undefined, 'and no watermark names 0 bytes');
  assert.equal(h.session.openNodeId(), id, 'the note is perfectly editable meanwhile');
  assert.deepEqual(h.notices, []);
});

test('the same note goes live the moment it has a byte in it', async () => {
  // Not when it closes. `publishOne` defers on a node this session holds open,
  // since only one writer may touch an open note, so without this the note is
  // invisible to every peer for as long as it is open and the entry keeps asking
  // the reconciler to look at it.
  //
  // The first byte arrives through the document: what is being tested is the
  // observer on the document, which is where typing lands in production too.
  const published: string[] = [];
  const h = makeHarness({ markPublished: (nodeId) => { published.push(nodeId); } });
  const id = h.add('Untitled.md', '', { owned: true });
  const path = `${SHARE}/Untitled.md`;
  h.providers.configure(`n_${id}`, { remote: '' });

  await h.session.open(path);
  assert.equal(h.tree.get(id)?.s, undefined);

  h.editor.remoteDelta(path, (t) => { t.insert(0, 'A'); });
  await until(() => h.tree.get(id)?.s === 1, 'the node to be published');

  assert.deepEqual(published, [id], 'and the queue is told, so its entry stops asking');
  assert.equal(
    h.state.data.contentHash[id], undefined,
    'but no watermark: the disk still holds the old bytes until Obsidian saves (I17)',
  );
  assert.equal(h.editor.document(path), 'A');
});

test('an unconfirmed first flush retries on the next byte rather than giving up', async () => {
  const h = makeHarness();
  const id = h.add('Untitled.md', '', { owned: true });
  const path = `${SHARE}/Untitled.md`;
  h.providers.configure(`n_${id}`, { remote: '', flushConfirmed: false });

  await h.session.open(path);
  h.editor.remoteDelta(path, (t) => { t.insert(0, 'A'); });
  await until(() => h.notices.length > 0, 'the retry notice');

  assert.equal(h.tree.get(id)?.s, undefined, 'an unconfirmed flush is a retry, never a completion');
  assert.deepEqual(h.notices, ['This note has not reached the server yet; it will retry.']);

  h.providers.forRoom(`n_${id}`)[0].confirmFlushes();
  h.editor.remoteDelta(path, (t) => { t.insert(1, 'B'); });
  await until(() => h.tree.get(id)?.s === 1, 'the retry to land');

  assert.equal(h.notices.length, 1, 'and it is not said twice');
});

test('closing the note disarms the publisher', async () => {
  const h = makeHarness();
  const id = h.add('Untitled.md', '', { owned: true });
  const path = `${SHARE}/Untitled.md`;
  h.providers.configure(`n_${id}`, { remote: '' });

  await h.session.open(path);
  const text = h.providers.created[0].doc.getText('content');
  await h.session.open(null);
  text.insert(0, 'typed after the session closed');
  await tick();

  assert.equal(h.tree.get(id)?.s, undefined, 'a closed session publishes nothing');
});

// ================================================================ divergence
//
// The workspace holds 184 characters and the peer's file 166, and the 166 are
// not a prefix of the 184: an earlier revision, not a truncation.

const STALE = '# Sans titre\n\nAn earlier revision, still sitting on the peer\'s disk.'.padEnd(166, '.');
const SHARED = '# Sans titre\n\nThe workspace\'s revision, which that peer has never seen.'.padEnd(184, '.');

test('the divergence fixture matches the incident: 166 vs 184, and not a prefix', () => {
  assert.equal(STALE.length, 166);
  assert.equal(SHARED.length, 184);
  assert.equal(SHARED.startsWith(STALE), false, 'an earlier revision, not a truncation');
});

test('a peer holding a stale revision gets the shared document, on screen and on disk', async () => {
  // Vault B's file is an earlier revision of a note the workspace has moved
  // past, B's editor shows B's file, and no pass will ever revisit a bound note.
  const h = makeHarness();
  const id = h.add('Sans titre.md', STALE, { s: 1 });
  h.providers.configure(`n_${id}`, { remote: SHARED });
  const path = `${SHARE}/Sans titre.md`;

  await h.session.open(path);

  assert.equal(h.editor.document(path), SHARED, 'the editor shows the shared document');
  assert.equal(h.session.openNodeId(), id, 'and it is genuinely bound');

  // Obsidian, not the plugin, is what puts an open note's bytes on disk.
  assert.equal(h.vault.snapshot()[path], STALE, 'until Obsidian saves, the disk still lags');
  h.editor.save(path);
  assert.equal(h.vault.snapshot()[path], SHARED, 'and then the file is the workspace\'s copy');

  // The bytes that were replaced were preserved first, exactly once.
  assert.deepEqual(h.stashes().map(([, text]) => text), [STALE]);
  assert.equal(h.vault.wasTrashed(path), false, 'nothing was destroyed (I1)');
  assert.ok(h.notices.some((n) => n.includes(RECOVERED_DIR)), h.notices.join('|'));
});

test('nine opens of a stale note produce one copy, not nine', async () => {
  // A stash of bytes nothing replaced preserves nothing, and a second stash of
  // bytes already preserved preserves nothing either.
  const h = makeHarness();
  const id = h.add('Sans titre.md', STALE, { s: 1 });
  h.providers.configure(`n_${id}`, { remote: SHARED });
  const path = `${SHARE}/Sans titre.md`;

  for (let i = 0; i < 9; i++) {
    await h.session.open(path);
    await h.session.open(null);
    // Deliberately not saving: this models the window in which Obsidian has not
    // written the buffer yet.
  }

  const stashes = h.stashes();
  assert.equal(stashes.length, 1, stashes.map(([p]) => p).join(' | '));
  assert.equal(stashes[0][1], STALE, 'and it holds the revision that was replaced');
});

test('a stale copy that is empty is not stashed at all', async () => {
  // A peer materialized a 0-byte file from a document that was empty at that
  // instant. A 0-byte "local copy" of it would hold nothing.
  const h = makeHarness();
  const id = h.add('Sans fasdfa1.md', '', { s: 1 });
  h.providers.configure(`n_${id}`, { remote: 'fasdffasdfsdfs' });
  const path = `${SHARE}/Sans fasdfa1.md`;

  await h.session.open(path);

  assert.deepEqual(h.stashes(), [], 'a copy of nothing preserves nothing');
  assert.equal(
    h.notices.some((n) => n.includes(RECOVERED_DIR)),
    false,
    'and no notice claims a copy was saved',
  );
  assert.equal(h.editor.document(path), 'fasdffasdfsdfs', 'the content finally appears');
  h.editor.save(path);
  assert.equal(h.vault.snapshot()[path], 'fasdffasdfsdfs');
});

test('a remote edit after a divergent open lands in the editor instead of raising', async () => {
  // `YSyncPluginValue._observer` turns a Y.Text delta into CodeMirror changes at
  // Y.Text offsets and checks nothing about the editor's length, because the
  // library's contract is that the two were equal at bind time. A mount that
  // does not establish that makes every later remote keystroke a RangeError
  // ("Invalid position 184 in document of length 166").
  const h = makeHarness();
  const id = h.add('Sans titre.md', STALE, { s: 1 });
  h.providers.configure(`n_${id}`, { remote: SHARED });
  const path = `${SHARE}/Sans titre.md`;

  await h.session.open(path);
  const text = h.providers.created[0].doc.getText('content');
  text.insert(text.length, ' and one more sentence.');

  assert.equal(h.editor.document(path), `${SHARED} and one more sentence.`);
});

test('an editor whose state has no compartment is refused before anything is decided', async () => {
  // `Compartment.reconfigure` aimed at a state that does not contain the
  // compartment is inert and silent. Without a liveness check the session is
  // told a binding exists when none does, so it defers the reconciler's repairs
  // for that node and records a watermark for a note nothing is bound to.
  //
  // The check lives in `bufferOf`, the first thing the session asks: with no
  // buffer to decide about, no plan is made and nothing is dispatched at the
  // editor.
  const h = makeHarness();
  const id = h.add('a.md', 'body', { s: 1, owned: true, initialized: false });
  const path = `${SHARE}/a.md`;
  h.providers.configure(`n_${id}`, { remote: 'body' });

  await h.session.open(path);

  assert.equal(h.editor.bufferOf(path), null, 'there is no bindable leaf');
  assert.deepEqual(h.editor.mounts, [], 'so nothing was bound');
  assert.deepEqual(h.editor.transactions(path), [], 'and nothing was dispatched at it');
  assert.equal(h.session.openNodeId(), null, 'so nothing claims to be bound');
  assert.equal(h.providers.created[0].destroyed, true, 'and the provider was released');
  assert.equal(h.state.data.contentHash[id], undefined, 'and no watermark was recorded');
});

test('a local copy matching the shared document is not stashed', async () => {
  const h = makeHarness();
  const id = h.add('a.md', 'same\r\nbytes', { s: 1, owned: true });
  h.providers.configure(`n_${id}`, { remote: 'same\nbytes' });

  await h.session.open(`${SHARE}/a.md`);

  assert.equal(mutations(h.vault), 0, 'CRLF on disk vs LF in the doc is not a difference (I18)');
  assert.equal(h.editor.current?.notePath, `${SHARE}/a.md`);
});

// ================================================================ the typing window
//
// Everything above reasons about two strings, the file's bytes and the shared
// document, and treats the editor as showing the first of them. Between the
// `vault.read` that starts an open and the bind that ends it there is a third
// string, and it is the newest: the buffer the user is typing into. That window
// is the provider's connect-and-sync round trip, the first second after opening
// a note, which is when people type.
//
// Where the buffer is provably this device's own continuation of the shared
// text, it goes into the CRDT and the editor is never dispatched into, so the
// cursor and the selection survive.

test('a brand-new note typed into while it opens keeps the typing, and shares it', async () => {
  // The seeding arm: the shared document is empty by definition, the file is a
  // 0-byte "New note", and the buffer is the only copy of that note anywhere, so
  // replacing it with the empty shared document would lose the user's first
  // sentence.
  //
  // `save()` is Obsidian persisting the dirty buffer, and it is what authorises
  // the seed: the file is where a new note's bytes come from, and until it has
  // any nothing says whether the buffer is this note's first sentence or the
  // previous note's whole body. The open does not wait for it, since Obsidian's
  // autosave debounce restarts on every keystroke: it refuses, changing nothing,
  // and the open after the save does the work.
  const h = makeHarness({ syncTimeoutMs: 5_000 });
  const id = h.add('Untitled.md', '', { owned: true });
  const path = `${SHARE}/Untitled.md`;
  h.providers.configure(`n_${id}`, { mode: 'manual', remote: '' });

  const open = h.session.open(path);
  await until(() => h.providers.forRoom(`n_${id}`).length === 1, 'the room to be opened');
  h.editor.type(path, 'the first sentence of a new note');
  h.providers.forRoom(`n_${id}`)[0].emitSync();
  await open;

  assert.equal(h.editor.document(path), 'the first sentence of a new note',
    'the typing is exactly where the user left it');
  assert.equal(h.providers.created[0].doc.getText('content').toString(), '',
    'nothing was published from a buffer no file vouches for');
  assert.equal(mutations(h.vault), 0, 'and nothing was written anywhere else');

  // Obsidian writes the buffer out, on its own, and the next open shares it.
  h.editor.save(path);
  h.providers.configure(`n_${id}`, { mode: 'immediate' });
  await h.session.open(path);

  const text = h.providers.forRoom(`n_${id}`)[1].doc.getText('content');
  assert.equal(text.toString(), 'the first sentence of a new note', 'and now it is shared');
  assert.equal(h.editor.inStep(path), true);
  assert.equal(mutations(h.vault), 0, 'still nothing written anywhere else');
  assert.equal(h.tree.get(id)?.s, 1, 'the node is published, from content that exists');
});

test('keystrokes typed while a healthy note is opening stay in the editor', async () => {
  // Nothing is wrong with this note: the file and the shared document agree, so
  // there is no divergence to resolve. But the buffer stops being the file's
  // bytes the moment the user types, and a mount that replaced the buffer
  // unconditionally would throw those characters away with no copy and no
  // notice.
  const h = makeHarness({ syncTimeoutMs: 5_000 });
  const id = h.add('a.md', 'shared body', { s: 1, owned: true });
  const path = `${SHARE}/a.md`;
  h.providers.configure(`n_${id}`, { mode: 'manual', remote: 'shared body' });

  const open = h.session.open(path);
  await until(() => h.providers.forRoom(`n_${id}`).length === 1, 'the room to be opened');
  h.editor.type(path, ' plus what I just typed');
  h.providers.forRoom(`n_${id}`)[0].emitSync();
  await open;

  assert.equal(h.editor.document(path), 'shared body plus what I just typed');
  const text = h.providers.created[0].doc.getText('content');
  assert.equal(text.toString(), 'shared body plus what I just typed',
    'the workspace caught up to the buffer, not the other way round');
  assert.deepEqual(h.stashes(), [], 'nothing was displaced, so nothing was filed');
  assert.deepEqual(h.notices, []);

  // The editor was never dispatched into: one transaction, and it is the bind.
  const dispatched = h.editor.transactions(path).slice(1);   // [0] is the user's own typing
  assert.deepEqual(dispatched.map((tr) => tr.docChanged), [false],
    'the cursor and the selection survive');
});

test('the catch-up produces genuine ops, so a peer\'s edit after it still lands', async () => {
  // A converge-up that "worked" by replacing the Y.Text wholesale would pass the
  // assertion above and desynchronise every peer. This is the check that it is an
  // edit rather than a string.
  const h = makeHarness({ syncTimeoutMs: 5_000 });
  const id = h.add('a.md', 'one two three', { s: 1, owned: true });
  const path = `${SHARE}/a.md`;
  h.providers.configure(`n_${id}`, { mode: 'manual', remote: 'one two three' });

  const open = h.session.open(path);
  await until(() => h.providers.forRoom(`n_${id}`).length === 1, 'the room to be opened');
  h.editor.type(path, ' four', 'one two three'.length);
  h.providers.forRoom(`n_${id}`)[0].emitSync();
  await open;

  h.editor.remoteDelta(path, (t) => { t.insert(0, 'zero '); });

  assert.equal(h.editor.document(path), 'zero one two three four');
  assert.equal(h.editor.inStep(path), true);
});

test('swapping one emoji for another during the open window shares the emoji', async () => {
  // The catch-up computes its edit over JavaScript strings and applies it to a
  // `Y.Text`. `todo 🔴 urgent` -> `todo 🔵 urgent` shares the leading surrogate,
  // so a plain prefix scan puts the boundary between the high and the low one;
  // Yjs then replaces both halves with U+FFFD and broadcasts the mojibake before
  // the bind gate can notice the two sides are unequal.
  const before = 'todo \u{1F534} urgent';
  const after = 'todo \u{1F535} urgent';
  const h = makeHarness({ syncTimeoutMs: 5_000 });
  const id = h.add('a.md', before, { s: 1, owned: true });
  const path = `${SHARE}/a.md`;
  h.providers.configure(`n_${id}`, { mode: 'manual', remote: before });

  const open = h.session.open(path);
  await until(() => h.providers.forRoom(`n_${id}`).length === 1, 'the room to be opened');
  h.editor.cut(path, 5, 7);                                  // the pair, both units
  h.editor.type(path, '\u{1F535}', 5);
  assert.equal(h.editor.document(path), after, 'the buffer really did swap the character');
  h.providers.forRoom(`n_${id}`)[0].emitSync();
  await open;

  const text = h.providers.created[0].doc.getText('content');
  assert.equal(text.toString(), after, 'the shared document holds the emoji, not U+FFFD');
  assert.equal(h.editor.document(path), after, 'and the buffer was never touched');
  assert.equal(h.editor.inStep(path), true, 'so the note is genuinely bound');
  assert.equal(mutations(h.vault), 0, 'nothing was filed');
  assert.deepEqual(h.notices, []);
});

test('an astral catch-up whose boundaries both land mid-pair still binds', async () => {
  // The prefix boundary and the suffix boundary inside a pair, in one edit.
  // U+1F534 and U+1F535 share their leading unit, so the prefix scan stops after
  // it; U+1F134 and U+1F534 share their trailing one, so the common suffix
  // begins on a low surrogate whose partner differs.
  const head = 'head that is long and unchanged ';
  const tail = ' tail that is long and unchanged';
  const before = `${head}\u{1F534}X\u{1F134}${tail}`;
  const after = `${head}\u{1F535}X\u{1F534}${tail}`;
  const h = makeHarness({ syncTimeoutMs: 5_000 });
  const id = h.add('a.md', before, { s: 1, owned: true });
  const path = `${SHARE}/a.md`;
  h.providers.configure(`n_${id}`, { mode: 'manual', remote: before });

  const open = h.session.open(path);
  await until(() => h.providers.forRoom(`n_${id}`).length === 1, 'the room to be opened');
  h.editor.cut(path, head.length, head.length + 5);          // both pairs and the X
  h.editor.type(path, '\u{1F535}X\u{1F534}', head.length);
  assert.equal(h.editor.document(path), after, 'the buffer really is the both-sides case');
  h.providers.forRoom(`n_${id}`)[0].emitSync();
  await open;

  const text = h.providers.created[0].doc.getText('content');
  assert.equal(text.toString(), after);
  assert.equal(h.editor.inStep(path), true);

  // And it is still an edit: a peer's delta after it lands where it aimed.
  h.editor.remoteDelta(path, (t) => { t.insert(0, 'x '); });
  assert.equal(h.editor.document(path), `x ${after}`);
  assert.equal(h.editor.inStep(path), true);
});

test('a brand-new note seeded with an emoji seeds the emoji', async () => {
  // The seed arm runs the same `affixEdit`, from the empty string. Nothing here
  // can land mid-pair — the whole buffer is the insert — but the arm publishes
  // under a new node's name, so it is the one where a U+FFFD would be the note's
  // only revision anywhere.
  const typed = 'ship it \u{1F680}';
  const h = makeHarness({ syncTimeoutMs: 5_000 });
  const id = h.add('Untitled.md', '', { owned: true });
  const path = `${SHARE}/Untitled.md`;
  h.providers.configure(`n_${id}`, { remote: '' });
  h.editor.openLeaf(path, typed);
  h.editor.save(path);                         // Obsidian persists the dirty buffer

  await h.session.open(path);

  assert.equal(h.providers.created[0].doc.getText('content').toString(), typed);
  assert.equal(h.editor.inStep(path), true);
  assert.equal(h.tree.get(id)?.s, 1);
});

test('a buffer that is not a continuation of this note never enters the CRDT', async () => {
  // `viewFor` resolves a leaf by `view.file.path` while reading `view.editor.cm`,
  // and Obsidian sets the file before it loads the document, so the buffer this
  // arm is about to broadcast can belong to a different note. This one shares a
  // prefix and a suffix with the shared text, so an affix check alone accepts it.
  //
  // The retention bound refuses it: an edit may not delete more than half of the
  // shared text. The buffer is preserved, the user is told, and the CRDT is
  // untouched.
  const shared = `# Notes\n${'the workspace\'s own paragraph. '.repeat(12)}\nend`;
  const foreign = '# Notes\na line from another note entirely.\nend';
  const h = makeHarness({ syncTimeoutMs: 5_000 });
  const id = h.add('a.md', shared, { s: 1, owned: true });
  const path = `${SHARE}/a.md`;
  h.providers.configure(`n_${id}`, { mode: 'manual', remote: shared });

  const open = h.session.open(path);
  await until(() => h.providers.forRoom(`n_${id}`).length === 1, 'the room to be opened');
  h.editor.cut(path, '# Notes\n'.length, shared.length - '\nend'.length);
  h.editor.type(path, 'a line from another note entirely.', '# Notes\n'.length);
  assert.equal(h.editor.document(path), foreign, 'the fixture really is prefix- and suffix-sharing');
  h.providers.forRoom(`n_${id}`)[0].emitSync();
  await open;

  const text = h.providers.created[0].doc.getText('content');
  assert.equal(text.toString(), shared, 'nothing entered the CRDT');
  assert.equal(h.editor.document(path), shared, 'and the editor shows the workspace\'s copy');
  assert.deepEqual(h.stashes().map(([, t]) => t), [foreign], 'the buffer was preserved first');
  assert.ok(h.notices.some((n) => n.includes(RECOVERED_DIR)), h.notices.join(' | '));
});

test('the note the user just left never seeds the note the leaf now answers for', async () => {
  // The seed arm is where a foreign buffer becomes a shared note.
  // `retains(base, buf)` answers true unconditionally for `base === ''`, and for
  // Obsidian's "New note" the base is a 0-byte file, so retention alone lets
  // every buffer through.
  //
  // `viewFor` matches on `view.file.path` while reading `view.editor.cm`, and
  // Obsidian sets the file before it loads the document. Obsidian reuses the
  // leaf, so the document still in it is the note the user just left.
  //
  // The answer is not a comparison against that note: a 0-byte file authorises
  // nothing at all, whatever the buffer holds and wherever it came from.
  const bodyA = 'note A, and several sentences of the user\'s own writing in it.';
  const h = makeHarness({ syncTimeoutMs: 5_000 });
  const idA = h.add('a.md', bodyA, { s: 1, owned: true });
  h.providers.configure(`n_${idA}`, { remote: bodyA });
  await h.session.open(`${SHARE}/a.md`);
  assert.equal(h.editor.inStep(`${SHARE}/a.md`), true, 'A really was bound');

  const idB = h.add('new.md', '', { owned: true });
  const pathB = `${SHARE}/new.md`;
  h.providers.configure(`n_${idB}`, { remote: '' });
  h.editor.openLeaf(pathB, bodyA);                    // the leaf has not caught up

  await h.session.open(pathB);

  const shared = h.providers.forRoom(`n_${idB}`)[0].doc.getText('content');
  assert.equal(shared.toString(), '', 'note A\'s body did not become note B\'s content');
  assert.equal(h.tree.get(idB)?.s, undefined, 'and nothing was published under B\'s name');
  assert.equal(h.editor.document(pathB), bodyA, 'the buffer is not touched either');
  assert.deepEqual(h.stashes(), [], 'nothing is displaced, so nothing is filed');
  assert.equal(h.session.openNodeId(), null, 'the open is local-only');
  assert.equal(h.notices.length, 1, h.notices.join(' | '));
  assert.equal(
    h.notices[0],
    'new.md: it has not been saved to disk yet — it will be shared on its own once Obsidian saves it.',
    'and the sentence says nothing about the editor, because the editor was not consulted',
  );
});

test('ONE keystroke into the previous note no longer opens the seed arm', async () => {
  // A guard matching the buffer against the text the previous note held at bind
  // time is defeated by one keystroke: `yCollab` carries every local keystroke
  // into the `Y.Text`, so the remembered text names a revision no leaf is
  // showing. This test and the one above differ by one call to `type`.
  const bodyA = 'note A, and several sentences of the user\'s own writing in it.';
  const h = makeHarness({ syncTimeoutMs: 5_000 });
  const idA = h.add('a.md', bodyA, { s: 1, owned: true });
  h.providers.configure(`n_${idA}`, { remote: bodyA });
  await h.session.open(`${SHARE}/a.md`);
  h.editor.type(`${SHARE}/a.md`, '!');
  assert.equal(h.editor.inStep(`${SHARE}/a.md`), true, 'the keystroke reached the Y.Text');

  const idB = h.add('new.md', '', { owned: true });
  const pathB = `${SHARE}/new.md`;
  h.providers.configure(`n_${idB}`, { remote: '' });
  h.editor.openLeaf(pathB, `${bodyA}!`);              // the leaf has not caught up

  await h.session.open(pathB);

  assert.equal(h.providers.forRoom(`n_${idB}`)[0].doc.getText('content').toString(), '');
  assert.equal(h.tree.get(idB)?.s, undefined, 'nothing was published under B\'s name');
});

test('a collaborator typing into the open note does not open it either', async () => {
  // The same defeat with no user action at all, which makes it the ordinary
  // state of a real-time collaboration plugin: a co-editor appends a word to the
  // note you have open, and a remembered string stops matching what the leaf
  // holds.
  const bodyA = 'note A, and several sentences of the user\'s own writing in it.';
  const h = makeHarness({ syncTimeoutMs: 5_000 });
  const idA = h.add('a.md', bodyA, { s: 1, owned: true });
  h.providers.configure(`n_${idA}`, { remote: bodyA });
  await h.session.open(`${SHARE}/a.md`);
  h.editor.remoteDelta(`${SHARE}/a.md`, (t) => { t.insert(t.length, ' PEER'); });
  assert.equal(h.editor.document(`${SHARE}/a.md`), `${bodyA} PEER`);

  const idB = h.add('new.md', '', { owned: true });
  const pathB = `${SHARE}/new.md`;
  h.providers.configure(`n_${idB}`, { remote: '' });
  h.editor.openLeaf(pathB, `${bodyA} PEER`);

  await h.session.open(pathB);

  assert.equal(h.providers.forRoom(`n_${idB}`)[0].doc.getText('content').toString(), '');
  assert.equal(h.tree.get(idB)?.s, undefined);
});

test('a colleague\'s note this session never bound is not laundered under our node', async () => {
  // This arm exists so that only a note's creator publishes it. Note C is a
  // colleague's and its room never syncs, so nothing binds and no remembered
  // string names it. Obsidian then reuses C's leaf for a brand-new note this
  // device owns, and seeding from the buffer would publish C's whole body under
  // a node every peer attributes to us.
  //
  // No comparison against a previously bound note can catch this. The file
  // does: the new note's file is 0 bytes.
  const bodyC = 'a colleague\'s note, published by them and materialised here.';
  const h = makeHarness({ syncTimeoutMs: 5 });
  const idA = h.add('a.md', 'note A.', { s: 1, owned: true });
  h.providers.configure(`n_${idA}`, { remote: 'note A.' });
  await h.session.open(`${SHARE}/a.md`);

  const idC = h.add('c.md', bodyC, { s: 1 });
  h.providers.configure(`n_${idC}`, { mode: 'manual', remote: bodyC });
  await h.session.open(`${SHARE}/c.md`);
  assert.equal(h.session.openNodeId(), null, 'C never bound, so nothing remembers it');

  const idB = h.add('new.md', '', { owned: true });
  const pathB = `${SHARE}/new.md`;
  h.providers.configure(`n_${idB}`, { remote: '' });
  h.editor.openLeaf(pathB, bodyC);                    // the leaf still shows C

  await h.session.open(pathB);

  assert.equal(h.providers.forRoom(`n_${idB}`)[0].doc.getText('content').toString(), '');
  assert.equal(h.tree.get(idB)?.s, undefined);
});

test('a one-byte stub file never authorises the previous note\'s body', async () => {
  // `retains(f, B)` scales its evidence requirement with `|f|`, and on the seed
  // arm `f` is a brand-new note's file: for `|f| <= 2` one coincidentally shared
  // character satisfies it. A template stub, or a note whose first keystroke was
  // Return, is exactly that file. `s` is never re-offered, so a wrong seed here
  // is permanent.
  const body = 'Salary review notes.\n\nAsked for 12%. M said the band tops out at 9.\n';
  const h = makeHarness({ syncTimeoutMs: 5_000 });
  const idA = h.add('salary.md', body, { s: 1, owned: true });
  h.providers.configure(`n_${idA}`, { remote: body });
  await h.session.open(`${SHARE}/salary.md`);

  const idB = h.add('standup.md', '\n', { owned: true });   // the stub a template made
  const pathB = `${SHARE}/standup.md`;
  h.providers.configure(`n_${idB}`, { remote: '' });
  h.editor.openLeaf(pathB, body);                          // the leaf has not caught up

  await h.session.open(pathB);

  assert.equal(h.providers.forRoom(`n_${idB}`)[0].doc.getText('content').toString(), '',
    'salary.md\'s body did not become standup.md\'s content');
  assert.equal(h.tree.get(idB)?.s, undefined, 'and nothing was published under its name');
  assert.equal(h.editor.document(pathB), body, 'the buffer is not touched either');
  assert.deepEqual(h.stashes(), [], 'nothing is displaced, so nothing is filed');
  assert.equal(h.session.openNodeId(), null);
});

test('the seed arm never empties a note it will not seed', async () => {
  // Why the refusal is not a `take-shared`: `R === ''` on this arm, so falling
  // through would replace the buffer with nothing. The user's note would be
  // cleared on screen, their text filed under ShadowLink Recovered/ as a
  // conflicted copy of a note no second device has ever opened, and Obsidian's
  // next save would write the empty string over the note's own bytes.
  const file = 'a file this note really does hold, and quite a lot of it.\n';
  const h = makeHarness({ syncTimeoutMs: 5_000 });
  const id = h.add('new.md', file, { owned: true });
  const path = `${SHARE}/new.md`;
  h.providers.configure(`n_${id}`, { remote: '' });
  h.editor.openLeaf(path, 'a buffer with none of it in');

  await h.session.open(path);

  assert.equal(h.editor.document(path), 'a buffer with none of it in',
    'the buffer is exactly where the user left it');
  assert.equal(h.providers.forRoom(`n_${id}`)[0].doc.getText('content').toString(), '');
  assert.equal(h.vault.snapshot()[path], file, 'and the file is untouched');
  assert.deepEqual(h.stashes(), [], 'no conflicted copy of a note with no conflict');
  assert.equal(mutations(h.vault), 0);
  assert.equal(
    h.notices[0],
    'new.md: the file does not account for what is on screen yet — it will be shared from the '
    + 'file, and nothing on screen has been changed.',
  );
});

test('a duplicated note seeds from its own file instead of being refused', async () => {
  // The false-positive direction. Obsidian's "Make a copy" is one click, and it
  // produces a brand-new owned node whose buffer legitimately equals the note
  // this session last bound, so a guard comparing against that note would refuse
  // it for ever. The file is the answer here too: a copy's file already holds
  // the bytes.
  const bodyA = 'note A, and several sentences of the user\'s own writing in it.';
  const h = makeHarness({ syncTimeoutMs: 5_000 });
  const idA = h.add('a.md', bodyA, { s: 1, owned: true });
  h.providers.configure(`n_${idA}`, { remote: bodyA });
  await h.session.open(`${SHARE}/a.md`);

  const idD = h.add('a 1.md', bodyA, { owned: true });
  const pathD = `${SHARE}/a 1.md`;
  h.providers.configure(`n_${idD}`, { remote: '' });

  await h.session.open(pathD);

  assert.equal(h.providers.forRoom(`n_${idD}`)[0].doc.getText('content').toString(), bodyA);
  assert.equal(h.tree.get(idD)?.s, 1, 'it is published on the first open');
  assert.equal(h.editor.inStep(pathD), true, 'and it is bound, so it collaborates');
  assert.deepEqual(h.notices, [], 'with nothing said, because nothing went wrong');
});

test('a brand-new note is seeded once its own bytes have reached the disk', async () => {
  // The other side of the rule, and the promise the refusal makes. The first
  // open is refused because nothing on this disk says what the note holds;
  // Obsidian then writes the buffer out, which it does by itself, and the next
  // open of the same note seeds and binds from those bytes with nothing said.
  const bodyA = 'note A, and several sentences of the user\'s own writing in it.';
  const h = makeHarness({ syncTimeoutMs: 5_000 });
  const idA = h.add('a.md', bodyA, { s: 1, owned: true });
  h.providers.configure(`n_${idA}`, { remote: bodyA });
  await h.session.open(`${SHARE}/a.md`);

  const idB = h.add('new.md', '', { owned: true });
  const pathB = `${SHARE}/new.md`;
  h.providers.configure(`n_${idB}`, { remote: '' });
  h.editor.openLeaf(pathB, 'the first sentence of a new note');   // typed, not saved
  h.active.path = pathB;

  await h.session.open(pathB);
  assert.equal(h.session.openNodeId(), null, 'refused while the disk says nothing');
  assert.equal(h.tree.get(idB)?.s, undefined);

  h.editor.save(pathB);                                 // Obsidian, on its own
  await h.session.open(pathB);

  const shared = h.providers.forRoom(`n_${idB}`)[1].doc.getText('content');
  assert.equal(shared.toString(), 'the first sentence of a new note');
  assert.equal(h.tree.get(idB)?.s, 1);
  assert.equal(h.editor.inStep(pathB), true);
  assert.equal(h.notices.length, 1, 'the refusal, and nothing about the open that worked');
});

test('the ordinary Cmd-N binds an empty document and pays nothing to do it', async () => {
  // A 0-byte file and an empty buffer is arm 1: the two sides already agree, an
  // empty document is bound, and the first-byte publisher shares it on the first
  // keystroke. It is the commonest open in the plugin and it must stay instant,
  // so this is measured rather than assumed.
  const h = makeHarness({ syncTimeoutMs: 5_000 });
  const id = h.add('Untitled.md', '', { owned: true });
  const path = `${SHARE}/Untitled.md`;
  h.providers.configure(`n_${id}`, { remote: '' });

  const started = Date.now();
  await h.session.open(path);

  assert.ok(Date.now() - started < 1_000, `the open took ${Date.now() - started} ms`);
  assert.equal(h.session.openNodeId(), id, 'it is bound');
  assert.equal(h.tree.get(id)?.s, undefined, 'and unpublished, because it is empty (I6)');
  assert.deepEqual(h.notices, []);
});

// ================================================================ one instant
//
// The whole design rests on `decide`'s inputs naming one moment. The next three
// tests state that mechanically: no `await` may separate the read of the shared
// document from the write into it, and no wait in the session may be one a
// newer `open()` cannot cut short.

test('the seed arm writes the shared document in the turn that read it', async () => {
  // The probe is the event loop itself. A microtask queued from `bufferOf`, the
  // last thing the session reads before it decides, runs at the first await the
  // code path reaches. If there is none between the read and the write, `apply`
  // has already run when it fires; if there is one, it runs first, and the
  // converge-up edit is computed from an `R` that has stopped being empty.
  //
  // The two orders show in the document, not only in a log: `affixEdit('', B)`
  // inserts at position 0, so seeding first gives `PEER + body` and seeding on a
  // stale snapshot gives `body + PEER`, the double-seed concatenation.
  const body = 'the first sentence of a new note';
  const h = makeHarness({ syncTimeoutMs: 5_000 });
  const id = h.add('Untitled.md', body, { owned: true });     // the file vouches for it
  const path = `${SHARE}/Untitled.md`;
  h.providers.configure(`n_${id}`, { remote: '' });

  const order: string[] = [];
  const editor = h.editor as unknown as {
    bufferOf: (p: string) => string | null;
    apply: (...args: unknown[]) => MountResult;
  };
  const realBufferOf = editor.bufferOf.bind(h.editor);
  const realApply = editor.apply.bind(h.editor);
  editor.bufferOf = (p: string): string | null => {
    queueMicrotask(() => {
      order.push('another writer');
      h.providers.forRoom(`n_${id}`)[0].doc.getText('content').insert(0, 'PEER');
    });
    return realBufferOf(p);
  };
  editor.apply = (...args: unknown[]): MountResult => {
    order.push('apply');
    return realApply(...(args as Parameters<typeof realApply>));
  };

  await h.session.open(path);
  await tick();

  assert.deepEqual(order, ['apply', 'another writer'],
    'an await between the buffer read and the write would let the other writer in first');
  assert.equal(
    h.providers.forRoom(`n_${id}`)[0].doc.getText('content').toString(),
    `PEER${body}`,
    'the seed landed on the document it was decided about, and the peer edit after it',
  );
});

test('switching notes is never stalled behind a brand-new note\'s open', async () => {
  // Every wait in the session registers in `waiters`, so a newer `open()` cuts
  // it short. A wait on a bare timer would stall switching away from a note
  // whose bytes have not landed, and block `destroy()` for as long.
  const h = makeHarness();
  const idA = h.add('Untitled.md', '', { owned: true });
  const pathA = `${SHARE}/Untitled.md`;
  h.editor.openLeaf(pathA, 'a sentence typed straight after Cmd-N');
  h.active.path = pathA;
  h.providers.configure(`n_${idA}`, { remote: '' });

  const idB = h.add('b.md', 'body B', { s: 1, owned: true });
  h.providers.configure(`n_${idB}`, { remote: 'body B' });

  const first = h.session.open(pathA);
  await tick(10);                       // let the first open reach the decision
  h.active.path = `${SHARE}/b.md`;
  const started = Date.now();
  await h.session.open(`${SHARE}/b.md`);
  const elapsed = Date.now() - started;
  await first;

  assert.ok(elapsed < 500, `the second note waited ${elapsed} ms for the first`);
  assert.equal(h.session.openNodeId(), idB);
});

test('the file is read as this device last knew the note, not as the buffer saved it', async () => {
  // Arm 4's whole condition is `R === f`, so the file must not be re-read after
  // the sync wait. Obsidian saves the dirty buffer while the room is connecting,
  // so a fresh `f` equals the buffer rather than the note as the workspace knows
  // it, and this device's own typing during the open window would become arm 5:
  // reverted on screen and filed under `ShadowLink Recovered/` as a conflicted
  // copy of a note nothing went wrong with.
  const h = makeHarness({ syncTimeoutMs: 5_000 });
  const id = h.add('a.md', 'the shared body.', { s: 1, owned: true });
  const path = `${SHARE}/a.md`;
  h.providers.configure(`n_${id}`, { mode: 'manual', remote: 'the shared body.' });

  const open = h.session.open(path);
  await until(() => h.providers.forRoom(`n_${id}`).length === 1, 'the room to be opened');
  h.editor.type(path, ' And a sentence typed while it opened.');
  h.editor.save(path);                                  // Obsidian, mid-connect
  h.providers.forRoom(`n_${id}`)[0].emitSync();
  await open;

  assert.equal(
    h.providers.forRoom(`n_${id}`)[0].doc.getText('content').toString(),
    'the shared body. And a sentence typed while it opened.',
    'the CRDT came up to the buffer',
  );
  assert.equal(h.editor.document(path), 'the shared body. And a sentence typed while it opened.',
    'and the buffer was never dispatched into');
  assert.deepEqual(h.stashes(), [], 'nothing was displaced, so nothing is filed');
  assert.deepEqual(h.notices, []);
});

test('the note the seed arm refused still reaches the workspace, from the file', async () => {
  // The handoff, end to end, because "the publish path takes it from here" is
  // the load-bearing half of refusing to seed from a buffer and is worth nothing
  // as an assertion about the session alone. One vault, one tree, one state
  // file, one `Y.Doc` per room, a real session and a real queue: the assertions
  // are about the document the session is bound through, the one a peer would
  // receive.
  const rooms = new Rooms();
  const h = makeHarness({ syncTimeoutMs: 5_000 }, { rooms });
  const id = h.add('Untitled.md', '', { owned: true });
  const path = `${SHARE}/Untitled.md`;
  h.editor.openLeaf(path, 'the body of some other note entirely.');

  const queue = new PublishQueue({
    docs: rooms, vault: h.vault, blobs: new FakeBlobs(), state: h.state, tree: h.tree,
    openNodeId: h.session.openNodeId,
    now: () => NOW, settleMs: 0, sleep: async () => undefined,
    displayName: 'Ada', notice: () => { /* counted through the session's list */ },
    ...DESKTOP_MEMORY_CAP,
  });
  queue.enqueue(id);

  await h.session.open(path);
  assert.equal(h.session.openNodeId(), null, 'the seed arm refused');
  assert.equal(h.tree.get(id)?.s, undefined);
  assert.equal(rooms.text(`n_${id}`), '', 'and nothing of that buffer reached the room');

  await queue.drain();
  assert.deepEqual(queue.parked().map((p) => p.reason), ['empty'],
    'while the file is empty the queue parks it, and the bar says so honestly');
  assert.equal(queue.pendingCount(), 0);

  // Obsidian persists the dirty buffer. It is the only writer of an open note's
  // bytes: `VaultPort` has no `modify` and `VaultWatcher.onModify` returns early
  // for a note by design.
  h.vault.seed(path, 'f', 'the first sentence the user typed');

  assert.equal(await queue.repark(), true, 'ONE tick lifts the park');
  await queue.drain();
  assert.equal(h.tree.get(id)?.s, 1, 'and the note is published');
  assert.equal(rooms.text(`n_${id}`), 'the first sentence the user typed');
  assert.deepEqual(queue.parked(), []);
  assert.equal(queue.pendingCount(), 0, 'nothing is left owed');

  // And the note becomes collaborative again on its own: the next open, which
  // `drainTick` asks for when nothing is bound, reads that same document and
  // agrees with the buffer Obsidian saved.
  h.editor.openLeaf(path, 'the first sentence the user typed');
  await h.session.open(path);
  assert.equal(h.session.openNodeId(), id, 'bound, from the document the queue published');
  assert.equal(rooms.text(`n_${id}`), 'the first sentence the user typed',
    'and the session added no second copy of it');
});

test('a drain landing inside an open publishes once, and the session adds no copy', async () => {
  // `publishOne` defers on a node the session holds open, but `openNodeId()` is
  // null for the whole of `doOpen`, so this device's own drain can seed the room
  // from the file while an open of the same note is still in flight. Both
  // writers are real here and share one document, so a second seed would show
  // up as a concatenation.
  //
  // What makes it safe is that the session reads the shared document after its
  // last await and writes into it in the same turn: by the time it decides, the
  // queue's insert is simply part of `R`.
  const body = 'the first sentence the user typed';
  const rooms = new Rooms();
  const h = makeHarness({ syncTimeoutMs: 5_000 }, { rooms });
  const id = h.add('Untitled.md', body, { owned: true });
  const path = `${SHARE}/Untitled.md`;
  h.providers.configure(`n_${id}`, { mode: 'manual' });

  const queue = new PublishQueue({
    docs: rooms, vault: h.vault, blobs: new FakeBlobs(), state: h.state, tree: h.tree,
    openNodeId: h.session.openNodeId,
    now: () => NOW, settleMs: 0, sleep: async () => undefined,
    displayName: 'Ada', notice: () => { /* through the session's list */ },
    ...DESKTOP_MEMORY_CAP,
  });
  queue.enqueue(id);

  const open = h.session.open(path);
  await until(() => h.providers.forRoom(`n_${id}`).length === 1, 'the room to be opened');
  await queue.drain();                       // the 30-second tick, mid-open
  assert.equal(rooms.text(`n_${id}`), body, 'the queue seeded it from the file');
  h.providers.forRoom(`n_${id}`)[0].emitSync();
  await open;

  assert.equal(rooms.text(`n_${id}`), body, 'exactly one copy in the room');
  assert.equal(h.editor.document(path), body, 'and one on screen');
  assert.equal(h.session.openNodeId(), id, 'bound, because the two sides agree');
  assert.deepEqual(h.stashes(), []);
  assert.deepEqual(h.notices, []);
});

test('a new note whose bytes never reach the disk binds nothing and loses nothing', async () => {
  // The refusal, and everything it must leave alone: the buffer is untouched, no
  // copy is filed, nothing is published, and the notice promises only what the
  // publish queue will actually do.
  const h = makeHarness({ syncTimeoutMs: 5_000 });
  const id = h.add('Untitled.md', '', { owned: true });
  const path = `${SHARE}/Untitled.md`;
  h.providers.configure(`n_${id}`, { mode: 'manual', remote: '' });

  const open = h.session.open(path);
  await until(() => h.providers.forRoom(`n_${id}`).length === 1, 'the room to be opened');
  h.editor.type(path, 'the first sentence of a new note');   // and Obsidian never saves
  h.providers.forRoom(`n_${id}`)[0].emitSync();
  await open;

  assert.equal(h.editor.document(path), 'the first sentence of a new note',
    'the typing is exactly where the user left it');
  assert.equal(h.providers.forRoom(`n_${id}`)[0].doc.getText('content').toString(), '');
  assert.equal(h.tree.get(id)?.s, undefined, 'nothing published');
  assert.equal(h.session.openNodeId(), null, 'nothing bound');
  assert.deepEqual(h.stashes(), [], 'and nothing filed under Recovered/');
  assert.deepEqual(h.notices, [
    'Untitled.md: it has not been saved to disk yet — it will be shared on its own once Obsidian saves it.',
  ]);
});

test('the previous note\'s body does not reach the CRDT on the catch-up arm either', async () => {
  // The other arm that writes the buffer into the shared document, and the only
  // one that consults `foreign`. Here the retention bound would let the stale
  // buffer through: it keeps most of what the shared text holds, because it is
  // most of it.
  const shared = 'a shared body that both notes happen to be built from, at length.';
  const bodyA = `${shared} And note A's own last line.`;
  const h = makeHarness({ syncTimeoutMs: 5_000 });
  const idA = h.add('a.md', bodyA, { s: 1, owned: true });
  h.providers.configure(`n_${idA}`, { remote: bodyA });
  await h.session.open(`${SHARE}/a.md`);

  const idB = h.add('b.md', shared, { s: 1, owned: true });
  const pathB = `${SHARE}/b.md`;
  h.providers.configure(`n_${idB}`, { remote: shared });
  h.editor.openLeaf(pathB, bodyA);                    // the leaf has not caught up

  await h.session.open(pathB);

  const text = h.providers.forRoom(`n_${idB}`)[0].doc.getText('content');
  assert.equal(text.toString(), shared, 'the workspace still holds note B');
  assert.equal(h.editor.document(pathB), bodyA, 'and note A\'s view was not dispatched into');
  assert.equal(h.session.openNodeId(), null);
});

test('the catch-up arm still refuses it after the previous note has MOVED', async () => {
  // The test above uses a leaf frozen at bind time; here note A moves after the
  // bind. What closes this is when the comparison's string is taken: read at
  // release rather than at bind, it is what the leaf actually holds when
  // Obsidian reuses it, and no further delta can arrive to age it, because the
  // room is gone.
  const shared = 'a shared body that both notes happen to be built from, at length.';
  const bodyA = `${shared} And note A's own last line.`;
  const h = makeHarness({ syncTimeoutMs: 5_000 });
  const idA = h.add('a.md', bodyA, { s: 1, owned: true });
  h.providers.configure(`n_${idA}`, { remote: bodyA });
  await h.session.open(`${SHARE}/a.md`);
  h.editor.type(`${SHARE}/a.md`, '!');                 // one keystroke, after the bind

  const idB = h.add('b.md', shared, { s: 1, owned: true });
  const pathB = `${SHARE}/b.md`;
  h.providers.configure(`n_${idB}`, { remote: shared });
  h.editor.openLeaf(pathB, `${bodyA}!`);               // the leaf has not caught up

  await h.session.open(pathB);

  const text = h.providers.forRoom(`n_${idB}`)[0].doc.getText('content');
  assert.equal(text.toString(), shared, 'the workspace still holds note B');
  assert.equal(h.session.openNodeId(), null);
});

test('a peer\'s edit to the open note ages the comparison the same way', async () => {
  // The same defeat with no user action at all: a collaborator typing into the
  // note you have open is the ordinary state of this plugin, not an edge case.
  const shared = 'a shared body that both notes happen to be built from, at length.';
  const bodyA = `${shared} And note A's own last line.`;
  const h = makeHarness({ syncTimeoutMs: 5_000 });
  const idA = h.add('a.md', bodyA, { s: 1, owned: true });
  h.providers.configure(`n_${idA}`, { remote: bodyA });
  await h.session.open(`${SHARE}/a.md`);
  h.editor.remoteDelta(`${SHARE}/a.md`, (t) => { t.insert(t.length, ' PEER'); });

  const idB = h.add('b.md', shared, { s: 1, owned: true });
  const pathB = `${SHARE}/b.md`;
  h.providers.configure(`n_${idB}`, { remote: shared });
  h.editor.openLeaf(pathB, `${bodyA} PEER`);

  await h.session.open(pathB);

  assert.equal(h.providers.forRoom(`n_${idB}`)[0].doc.getText('content').toString(), shared);
  assert.equal(h.session.openNodeId(), null);
});

test('a one-word deletion inside a long note is still a catch-up, not a refusal', async () => {
  // The other side of the bound, and the reason it is one half rather than
  // anything tighter: an ordinary edit made during the open window has to pass.
  const shared = `# Notes\n${'the workspace\'s own paragraph. '.repeat(12)}\nend`;
  const h = makeHarness({ syncTimeoutMs: 5_000 });
  const id = h.add('a.md', shared, { s: 1, owned: true });
  const path = `${SHARE}/a.md`;
  h.providers.configure(`n_${id}`, { mode: 'manual', remote: shared });

  const open = h.session.open(path);
  await until(() => h.providers.forRoom(`n_${id}`).length === 1, 'the room to be opened');
  h.editor.cut(path, 20, 30);
  const kept = h.editor.document(path)!;
  h.providers.forRoom(`n_${id}`)[0].emitSync();
  await open;

  assert.equal(h.providers.created[0].doc.getText('content').toString(), kept);
  assert.equal(h.editor.document(path), kept, 'the buffer was never touched');
  assert.deepEqual(h.stashes(), [], 'and no conflict file was invented');
});

test('an empty buffer against a non-empty file is refused, never taken as a deletion', async () => {
  // A leaf Obsidian has not populated looks exactly like a select-all-delete. One
  // of those two is the user emptying a shared note and the other is a note that
  // has not loaded, and from inside the plugin they are the same state — so the
  // open goes local-only for this turn rather than emptying a shared note on the
  // strength of a transient editor state. It costs one open and heals on the next.
  const h = makeHarness();
  const id = h.add('a.md', 'a body that exists', { s: 1, owned: true });
  const path = `${SHARE}/a.md`;
  h.editor.openLeaf(path, '');
  h.providers.configure(`n_${id}`, { remote: 'a body that exists' });

  await h.session.open(path);

  assert.equal(h.session.openNodeId(), null, 'nothing was bound');
  assert.deepEqual(h.editor.mounts, [], 'and nothing was dispatched at the editor');
  assert.equal(h.providers.created[0].doc.getText('content').toString(), 'a body that exists',
    'the shared document is exactly as it was found');
  assert.deepEqual(h.stashes(), [], 'a copy of nothing preserves nothing');
  assert.equal(h.notices.length, 1, h.notices.join(' | '));
});

test('a divergent open preserves what was on screen, not the revision read off disk', async () => {
  // The stash holds the buffer, not `localText` (the bytes read before the round
  // trip): otherwise a user who typed into a stale note while it opened would
  // keep a revision they had already moved past and lose the paragraph they had
  // just written.
  const h = makeHarness({ syncTimeoutMs: 5_000 });
  const id = h.add('Sans titre.md', STALE, { s: 1 });
  const path = `${SHARE}/Sans titre.md`;
  h.providers.configure(`n_${id}`, { mode: 'manual', remote: SHARED });

  const open = h.session.open(path);
  await until(() => h.providers.forRoom(`n_${id}`).length === 1, 'the room to be opened');
  h.editor.type(path, '\n\nA paragraph I wrote while it was opening.');
  h.providers.forRoom(`n_${id}`)[0].emitSync();
  await open;

  assert.equal(h.editor.document(path), SHARED, 'the shared document still wins');
  assert.deepEqual(
    h.stashes().map(([, text]) => text),
    [`${STALE}\n\nA paragraph I wrote while it was opening.`],
    'the stash holds what the mount destroyed, superseding the disk revision',
  );
});

test('a mount that refuses AFTER replacing the buffer still preserves what it replaced', async () => {
  // `CodeMirrorBinding.apply`'s belt-and-braces arm: the replacement went in, the
  // bind did not take, and the buffer is deliberately left holding the shared
  // text rather than re-dirtied with bytes the workspace has moved past. The
  // displaced characters are gone from the editor either way, so a refusal owes
  // the same copy a success does.
  const h = makeHarness();
  const id = h.add('a.md', STALE, { s: 1 });
  const path = `${SHARE}/a.md`;
  h.providers.configure(`n_${id}`, { remote: SHARED });
  h.editor.apply = () => ({ ok: false, replaced: `${STALE} and what I typed` });

  await h.session.open(path);

  assert.equal(h.session.openNodeId(), null, 'nothing claims to be bound');
  assert.equal(h.providers.created[0].destroyed, true, 'and the provider was released');
  assert.deepEqual(
    h.stashes().map(([, text]) => text).sort(),
    [STALE, `${STALE} and what I typed`].sort(),
    'the buffer the plan was made about, and the one the apply says it displaced',
  );
  // And the user is told, on the refusal as well: the same thing happened to
  // their screen either way, so silence would leave them looking at a note that
  // changed under them with nothing to explain it.
  assert.equal(h.notices.length, 1, h.notices.join(' | '));
  assert.ok(h.notices[0].includes(RECOVERED_DIR), h.notices[0]);
  assert.ok(h.notices[0].includes('not syncing yet'), h.notices[0]);
});

test('a mount that replaced nothing and found no divergence stashes nothing', async () => {
  // The other direction, and the reason `replaced` is optional rather than
  // "whatever the editor held": a stash of bytes nothing replaced preserves
  // nothing.
  const h = makeHarness();
  const id = h.add('a.md', 'shared body', { s: 1, owned: true });
  h.providers.configure(`n_${id}`, { remote: 'shared body' });

  await h.session.open(`${SHARE}/a.md`);

  assert.deepEqual(h.stashes(), []);
  assert.equal(mutations(h.vault), 0);
});

test('a preservation that fails means NO BIND, and says so (I15)', async () => {
  // The copy is written before the buffer is displaced, so a `create` that
  // throws leaves the user's text exactly where it is, and the note deliberately
  // does not bind, because binding would let Obsidian save the shared text over
  // bytes nothing holds. Every step is inside the try, hashing and name-finding
  // included.
  const h = makeHarness({}, { wrapVault: (inner) => new RefusingCreate(inner) });
  const id = h.add('a.md', STALE, { s: 1 });
  const path = `${SHARE}/a.md`;
  h.providers.configure(`n_${id}`, { remote: SHARED });

  await h.session.open(path);

  assert.ok(
    h.notices.some((n) => n.startsWith('Could not save a copy of "a.md"')
      && n.includes('the disk is full')
      && n.includes('has not been applied')),
    h.notices.join(' | '),
  );
  assert.equal(
    h.notices.some((n) => n.startsWith('ShadowLink: ')),
    false,
    'and not the generic catch-all, which names neither the file nor the reason',
  );
  assert.equal(h.session.openNodeId(), null, 'nothing is bound');
  assert.equal(h.editor.document(path), STALE, 'and the user\'s text is untouched');
  assert.equal(h.providers.created[0].destroyed, true);
});

// ================================================================ redundancy
//
// Notes are never rewritten from the CRDT while closed (the reconciler skips
// every bound node), and the only two writers of a note's bytes are materialize
// (unbound only) and adopt. So a stale disk copy is the normal state of every
// note a collaborator has touched, and preserving on every divergence would
// write a recovery file and a "your local copy differed" notice on the most
// common event in the product.
//
// A copy is owed only for bytes nothing else holds. Two watermarks answer that,
// and they answer different questions: `contentHash` says this disk held these
// bytes, and the session's record of what it last bound says this workspace's
// document held them.

test('an ordinary collaborative open preserves nothing, because the disk is redundant', async () => {
  const h = makeHarness();
  const id = h.add('Sans titre.md', STALE, { s: 1 });
  const path = `${SHARE}/Sans titre.md`;
  h.providers.configure(`n_${id}`, { remote: SHARED });
  // What every note this device has ever materialized or published carries.
  h.state.data.contentHash[id] = { sha256: await hashOf(STALE), len: STALE.length };

  await h.session.open(path);

  assert.deepEqual(h.stashes(), [], 'the workspace can give those bytes back');
  assert.equal(h.editor.document(path), SHARED);
  assert.deepEqual(h.notices, ['"Sans titre.md" was updated to the shared version.']);
});

test('with nothing able to vouch for the disk, the same open preserves exactly once', async () => {
  const h = makeHarness();
  const id = h.add('Sans titre.md', STALE, { s: 1 });
  const path = `${SHARE}/Sans titre.md`;
  h.providers.configure(`n_${id}`, { remote: SHARED });

  await h.session.open(path);

  const stashes = h.stashes();
  assert.deepEqual(stashes.map(([, t]) => t), [STALE]);
  const digest = await hashOf(STALE);
  assert.equal(
    stashes[0][0],
    `${RECOVERED_DIR}/Sans titre (conflicted copy — Ada, ${digest.slice(0, 8)}).md`,
    'the name is derived from the CONTENT, so re-observing the same divergence lands on it',
  );
  assert.ok(h.notices[0].includes(stashes[0][0]), h.notices.join(' | '));
});

test('a second divergent open does not fork the revision the workspace itself gave it', async () => {
  // The case `contentHash` cannot answer: a divergent open deliberately deletes
  // the watermark (after it there are no bytes both in the workspace and on this
  // disk), so on the next divergence nothing would vouch for a buffer this very
  // session put there. Without a second record, every peer edit after a conflict
  // files another copy of the workspace's own text.
  const h = makeHarness();
  const id = h.add('Sans titre.md', STALE, { s: 1 });
  const path = `${SHARE}/Sans titre.md`;
  h.providers.configure(`n_${id}`, { remote: SHARED });

  await h.session.open(path);
  assert.equal(h.stashes().length, 1, 'the first divergence is genuine');
  h.editor.save(path);                                   // Obsidian catches the disk up

  await h.session.open(null);
  const later = `${SHARED} — and then a collaborator added this.`;
  h.providers.configure(`n_${id}`, { remote: later });
  await h.session.open(path);

  assert.equal(h.editor.document(path), later);
  assert.equal(h.stashes().length, 1, 'no second copy of what the workspace already holds');
});

test('typing during the preservation is preserved too, rather than replacing it', async () => {
  // The one arm with an await between reading the buffer and acting on it. The
  // pre-write covers the buffer the decision was made about; `replaced` is the
  // belt-and-braces report for whatever the editor held by the time it ran.
  let gated: GatedVault | null = null;
  const h = makeHarness({}, {
    wrapVault: (inner) => { gated = new GatedVault(inner); return gated; },
  });
  const id = h.add('a.md', STALE, { s: 1 });
  const path = `${SHARE}/a.md`;
  h.providers.configure(`n_${id}`, { remote: SHARED });
  const vault = gated!;
  vault.gates.add('create');

  const open = h.session.open(path);
  await until(() => vault.parked, 'the open to park writing the copy');
  h.editor.type(path, ' and one more thought');
  vault.release();
  await open;

  assert.deepEqual(
    h.stashes().map(([, t]) => t).sort(),
    [STALE, `${STALE} and one more thought`].sort(),
    'both the buffer that was decided about and the one that was displaced',
  );
  assert.equal(h.editor.document(path), SHARED);
});

test('a preservation that fails AFTER the bind says what actually happened', async () => {
  // The pre-write's notice is true where it is said: nothing has been displaced,
  // so "your text is untouched" is a fact. The belt-and-braces call runs on the
  // far side of the bind, when the buffer already holds the shared text, and
  // there the same sentence would be false in the direction that stops the user
  // looking: the note is syncing, the shared copy has been applied, and the
  // characters typed during the preservation window are gone with no copy.
  let gated: GatedVault | null = null;
  const h = makeHarness({}, {
    wrapVault: (inner) => { gated = new GatedVault(inner); return gated; },
  });
  const id = h.add('a.md', STALE, { s: 1 });
  const path = `${SHARE}/a.md`;
  h.providers.configure(`n_${id}`, { remote: SHARED });
  const vault = gated!;
  vault.gates.add('create');

  const open = h.session.open(path);
  await until(() => vault.parked, 'the open to park writing the first copy');
  h.editor.type(path, ' and one more thought');
  vault.release();                                   // the first create succeeds
  await until(() => vault.parked === false, 'the first copy to land');
  vault.gates.add('create');
  vault.rejectOnRelease = true;
  await until(() => vault.parked, 'the open to park writing the second copy');
  vault.release();                                   // the second create throws
  await open;

  const failure = h.notices.find((n) => n.startsWith('Could not save a copy of "a.md"'));
  assert.ok(failure !== undefined, h.notices.join(' | '));
  assert.equal(
    failure.includes('your text is untouched'), false,
    'the buffer holds the shared text by now: that sentence is false',
  );
  assert.equal(
    failure.includes('has not been applied'), false,
    'and so is that one — the bind already landed',
  );
  assert.ok(
    failure.includes('could not be saved'),
    `it has to say the characters are gone: ${failure}`,
  );
  // The follow-up notice must not contradict it. The file that did land holds
  // the buffer the decision was made about, not the one that was on screen a
  // moment ago — "what was on your screen is saved to" would send the user to
  // open it and conclude their last sentence is in it.
  const report = h.notices.find((n) => n.startsWith('"a.md" now shows the shared version'));
  assert.ok(report !== undefined, h.notices.join(' | '));
  assert.equal(report.includes('What was on your screen is saved'), false, report);
  assert.ok(report.includes('An earlier copy is saved to'), report);
  assert.ok(report.includes(RECOVERED_DIR), report);
  assert.deepEqual(h.stashes().map(([, t]) => t), [STALE], 'and that is what it holds');

  // And the facts the notice is being checked against.
  assert.equal(h.session.openNodeId(), id, 'the note really is syncing');
  assert.equal(h.editor.document(path), SHARED, 'and the shared copy really was applied');
});

test('an occupied name holding OTHER bytes is not mistaken for a copy of these', async () => {
  // `forkName` embeds `hash.slice(0, 8)`, so an occupied destination is no proof
  // that it already holds these exact bytes: a 32-bit prefix collision between
  // two revisions of one note would leave the second unwritten while the user is
  // told it was saved there. `Reconciler.forkPathFor` pairs the deterministic
  // name with `uniquify` for the same reason.
  //
  // A real 32-bit collision is not something a test can produce, so the file is
  // put in the way directly: the inference is wrong for every reason a name can
  // be occupied.
  const h = makeHarness();
  const id = h.add('a.md', STALE, { s: 1 });
  const path = `${SHARE}/a.md`;
  h.providers.configure(`n_${id}`, { remote: SHARED });
  const collided = `${RECOVERED_DIR}/${forkName('a.md', await hashOf(STALE), 'Ada')}`;
  h.vault.seed(RECOVERED_DIR, 'd');
  h.vault.seed(collided, 'f', 'a DIFFERENT revision that happens to share 32 bits');

  await h.session.open(path);

  assert.equal(
    h.vault.snapshot()[collided], 'a DIFFERENT revision that happens to share 32 bits',
    'the file already there is never overwritten',
  );
  const saved = h.stashes().filter(([, text]) => text === STALE);
  assert.equal(saved.length, 1, `the displaced bytes are on disk: ${JSON.stringify(h.stashes())}`);
  const report = h.notices.find((n) => n.startsWith('"a.md" now shows the shared version'));
  assert.ok(report !== undefined, h.notices.join(' | '));
  assert.ok(report.includes(saved[0][0]), `the notice names the file that holds them: ${report}`);
});

test('an occupied name that DOES hold these bytes is still one file, not nine', async () => {
  // The other half, and the property the content-derived name exists for: nine
  // `file-open`s inside Obsidian's save window produce one file, structurally,
  // and it survives a plugin reload where a session-scoped map would not.
  const h = makeHarness();
  const id = h.add('a.md', STALE, { s: 1 });
  const path = `${SHARE}/a.md`;
  h.providers.configure(`n_${id}`, { remote: SHARED });

  await h.session.open(path);
  const first = h.stashes();
  assert.equal(first.length, 1);

  // A second open of the same divergence, with the disk still stale.
  h.editor.openLeaf(path, STALE);
  h.providers.configure(`n_${id}`, { remote: SHARED });
  await h.session.open(null);
  await h.session.open(path);

  assert.deepEqual(h.stashes(), first, 'the same bytes land on the same name, once');
});

test('a preservation that fails BEFORE the bind still says the text is untouched', async () => {
  // The other half of the same split, kept as a rule rather than an accident.
  // Here nothing has been displaced, so the reassurance is a fact — and it is
  // the sentence that tells the user they can copy their work out by hand.
  const h = makeHarness({}, { wrapVault: (inner) => new RefusingCreate(inner) });
  const id = h.add('a.md', STALE, { s: 1 });
  const path = `${SHARE}/a.md`;
  h.providers.configure(`n_${id}`, { remote: SHARED });

  await h.session.open(path);

  assert.ok(
    h.notices.some((n) => n.includes('your text is untouched')),
    h.notices.join(' | '),
  );
  assert.equal(h.editor.document(path), STALE);
});

// ================================================================ the watermark

test('a divergent open records no watermark, and removes the one it finds (I17)', async () => {
  // A base taken from the CRDT right after a mount that wrote nothing records the
  // other side's content as this device's own. `Deletions`' `proven` check reads
  // the watermark to choose between the vault trash and a rescue, so a wrong one
  // is a data-loss path, not a cosmetic one.
  const h = makeHarness();
  const id = h.add('Sans titre.md', STALE, { s: 1 });
  h.providers.configure(`n_${id}`, { remote: SHARED });
  h.state.data.contentHash[id] = { sha256: await hashOf(SHARED), len: SHARED.length };

  await h.session.open(`${SHARE}/Sans titre.md`);

  assert.equal(
    h.state.data.contentHash[id],
    undefined,
    'a device that cannot vouch for its own copy names no bytes at all (I17)',
  );
});

test('once the disk has caught up, the next open records what is on it (I17)', async () => {
  // The evidence a watermark waits for is a `vault.read` of this path returning
  // exactly the workspace's bytes. It arrives at the next open, because that is
  // where the file is read; until then, absence is the honest answer and the
  // safe one (an unproven note is rescued, never trashed).
  const h = makeHarness();
  const id = h.add('Sans titre.md', STALE, { s: 1 });
  h.providers.configure(`n_${id}`, { remote: SHARED });
  const path = `${SHARE}/Sans titre.md`;

  await h.session.open(path);
  assert.equal(h.state.data.contentHash[id], undefined, 'nothing yet: the disk still lags');

  h.editor.save(path);                       // Obsidian writes the dirty buffer
  await h.session.open(null);
  await h.session.open(path);

  assert.deepEqual(
    h.state.data.contentHash[id],
    { sha256: await hashOf(SHARED), len: SHARED.length },
    'and now it names bytes this device read off its own disk',
  );
});

// ================================================================ line endings
//
// CodeMirror cannot hold a `\r` at all. `EditorState.create({doc:'a\r\nb'})`
// gives "a\nb"; `{doc:'a\rb'}` gives "a\nb"; `lineSeparator` does not change it,
// and `y-sync.js` sends `sliceString(0, len, '\n')`. There is therefore no
// configuration in which a `Y.Text` holding `\r` and a buffer are equal, so a
// comparison that decides a binding cannot be normalised into agreement, and the
// document has to be repaired instead.

test('a note containing a lone \\r is repaired, bound, and forks nothing', async () => {
  // CodeMirror normalises a lone `\r` as well as `\r\n`. A repair that handled
  // only `\r\n` would leave the buffer 'one\ntwo' and the document 'one\rtwo' for
  // ever: the two never compare equal, and every launch refuses the mount and
  // manufactures another recovery file for a note nothing is wrong with.
  const h = makeHarness();
  const id = h.add('mac.md', 'one\rtwo', { s: 1, owned: true });
  h.providers.configure(`n_${id}`, { remote: 'one\rtwo' });
  const path = `${SHARE}/mac.md`;

  await h.session.open(path);

  const text = h.providers.created[0].doc.getText('content');
  assert.equal(text.toString(), 'one\ntwo', 'the break the user typed survives as a break');
  assert.equal(h.session.openNodeId(), id, 'and the note binds');
  assert.equal(h.editor.inStep(path), true);
  assert.deepEqual(h.stashes(), [], 'nothing was displaced, so nothing was preserved');

  for (let i = 0; i < 3; i++) {
    await h.session.open(null);
    await h.session.open(path);
  }
  assert.deepEqual(h.stashes(), [], 'and three more launches manufacture nothing');
  assert.equal(mutations(h.vault), 0);
});

test('a CRLF document is repaired before it is bound, so a peer\'s edit lands where it aimed', async () => {
  // Bound unrepaired, a `Y.Text` holding 'alpha\r\nbravo\r\ncharlie' (21) in a
  // 19-character buffer puts a peer's insert after `bravo` before `charlie`, and
  // the next append raises `Invalid change range 22 to 22 (in doc of length 20)`.
  const h = makeHarness();
  const id = h.add('win.md', 'alpha\nbravo\ncharlie', { s: 1, owned: true });
  h.providers.configure(`n_${id}`, { remote: 'alpha\r\nbravo\r\ncharlie' });
  const path = `${SHARE}/win.md`;

  await h.session.open(path);

  const text = h.providers.created[0].doc.getText('content');
  assert.equal(text.toString().includes('\r'), false, 'no \\r reaches a bound document');
  assert.equal(text.length, h.editor.document(path)?.length, 'and the two sides are one length');
  assert.equal(h.editor.inStep(path), true);

  h.editor.remoteDelta(path, (t) => { t.insert('alpha\nbravo'.length, '!'); });

  assert.equal(h.editor.document(path), 'alpha\nbravo!\ncharlie');
  assert.equal(h.editor.inStep(path), true, 'a peer\'s insert past the first break stays in step');
  assert.deepEqual(h.stashes(), [], 'and a repair is not a divergence');
});

test('the repair converges however many peers run it at once', async () => {
  // The design rests on this, so it is pinned. The session's repair is driven
  // through a real open on each simulated peer, and the resulting documents are
  // merged pairwise.
  const repaired = async (seed: string, peers: number): Promise<string[]> => {
    // One history, handed to every peer, which is what `remoteUpdate` is for.
    // Seeding each of them from the same string would give disjoint insertions,
    // and their merge would concatenate rather than converge.
    const origin = new Y.Doc();
    origin.getText('content').insert(0, seed);
    const snapshot = Y.encodeStateAsUpdate(origin);
    const docs: Y.Doc[] = [];
    for (let i = 0; i < peers; i++) {
      const h = makeHarness();
      const id = h.add('mac.md', seed, { s: 1, owned: true });
      h.providers.configure(`n_${id}`, { remoteUpdate: snapshot });
      await h.session.open(`${SHARE}/mac.md`);
      docs.push(h.providers.created[0].doc);
    }
    for (const a of docs) for (const b of docs) if (a !== b) Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
    return docs.map((d) => d.getText('content').toString());
  };

  for (const peers of [1, 2, 3]) {
    const out = await repaired('one\r\ntwo\r\nthree', peers);
    assert.ok(out.every((x) => x === out[0]), `CRLF diverged with ${peers} peers`);
    assert.equal(out[0], 'one\ntwo\nthree', `CRLF costs nothing with ${peers} peers`);
  }

  // A lone `\r` is the case with a price: N-1 extra breaks per site, convergent
  // and cosmetic. The alternative rule, delete without inserting, is idempotent,
  // but it joins those lines on every device with no concurrency required at
  // all, which destroys structure the user typed.
  const two = await repaired('one\rtwo\rthree', 2);
  assert.ok(two.every((x) => x === two[0]));
  assert.equal(two[0], 'one\n\ntwo\n\nthree');
  const three = await repaired('one\rtwo\rthree', 3);
  assert.ok(three.every((x) => x === three[0]));
  assert.equal(three[0], 'one\n\n\ntwo\n\n\nthree');
});

test('binding an UNREPAIRED CRLF document is what raised the incident\'s RangeError', () => {
  // The half that has to stay red if the repair is ever deleted. The shipped
  // binding, a real `EditorState`, and a `Y.Text` nobody repaired: the gate
  // refuses it, and the observer shows why refusing is the only honest answer.
  const binding = new CodeMirrorBinding(() => leaf.view);
  const leaf = leafOf('alpha\nbravo\ncharlie', binding.editorExtension());
  const text = ytextOf('alpha\r\nbravo\r\ncharlie');

  const result = takeShared(binding, 'Shared/win.md', text, new FakeAwareness());

  assert.equal(result.ok, false, 'the two sides cannot be made equal, so nothing is bound');
  assert.equal(text.length, 21);
  assert.equal(leaf.view.state.doc.length, 19, 'CodeMirror will not hold the \\r, ever');

  // And this is what a bind would have cost, run by hand at the offsets the
  // observer would have used.
  assert.throws(
    () => leaf.view.dispatch({ changes: { from: 21, to: 21, insert: '!' } }),
    /Invalid change range 21 to 21 \(in doc of length 19\)/,
  );
});

// ================================================================ cancellation

test('an open superseded while waiting for sync never mounts and releases its doc', async () => {
  const h = makeHarness({ syncTimeoutMs: 5_000 });
  const a = h.add('a.md', 'body a', { s: 1, owned: true });
  const b = h.add('b.md', 'body b', { s: 1, owned: true });
  h.providers.configure(`n_${a}`, { mode: 'manual', remote: 'body a' });
  h.providers.configure(`n_${b}`, { remote: 'body b' });

  h.active.path = `${SHARE}/a.md`;
  const first = h.session.open(`${SHARE}/a.md`);
  await tick();
  assert.equal(h.providers.forRoom(`n_${a}`).length, 1, 'the first open reached its provider');

  h.active.path = `${SHARE}/b.md`;
  const second = h.session.open(`${SHARE}/b.md`);
  await Promise.all([first, second]);

  const providerA = h.providers.forRoom(`n_${a}`)[0];
  assert.equal(providerA.destroyed, true, 'the superseded provider was released');
  assert.equal(h.editor.mounts.length, 1, 'only the winner mounted');
  assert.equal(h.editor.current?.notePath, `${SHARE}/b.md`);
  assert.equal(h.session.openNodeId(), b);
  // The token is tested before `synced`. Testing `synced` first would announce
  // "this note is not syncing" about a note the user has already navigated away
  // from — a wait that was cancelled is not a wait that failed.
  assert.deepEqual(h.notices, [], 'a superseded open says nothing');
});

test('a sync that lands in the same turn as a newer open still loses to the newer open', async () => {
  const h = makeHarness({ syncTimeoutMs: 5_000 });
  const a = h.add('a.md', 'body a', { s: 1, owned: true });
  const b = h.add('b.md', 'body b', { s: 1, owned: true });
  h.providers.configure(`n_${a}`, { mode: 'manual', remote: 'body a' });
  h.providers.configure(`n_${b}`, { remote: 'body b' });

  h.active.path = `${SHARE}/a.md`;
  const first = h.session.open(`${SHARE}/a.md`);
  await tick();
  const providerA = h.providers.forRoom(`n_${a}`)[0];

  // The genuine sync arrives and the user switches note in the same turn, so the
  // resumed open wakes up already superseded — `synced` is true and the token is
  // the only thing standing between note A's document and note B's editor.
  providerA.emitSync();
  h.active.path = `${SHARE}/b.md`;
  const second = h.session.open(`${SHARE}/b.md`);
  await Promise.all([first, second]);

  assert.equal(providerA.destroyed, true);
  assert.equal(h.editor.mounts.length, 1);
  assert.equal(h.editor.current?.notePath, `${SHARE}/b.md`);
  assert.equal(h.session.openNodeId(), b);
  assert.deepEqual(h.notices, []);
});

test('an open superseded at the flush await marks no node seeded and keeps no session', async () => {
  const h = makeHarness();
  const a = h.add('a.md', 'body a', { owned: true });
  const b = h.add('b.md', 'body b', { s: 1, owned: true });
  h.providers.configure(`n_${a}`, { remote: '', gateFlush: true });
  h.providers.configure(`n_${b}`, { remote: 'body b' });

  h.active.path = `${SHARE}/a.md`;
  const first = h.session.open(`${SHARE}/a.md`);
  await tick();
  const providerA = h.providers.forRoom(`n_${a}`)[0];
  assert.equal(providerA.flushPending, true, 'the first open is parked mid-flush');

  h.active.path = `${SHARE}/b.md`;
  const second = h.session.open(`${SHARE}/b.md`);
  providerA.releaseFlush();
  await Promise.all([first, second]);

  assert.equal(h.tree.get(a)?.s, undefined, 'a superseded open advances no watermark');
  assert.equal(h.state.data.contentHash[a], undefined);
  assert.equal(providerA.destroyed, true);
  // The seeding arm binds first and publishes after, because the buffer is the
  // only copy of a brand-new note and the way to keep it is to keep it where it
  // is. So `a` did bind, and losing the token is what unbinds it again.
  assert.deepEqual(h.editor.mounts.map((m) => m.notePath), [`${SHARE}/a.md`, `${SHARE}/b.md`]);
  assert.equal(h.editor.unmounts, 1, 'and the superseded session was torn down');
  assert.equal(h.editor.current?.notePath, `${SHARE}/b.md`);
  assert.equal(h.session.openNodeId(), b);
});

test('a newer open interrupts the previous wait instead of letting it run its course', async () => {
  // The token alone is not enough: it is only read at an await boundary, so a
  // wait that is not woken keeps the user staring at an unbound editor for the
  // whole (production: 3 s + 8 s) window after they switched notes.
  const h = makeHarness({ syncTimeoutMs: 30_000, nodeWaitMs: 30_000 });
  const a = h.add('a.md', 'body a', { s: 1, owned: true });
  const b = h.add('b.md', 'body b', { s: 1, owned: true });
  h.providers.configure(`n_${a}`, { mode: 'manual', remote: 'body a' });
  h.providers.configure(`n_${b}`, { remote: 'body b' });

  h.active.path = `${SHARE}/a.md`;
  const first = h.session.open(`${SHARE}/a.md`);
  await tick();

  const started = Date.now();
  h.active.path = `${SHARE}/b.md`;
  const second = h.session.open(`${SHARE}/b.md`);
  await Promise.all([first, second]);
  const elapsed = Date.now() - started;

  assert.ok(elapsed < 2_000, `a cancelled wait blocked the next note for ${elapsed} ms`);
  assert.equal(h.session.openNodeId(), b);
});

test('an open superseded before it starts never opens a room at all', async () => {
  const h = makeHarness({ syncTimeoutMs: 5_000, nodeWaitMs: 5_000 });
  const a = h.add('a.md', 'body a', { s: 1, owned: true });
  const b = h.add('b.md', 'body b', { s: 1, owned: true });
  h.providers.configure(`n_${a}`, { mode: 'manual', remote: 'body a' });
  h.providers.configure(`n_${b}`, { remote: 'body b' });

  h.active.path = `${SHARE}/b.md`;
  const first = h.session.open(`${SHARE}/a.md`);     // never awaited
  const second = h.session.open(`${SHARE}/b.md`);
  await Promise.all([first, second]);

  // Opens are serialized, so the first one is still queued when the second
  // arrives. Without the token test at the top of the open it would go on to
  // spend the whole (up to ~11 s) wait window on a note nobody is looking at,
  // and hold a socket open for it.
  assert.deepEqual(h.providers.created.map((p) => p.room), [`n_${b}`]);
  assert.equal(h.session.openNodeId(), b);
});

test('an open superseded while waiting for its node stays silent and opens no room', async () => {
  const h = makeHarness({ nodeWaitMs: 5_000 });
  const b = h.add('b.md', 'body b', { s: 1, owned: true });
  h.providers.configure(`n_${b}`, { remote: 'body b' });
  h.vault.seed(`${SHARE}/ghost.md`, 'f', 'body');    // on disk, no node yet

  h.active.path = `${SHARE}/ghost.md`;
  const first = h.session.open(`${SHARE}/ghost.md`);
  await tick();
  h.active.path = `${SHARE}/b.md`;
  const second = h.session.open(`${SHARE}/b.md`);
  await Promise.all([first, second]);

  assert.deepEqual(h.notices, [], 'no "not synced yet" about a note already left');
  assert.deepEqual(h.providers.created.map((p) => p.room), [`n_${b}`]);
  assert.equal(h.session.openNodeId(), b);
});

test('an open superseded while reading the file never opens a room', async () => {
  let gated: GatedVault | null = null;
  const h = makeHarness({ syncTimeoutMs: 5_000 }, {
    wrapVault: (inner) => { gated = new GatedVault(inner); return gated; },
  });
  const a = h.add('a.md', 'body a', { s: 1, owned: true });
  const b = h.add('b.md', 'body b', { s: 1, owned: true });
  h.providers.configure(`n_${a}`, { mode: 'manual', remote: 'body a' });
  h.providers.configure(`n_${b}`, { remote: 'body b' });
  const vault = gated!;
  vault.gates.add('read');

  h.active.path = `${SHARE}/a.md`;
  const first = h.session.open(`${SHARE}/a.md`);
  await tick();
  assert.equal(vault.parked, true, 'the first open is parked mid-read');

  h.active.path = `${SHARE}/b.md`;
  const second = h.session.open(`${SHARE}/b.md`);
  vault.release();
  await Promise.all([first, second]);

  assert.deepEqual(h.providers.created.map((p) => p.room), [`n_${b}`]);
  assert.deepEqual(h.notices, []);
  assert.equal(h.session.openNodeId(), b);
});

test('an open superseded by a read failure stays silent', async () => {
  let gated: GatedVault | null = null;
  const h = makeHarness({}, {
    wrapVault: (inner) => { gated = new GatedVault(inner); return gated; },
  });
  const a = h.add('a.md', 'body a', { s: 1, owned: true });
  const b = h.add('b.md', 'body b', { s: 1, owned: true });
  h.providers.configure(`n_${b}`, { remote: 'body b' });
  const vault = gated!;
  vault.gates.add('read');
  vault.rejectOnRelease = true;

  h.active.path = `${SHARE}/a.md`;
  const first = h.session.open(`${SHARE}/a.md`);
  await tick();
  h.active.path = `${SHARE}/b.md`;
  const second = h.session.open(`${SHARE}/b.md`);
  vault.release();
  await Promise.all([first, second]);

  assert.deepEqual(h.notices, [], 'the unreadable note is one the user already left');
  assert.equal(h.session.openNodeId(), b);
  assert.equal(a in h.state.data.contentHash, false);
});

// The preservation runs before the displacement, so it is a pre-bind await
// point, and the strongest one there is. An open that loses its token there has
// written the user's bytes to disk and has not touched the editor: the bytes are
// kept, and the editor of a note the user has left is not written.

test('an open superseded while preserving still writes the bytes, and binds nothing', async () => {
  let gated: GatedVault | null = null;
  const h = makeHarness({ syncTimeoutMs: 5_000 }, {
    wrapVault: (inner) => { gated = new GatedVault(inner); return gated; },
  });
  const a = h.add('a.md', 'my offline edit', { s: 1, owned: true });
  const b = h.add('b.md', 'body b', { s: 1, owned: true });
  h.providers.configure(`n_${a}`, { remote: 'the shared text' });
  h.providers.configure(`n_${b}`, { remote: 'body b' });
  const vault = gated!;
  vault.gates.add('create');

  h.active.path = `${SHARE}/a.md`;
  const first = h.session.open(`${SHARE}/a.md`);
  await until(() => vault.parked, 'the first open to park writing the stash');

  h.active.path = `${SHARE}/b.md`;
  const second = h.session.open(`${SHARE}/b.md`);
  vault.release();
  await Promise.all([first, second]);

  // The copy itself must still complete — those are the user's bytes.
  assert.deepEqual(h.stashes().map(([, text]) => text), ['my offline edit']);
  assert.equal(h.providers.forRoom(`n_${a}`)[0].destroyed, true);
  assert.deepEqual(h.editor.mounts.map((m) => m.notePath), [`${SHARE}/b.md`],
    'the superseded open never bound: it lost the token before it displaced anything');
  assert.equal(h.editor.document(`${SHARE}/a.md`), 'my offline edit', 'so a.md is untouched');
  assert.equal(h.editor.current?.notePath, `${SHARE}/b.md`);
  assert.equal(h.session.openNodeId(), b);
});

test('a re-open of the SAME note stashes once and replaces the document once', async () => {
  // Obsidian fires `file-open` more than once for one file, so the newer open
  // targets the same path: the active-file re-check cannot tell the two apart
  // and the token is the only thing that can.
  //
  // Obsidian's save of the editor's buffer is asynchronous, so the second open
  // still reads the stale bytes off disk and still sees a divergence. Without
  // the session remembering what it already preserved, that is a fresh "local
  // copy" per `file-open`.
  let gated: GatedVault | null = null;
  const h = makeHarness({}, {
    wrapVault: (inner) => { gated = new GatedVault(inner); return gated; },
  });
  const a = h.add('a.md', 'my offline edit', { s: 1, owned: true });
  h.providers.configure(`n_${a}`, { remote: 'the shared text' });
  const vault = gated!;
  vault.gates.add('create');

  const first = h.session.open(`${SHARE}/a.md`);
  await until(() => vault.parked, 'the first open to park writing the stash');
  const second = h.session.open(`${SHARE}/a.md`);
  vault.release();
  await Promise.all([first, second]);

  assert.deepEqual(h.stashes().map(([, text]) => text), ['my offline edit'], 'exactly one copy');
  assert.equal(h.session.openNodeId(), a);
  assert.equal(h.editor.document(`${SHARE}/a.md`), 'the shared text');
  // The second mount found the editor already holding the shared text, so it
  // reconfigured the compartment and left the document alone.
  const replacements = h.editor.transactions(`${SHARE}/a.md`).filter((tr) => tr.docChanged);
  assert.equal(replacements.length, 1, 'the user\'s document was replaced once, not once per open');
});

test('a session superseded by its own mount records no content watermark (I17)', async () => {
  // Reconfiguring the compartment is an observable event: Obsidian can fire a
  // further `file-open` from it. A watermark written after that says this device
  // holds content it is already tearing down.
  const h = makeHarness();
  const a = h.add('a.md', 'body a', { s: 1, owned: true });
  const b = h.add('b.md', 'body b', { s: 1, owned: true });
  h.providers.configure(`n_${a}`, { remote: 'body a' });
  h.providers.configure(`n_${b}`, { remote: 'body b' });

  const editor = h.editor;
  const apply = editor.apply.bind(editor);
  let follow: Promise<void> | null = null;
  editor.apply = (path, text, awareness, plan): MountResult => {
    const result = apply(path, text, awareness, plan);
    if (follow === null) {
      h.active.path = `${SHARE}/b.md`;
      follow = h.session.open(`${SHARE}/b.md`);
    }
    return result;
  };

  h.active.path = `${SHARE}/a.md`;
  await h.session.open(`${SHARE}/a.md`);
  await follow;

  assert.equal(h.state.data.contentHash[a], undefined, 'no watermark for a superseded session');
  assert.equal(h.state.data.contentHash[b] !== undefined, true, 'the winner recorded one');
});

test('an open whose file stopped being active never touches the editor', async () => {
  const h = makeHarness();
  const id = h.add('a.md', 'body', { s: 1, owned: true });
  h.providers.configure(`n_${id}`, { remote: 'body' });
  h.active.path = 'Shared/somewhere-else.md';        // the user moved on

  await h.session.open(`${SHARE}/a.md`);

  assert.equal(h.editor.mounts.length, 0);
  assert.equal(h.providers.created[0].destroyed, true);
  assert.equal(h.session.openNodeId(), null);
});

test('an open with no editor view for the target releases the provider', async () => {
  const h = makeHarness();
  const id = h.add('a.md', 'body', { s: 1, owned: true });
  h.providers.configure(`n_${id}`, { remote: 'body' });
  h.editor.missing.add(`${SHARE}/a.md`);

  await h.session.open(`${SHARE}/a.md`);

  assert.equal(h.providers.created[0].destroyed, true);
  assert.equal(h.session.openNodeId(), null);
});

test('a brand-new note with no leaf at all refuses at once and writes nothing', async () => {
  // Arm 0. There is nothing to bind and therefore nothing to decide, so the open
  // ends immediately, the provider is released, and neither side is touched.
  const h = makeHarness();
  const id = h.add('Untitled.md', '', { owned: true });
  h.providers.configure(`n_${id}`, { remote: '' });
  h.editor.missing.add(`${SHARE}/Untitled.md`);

  const started = Date.now();
  await h.session.open(`${SHARE}/Untitled.md`);

  assert.ok(Date.now() - started < 1_000, `the open took ${Date.now() - started} ms`);
  assert.equal(h.session.openNodeId(), null);
  assert.equal(h.providers.created[0].destroyed, true);
});

test('a note opened before its leaf has loaded it binds once the leaf has', async () => {
  const h = makeHarness({ editorWaitMs: 5_000 });
  const id = h.add('a.md', 'body', { s: 1 });
  h.providers.configure(`n_${id}`, { remote: 'body' });
  h.editor.missing.add(`${SHARE}/a.md`);

  await h.session.open(`${SHARE}/a.md`);
  assert.equal(h.session.openNodeId(), null);
  await tick(60);
  assert.equal(h.session.openNodeId(), null, 'nothing to bind yet');

  h.editor.missing.delete(`${SHARE}/a.md`);
  await until(() => h.session.openNodeId() === id, 'the bind');

  assert.equal(h.editor.mounts.length, 1);
  assert.deepEqual(h.notices, [], 'a leaf loading is nothing to tell anybody');
});

test('a leaf that loads after the bound is left to the next open', async () => {
  const h = makeHarness({ editorWaitMs: 40 });
  const id = h.add('a.md', 'body', { s: 1 });
  h.providers.configure(`n_${id}`, { remote: 'body' });
  h.editor.missing.add(`${SHARE}/a.md`);

  await h.session.open(`${SHARE}/a.md`);
  await tick(120);
  h.editor.missing.delete(`${SHARE}/a.md`);
  await tick(120);

  assert.equal(h.session.openNodeId(), null);
  assert.equal(h.providers.created.length, 1, 'no second open was made');
});

for (const [name, supersede] of [
  ['a newer open', (h: Harness) => h.session.open(null)],
  ['destroy', (h: Harness) => h.session.destroy()],
] as const) {
  test(`${name} calls off the retry`, async () => {
    const h = makeHarness({ editorWaitMs: 5_000 });
    const id = h.add('a.md', 'body', { s: 1 });
    h.providers.configure(`n_${id}`, { remote: 'body' });
    h.editor.missing.add(`${SHARE}/a.md`);

    await h.session.open(`${SHARE}/a.md`);
    await supersede(h);
    h.editor.missing.delete(`${SHARE}/a.md`);
    await tick(120);

    assert.equal(h.session.openNodeId(), null);
    assert.equal(h.editor.mounts.length, 0);
    assert.equal(h.providers.created.length, 1);
  });
}

test('opening a second note closes the first', async () => {
  const h = makeHarness();
  const a = h.add('a.md', 'body a', { s: 1, owned: true });
  const b = h.add('b.md', 'body b', { s: 1, owned: true });
  h.providers.configure(`n_${a}`, { remote: 'body a' });
  h.providers.configure(`n_${b}`, { remote: 'body b' });

  h.active.path = `${SHARE}/a.md`;
  await h.session.open(`${SHARE}/a.md`);
  h.active.path = `${SHARE}/b.md`;
  await h.session.open(`${SHARE}/b.md`);

  assert.equal(h.providers.forRoom(`n_${a}`)[0].destroyed, true);
  assert.equal(h.providers.forRoom(`n_${b}`)[0].destroyed, false);
  assert.equal(h.session.openNodeId(), b);
  assert.equal(h.editor.unmounts, 1);
});

// ================================================================ CodeMirrorBinding
//
// The shipped binding, driven directly against a real `EditorState`.
// `EditorState` needs no DOM; the only thing that does is `EditorView`, and
// `CodeMirrorBinding` uses nothing from it but `state` and `dispatch`.

/** A leaf, as `CodeMirrorBinding` sees one: a state and a way to update it. */
function leafOf(doc: string, extension: Extension | null): {
  view: EditorView;
  doc: () => string;
  transactions: Transaction[];
} {
  const transactions: Transaction[] = [];
  const view = {
    state: EditorState.create({ doc, extensions: extension === null ? [] : [extension] }),
    dispatch(spec: TransactionSpec | Transaction): void {
      const tr = spec instanceof Transaction ? spec : view.state.update(spec);
      transactions.push(tr);
      view.state = tr.state;
    },
  };
  return { view: view as unknown as EditorView, doc: () => view.state.doc.toString(), transactions };
}

function ytextOf(content: string): Y.Text {
  const doc = new Y.Doc();
  const text = doc.getText('content');
  if (content.length > 0) text.insert(0, content);
  return text;
}

/**
 * `bufferOf` + `apply` on the `take-shared` arm. It is spelled out here rather
 * than hidden behind a helper on the binding, because choosing the arm is the
 * whole of what the session decides.
 */
function takeShared(
  binding: CodeMirrorBinding,
  notePath: string,
  text: Y.Text,
  awareness: SessionAwareness,
): MountResult {
  const expect = binding.bufferOf(notePath);
  if (expect === null) return { ok: false };
  return binding.apply(notePath, text, awareness, { kind: 'take-shared', expect });
}

test('take-shared makes the editor hold the shared document before it binds anything', () => {
  const binding = new CodeMirrorBinding(() => leaf.view);
  const leaf = leafOf(STALE, binding.editorExtension());

  const result = takeShared(binding, 'Shared/a.md', ytextOf(SHARED), new FakeAwareness());

  assert.equal(result.ok, true);
  assert.equal(leaf.doc(), SHARED, 'the editor holds the workspace\'s text');
  assert.equal(leaf.transactions.length, 2, 'the replacement and the bind are separate dispatches');
  assert.equal(leaf.transactions[0].docChanged, true, 'the replacement goes first…');
  assert.equal(leaf.transactions[1].docChanged, false, '…and the bind changes nothing');
});

test('the replacement is kept out of the undo history', () => {
  // Once `yCollab` is installed, one Ctrl+Z over an undoable replacement would
  // push the stale local revision back through `YSyncPluginValue.update` as a
  // local edit — and broadcast it to every peer.
  const binding = new CodeMirrorBinding(() => leaf.view);
  const leaf = leafOf(STALE, binding.editorExtension());

  takeShared(binding, 'Shared/a.md', ytextOf(SHARED), new FakeAwareness());

  assert.equal(leaf.transactions[0].annotation(Transaction.addToHistory), false);
});

test('mount reports the text it replaced, so the caller can preserve it', () => {
  // A boolean cannot say what the editor was holding, and the editor is the only
  // place the user's most recent characters exist. The caller stashes this, not
  // the file it read before the round trip.
  const binding = new CodeMirrorBinding(() => leaf.view);
  const leaf = leafOf(`${STALE} and what I typed`, binding.editorExtension());

  const result = takeShared(binding, 'Shared/a.md', ytextOf(SHARED), new FakeAwareness());

  assert.deepEqual(result, { ok: true, replaced: `${STALE} and what I typed` });
});

test('mount reports what it replaced even when it then refuses', () => {
  // Obsidian rebuilt the editor's state between the two dispatches, so the
  // replacement landed and the reconfigure did not. The buffer is left holding
  // the shared text either way, so the displaced characters are just as gone as
  // they are after a success — and just as owed a copy.
  const binding = new CodeMirrorBinding(() => leaf.view);
  const leaf = leafOf(STALE, binding.editorExtension());
  const rebuildOnNextDispatch = (): void => {
    const original = leaf.view.dispatch.bind(leaf.view);
    (leaf.view as { dispatch: (spec: TransactionSpec) => void }).dispatch = (spec) => {
      original(spec);
      // Obsidian's own rebuild: a fresh state, without the plugin's compartment.
      (leaf.view as { state: EditorState }).state = EditorState.create({
        doc: leaf.view.state.doc.toString(),
      });
    };
  };
  rebuildOnNextDispatch();

  const result = takeShared(binding, 'Shared/a.md', ytextOf(SHARED), new FakeAwareness());

  assert.equal(result.ok, false, 'no binding was installed');
  assert.equal(result.replaced, STALE, 'and it says what it cost to find that out');
  assert.equal(leaf.doc(), SHARED, 'the buffer is not re-dirtied with the stale revision');
});

test('the agree arm leaves a document that already matches completely alone', () => {
  // Arm 1, and the only arm `decide` can return for a buffer that already equals
  // the shared text. Nothing is written to either side, so nothing is reported
  // and nothing is ever preserved here.
  const binding = new CodeMirrorBinding(() => leaf.view);
  const leaf = leafOf(SHARED, binding.editorExtension());

  const result = binding.apply(
    'Shared/a.md', ytextOf(SHARED), new FakeAwareness(), { kind: 'agree', expect: SHARED },
  );

  assert.equal(result.ok, true);
  assert.equal(result.replaced, undefined, 'nothing was replaced, so nothing is reported');
  assert.deepEqual(leaf.transactions.map((tr) => tr.docChanged), [false], 'one dispatch, no change');
});

test('a plan made about a buffer that has since moved is refused, not executed', () => {
  // The can't-happen guard. On the two arms that write the buffer into the CRDT
  // there is no await between reading it and acting on it — but what this would
  // otherwise write is a string nobody looked at, into a document every peer
  // reads, so it costs one comparison.
  const binding = new CodeMirrorBinding(() => leaf.view);
  const leaf = leafOf('what the editor holds now', binding.editorExtension());
  const text = ytextOf('the shared text');

  const result = binding.apply('Shared/a.md', text, new FakeAwareness(), {
    kind: 'converge-up',
    expect: 'what the editor held a moment ago',
    edit: { from: 0, to: 'the shared text'.length, insert: 'what the editor held a moment ago' },
  });

  assert.deepEqual(result, { ok: false, stale: true });
  assert.equal(text.toString(), 'the shared text', 'the CRDT is untouched');
  assert.deepEqual(leaf.transactions, [], 'and so is the editor');
});

test('mount into a state without the compartment is refused, and writes nothing', () => {
  // The silent hole: `Compartment.reconfigure` aimed at a state that does not
  // contain the compartment is inert, and `compartment.get(state)` is undefined
  // there. Checking that before the replacement is what keeps a mount that
  // cannot bind from having thrown the user's buffer away first.
  const binding = new CodeMirrorBinding(() => leaf.view);
  const leaf = leafOf(STALE, null);

  assert.deepEqual(
    takeShared(binding, 'Shared/a.md', ytextOf(SHARED), new FakeAwareness()),
    { ok: false },
    'refused, and with nothing to preserve: the buffer was never touched',
  );

  assert.equal(leaf.doc(), STALE, 'the user\'s document is exactly as it was found');
  assert.deepEqual(leaf.transactions, [], 'and nothing was dispatched at it');
});

test('mount with no view for the path is refused', () => {
  const binding = new CodeMirrorBinding(() => null);
  assert.deepEqual(takeShared(binding, 'Shared/a.md', ytextOf(SHARED), new FakeAwareness()), { ok: false });
});

test('unmount removes the binding and leaves the document where it is', () => {
  const binding = new CodeMirrorBinding(() => leaf.view);
  const leaf = leafOf(STALE, binding.editorExtension());
  takeShared(binding, 'Shared/a.md', ytextOf(SHARED), new FakeAwareness());

  binding.unmount();

  assert.equal(leaf.doc(), SHARED, 'the shared text stays: it is what the file will hold');
  binding.unmount();                                  // idempotent
});

// The keys, the Edit menu and `Editor.undo()` reach this history through Obsidian's own keymap and
// handlers, so those are driven in real Obsidian; this level holds what the history records and
// when it starts afresh.

/** What y-sync does with a change the editor made first: the same change, into the `Y.Text`. */
function intoText(text: Y.Text, tr: Transaction): void {
  let shift = 0;
  tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    if (toA > fromA) text.delete(fromA + shift, toA - fromA);
    if (inserted.length > 0) text.insert(fromA + shift, inserted.toString());
    shift += inserted.length - (toA - fromA);
  });
}

/**
 * Bound, with a history as Obsidian's editor has one, and y-sync's two orders written out.
 * `copies` are the other panes showing the same note.
 */
function boundLeaf(doc: string, copies: EditorView[] = []): {
  binding: CodeMirrorBinding;
  leaf: ReturnType<typeof leafOf>;
  text: Y.Text;
  local: (from: number, insert: string) => void;
  peer: (from: number, insert: string) => void;
  run: (command: (view: EditorView) => boolean) => boolean;
} {
  const binding = new CodeMirrorBinding(() => leaf.view, () => copies);
  const leaf = leafOf(doc, [history(), binding.editorExtension()]);
  const text = ytextOf(doc);
  binding.apply('Shared/a.md', text, new FakeAwareness(), { kind: 'agree', expect: doc });
  const run = (command: (view: EditorView) => boolean): boolean => {
    const before = leaf.transactions.length;
    const ran = command(leaf.view);
    const last = leaf.transactions[leaf.transactions.length - 1];
    if (leaf.transactions.length > before) intoText(text, last);
    return ran;
  };
  return {
    binding,
    leaf,
    text,
    local: (from, insert) => {
      run((view) => {
        view.dispatch({ changes: { from, insert }, userEvent: 'input.type' });
        return true;
      });
    },
    peer: (from, insert) => {
      text.insert(from, insert);
      leaf.view.dispatch({ changes: { from, insert } });
    },
    run,
  };
}

test('undo and redo move this device\'s typing and nothing a peer typed', () => {
  const { leaf, local, peer, run } = boundLeaf('');

  local(0, 'mine');
  peer(4, ' theirs');
  local(11, ' again');

  assert.deepEqual(leaf.view.state.facet(keymap), [],
    'no key of its own: Obsidian\'s reach this history');
  assert.equal(run(undo), true);
  assert.equal(leaf.doc(), 'mine theirs');
  assert.equal(run(undo), true);
  assert.equal(leaf.doc(), ' theirs');
  assert.equal(run(undo), false, 'nothing else is this device\'s');
  assert.equal(leaf.doc(), ' theirs');

  peer(0, 'first ');
  assert.equal(run(redo), true);
  assert.equal(leaf.doc(), 'first mine theirs');
  assert.equal(run(redo), true);
  assert.equal(leaf.doc(), 'first mine theirs again');
});

test('a bind empties the history, so nothing typed before it can be undone', () => {
  const binding = new CodeMirrorBinding(() => leaf.view);
  const leaf = leafOf('shared', [history(), binding.editorExtension()]);
  leaf.view.dispatch({ changes: { from: 6, insert: ' and typed' }, userEvent: 'input.type' });
  assert.equal(undoDepth(leaf.view.state), 1);

  binding.apply('Shared/a.md', ytextOf('shared'), new FakeAwareness(), {
    kind: 'converge-up',
    expect: 'shared and typed',
    edit: { from: 6, to: 6, insert: ' and typed' },
  });

  assert.equal(undoDepth(leaf.view.state), 0);
  assert.equal(undo(leaf.view), false);
  assert.equal(leaf.doc(), 'shared and typed');
});

test('each bind starts the history afresh, and an unbound editor keeps its own', () => {
  const { binding, leaf, text, local } = boundLeaf('');
  local(0, 'before');
  assert.equal(undoDepth(leaf.view.state), 1);

  binding.unmount();
  leaf.view.dispatch({
    changes: { from: 6, insert: ' after' },
    userEvent: 'input.type',
    annotations: isolateHistory.of('before'),
  });
  text.insert(6, ' after');
  assert.equal(undoDepth(leaf.view.state), 2, 'unbound, the editor records as it always does');

  binding.apply('Shared/a.md', text, new FakeAwareness(), { kind: 'agree', expect: 'before after' });
  assert.equal(undoDepth(leaf.view.state), 0);
  assert.equal(undo(leaf.view), false);
  assert.equal(leaf.doc(), 'before after', 'nothing from before this bind moved');
});

test('what another pane of the note typed is undone there, once, and never put back here', () => {
  const copies: EditorView[] = [];
  const { binding, leaf, text, run } = boundLeaf('line0\n', copies);
  const other = leafOf('line0\n', [history(), binding.editorExtension()]);
  copies.push(other.view);
  // What Obsidian does with a change in one pane: the same change, as `set`, in the other.
  const copyHere = (): void => {
    run((view) => {
      const typed = other.transactions[other.transactions.length - 1];
      view.dispatch({ changes: typed.changes, userEvent: 'set' });
      return true;
    });
  };

  other.view.dispatch({ changes: { from: 6, insert: 'pane2' }, userEvent: 'input.type' });
  copyHere();
  assert.equal(text.toString(), 'line0\npane2');
  assert.equal(undoDepth(leaf.view.state), 0, 'the bound pane did not type it');

  assert.equal(undo(other.view), true);
  copyHere();
  assert.equal(text.toString(), 'line0\n');

  assert.equal(run(undo), false);
  assert.equal(leaf.doc(), 'line0\n');
  assert.equal(text.toString(), 'line0\n');
});

test('a change the Y.Text already holds stays out of the history, and a local edit does not', () => {
  const { leaf, text } = boundLeaf('abc');
  const last = (): boolean | undefined => leaf.transactions.at(-1)?.annotation(Transaction.addToHistory);

  // y-sync's order for a peer's change: the Y.Text first, then the editor.
  text.insert(0, 'peer ');
  leaf.view.dispatch({ changes: { from: 0, insert: 'peer ' } });
  assert.equal(last(), false);
  text.delete(0, 1);
  text.insert(0, 'P');
  leaf.view.dispatch({ changes: { from: 0, to: 1, insert: 'P' } });
  assert.equal(last(), false, 'one that keeps the length');

  // A local edit: the editor first, the Y.Text after the update.
  leaf.view.dispatch({ changes: { from: 0, insert: 'mine ' } });
  assert.equal(last(), undefined);
  text.insert(0, 'mine ');
  leaf.view.dispatch({ changes: { from: 0, to: 1, insert: 'M' } });
  assert.equal(last(), undefined, 'one that keeps the length');
});

test('a pane that mirrors the bound note keeps what it is handed out of its history', () => {
  const { binding, leaf } = boundLeaf('shared');
  const other = leafOf('shared', binding.editorExtension());
  const elsewhere = leafOf('another note', binding.editorExtension());
  const last = (l: typeof leaf): boolean | undefined => l.transactions.at(-1)?.annotation(Transaction.addToHistory);

  leaf.view.dispatch({ changes: { from: 6, insert: ' and a peer' } });
  other.view.dispatch({ changes: { from: 6, insert: ' and a peer' }, userEvent: 'set' });
  assert.equal(last(other), false);

  other.view.dispatch({ changes: { from: 0, insert: 'typed here ' }, userEvent: 'input.type' });
  assert.equal(last(other), undefined, 'what the pane itself typed stays undoable there');
  elsewhere.view.dispatch({ changes: { from: 0, to: 12, insert: 'reloaded' }, userEvent: 'set' });
  assert.equal(last(elsewhere), undefined, 'a set edit on a pane of another note is not a mirror');

  binding.unmount();
  other.view.dispatch({ changes: { from: 0, insert: 'x' }, userEvent: 'set' });
  assert.equal(last(other), undefined, 'and with nothing bound nothing is a mirror');
});

test('a property set through the properties editor is undone on a bound note, and the typing stays', () => {
  const { leaf, local, run } = boundLeaf('body');
  local(4, ' and a sentence');

  // Obsidian writes the new frontmatter into the pane as a `set` edit.
  run((view) => {
    view.dispatch({ changes: { from: 0, insert: '---\ntags: [x]\n---\n' }, userEvent: 'set' });
    return true;
  });
  assert.equal(leaf.doc(), '---\ntags: [x]\n---\nbody and a sentence');

  assert.equal(run(undo), true);
  assert.equal(leaf.doc(), 'body and a sentence');
});

// Obsidian builds a reopened note's state with the plugins' extensions in a compartment of its own
// and, after it, `historyField.init` with the history it saved when the note last closed.

/** A history as Obsidian keeps it between sessions. */
const savedHistory = (state: EditorState): unknown => state.toJSON({ history: historyField });

/** What that history is once restored. */
const restoredHistory = (saved: unknown): unknown => (
  EditorState.fromJSON(saved, { extensions: [history()] }, { history: historyField }).field(historyField)
);

/** The note's first session: typed into, then closed. */
function closedAfterTyping(doc: string, typed: string): { saved: unknown; doc: string } {
  let state = EditorState.create({ doc, extensions: [history()] });
  state = state.update({ changes: { from: doc.length, insert: typed }, userEvent: 'input.type' }).state;
  return { saved: savedHistory(state), doc: state.doc.toString() };
}

/** That note reopened and bound, with ' more' typed into it. */
function reopenedAndTyped(): {
  binding: CodeMirrorBinding;
  leaf: ReturnType<typeof leafOf>;
  plugins: Compartment;
} {
  const first = closedAfterTyping('hello', ' world');
  const plugins = new Compartment();
  const binding = new CodeMirrorBinding(() => leaf.view);
  const leaf = leafOf(first.doc, [
    history(),
    plugins.of(binding.editorExtension()),
    historyField.init(() => restoredHistory(first.saved)),
  ]);
  assert.equal(undoDepth(leaf.view.state), 1, 'Obsidian restored the history');

  const text = ytextOf(first.doc);
  const mounted = binding.apply('Shared/a.md', text, new FakeAwareness(), { kind: 'agree', expect: first.doc });
  assert.equal(mounted.ok, true);
  assert.equal(undoDepth(leaf.view.state), 0, 'the bind starts it empty');
  leaf.view.dispatch({ changes: { from: 11, insert: ' more' }, userEvent: 'input.type' });
  intoText(text, leaf.transactions.at(-1)!);
  assert.equal(leaf.doc(), 'hello world more');
  return { binding, leaf, plugins };
}

test('a reopened note, once unbound, undoes what was typed while it was bound', () => {
  const { binding, leaf } = reopenedAndTyped();
  binding.unmount();

  assert.equal(undo(leaf.view), true);
  assert.equal(leaf.doc(), 'hello world');
});

test('a reopened note keeps the history it has when the plugin unloads', () => {
  const { binding, leaf, plugins } = reopenedAndTyped();
  binding.unmount();
  leaf.view.dispatch({ effects: plugins.reconfigure([]) });

  assert.equal(undo(leaf.view), true);
  assert.equal(leaf.doc(), 'hello world');

  // What Obsidian saves at close and restores at the next open, without the plugin.
  const saved = savedHistory(leaf.view.state);
  const plain = leafOf(leaf.doc(), [history(), historyField.init(() => restoredHistory(saved))]);
  assert.equal(undo(plain.view), false, 'the one edit is already undone');
  assert.equal(redo(plain.view), true);
  assert.equal(plain.doc(), 'hello world more');
});

test('after the plugin reloads, the next bind still starts the history empty', () => {
  const { binding, leaf, plugins } = reopenedAndTyped();
  binding.unmount();
  leaf.view.dispatch({ effects: plugins.reconfigure([]) });

  const reloaded = new CodeMirrorBinding(() => leaf.view);
  leaf.view.dispatch({ effects: plugins.reconfigure(reloaded.editorExtension()) });
  const text = ytextOf(leaf.doc());
  assert.equal(reloaded.apply('Shared/a.md', text, new FakeAwareness(), { kind: 'agree', expect: leaf.doc() }).ok, true);
  assert.equal(undoDepth(leaf.view.state), 0);
  assert.equal(undo(leaf.view), false);
});

// ================================================================ decide, as a table
//
// A `Y.Text` is bound only when it and the buffer are the same string, and only
// the provably stale side is moved to get there. `decide` is that rule, and it
// is pure, so the whole rule is a table rather than a set of scenarios. Every
// arm is here, including the ones the session's own early checks make
// unreachable: a rule with a hole in the table is a rule somebody will
// re-derive differently next time.

test('affixEdit is exact: applying it reproduces the target', () => {
  const cases: Array<[string, string]> = [
    ['', ''],
    ['', 'inserted'],
    ['removed', ''],
    ['abc', 'abc'],
    ['abc', 'abXc'],
    ['abcdef', 'abef'],
    ['one two three', 'one TWO three'],
    ['aaa', 'aa'],
    ['aa', 'aaa'],
    ['prefix middle suffix', 'prefix entirely different suffix'],
  ];
  for (const [from, to] of cases) {
    const edit = affixEdit(from, to);
    const applied = from.slice(0, edit.from) + edit.insert + from.slice(edit.to);
    assert.equal(applied, to, `${JSON.stringify(from)} -> ${JSON.stringify(to)}`);
    assert.ok(edit.from <= edit.to, 'the range is never inverted');
    assert.ok(edit.to <= from.length, 'and never runs past the source');
  }
});

/** Does index `i` fall between the two halves of one surrogate pair in `s`? */
function splitsAPair(s: string, i: number): boolean {
  if (i <= 0 || i >= s.length) return false;
  const before = s.charCodeAt(i - 1);
  const after = s.charCodeAt(i);
  return before >= 0xD800 && before <= 0xDBFF && after >= 0xDC00 && after <= 0xDFFF;
}

test('affixEdit never lands a boundary inside a surrogate pair', () => {
  // The indices stay UTF-16 code units: `Y.Text` indexes in code units and
  // nothing else would address the same positions. What must never happen is a
  // boundary in the middle of a pair: Yjs's `ContentString.splice` refuses to
  // split one and rewrites both halves as U+FFFD instead. Every emoji in a
  // 1024-point block shares its leading unit, so swapping one for another puts
  // a plain prefix boundary exactly there.
  const cases: Array<[string, string]> = [
    ['todo \u{1F534} urgent', 'todo \u{1F535} urgent'],   // 🔴 -> 🔵
    ['\u{1F44D}', '\u{1F44E}'],                           // 👍 -> 👎
    ['due \u{1F4C5}', 'due \u{1F4C6}'],                   // 📅 -> 📆
    ['a \u{1D11E} b', 'a \u{1D11F} b'],                   // 𝄞 -> 𝄟
    // The suffix boundary on its own: U+1F134 and U+1F534 share their trailing
    // unit, so the common suffix starts on a low surrogate.
    ['x\u{1F134}', 'x\u{1F534}'],
    // Both boundaries mid-pair in one edit: the leading unit matches at the
    // front and the trailing unit matches at the back.
    ['\u{1F534}A\u{1F134}', '\u{1F535}A\u{1F534}'],
    ['\u{1F534}\u{1F134}', '\u{1F535}\u{1F534}'],
  ];
  for (const [from, to] of cases) {
    const edit = affixEdit(from, to);
    const applied = from.slice(0, edit.from) + edit.insert + from.slice(edit.to);
    assert.equal(applied, to, `still exact: ${JSON.stringify(from)} -> ${JSON.stringify(to)}`);
    for (const [s, i, where] of [
      [from, edit.from, 'from.from'], [from, edit.to, 'from.to'],
      [to, edit.from, 'to.from'], [to, edit.from + edit.insert.length, 'to.end'],
    ] as Array<[string, number, string]>) {
      assert.equal(splitsAPair(s, i), false,
        `${where} = ${i} splits a pair in ${JSON.stringify(s)}`);
    }
  }
});

test('a Y.Text moved by affixEdit ends up holding exactly the target', () => {
  // The assertion above is about indices; this one is about what Yjs does with
  // them, because the two disagree. A string splice at a mid-pair index splits
  // the character; `ContentString.splice` replaces both halves with U+FFFD, and
  // the mojibake is what gets broadcast.
  const cases: Array<[string, string]> = [
    ['todo \u{1F534} urgent', 'todo \u{1F535} urgent'],
    ['\u{1F44D} ok', '\u{1F44E} ok'],
    ['x\u{1F134}', 'x\u{1F534}'],
    ['\u{1F534}A\u{1F134}', '\u{1F535}A\u{1F534}'],
    ['plain ascii', 'plain ASCII'],
  ];
  for (const [from, to] of cases) {
    const doc = new Y.Doc();
    const text = doc.getText('content');
    text.insert(0, from);
    const edit = affixEdit(from, to);
    doc.transact(() => {
      if (edit.to > edit.from) text.delete(edit.from, edit.to - edit.from);
      if (edit.insert !== '') text.insert(edit.from, edit.insert);
    });
    assert.equal(text.toString(), to, `${JSON.stringify(from)} -> ${JSON.stringify(to)}`);
    assert.equal(text.toString().includes('�'), false, 'and nothing became U+FFFD');
    doc.destroy();
  }
});

test('retains bounds the claim that a buffer was built from this note', () => {
  assert.equal(retains('', 'anything at all'), true, 'nothing to retain, nothing to prove');
  assert.equal(retains('a body', 'a body'), true);
  assert.equal(retains('a body', 'a body plus more'), true, 'appending keeps all of it');
  assert.equal(retains('a body', ''), false, 'emptying keeps none of it');

  const base = 'x'.repeat(400);
  assert.equal(retains(base, `${base}extra`), true);
  assert.equal(retains(base, `${'x'.repeat(390)}y`), true, 'a small edit inside a long note');
  assert.equal(retains(base, 'x'.repeat(100)), false, 'three quarters of it gone');
  assert.equal(retains(base, 'x'.repeat(200)), true, 'exactly half is the boundary, and passes');
});

test('vouches refuses a short file that cannot account for a long buffer', () => {
  // `retains` scales its requirement with the base, which on the seed arm is a
  // brand-new note's file, the shortest string it will ever see. `vouches` also
  // asks the other half of the question: does the file account for half of what
  // the buffer holds?
  const body = 'Salary review notes.\n\nAsked for 12%. M said the band tops out at 9.\n';
  for (const stub of ['\n', '\n\n', '#', '# ', '---\n', ' ', '-']) {
    assert.equal(vouches(stub, body), false, `${JSON.stringify(stub)} vouches for a whole note`);
  }
  assert.equal(vouches('', 'anything at all'), false, 'an empty file vouches for nothing');
  assert.equal(vouches(body, body), true, 'a duplicate\'s file holds exactly its bytes');
  assert.equal(vouches(body, `${body}and one more line\n`), true, 'typing since the save');
  assert.equal(vouches(body, `${body}${body}${body}`), false,
    'but not three times more of it than the file has ever held');
  assert.equal(vouches('x'.repeat(400), 'x'.repeat(200)), true, 'half is still the boundary');
  assert.equal(vouches('x'.repeat(400), 'x'.repeat(100)), false);
});

test('decide covers every arm of I19', () => {
  const D = (B: string, R: string, f: string, own: boolean, seeded: boolean): string =>
    decide(B, R, f, own, seeded).kind;
  const F = (B: string, R: string, f: string, own: boolean, seeded: boolean): string =>
    decide(B, R, f, own, seeded, true).kind;

  // 2b. A buffer this device can show belongs to another note is refused on the
  //     catch-up arm, and only there: nothing is written to either side. The
  //     seed arm does not consult it at all: the file decides there, so the flag
  //     changes nothing on that arm in either direction.
  assert.equal(F('same', 'same', 'other', false, true), 'agree', 'arm 1 still wins');
  assert.equal(F('foreign', 'body', 'body', false, true), 'local-only', 'the CATCH-UP arm');
  assert.equal(F('foreign', '', '', false, false), 'local-only', 'I5 answers first, and says so');
  assert.equal(F('foreign', 'shared', 'local', false, true), 'take-shared',
    'genuine divergence is unaffected: the buffer is not published on that arm');
  assert.equal(
    F('typed', '', 'typed', true, false), 'converge-up',
    'the SEED arm never asks: a file holding these bytes authorises them however '
    + 'much they resemble the note the user just left',
  );
  assert.equal(F('typed', '', '', true, false), 'local-only',
    'and an empty file refuses them however little');
  assert.equal(F('typed', '', '\n', true, false), 'local-only',
    'and so does a stub too short to account for them');

  // 1. Agree, whatever else is true, including two empty strings, which is a
  //    brand-new note nobody has typed into yet.
  assert.equal(D('same', 'same', 'other', false, true), 'agree');
  assert.equal(D('', '', '', true, false), 'agree');

  // 2. The buffer is empty and the file is not: a leaf that has not loaded and a
  //    select-all-delete are the same state from in here.
  assert.equal(D('', 'body', 'body', true, true), 'local-only');
  assert.equal(D('', 'body', '', true, true), 'take-shared', 'an empty FILE is not that case');

  // 3. The shared document has never held anything, so the file is the only
  //    thing that may authorise a first publish under a new node's name.
  assert.equal(D('typed', '', '', false, false), 'local-only', 'I5: not ours to seed');
  assert.equal(D('typed', '', 'typed', true, false), 'converge-up', 'SEED, authorised by the file');
  assert.equal(D('typed a', '', 'typed', true, false), 'converge-up',
    'including the typing done since, as far as the file accounts for it');
  assert.equal(D('typed a lot more than that', '', 'typed', true, false), 'local-only',
    'and no further: the same one half, applied to the buffer as well as the file');
  assert.equal(D('typed', '', '', true, false), 'local-only',
    'a 0-byte file authorises nothing — Obsidian saves the buffer and the queue publishes it');
  assert.equal(D('typed', '', 'a long file the buffer does not resemble at all', true, false),
    'local-only', 'nor does a file that exists and that the buffer kept none of');
  assert.equal(D('the previous note\'s entire body, several sentences of it', '', '\n', true, false),
    'local-only', 'and nor does a one-byte stub, which is what the old bound let through');
  assert.equal(D('typed', '', '', true, true), 'take-shared', 'a SEEDED empty doc is a deletion');

  // 4. The workspace and this disk agree, so only the buffer has moved.
  assert.equal(D('body plus typing', 'body', 'body', false, true), 'converge-up');
  assert.equal(D('x', 'a much longer shared body', 'a much longer shared body', false, true),
    'take-shared', 'the retention bound refuses a buffer that kept almost none of it');

  // 5. Genuine divergence.
  assert.equal(D('the local revision', 'the shared revision', 'the local revision', false, true),
    'take-shared');
});

test('nothing in the decision is normalised, at any point', () => {
  // A comparison that decides a binding is never normalised, so a `\r` reaching
  // `decide` must not be smoothed into agreement inside it. The repair upstream
  // is what makes the equality achievable; a normaliser here would make it a
  // lie.
  assert.equal(decide('a\nb', 'a\r\nb', 'a\nb', true, true).kind, 'take-shared');
  assert.equal(decide('a\nb', 'a\nb', 'a\r\nb', true, true).kind, 'agree');
});

// ================================================================ source guards

test('the path-derived room encoder is gone, and rooms keyed by path are not migrated', () => {
  const source = readFileSync(new URL('./WorkspaceSession.ts', import.meta.url), 'utf8');
  assert.equal(source.includes('toDocId'), false, 'toDocId must be deleted entirely');
  assert.equal(source.includes('btoa'), false, 'no base64url path encoding survives');
  assert.ok(source.includes('`n_${'), 'rooms are keyed by node id');
});

test('the irreversible vault calls appear nowhere in WorkspaceSession.ts (I1)', () => {
  // Assembled from fragments: these strings must appear nowhere under src/, so
  // spelling them out would break that grep.
  const banned = [`vault.${'delete'}(`, `${'trash'}(file, true)`];
  const source = readFileSync(new URL('./WorkspaceSession.ts', import.meta.url), 'utf8');
  for (const needle of banned) {
    assert.equal(source.includes(needle), false, `WorkspaceSession.ts must not contain ${needle}`);
  }
  assert.equal(source.includes("from 'obsidian'"), false, 'the session needs no obsidian import');
});
