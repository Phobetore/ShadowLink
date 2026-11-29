// src/sync/banned-calls.test.ts
// The lint guard for invariant I1 and invariant I16 (spec §5.2, §10 "definition
// of done").
//
// Three calls must never appear in shipped source. Not "should not" — must not,
// because each of them is unrecoverable in a way no later pass can undo:
//
//  * The hard vault delete removes the user's file with nothing left behind. P1's
//    entire deletion story (§5.3) is "rescue on ignorance, vault-local trash on
//    proof"; a single hard delete makes that story false for one code path, and
//    nobody finds out until somebody's note is gone.
//  * The same trash call with the system flag set to TRUE routes to the OS recycle
//    bin — which does not exist on mobile at all, so the fallback there is
//    platform-dependent and the file is not restorable from inside Obsidian.
//    §5.2 chose the vault-local trash precisely because Settings → Files →
//    Deleted files can restore it on every platform.
//  * The file manager's rename rewrites backlinks. Obsidian already did that on
//    the machine where the human renamed, and that rewrite travels to every peer
//    as ordinary text edits — so a peer that rewrote as well would insert the same
//    logical edit a second time into one shared `Y.Text` (I16). This is the bug
//    Relay still has open.
//
// The needles are ASSEMBLED FROM FRAGMENTS and never spelled out in prose here
// either. A guard that spelled them would itself contain the strings it exists to
// forbid, and the next person to widen the scan to include test files would find
// the guard reporting itself. Test files are excluded from the scan for the same
// reason and because they are not shipped.
//
// A LITERAL NEEDLE IS NOT ENOUGH, which is why the second half of this file
// exists. `vault.delete(` misses `self.v.delete(f)` — the same call through an
// alias — and it never looked at `DataAdapter` at all, though `ObsidianStatePort`
// holds one and the adapter's own removal calls are every bit as unrecoverable as
// the vault's. So removal is guarded twice over:
//
//  * NO destructive call may be written on a receiver that looks like a vault or
//    an adapter, whatever it is named along the way;
//  * EVERY destructive call in shipped source must name a receiver on the
//    allowlist below, which holds nothing but in-memory bookkeeping — Maps, Sets
//    and the `DiskIndex` mirror. Default-deny is the point: a new one has to be
//    justified here, in a file whose whole subject is why these calls are
//    dangerous, rather than merely not resembling anything anybody thought to ban.
//
// The two are backed by a third test that refuses a call this guard cannot
// attribute to a receiver at all, so "write it across two lines" is not a way
// through.
//
// One deliberate asymmetry: the CALL is banned everywhere, while the NAME is
// allowed in exactly one file — `VaultPort.ts`, whose contract is where the rule
// is written down. A guard that forbade the word outright would forbid
// documenting the rule, which is how a ban stops being understood and starts
// being worked around.
//
// The last test here is the other half of the same rule: `obsidian` may only be
// imported by the plugin entry point, the UI, and the three adapters. Everything
// else stays headless, which is what makes Group A and Group B testable at all.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

/** Files that are compiled into the plugin. Tests are not, and are excluded. */
function shippedSources(): string[] {
  const out: string[] = [join(REPO_ROOT, 'main.ts')];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      if (name === 'node_modules') continue;
      const full = join(dir, name);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      if (!name.endsWith('.ts')) continue;
      if (name.endsWith('.test.ts')) continue;          // not shipped, and see the header
      out.push(full);
    }
  };
  walk(join(REPO_ROOT, 'src'));
  return out;
}

/** Repo-relative, POSIX separators, so an assertion message reads the same anywhere. */
function relative(file: string): string {
  return file.slice(REPO_ROOT.length).replace(/\\/g, '/');
}

function read(file: string): string {
  return readFileSync(file, 'utf8');
}

/**
 * Every module specifier a file names, in all four spellings TypeScript accepts.
 *
 * A substring scan for the target folder would be both too loose (this file
 * mentions `src/ui/` several times in prose and in an allowlist) and too tight
 * (`'../ui/format'` does not contain it at all). Specifiers are resolved against
 * the importing file instead, so what is compared is the file that would actually
 * be loaded.
 */
function importSpecifiers(source: string): string[] {
  const out: string[] = [];
  const patterns = [
    /\bfrom\s*['"]([^'"]+)['"]/g,             // import … from '…' / export … from '…'
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g, // dynamic import
    /\bimport\s+['"]([^'"]+)['"]/g,           // side-effect import
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) out.push(match[1]);
  }
  return out;
}

const SOURCES = shippedSources();

// ---------------------------------------------------------------- I1

test('the hard vault delete appears nowhere in shipped source (I1)', () => {
  const needle = `vault.${'delete'}(`;
  for (const file of SOURCES) {
    assert.equal(
      read(file).includes(needle),
      false,
      `${relative(file)} must not contain ${needle}`,
    );
  }
});

test('the system-trash flag is never passed to the trash call (I1)', () => {
  // The literal spelled out by the spec, plus a pattern that also catches it
  // written with any other receiver or argument name.
  const literal = `${'trash'}(file, ${'true'})`;
  const pattern = new RegExp(
    `\\.${'trash'}\\s*\\(\\s*[^,()]+,\\s*${'true'}\\s*\\)`,
  );

  for (const file of SOURCES) {
    const source = read(file);
    assert.equal(
      source.includes(literal),
      false,
      `${relative(file)} must not contain ${literal}`,
    );
    const hit = pattern.exec(source);
    assert.equal(
      hit,
      null,
      `${relative(file)} passes the system-trash flag: ${hit?.[0] ?? ''}`,
    );
  }
});

test('every trash call in shipped source resolves its flag to false (I1)', () => {
  // The stronger form of the test above: the flag may be a named constant, so
  // follow the name to its declaration rather than trusting that it is not the
  // word this file refuses to spell.
  const call = new RegExp(`\\.${'trash'}\\s*\\(\\s*[^,()]+,\\s*([A-Za-z_$][\\w$]*)\\s*\\)`, 'g');
  let checked = 0;

  for (const file of SOURCES) {
    const source = read(file);
    for (const match of source.matchAll(call)) {
      const flag = match[1];
      checked += 1;
      if (flag === 'false') continue;
      assert.ok(
        new RegExp(`const\\s+${flag}\\s*(?::\\s*boolean\\s*)?=\\s*false\\b`).test(source),
        `${relative(file)}: the trash flag "${flag}" is not a constant false`,
      );
    }
  }

  // If this ever drops to zero, removal has stopped going through the vault-local
  // trash and the tests above have quietly become vacuous.
  assert.equal(checked, 1, 'exactly one trash call, in ObsidianVaultPort');
});

test('removal is spelled trashLocal, and the adapter provides it', () => {
  const port = read(join(REPO_ROOT, 'src/sync/ObsidianVaultPort.ts'));
  assert.ok(port.includes('async trashLocal('), 'the adapter implements trashLocal');
  assert.equal(
    port.includes(`${'trashSystem'}(`),
    false,
    'the adapter-level system trash is banned too',
  );
});

test('the adapter-level binary write and removal appear nowhere in shipped source (I1)', () => {
  // WIDENED IN P2-e. Binary writes exist now, so the adapter's own file calls are
  // reachable in a way they were not while every write went through
  // `vault.create`. Each is unrecoverable in the same way the vault's hard delete
  // is:
  //
  //  * the adapter's binary WRITE overwrites whatever is at the path, with no
  //    folded occupancy check and nothing retained. `VaultPort.createBinary`
  //    refuses an occupied path for precisely that reason, and the replace
  //    primitive stages the previous bytes out BEFORE the new ones exist (I1);
  //  * the adapter's REMOVE deletes with nothing left behind — not even the
  //    vault-local `.trash` that Settings → Files → Deleted files restores from
  //    on every platform.
  //
  // The second is also caught by the receiver scan below, which bans these calls
  // on anything adapter-shaped. It is spelled out here as well because a literal
  // needle and a receiver rule fail in different directions, and this pair is now
  // one refactor away from being written by accident.
  //
  // ONE EXEMPTION, and it is about WHAT is written rather than how: the state
  // port writes the plugin's OWN two files, inside the plugin's own data
  // directory, and an atomic overwrite is precisely what they need (§2.5, §2.6).
  // Nothing it can address is the user's content — which the assertions below
  // check rather than assume.
  const banned = [`adapter.${'writeBinary'}(`, `adapter.${'remove'}(`];
  const ownFilesOnly = 'src/sync/ObsidianStatePort.ts';
  for (const file of SOURCES) {
    const source = read(file);
    for (const needle of banned) {
      if (relative(file) === ownFilesOnly && needle === `adapter.${'writeBinary'}(`) continue;
      assert.equal(
        source.includes(needle),
        false,
        `${relative(file)} must not contain ${needle}. Writes go through `
        + 'VaultPort.createBinary, which refuses an occupied path; removal goes '
        + 'through VaultPort.trashLocal, which is the vault-local trash.',
      );
    }
  }

  // The exemption is only sound while that file cannot address anything outside
  // the plugin's data directory: every path it touches is built by `pathFor`,
  // which prefixes `this.dir`, and it has no notion of a shared folder at all.
  const port = read(join(REPO_ROOT, ownFilesOnly));
  assert.ok(port.includes('${this.dir}/${key}'), `${ownFilesOnly}: paths must derive from this.dir`);
  assert.equal(
    port.includes('shareRoot'),
    false,
    `${ownFilesOnly} must have no way to name the shared folder`,
  );
});

test('the adapter-level system trash appears in NO shipped file (I1)', () => {
  // Same ban as above, no longer limited to the one file that happens to hold a
  // `Vault`: `ObsidianStatePort` holds a `DataAdapter`, and the plugin entry point
  // can reach both.
  const needle = `${'trashSystem'}(`;
  for (const file of SOURCES) {
    assert.equal(read(file).includes(needle), false, `${relative(file)} must not call ${needle}`);
  }
});

// ---------------------------------------------------------------- I1, widened

/**
 * A destructive call written as `<receiver>.<op>(`, with the receiver captured as
 * a plain dotted chain.
 *
 * Deliberately whitespace-free: a receiver is only meaningful if it can be
 * attributed, and the test below refuses any occurrence this cannot attribute
 * rather than letting an unusual layout through unexamined.
 */
const DESTRUCTIVE = new RegExp(
  `([A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*)*)\\.(${'delete'}|${'remove'}|${'rmdir'})\\s*\\(`,
  'g',
);

/** The same three calls with no receiver captured — used only to count them. */
const DESTRUCTIVE_BARE = new RegExp(
  `\\.(?:${'delete'}|${'remove'}|${'rmdir'})\\s*\\(`,
  'g',
);

/**
 * Receiver segments that mean "this is the user's vault, or the filesystem under
 * it". None of the three calls above may ever be written on one, under any name:
 * removal goes through `VaultPort.trashLocal` and nowhere else.
 */
const VAULT_SHAPED = new Set(['vault', 'vaults', 'adapter', 'dataadapter', 'v', 'app', 'filemanager']);

/**
 * Every receiver in shipped source that is allowed to be destroyed from, and what
 * it actually is. Nothing here touches a disk:
 *
 *   ctx.disk            DiskIndex — the in-memory mirror of the pass's view
 *   ctx.boundAtFold     Map, ctx.have Map, this.byFold Map, this.store Map,
 *   this.errors Map, this.live Map, this.rooms Map, this.entries Map,
 *   this.parkedNodes   Set — the publish queue's per-session record of which
 *                      entries the last drain refused over the file itself
 *   m / derivedPath     Y.Map and a derived Map
 *   this.open, this.liveHandles, this.listeners, this.waiters,
 *   this.subscribers, this.decisionPending, this.selected   Sets
 *   this.localHashes    Map — the reconciler's per-session local-hash memo,
 *                       swept once per pass to the ids the tree still names
 *   this.objects        FakeBlobs' in-memory content-addressed store
 *   node.classList      a DOMTokenList on a rendered markdown element — the
 *                       post-processor's own output, which exists only in a
 *                       preview pane and has no path, no file and no disk
 */
const IN_MEMORY: Record<string, string[]> = {
  'src/sync/Deletions.ts': ['ctx.disk'],
  'src/sync/DiskIndex.ts': ['this.byFold'],
  // `swapWaiters` is the set of in-flight `whenSynced` calls woken when the tree's
  // transport is swapped for the legacy one; `connectedHandlers` is the plugin's
  // reconnect subscription, which follows that swap.
  'src/sync/LegacyTreeTransport.ts': ['this.connectedHandlers', 'this.swapWaiters'],
  // P3 slice 2, and none of these can name a file. `this.rooms` is the link's
  // room -> handler Map; the two handler Sets are observers.
  'src/sync/MuxLink.ts': [
    'this.rooms', 'this.statusHandlers', 'this.unsupportedHandlers',
    // The observer set for "this route has produced nothing, again". A Set of
    // callbacks, like the two beside it.
    'this.unreachableHandlers',
    // And the one-shot observer set for "this route delivered a frame", cleared
    // when it fires. Also callbacks; also nothing that can name a file.
    'this.servedHandlers',
    // Rooms refused on this socket, room -> frame size for the bar, and their observers.
    'this.refused', 'this.tooLarge', 'this.tooLargeHandlers',
  ],
  // The room's observers, and the two listener Sets on the per-room socket view
  // `ProviderAck` is handed. Nothing here has a path.
  'src/sync/MuxRoom.ts': [
    'ackStatus', 'this.statusHandlers', 'this.syncHandlers',
    'this.closeListeners', 'this.messageListeners',
  ],
  // P3 slice 3. `this.entries` is the registry's room -> entry Map and
  // `this.live` is one port's handle -> lease Map; `this.syncHandlers` is a room
  // entry's observer Set, cleared on teardown. None of the three can name a file.
  'src/sync/RoomRegistry.ts': ['this.entries', 'this.live', 'this.syncHandlers'],
  // P3 slice 4. `this.rooms` is the roster's room -> LiveRoom Map, and the delete
  // is a room whose last borrower let go: the LiveRoom that comes off it gives its
  // subscription back on the way out. A room NAME is `n_<nodeId>` and names no
  // file — the tree is what maps a node to a path, and this file cannot see it.
  'src/sync/RoomRoster.ts': ['this.rooms'],
  'src/sync/ProviderAck.ts': ['this.listeners'],
  // `parkedStat` is an in-memory Map of what a parked entry's file looked like,
  // so `repark` can answer with one `stat` instead of a pass. `blockedNodes` is
  // the third state, also a Map: pending entries nothing can ever lift.
  'src/sync/PublishQueue.ts': [
    'this.errors', 'this.parkedNodes', 'this.parkedStat', 'this.blockedNodes',
  ],
  // `fetchBackoff` is a Map from an object's sha256 to when its download is due.
  'src/sync/Reconciler.ts': [
    'ctx.disk', 'ctx.boundAtFold', 'ctx.have', 'this.localHashes', 'this.fetchBackoff',
  ],
  'src/sync/Tickets.ts': ['this.store'],
  'src/sync/VaultWatcher.ts': ['this.decisionPending'],
  // `text` is the content `Y.Text` — a CRDT in memory, not a file. The one
  // `text.delete` is the line-ending repair, which removes a `\r` from the
  // shared document; no disk write can follow from it that Obsidian's own save
  // of the buffer would not have made anyway.
  'src/sync/WorkspaceSession.ts': ['this.waiters', 'text'],
  // `bound.text` is the bound content `Y.Text` — a CRDT in memory. The delete is
  // the fake's editor -> `Y.Text` direction: a `cut` in a bound leaf, which
  // `YSyncPluginValue.update` performs on exactly the same object in production.
  // `cutRooms` and `heldRooms` are `FakeMux`'s per-room partition sets — the one
  // capability the P3 spec demands of this fake by name (§7).
  // `updateHandlers` and `rooms` are `FakeMuxSocket`'s room -> `Y.Doc` listener map
  // and its set of live rooms, and a delete from either is one virtual connection
  // ending — which is what the mux's LEAVE has to be able to express in a fake if
  // "the fan-out stopped" is to be a thing a test can see rather than assume.
  'src/sync/fakes.ts': [
    'this.open', 'this.entries', 'this.byFold', 'this.liveHandles', 'this.objects', 'bound.text',
    'this.cutRooms', 'this.heldRooms', 'this.updateHandlers', 'this.rooms',
  ],
  'src/tree/TreeDoc.ts': ['m', 'this.subscribers'],
  'src/tree/TreeIndex.ts': ['derivedPath'],
  'src/ui/DeferredEmbeds.ts': ['node.classList'],
  'src/ui/modals.ts': ['this.selected'],
};

test('no destructive call is written on a vault- or adapter-shaped receiver (I1)', () => {
  for (const file of SOURCES) {
    const source = read(file);
    for (const match of source.matchAll(DESTRUCTIVE)) {
      const receiver = match[1];
      const shaped = receiver.split('.').filter((seg) => VAULT_SHAPED.has(seg.toLowerCase()));
      assert.deepEqual(
        shaped,
        [],
        `${relative(file)}: ${match[0]} removes through a vault or adapter. `
        + 'Removal goes through VaultPort.trashLocal, which is the vault-local trash.',
      );
    }
  }
});

test('every destructive call in shipped source is on an in-memory receiver (I1)', () => {
  let checked = 0;
  for (const file of SOURCES) {
    const rel = relative(file);
    const allowed = new Set(IN_MEMORY[rel] ?? []);
    for (const match of read(file).matchAll(DESTRUCTIVE)) {
      checked += 1;
      assert.ok(
        allowed.has(match[1]),
        `${rel}: ${match[0]} is not on the in-memory allowlist. If "${match[1]}" really is `
        + 'a Map, a Set or the DiskIndex, add it to IN_MEMORY with what it is; if it can '
        + 'reach the user\'s files, it must go through VaultPort.trashLocal instead.',
      );
    }
  }
  // A scan that stopped matching would pass every assertion above.
  assert.ok(checked >= 25, `expected the whole plugin's bookkeeping, matched ${checked} calls`);
});

test('a destructive call this guard cannot attribute is refused outright (I1)', () => {
  for (const file of SOURCES) {
    const source = read(file);
    const attributed = [...source.matchAll(DESTRUCTIVE)].length;
    const total = [...source.matchAll(DESTRUCTIVE_BARE)].length;
    assert.equal(
      total,
      attributed,
      `${relative(file)}: a destructive call is written in a shape this guard cannot `
      + 'attribute to a receiver. Put the receiver and the call on one line.',
    );
  }
});

test('the allowlist itself names only files the scan actually reads', () => {
  const scanned = new Set(SOURCES.map(relative));
  for (const rel of Object.keys(IN_MEMORY)) {
    assert.ok(scanned.has(rel), `IN_MEMORY names ${rel}, which the scan does not reach`);
  }
  for (const [rel, receivers] of Object.entries(IN_MEMORY)) {
    for (const receiver of receivers) {
      const shaped = receiver.split('.').filter((seg) => VAULT_SHAPED.has(seg.toLowerCase()));
      assert.deepEqual(shaped, [], `${rel}: "${receiver}" may never be allowlisted`);
    }
  }
});

// ---------------------------------------------------------------- I16

test('the backlink-rewriting rename is never CALLED in shipped source (I16)', () => {
  const call = `.${'renameFile'}(`;
  for (const file of SOURCES) {
    assert.equal(
      read(file).includes(call),
      false,
      `${relative(file)} must not call ${call}`,
    );
  }
});

test('the backlink-rewriting rename is NAMED only where it is forbidden', () => {
  // `VaultPort.ts` is the contract that bans it, so it is the one place the name
  // may appear — in prose, explaining why. Anywhere else, a mention is either a
  // call or a step towards one.
  const needle = `${'fileManager'}.${'renameFile'}`;
  const documented = 'src/sync/VaultPort.ts';

  for (const file of SOURCES) {
    const rel = relative(file);
    if (rel === documented) continue;
    assert.equal(read(file).includes(needle), false, `${rel} must not mention ${needle}`);
  }
  assert.ok(
    read(join(REPO_ROOT, documented)).includes(needle),
    `${documented} is expected to still document the ban`,
  );
});

test('the vault adapter renames through vault.rename (I16)', () => {
  const port = read(join(REPO_ROOT, 'src/sync/ObsidianVaultPort.ts'));
  assert.ok(port.includes('this.vault.rename('), 'renames go through vault.rename');
});

// ---------------------------------------------------------------- headlessness

test('only the entry point, the UI and the three adapters import obsidian', () => {
  const allowed = new Set([
    'main.ts',
    'src/sync/ObsidianVaultPort.ts',
    'src/sync/ObsidianDocPort.ts',
    'src/sync/ObsidianStatePort.ts',
  ]);

  for (const file of SOURCES) {
    const rel = relative(file);
    if (allowed.has(rel) || rel.startsWith('src/ui/')) continue;
    const source = read(file);
    assert.equal(
      source.includes("from 'obsidian'"),
      false,
      `${rel} must stay headless — no obsidian import`,
    );
  }
});

test('nothing outside the UI imports the UI — the other direction of the same rule', () => {
  // ⚠ The hole the test above leaves open. That guard asks "does THIS file import
  // `obsidian`?" and exempts all of `src/ui/`, so it is satisfied by an engine
  // module that imports `obsidian` at one remove: the day a helper moves into
  // `src/ui/` and the reconciler imports it, the reconciler pulls `obsidian` into
  // the module graph and BOTH guards still pass.
  //
  // What breaks then is not subtle but it is badly attributed. Group A and Group B
  // run under plain `node --test` with no Obsidian in the process, so the failure
  // arrives as a module-load crash in whichever suite happens to import the engine
  // first — a stack trace pointing at a file nobody touched. The dependency only
  // ever goes one way: the UI may import the engine, and `main.ts` wires the two.
  const allowed = (rel: string): boolean => rel === 'main.ts' || rel.startsWith('src/ui/');
  let crossings = 0;

  for (const file of SOURCES) {
    const rel = relative(file);
    for (const spec of importSpecifiers(read(file))) {
      if (!spec.startsWith('.')) continue;         // 'obsidian', 'yjs', node builtins
      if (!relative(resolve(dirname(file), spec)).startsWith('src/ui/')) continue;
      crossings += 1;
      assert.ok(
        allowed(rel),
        `${rel} imports ${spec}, which drags the UI — and through it obsidian — into `
        + 'the headless engine. Move the helper out of src/ui/, or invert the '
        + 'dependency so the UI imports the engine.',
      );
    }
  }

  // A scan that resolved nothing would pass the loop above without looking at
  // anything. `main.ts` legitimately imports the UI several times over, so this
  // is the proof that such an import is visible to the scan at all.
  assert.ok(crossings >= 4, `the specifier scan resolved ${crossings} imports of src/ui`);
});

test('the scan actually reaches the modules it is guarding', () => {
  const scanned = new Set(SOURCES.map(relative));
  for (const expected of [
    'main.ts',
    'src/sync/ObsidianVaultPort.ts',
    'src/sync/ObsidianDocPort.ts',
    'src/sync/ObsidianStatePort.ts',
    'src/sync/Deletions.ts',
    'src/sync/Reconciler.ts',
    'src/sync/WorkspaceSession.ts',
    'src/ui/modals.ts',
  ]) {
    assert.ok(scanned.has(expected), `the guard must scan ${expected}`);
  }
  // A scan that silently stopped finding files would pass every test above.
  assert.ok(SOURCES.length >= 20, `expected the whole plugin, scanned ${SOURCES.length} files`);
});

// ---------------------------------------------------------------- the cold tier (P3 slice 4)

/**
 * The files that hold a room this client has NOT hydrated, and what none of them
 * may reach.
 *
 * Two invariants stand behind the list and neither of them is about tidiness.
 *
 * I27 — exactly one announcer per shared `Awareness` — is the one slice 4 puts
 * most at risk, because subscribe-all multiplies the holders of every room. A cold
 * room carries NO `Awareness` at all, and the cheapest way to keep that true is
 * that these files cannot NAME the protocol: `setLocalStateField` succeeds
 * silently against a null state, so a second announcer is a defect with no error,
 * no wire traffic and every local assertion still passing. That is exactly how it
 * shipped once.
 *
 * "Zero disk writes" is the other. Anything parked in `state.data` reaches
 * `flushIfChanged` on the next pass, so a diagnostic that helpfully recorded
 * something would turn a read-only slice into a writing one. These files cannot
 * see `DeviceState` and cannot see a port, so there is nothing for them to write
 * through.
 *
 * ⚠ TWO OF THE THREE ARE NOT WRITTEN YET. The rule is stated over the whole set
 * now, so it is in place before the code it constrains rather than after, and the
 * count assertion below is what stops it becoming vacuous if a file is renamed out
 * from under it.
 */
const COLD_TIER = [
  'src/sync/RoomLedger.ts',
  'src/sync/LiveRoom.ts',
  'src/sync/RoomRoster.ts',
];

/** Module basenames the cold tier may not reach, and why each one is on the list. */
const COLD_TIER_FORBIDDEN: Record<string, string> = {
  DeviceState: 'nothing here may put anything where flushIfChanged will serialize it',
  RoomRegistry: 'the registry owns documents and awareness; the cold tier owns neither',
};

test('the cold tier reaches no port, no device state and no awareness protocol', () => {
  let checked = 0;

  for (const file of SOURCES) {
    const rel = relative(file);
    if (!COLD_TIER.includes(rel)) continue;
    checked += 1;

    for (const spec of importSpecifiers(read(file))) {
      assert.equal(
        spec.startsWith('y-protocols/awareness'),
        false,
        `${rel} imports ${spec}. A cold room carries no Awareness, and I27's failure `
        + 'mode is a write that succeeds silently — so the rule is that this file '
        + 'cannot name the protocol at all.',
      );
      if (!spec.startsWith('.')) continue;

      const target = relative(resolve(dirname(file), spec));
      const base = target.replace(/^.*\//, '').replace(/\.ts$/, '');
      assert.equal(
        base.endsWith('Port'),
        false,
        `${rel} imports ${spec}. A port is how this plugin reaches a disk, a vault or `
        + 'a socket, and the cold tier reaches none of the three.',
      );
      const why = COLD_TIER_FORBIDDEN[base];
      assert.equal(
        why,
        undefined,
        `${rel} imports ${spec}: ${why ?? ''}`,
      );
    }
  }

  // A rule whose files have all been renamed away is a rule that passes forever.
  assert.ok(checked >= 1, `the cold-tier rule matched ${checked} of ${COLD_TIER.length} files`);
});

test('the ledger imports yjs and nothing else', () => {
  // The stronger claim, and it is only makeable about this one file. `RoomLedger`
  // is bytes and integers: no port, no protocol, no clock, no node builtin, and no
  // module of ours. That is what lets the differential harness treat it as a pure
  // function of the frames it was handed, and what makes "it lost a byte" a thing
  // a test can decide on its own rather than a claim about a running system.
  const rel = 'src/sync/RoomLedger.ts';
  assert.ok(new Set(SOURCES.map(relative)).has(rel), `the guard must scan ${rel}`);
  assert.deepEqual(
    [...new Set(importSpecifiers(read(join(REPO_ROOT, rel))))].sort(),
    ['yjs'],
    `${rel} must import yjs and nothing else`,
  );
});
