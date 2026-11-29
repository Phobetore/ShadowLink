// src/sync/fakes.ts
// In-memory implementations of VaultPort, DocPort, BlobPort and EditorBinding.
//
// Every reconciler test runs against these, so a fake that is wrong does not
// fail loudly: it lets the suite pass while the real thing corrupts a vault. The
// behaviours below are modelled on what Obsidian and a real filesystem do:
//
//  - Case-insensitive by default, because macOS and Windows are.
//  - `create` / `createFolder` on an occupied path throw, like `vault.create`.
//  - `trashLocal` retains what it removed, so a test can prove nothing was
//    hard-deleted rather than infer it from the absence of a `delete` call.
//  - `list()` cannot see dot paths; `exists` / `listDir` can.
//  - Every port call is appended to an ordered `calls` log, because end-state
//    assertions cannot see a transient empty stub that was written then fixed.
//  - Content is bytes, one store, with `read`/`create` encoding and decoding UTF-8
//    at the edge. A separate binary field beside a string would let `create` then
//    `readBinary` fail where production succeeds, and let a test write a PNG and
//    read back a string.
//  - `stat` reports a monotonic mtime that bumps on every write, so the
//    "size and mtime still agree" cache branch is actually exercised.
//  - The editor has a document. `FakeEditorBinding` keeps a real `EditorState`
//    per leaf and runs the shipped `CodeMirrorBinding` over it, so a bind that
//    leaves the editor unequal to the document it bound is visible to a test.
//
// No `obsidian` import, no node builtins. `@codemirror/state` is imported for
// real: `EditorState` needs no DOM.

import * as Y from 'yjs';
import * as syncProtocol from 'y-protocols/sync';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import { EditorState } from '@codemirror/state';
import type { Extension, Transaction, TransactionSpec } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';

import { extOf, fold, hashOfBytes } from '../tree/paths.ts';
import {
  AUTOFETCH_MAX_BYTES,
  AUTOFETCH_SESSION_BUDGET,
  BLOB_MAX_BYTES,
  REHASH_BUDGET_BYTES,
} from '../tree/constants.ts';
import {
  BlobDigestMismatch,
  BlobTooLarge,
  BlobTransport,
  BlobUnavailable,
  type BlobLimits,
  type BlobPort,
  type BlobPresence,
} from './BlobPort.ts';
import type { DocHandle, DocPort } from './DocPort.ts';
import { decodeMuxFrame, encodeMuxFrame } from './MuxLink.ts';
import type { Kind, VaultPort } from './VaultPort.ts';
import { CodeMirrorBinding } from './WorkspaceSession.ts';
import type {
  EditorBinding, MountPlan, MountResult, SessionAwareness,
} from './WorkspaceSession.ts';

export type { BlobLimits } from './BlobPort.ts';

// ============================================================ FakeVault

export type VaultOp =
  | 'list' | 'exists' | 'listDir' | 'read' | 'readBinary' | 'stat'
  | 'create' | 'createBinary' | 'createFolder' | 'rename' | 'trashLocal' | 'isOpenInLeaf';

export interface VaultCall {
  readonly op: VaultOp;
  readonly args: readonly unknown[];
}

/** One entry retained by `trashLocal`. Nothing is ever dropped. */
export interface TrashedEntry {
  /** Where it lived before it was trashed. */
  readonly originalPath: string;
  /** Its uniquified destination under the vault-local `.trash/`. */
  readonly trashPath: string;
  readonly kind: Kind;
  /** The retained content as text. Lossy for an attachment — see `bytes`. */
  readonly data: string;
  /**
   * The retained content as bytes. A binary round-tripped through `data` would
   * not come back byte-identical, so "nothing was destroyed" needs this copy.
   */
  readonly bytes: Uint8Array;
}

export interface FakeVaultOptions {
  /**
   * Resolve paths case-insensitively, as macOS (APFS/HFS+) and Windows (NTFS) do.
   * Default true. Setting this false models a case-sensitive Linux vault; it must
   * never be the default, or a reconciler that blind-creates `Notes/README.md`
   * next to `notes/readme.md` would pass its tests and truncate a file in production.
   */
  caseInsensitive?: boolean;
  /**
   * Require a file's or folder's parent directory to exist before creating it,
   * as `vault.create` does. Default true, so a reconciler that forgets
   * `ensureDirs` fails loudly rather than silently.
   */
  requireParentDir?: boolean;
}

interface Entry {
  kind: Kind;
  /** The single source of truth for content. Text is a view over these bytes. */
  bytes: Uint8Array;
  /** Bumped on every write, never on a rename — what a real filesystem does. */
  mtime: number;
}

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();

function encode(text: string): Uint8Array {
  return UTF8_ENCODER.encode(text);
}

function decode(bytes: Uint8Array): string {
  return UTF8_DECODER.decode(bytes);
}

/** A defensive copy, so a caller holding a returned array cannot edit the vault. */
function copyOf(bytes: Uint8Array): Uint8Array {
  return bytes.slice();
}

/** The mtime the first write gets; each later write adds `MTIME_STEP_MS`. */
const MTIME_EPOCH = 1_700_000_000_000;
const MTIME_STEP_MS = 1_000;

/** Directory component of a path, or '' for a top-level entry. */
function parentOf(path: string): string {
  const i = path.lastIndexOf('/');
  return i === -1 ? '' : path.slice(0, i);
}

function baseOf(path: string): string {
  const i = path.lastIndexOf('/');
  return i === -1 ? path : path.slice(i + 1);
}

/** Applied at every ingestion point: NFC, POSIX separators, no edge slashes. */
function normPath(path: string): string {
  return path.normalize('NFC').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
}

/** True when any segment is a dot path — invisible to Obsidian's loaded-file index. */
function isDotPath(path: string): boolean {
  return path.split('/').some((seg) => seg.startsWith('.'));
}

export class FakeVault implements VaultPort {
  /** Ordered log of every port call, arguments included, throwing calls included. */
  readonly calls: VaultCall[] = [];

  /** Everything `trashLocal` removed, keyed by its uniquified `.trash/` destination. */
  readonly trashed = new Map<string, TrashedEntry>();

  private readonly entries = new Map<string, Entry>();
  /** fold(path) -> literal path. Maintained only in case-insensitive mode. */
  private readonly byFold = new Map<string, string>();
  private readonly open = new Set<string>();
  private readonly failures = new Map<VaultOp, Error[]>();

  private readonly caseInsensitive: boolean;
  private readonly requireParentDir: boolean;
  /** Monotonic, so "the file changed under us" is expressible without a real clock. */
  private mtimeCursor = MTIME_EPOCH;

  constructor(options: FakeVaultOptions = {}) {
    this.caseInsensitive = options.caseInsensitive ?? true;
    this.requireParentDir = options.requireParentDir ?? true;
  }

  // ---------------------------------------------------------- test helpers

  /**
   * Place an entry directly, bypassing the port surface: setup, not a call, so it
   * is absent from `calls`. Ancestor directories are materialized because a real
   * vault always has a TFolder for every ancestor of every file.
   */
  seed(path: string, kind: Kind, data = ''): void {
    this.seedEntry(path, kind, encode(data));
  }

  /** `seed` for content that is not text. Same store, same rules — bytes go in as bytes. */
  seedBinary(path: string, bytes: Uint8Array): void {
    this.seedEntry(path, 'f', copyOf(bytes));
  }

  /** Literal path -> contents as text, files only, key-sorted. Folders are in `list()`. */
  snapshot(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const path of [...this.entries.keys()].sort()) {
      const entry = this.entries.get(path)!;
      if (entry.kind === 'f') out[path] = decode(entry.bytes);
    }
    return out;
  }

  /** The same snapshot as bytes, for content a UTF-8 round trip would destroy. */
  binarySnapshot(): Record<string, Uint8Array> {
    const out: Record<string, Uint8Array> = {};
    for (const path of [...this.entries.keys()].sort()) {
      const entry = this.entries.get(path)!;
      if (entry.kind === 'f') out[path] = copyOf(entry.bytes);
    }
    return out;
  }

  /** Make exactly the next call of `op` throw `error`. Queues, so it can be called twice. */
  failNext(op: VaultOp, error: Error): void {
    const queue = this.failures.get(op);
    if (queue) queue.push(error);
    else this.failures.set(op, [error]);
  }

  setOpen(path: string, open: boolean): void {
    const key = fold(normPath(path));
    if (open) this.open.add(key);
    else this.open.delete(key);
  }

  callsTo(op: VaultOp): VaultCall[] {
    return this.calls.filter((c) => c.op === op);
  }

  resetCalls(): void {
    this.calls.length = 0;
  }

  /** Every retained copy of `path`, oldest first. Fold-aware. */
  trashedFor(path: string): TrashedEntry[] {
    const key = this.foldKey(normPath(path));
    return [...this.trashed.values()].filter((e) => this.foldKey(e.originalPath) === key);
  }

  wasTrashed(path: string): boolean {
    return this.trashedFor(path).length > 0;
  }

  // ---------------------------------------------------------- VaultPort

  list(): Array<{ path: string; kind: Kind }> {
    this.record('list', []);
    return [...this.entries.entries()]
      .filter(([path]) => !isDotPath(path))
      .map(([path, entry]) => ({ path, kind: entry.kind }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  async exists(path: string): Promise<boolean> {
    const p = normPath(path);
    this.record('exists', [path]);
    this.maybeFail('exists');
    return this.resolve(p) !== undefined;
  }

  async listDir(path: string): Promise<string[]> {
    const p = normPath(path);
    this.record('listDir', [path]);
    this.maybeFail('listDir');

    // '' is the vault root: always present, never an entry of its own.
    //
    // Children are enumerated from the resolved literal, not from the requested
    // path. Prefix-matching on the caller's casing would answer "the folder exists
    // and is empty" for a case variant, a state no real filesystem produces: the
    // reconciler's empty-folder sweep walks tree-cased paths while the disk holds
    // literal case, so it would trash a folder that still holds files.
    let base = p;
    if (p !== '') {
      const literal = this.resolve(p);
      if (literal === undefined) throw new Error(`FakeVault.listDir: not found: ${path}`);
      if (this.entries.get(literal)!.kind !== 'd') {
        throw new Error(`FakeVault.listDir: not a folder: ${path}`);
      }
      base = literal;
    }
    const prefix = base === '' ? '' : `${base}/`;
    return [...this.entries.keys()]
      .filter((k) => k.startsWith(prefix) && k.length > prefix.length)
      .filter((k) => !k.slice(prefix.length).includes('/'))   // direct children only
      .sort();
  }

  async read(path: string): Promise<string> {
    const p = normPath(path);
    this.record('read', [path]);
    this.maybeFail('read');

    return decode(this.fileBytes(p, 'read', path));
  }

  /**
   * `vault.readBinary`. Rejects for an absent path or a directory, like `read`,
   * and returns a copy, so a caller that keeps the array cannot edit the vault.
   */
  async readBinary(path: string): Promise<Uint8Array> {
    const p = normPath(path);
    this.record('readBinary', [path]);
    this.maybeFail('readBinary');
    return copyOf(this.fileBytes(p, 'readBinary', path));
  }

  /**
   * `adapter.stat`. Resolves null only for a definite not-found and rejects when
   * the lookup itself failed (`failNext('stat', ...)`): "it is not there" is an
   * answer, "I could not look" is not, and the two must not collapse into one
   * value.
   */
  async stat(path: string): Promise<{ kind: Kind; bytes: number; mtime: number } | null> {
    const p = normPath(path);
    this.record('stat', [path]);
    this.maybeFail('stat');

    const literal = this.resolve(p);
    if (literal === undefined) return null;
    const entry = this.entries.get(literal)!;
    return { kind: entry.kind, bytes: entry.bytes.length, mtime: entry.mtime };
  }

  async create(path: string, data: string): Promise<void> {
    const p = normPath(path);
    this.record('create', [path, data]);
    this.maybeFail('create');
    this.assertFree(p, 'create');
    this.assertParent(p, 'create');
    this.put(p, { kind: 'f', bytes: encode(data), mtime: this.nextMtime() });
  }

  /** `vault.createBinary`. Refuses an occupied path, like `create`. */
  async createBinary(path: string, data: Uint8Array): Promise<void> {
    const p = normPath(path);
    this.record('createBinary', [path, data]);
    this.maybeFail('createBinary');
    this.assertFree(p, 'createBinary');
    this.assertParent(p, 'createBinary');
    this.put(p, { kind: 'f', bytes: copyOf(data), mtime: this.nextMtime() });
  }

  async createFolder(path: string): Promise<void> {
    const p = normPath(path);
    this.record('createFolder', [path]);
    this.maybeFail('createFolder');
    this.assertFree(p, 'createFolder');
    this.assertParent(p, 'createFolder');
    this.put(p, { kind: 'd', bytes: new Uint8Array(0), mtime: this.nextMtime() });
  }

  async rename(from: string, to: string): Promise<void> {
    const src = normPath(from);
    const dst = normPath(to);
    this.record('rename', [from, to]);
    this.maybeFail('rename');

    const literal = this.resolve(src);
    if (literal === undefined) throw new Error(`FakeVault.rename: not found: ${from}`);
    // A directory cannot be moved inside itself: real vault.rename refuses. The
    // flat node registry can represent such a move (`d` and `n` are free
    // strings), so a reconciler pass can compute one.
    if (this.entries.get(literal)!.kind === 'd' && fold(dst).startsWith(fold(literal) + '/')) {
      throw new Error(`FakeVault.rename: cannot move a folder into itself: ${from} -> ${to}`);
    }
    // On a folding filesystem this also refuses a case-only rename, where the
    // destination resolves back to the source. That refusal is why the reconciler
    // routes case-only renames out through `ShadowLink Staging/` and back.
    this.assertFree(dst, 'rename');
    this.assertParent(dst, 'rename');

    const moves: Array<[string, string]> = [[literal, dst]];
    if (this.entries.get(literal)!.kind === 'd') {
      const prefix = `${literal}/`;
      for (const key of this.entries.keys()) {
        if (key.startsWith(prefix)) moves.push([key, `${dst}/${key.slice(prefix.length)}`]);
      }
    }
    for (const [oldPath, newPath] of moves) {
      const entry = this.entries.get(oldPath)!;
      this.drop(oldPath);
      this.put(newPath, entry);
    }
  }

  async trashLocal(path: string): Promise<void> {
    const p = normPath(path);
    this.record('trashLocal', [path]);
    this.maybeFail('trashLocal');

    const literal = this.resolve(p);
    if (literal === undefined) throw new Error(`FakeVault.trashLocal: not found: ${path}`);

    // Obsidian moves the whole subtree into <vault>/.trash. Retaining each member
    // separately is what lets a test prove nothing was hard-deleted.
    const victims = [literal];
    if (this.entries.get(literal)!.kind === 'd') {
      const prefix = `${literal}/`;
      for (const key of this.entries.keys()) if (key.startsWith(prefix)) victims.push(key);
    }
    const root = this.uniqueTrashPath(`.trash/${baseOf(literal)}`);
    for (const victim of victims.sort()) {
      const entry = this.entries.get(victim)!;
      const trashPath = victim === literal
        ? root
        : `${root}/${victim.slice(literal.length + 1)}`;
      this.trashed.set(trashPath, {
        originalPath: victim,
        trashPath,
        kind: entry.kind,
        data: decode(entry.bytes),
        bytes: copyOf(entry.bytes),
      });
      this.drop(victim);
    }
  }

  isOpenInLeaf(path: string): boolean {
    this.record('isOpenInLeaf', [path]);
    return this.open.has(fold(normPath(path)));
  }

  // ---------------------------------------------------------- internals

  /** Shared by `seed` and `seedBinary`: setup, so it is absent from `calls`. */
  private seedEntry(path: string, kind: Kind, bytes: Uint8Array): void {
    const p = normPath(path);
    if (p === '') throw new Error('FakeVault.seed: empty path');
    // A real vault always has a TFolder for every ancestor of every file.
    this.ensureAncestors(p);
    this.put(p, { kind, bytes, mtime: this.nextMtime() });
  }

  /** The stored bytes of a file; rejects an absent path or a folder. */
  private fileBytes(p: string, op: string, requested: string): Uint8Array {
    const literal = this.resolve(p);
    if (literal === undefined) throw new Error(`FakeVault.${op}: not found: ${requested}`);
    const entry = this.entries.get(literal)!;
    if (entry.kind !== 'f') throw new Error(`FakeVault.${op}: not a file: ${requested}`);
    return entry.bytes;
  }

  private nextMtime(): number {
    this.mtimeCursor += MTIME_STEP_MS;
    return this.mtimeCursor;
  }

  private record(op: VaultOp, args: readonly unknown[]): void {
    this.calls.push({ op, args });
  }

  private maybeFail(op: VaultOp): void {
    const queue = this.failures.get(op);
    if (!queue || queue.length === 0) return;
    throw queue.shift()!;
  }

  /** Key under which `byFold` indexes a path, and the comparison key for trash lookups. */
  private foldKey(path: string): string {
    return this.caseInsensitive ? fold(path) : path;
  }

  /** The literal key currently holding `path`, or undefined. Case-folds when configured. */
  private resolve(path: string): string | undefined {
    if (this.entries.has(path)) return path;
    if (!this.caseInsensitive) return undefined;
    return this.byFold.get(fold(path));
  }

  private assertFree(path: string, op: string): void {
    if (path === '') throw new Error(`FakeVault.${op}: empty path`);
    const literal = this.resolve(path);
    if (literal !== undefined) {
      throw new Error(`FakeVault.${op}: already exists: ${path} (occupied by ${literal})`);
    }
  }

  private assertParent(path: string, op: string): void {
    const parent = parentOf(path);
    if (parent === '') return;
    const literal = this.resolve(parent);
    if (literal === undefined) {
      // vault.create and vault.createFolder both fail this way; ensureDirs
      // exists because the API does not create intermediates.
      if (this.requireParentDir) {
        throw new Error(`FakeVault.${op}: parent folder does not exist: ${parent}`);
      }
      this.ensureAncestors(path);
      return;
    }
    if (this.entries.get(literal)!.kind !== 'd') {
      throw new Error(`FakeVault.${op}: parent is not a folder: ${parent}`);
    }
  }

  private ensureAncestors(path: string): void {
    const segs = path.split('/');
    for (let i = 1; i < segs.length; i++) {
      const dir = segs.slice(0, i).join('/');
      if (this.resolve(dir) === undefined) {
        this.put(dir, { kind: 'd', bytes: new Uint8Array(0), mtime: this.nextMtime() });
      }
    }
  }

  private put(path: string, entry: Entry): void {
    this.entries.set(path, entry);
    if (this.caseInsensitive) this.byFold.set(fold(path), path);
  }

  private drop(path: string): void {
    this.entries.delete(path);
    if (this.caseInsensitive) {
      const key = fold(path);
      if (this.byFold.get(key) === path) this.byFold.delete(key);
    }
  }

  private uniqueTrashPath(base: string): string {
    if (!this.trashed.has(base)) return base;
    // The extension rule the reconciler and the deletion path use; a private copy
    // here would drift from production.
    const ext = extOf(base);
    const stem = ext === '' ? base : base.slice(0, base.length - ext.length);
    for (let n = 2; ; n++) {
      const candidate = `${stem} (${n})${ext}`;
      if (!this.trashed.has(candidate)) return candidate;
    }
  }
}

// ============================================================ FakeEditorBinding

/**
 * One leaf: a real CodeMirror document, and the transactions dispatched into it.
 *
 * `EditorState` needs no DOM, so `state.update` applies changes and raises the
 * genuine `RangeError` when one addresses a position the document does not have.
 * It stands in for `EditorView` because `CodeMirrorBinding` only ever uses
 * `view.state` and `view.dispatch`.
 */
class FakeLeaf {
  state: EditorState;
  readonly transactions: Transaction[] = [];

  constructor(doc: string, compartment: Extension | null) {
    this.state = EditorState.create({
      doc,
      // `null` models a leaf whose state Obsidian has built without the plugin's
      // compartment — a not-yet-initialised editor, or one Obsidian rebuilt after
      // the extension was registered. A `reconfigure` aimed at it is inert.
      extensions: compartment === null ? [] : [compartment],
    });
  }

  dispatch(spec: TransactionSpec): void {
    const tr = this.state.update(spec);
    this.transactions.push(tr);
    this.state = tr.state;
  }

  get doc(): string {
    return this.state.doc.toString();
  }
}

/**
 * An editor that has its own document, so a mount that leaves the editor
 * unequal to its `Y.Text` is visible to a test instead of counting as success.
 *
 * What it models:
 *
 *  1. A document per leaf, seeded from the file's bytes, which may differ from
 *     the `Y.Text`. It is a real `EditorState`.
 *  2. The shipped bind. `bufferOf` and `apply` delegate to the production
 *     `CodeMirrorBinding` over these leaves, so nothing here decides what a bind
 *     does to a document, and a test cannot pass because the fake was generous.
 *  3. `y-codemirror.next`'s behaviour after the mount: it never seeds an editor
 *     from its `Y.Text`, it applies future deltas only. The observer below is
 *     `YSyncPluginValue._observer`'s delta -> `{from,to,insert}` translation,
 *     verbatim, dispatched into a real `EditorState`, so a delta that outruns a
 *     diverged document raises the production `RangeError` in a headless test.
 *  4. Who writes the file. The plugin may not write an open note and `VaultPort`
 *     has no `modify`; Obsidian's asynchronous save of the dirty buffer is the
 *     only route. `save()` is that route, explicit so a test has to say when the
 *     disk caught up.
 *  5. The editor -> `Y.Text` direction. `type` and `cut` on the currently bound
 *     leaf write through into the bound `Y.Text`, as `YSyncPluginValue.update`
 *     does, under an origin the observer ignores. Without it the harness could
 *     not express a bound leaf that has moved since it was bound, the state some
 *     guards on the open path exist for. It translates one range rather than
 *     CodeMirror's change iteration, because `type` and `cut` each make one.
 */
export class FakeEditorBinding implements EditorBinding {
  /** Every successful mount, in order. */
  readonly mounts: Array<{ notePath: string; text: Y.Text }> = [];
  /** Refused mounts, in order — a leaf that is missing or not initialised. */
  readonly refused: string[] = [];
  unmounts = 0;
  /** Paths that have no editor view — `mount` refuses them, as a closed leaf would. */
  readonly missing = new Set<string>();

  private readonly binding: CodeMirrorBinding;
  private readonly leaves = new Map<string, FakeLeaf>();
  private observed: {
    notePath: string;
    text: Y.Text;
    observer: (event: Y.YTextEvent, tr: Y.Transaction) => void;
  } | null = null;

  /** The vault `save()` writes through. Omitted when a test never saves. */
  constructor(private readonly vault: FakeVault | null = null) {
    this.binding = new CodeMirrorBinding((path) => {
      if (this.missing.has(path)) return null;
      const leaf = this.leaves.get(path);
      // `FakeLeaf` is an `EditorView` as far as `CodeMirrorBinding` is concerned:
      // it uses `view.state` and `view.dispatch` and nothing else.
      return leaf === undefined ? null : (leaf as unknown as EditorView);
    });
  }

  // ---------------------------------------------------------- test helpers

  /**
   * A leaf is showing `notePath` with `doc` in its buffer — normally the file's
   * own bytes, because that is what Obsidian puts there.
   *
   * `initialized: false` models an editor whose state does not carry the
   * plugin's compartment, which is the case where a `reconfigure` is inert and
   * silent and a naive mount reports success having bound nothing.
   */
  openLeaf(notePath: string, doc: string, opts: { initialized?: boolean } = {}): void {
    const initialized = opts.initialized ?? true;
    this.leaves.set(
      notePath,
      new FakeLeaf(doc, initialized ? this.binding.editorExtension() : null),
    );
  }

  /** What the editor is showing for `notePath`, or undefined when no leaf is open. */
  document(notePath: string): string | undefined {
    return this.leaves.get(notePath)?.doc;
  }

  /**
   * The user typing into the open note.
   *
   * The interesting moment is between the session's `vault.read` and its
   * `mount`: the provider's connect-and-sync round trip, the first second after
   * opening a note and so exactly when people type. From then on the editor's
   * buffer, not the file, is the newest copy of the note, and it is what a mount
   * replaces.
   *
   * Appends at the end by default. `at` places the edit elsewhere: an edit in the
   * middle is what tells a retention bound apart from a prefix check.
   *
   * On the currently bound leaf the characters reach the bound `Y.Text` too
   * (point 5 of the class comment).
   */
  type(notePath: string, text: string, at?: number): void {
    const leaf = this.leaves.get(notePath);
    if (leaf === undefined) throw new Error(`no leaf is open for ${notePath}`);
    const pos = at ?? leaf.state.doc.length;
    this.localEdit(notePath, leaf, pos, pos, text);
  }

  /** The user deleting a range. The other half of `type`, for the same reason. */
  cut(notePath: string, from: number, to: number): void {
    const leaf = this.leaves.get(notePath);
    if (leaf === undefined) throw new Error(`no leaf is open for ${notePath}`);
    this.localEdit(notePath, leaf, from, to, '');
  }

  /**
   * `YSyncPluginValue.update`, for the one range `type` and `cut` each make.
   *
   * The editor moves first and the `Y.Text` follows, in a transaction whose
   * origin is this binding, which the observer skips (`tr.origin === this`), so
   * the edit does not echo back into the leaf it came from. A leaf that is not
   * the bound one, or a session with nothing bound, changes only the editor.
   */
  private localEdit(
    notePath: string, leaf: FakeLeaf, from: number, to: number, insert: string,
  ): void {
    leaf.dispatch({ changes: { from, to, insert } });
    const bound = this.observed;
    if (bound === null || bound.notePath !== notePath) return;
    const doc = bound.text.doc;
    if (doc === null) return;
    doc.transact(() => {
      if (to > from) bound.text.delete(from, to - from);
      if (insert !== '') bound.text.insert(from, insert);
    }, this);
  }

  /**
   * A peer's edit, delivered the way `y-codemirror.next` delivers one.
   *
   * `fn` runs inside a `Y.Doc` transaction whose origin is not this binding, so
   * the observer installed at bind time translates the resulting delta into
   * CodeMirror changes at `Y.Text` offsets — which is where a document that was
   * not equal at bind time raises the production `RangeError`.
   */
  remoteDelta(notePath: string, fn: (text: Y.Text) => void): void {
    const bound = this.observed;
    if (bound === null) throw new Error(`nothing is bound for ${notePath}`);
    const doc = bound.text.doc;
    if (doc === null) throw new Error(`the text bound for ${notePath} has no document`);
    doc.transact(() => { fn(bound.text); }, 'a peer');
  }

  /**
   * Does the editor hold exactly what the bound `Y.Text` holds? A test helper
   * rather than a production watchdog: it costs nothing there and still fails
   * the moment a bind leaves the two sides one position apart per line ending.
   */
  inStep(notePath: string): boolean {
    const leaf = this.leaves.get(notePath);
    if (leaf === undefined || this.observed === null) return false;
    return this.observed.text.toString() === leaf.doc;
  }

  /** Every transaction that reached this leaf, in order. */
  transactions(notePath: string): readonly Transaction[] {
    return this.leaves.get(notePath)?.transactions ?? [];
  }

  /**
   * Obsidian persisting a dirty buffer.
   *
   * The plugin may not write an open note's bytes and `VaultPort` has no
   * `modify`, so in production this is the only way an open note's file changes,
   * and it happens whenever Obsidian gets round to it. Calling it is how a test
   * states that the disk has caught up; not calling it, that it has not.
   */
  save(notePath: string): void {
    if (this.vault === null) throw new Error('this FakeEditorBinding has no vault to save through');
    const leaf = this.leaves.get(notePath);
    if (leaf === undefined) return;
    // `seed`, not `create`: this is a writer outside the plugin, and the port the
    // plugin is given deliberately cannot overwrite an occupied path.
    this.vault.seed(notePath, 'f', leaf.doc);
  }

  /** The last successful mount. */
  get current(): { notePath: string; text: Y.Text } | undefined {
    return this.mounts[this.mounts.length - 1];
  }

  // ---------------------------------------------------------- EditorBinding

  bufferOf(notePath: string): string | null {
    return this.binding.bufferOf(notePath);
  }

  apply(
    notePath: string,
    text: Y.Text,
    awareness: SessionAwareness,
    plan: MountPlan,
  ): MountResult {
    // The shipped binding's result is passed through untouched, `replaced` and
    // `stale` included: what an apply displaced is the one thing the session
    // cannot find out for itself afterwards.
    const result = this.binding.apply(notePath, text, awareness, plan);
    if (!result.ok) {
      this.refused.push(notePath);
      return result;
    }
    this.mounts.push({ notePath, text });
    this.observe(notePath, text);
    return result;
  }

  unmount(): void {
    this.unmounts += 1;
    if (this.observed !== null) {
      this.observed.text.unobserve(this.observed.observer);
      this.observed = null;
    }
    this.binding.unmount();
  }

  // ---------------------------------------------------------- y-sync's observer

  private observe(notePath: string, text: Y.Text): void {
    // The leaf is resolved on every delta rather than captured at mount, so
    // `openLeaf` can put the editor back out of step afterwards. Production's
    // observer closes over one `EditorView`, but a test needs to say "and then
    // the editor was showing something else": the state a mount that equalises
    // nothing leaves behind.
    const observer = (event: Y.YTextEvent, tr: Y.Transaction): void => {
      const leaf = this.leaves.get(notePath);
      if (leaf === undefined) return;
      // `YSyncPluginValue._observer` in y-codemirror.next. Like it, nothing here
      // checks that the editor's document is the length these offsets assume.
      if (tr.origin === this) return;
      const changes: Array<{ from: number; to: number; insert: string }> = [];
      let pos = 0;
      for (const d of event.delta) {
        if (d.insert !== undefined) {
          changes.push({ from: pos, to: pos, insert: String(d.insert) });
        } else if (d.delete !== undefined) {
          changes.push({ from: pos, to: pos + d.delete, insert: '' });
          pos += d.delete;
        } else if (d.retain !== undefined) {
          pos += d.retain;
        }
      }
      if (changes.length > 0) leaf.dispatch({ changes });
    };
    text.observe(observer);
    this.observed = { notePath, text, observer };
  }
}

// ============================================================ FakeDocs

export type DocOp = 'openHeadless' | 'insertIfEmpty' | 'flush' | 'close';

export interface DocCall {
  readonly op: DocOp;
  readonly args: readonly unknown[];
}

interface FakeHandle extends DocHandle {
  readonly room: string;
  readonly id: number;
}

export class FakeDocs implements DocPort {
  readonly calls: DocCall[] = [];

  private readonly contents = new Map<string, string>();
  private readonly syncedRooms = new Map<string, boolean>();
  private readonly flushConfirms = new Map<string, boolean>();
  private readonly opens = new Map<string, number>();
  private readonly totals = new Map<string, number>();
  private readonly closedHandles = new Set<number>();
  private readonly liveHandles = new Set<number>();
  private readonly failures = new Map<DocOp, Error[]>();
  private nextHandleId = 1;

  // ---------------------------------------------------------- test helpers

  setText(room: string, text: string): void {
    this.contents.set(room, text);
  }

  /** Simulate "the content doc never synced". Rooms default to synced. */
  setSynced(room: string, synced: boolean): void {
    this.syncedRooms.set(room, synced);
  }

  /**
   * Simulate "the update never came back from the server". Rooms default to
   * confirming, so a caller that ignores the flag only fails where it is turned
   * off: an unconfirmed flush is a retry, not a completion.
   */
  setFlushConfirmed(room: string, confirmed: boolean): void {
    this.flushConfirms.set(room, confirmed);
  }

  text(room: string): string {
    return this.contents.get(room) ?? '';
  }

  failNext(op: DocOp, error: Error): void {
    const queue = this.failures.get(op);
    if (queue) queue.push(error);
    else this.failures.set(op, [error]);
  }

  /** Handles currently open on `room`. */
  openCount(room: string): number {
    return this.opens.get(room) ?? 0;
  }

  /** Handles ever opened on `room`, closed ones included. */
  totalOpens(room: string): number {
    return this.totals.get(room) ?? 0;
  }

  /** True when every handle this port ever issued has been released. */
  allClosed(): boolean {
    return this.liveHandles.size === 0;
  }

  // ---------------------------------------------------------- DocPort

  async openHeadless(room: string): Promise<{ text: string; synced: boolean; handle: DocHandle }> {
    this.calls.push({ op: 'openHeadless', args: [room] });
    this.maybeFail('openHeadless');

    const handle: FakeHandle = { room, id: this.nextHandleId++ };
    this.liveHandles.add(handle.id);
    this.opens.set(room, this.openCount(room) + 1);
    this.totals.set(room, this.totalOpens(room) + 1);
    // A handle is returned even when the room never synced. Branching on `synced`
    // is the caller's obligation; withholding the handle would hide a caller that
    // ignores the flag.
    return { text: this.text(room), synced: this.syncedRooms.get(room) ?? true, handle };
  }

  async insertIfEmpty(handle: DocHandle, text: string): Promise<boolean> {
    this.calls.push({ op: 'insertIfEmpty', args: [handle.room, text] });
    this.maybeFail('insertIfEmpty');

    const h = handle as FakeHandle;
    if (typeof h.id !== 'number') throw new Error('FakeDocs.insertIfEmpty: foreign handle');
    if (this.closedHandles.has(h.id)) {
      throw new Error(`FakeDocs.insertIfEmpty: handle is closed (${h.room})`);
    }
    if (this.text(h.room) !== '') return false;   // never writes over existing content
    this.contents.set(h.room, text);
    return true;
  }

  async flush(handle: DocHandle): Promise<boolean> {
    this.calls.push({ op: 'flush', args: [handle.room] });
    this.maybeFail('flush');

    const h = handle as FakeHandle;
    if (typeof h.id !== 'number') throw new Error('FakeDocs.flush: foreign handle');
    // Flushing a released handle is a caller bug, not a no-op: the real port has
    // nothing left to await once the provider is gone, so it could only ever
    // answer "confirmed" by lying.
    if (this.closedHandles.has(h.id)) {
      throw new Error(`FakeDocs.flush: handle is closed (${h.room})`);
    }
    return this.flushConfirms.get(h.room) ?? true;
  }

  close(handle: DocHandle): void {
    this.calls.push({ op: 'close', args: [handle.room] });
    const h = handle as FakeHandle;
    if (typeof h.id !== 'number' || this.closedHandles.has(h.id)) return;   // idempotent
    this.closedHandles.add(h.id);
    this.liveHandles.delete(h.id);
    this.opens.set(h.room, Math.max(0, this.openCount(h.room) - 1));
  }

  private maybeFail(op: DocOp): void {
    const queue = this.failures.get(op);
    if (!queue || queue.length === 0) return;
    throw queue.shift()!;
  }
}

// ============================================================ FakeBlobs

// The content-addressed store, in memory. It gets the same rigour as `FakeVault`:
// the store is where "the bytes exist" is decided, and a fake that answered more
// generously than the real one would let every downstream test pass while a
// peer's attachment is silently unrecoverable.
//
// Three refusals are modelled separately on purpose:
//  - `has` throws on transport failure. It never answers `false` for "I could not
//    ask", because a definite `false` at delete time means rescue.
//  - `put` returns false for a refusal the user must be told about, with the
//    reason in `lastError`, and throws for transport, which the caller retries.
//  - `get` returns null for every failure, and verifies the digest before it
//    returns anything, so an incomplete or corrupted fetch is a no-op rather than
//    a partial write.

export type BlobOp = 'has' | 'put' | 'get' | 'limits';

export interface BlobCall {
  readonly op: BlobOp;
  readonly args: readonly unknown[];
}

/** Default ceiling, matching nothing in particular: tests that care call `setLimits`. */
const DEFAULT_MAX_FILE_BYTES = 100 * 1024 * 1024;

export class FakeBlobs implements BlobPort {
  /** Ordered log of every call, arguments included, throwing calls included. */
  readonly calls: BlobCall[] = [];

  /** The reason for the most recent refusal, exactly like the real port. */
  lastError: unknown = null;

  /** sha256 -> stored bytes. `corrupt()` is the only way the two can disagree. */
  private readonly objects = new Map<string, Uint8Array>();
  private readonly failures = new Map<BlobOp, Error[]>();
  private readonly putRefusals: unknown[] = [];
  private limitsValue: BlobLimits = {
    maxFileBytes: DEFAULT_MAX_FILE_BYTES,
    freeBytes: null,
  };

  // ---------------------------------------------------------- test helpers

  /** Place bytes in the store under their true hash. Setup, so it is not logged. */
  async seed(data: Uint8Array): Promise<string> {
    const sha256 = await hashOfBytes(data);
    this.objects.set(sha256, copyOf(data));
    return sha256;
  }

  /** Model a blob the server no longer holds — swept, lost, or never finished. */
  setAbsent(sha256: string): void {
    this.objects.delete(sha256);
  }

  /**
   * Model bytes that no longer hash to the key they are stored under, keeping the
   * length identical so only a digest check can catch it: `get` must return null
   * rather than put bad bytes on a user's disk.
   */
  corrupt(sha256: string): void {
    const stored = this.objects.get(sha256);
    if (stored === undefined) throw new Error(`FakeBlobs.corrupt: no such object: ${sha256}`);
    const damaged = copyOf(stored);
    if (damaged.length === 0) throw new Error('FakeBlobs.corrupt: cannot damage an empty object');
    damaged[0] = damaged[0] ^ 0xff;
    this.objects.set(sha256, damaged);
  }

  setLimits(limits: Partial<BlobLimits>): void {
    this.limitsValue = { ...this.limitsValue, ...limits };
  }

  /**
   * Fail exactly the next call of `op`, in the shape that `op` fails in.
   * `has`, `put` and `limits` throw the error; `get` answers null with the error
   * in `lastError`. Queues, so it can be called twice.
   *
   * `get` cannot be made to throw: `ObsidianBlobPort.get` catches everything and
   * answers null, and the reconciler is written against that. A throwing fake
   * would let a test "prove" a caller handles an exception it is never handed.
   */
  failNext(op: BlobOp, error: Error): void {
    const queue = this.failures.get(op);
    if (queue) queue.push(error);
    else this.failures.set(op, [error]);
  }

  /** Make exactly the next `put` refuse: resolves false, `lastError` carries why. */
  refuseNextPut(error: unknown): void {
    this.putRefusals.push(error);
  }

  /** What the store holds under `sha256`, for assertions. A copy. */
  stored(sha256: string): Uint8Array | undefined {
    const bytes = this.objects.get(sha256);
    return bytes === undefined ? undefined : copyOf(bytes);
  }

  /** How many distinct objects the store holds — a dedup assertion in one number. */
  objectCount(): number {
    return this.objects.size;
  }

  callsTo(op: BlobOp): BlobCall[] {
    return this.calls.filter((c) => c.op === op);
  }

  resetCalls(): void {
    this.calls.length = 0;
  }

  // ---------------------------------------------------------- BlobPort

  /** HEAD. Throws on transport failure — never answers false for "I could not ask". */
  async has(sha256: string): Promise<BlobPresence> {
    this.record('has', [sha256]);
    this.maybeFail('has');

    const stored = this.objects.get(sha256);
    return stored === undefined ? { present: false } : { present: true, bytes: stored.length };
  }

  /**
   * Chunked, resumable PATCH, collapsed to one step. False for a refusal the user
   * must be told about; throws for transport. Resolves true only for a stored
   * object whose digest the store itself recomputed — a `put` whose bytes do not
   * hash to the URL's `<sha>` stores nothing.
   */
  async put(
    sha256: string,
    data: Uint8Array,
    onProgress?: (sent: number, total: number) => void,
  ): Promise<boolean> {
    this.record('put', [sha256, data.length]);
    this.maybeFail('put');

    // `ObsidianBlobPort.put` refuses a zero-length object before any request:
    // `bytes a-b/total` has no spelling for one. Nothing upstream offers one (the
    // publish settle check refuses a 0-byte file), so the fake and the port could
    // drift here unnoticed.
    //
    // Checked before `putRefusals`, because those model server answers (413, 507,
    // 422) and an object that is never sent cannot receive one.
    if (data.length === 0) {
      this.lastError = new BlobDigestMismatch(`put(${sha256}): refusing a zero-length object`);
      return false;
    }
    if (this.putRefusals.length > 0) {
      this.lastError = this.putRefusals.shift();
      return false;
    }
    // The real port's error types, not plain Errors: `lastError` is what the
    // publish queue keeps for diagnostics and what the reconciler reads to tell a
    // 404 from a hiccup.
    if (data.length > this.limitsValue.maxFileBytes) {
      this.lastError = new BlobTooLarge(
        `too large: ${data.length} > ${this.limitsValue.maxFileBytes}`,
      );
      return false;
    }
    if (await hashOfBytes(data) !== sha256) {
      this.lastError = new BlobDigestMismatch(`digest mismatch for ${sha256}`);
      return false;
    }

    this.objects.set(sha256, copyOf(data));
    onProgress?.(data.length, data.length);
    this.lastError = null;
    return true;
  }

  /**
   * Resumable, Range-based GET, digest-verified before returning. Null on any
   * failure at all: an incomplete or unverifiable fetch is a no-op, never a
   * partial write.
   */
  async get(
    sha256: string,
    expectBytes: number,
    signal?: AbortSignal,
    onProgress?: (received: number, total: number) => void,
  ): Promise<Uint8Array | null> {
    this.record('get', [sha256, expectBytes]);
    // An injected failure answers null, never a throw. See `failNext`.
    if (this.nextFailure('get') !== undefined) return null;

    if (signal?.aborted === true) {
      this.lastError = new BlobTransport(`get(${sha256}): aborted`);
      return null;
    }
    const stored = this.objects.get(sha256);
    if (stored === undefined) {
      // The type matters, not just the null. `ObsidianBlobPort` answers a 404 with
      // `BlobUnavailable` and everything else with another type, and the
      // reconciler reads that difference: "the store no longer holds these bytes"
      // is reported to the user as unavailable, "the network did not answer" is
      // retried, so a hiccuping proxy does not tell somebody their attachment is
      // lost.
      this.lastError = new BlobUnavailable(`no such object: ${sha256}`);
      return null;
    }
    if (stored.length !== expectBytes) {
      this.lastError = new BlobDigestMismatch(
        `length mismatch: ${stored.length} != ${expectBytes}`,
      );
      return null;
    }
    if (await hashOfBytes(stored) !== sha256) {
      this.lastError = new BlobDigestMismatch(`digest mismatch for ${sha256}`);
      return null;
    }

    onProgress?.(stored.length, stored.length);
    this.lastError = null;
    return copyOf(stored);
  }

  async limits(): Promise<BlobLimits> {
    this.record('limits', []);
    this.maybeFail('limits');
    return { ...this.limitsValue };
  }

  // ---------------------------------------------------------- internals

  private record(op: BlobOp, args: readonly unknown[]): void {
    this.calls.push({ op, args });
  }

  /**
   * Pop the injected failure for `op` and record it as the reason, or undefined
   * when none is queued. Whether it throws is the caller's business: the four
   * methods fail in different shapes and this must not flatten them.
   */
  private nextFailure(op: BlobOp): unknown {
    const queue = this.failures.get(op);
    if (!queue || queue.length === 0) return undefined;
    const error = queue.shift()!;
    this.lastError = error;
    return error;
  }

  /** For the three methods that throw on a transport failure: has, put, limits. */
  private maybeFail(op: BlobOp): void {
    const error = this.nextFailure(op);
    if (error !== undefined) throw error;
  }
}

// ============================================================ FakeMux

/**
 * A mux server and its transport, in memory.
 *
 * It partitions per room because the failures worth testing are per room, not
 * per client: one room's frames stop while every other room on the same socket
 * keeps flowing, and the question is whether that room alone goes `unsynced` or
 * whether something downstream treats a live link as proof about it. A fake with
 * only a whole-client `goOffline` cannot express that.
 *
 * So `cut(room)` drops that room's frames in both directions while the socket
 * stays up and every other room keeps working, and `hold(room)` parks them so
 * they can be released later, out of order with respect to the rooms that kept
 * flowing.
 *
 * The server half is a faithful-enough `DocHub`: one `Y.Doc` per room, a
 * SyncStep1 written the first time a socket names a room, `readSyncMessage` for
 * the sync tag, and awareness relayed to the room's other sockets. That lets the
 * same `MuxRoom` be driven here and against the real server in the structural
 * suite, which is how to know the two agree.
 *
 * It also has a cost model. The real server's failures under load are cost
 * failures (a socket terminated at a buffer bound, a room past a per-socket cap
 * whose frames are silently dropped), and the client must pace itself because
 * the server does not; without a bound, an unpaced client and a paced one look
 * the same. The delivery mode, the buffer bound and the room cap are the whole of
 * that model. `fakes.test.ts` holds the control: an unpaced burst against a bound
 * below the seeded total dies at 1006, and the same burst in waves lives.
 */
export type FakeMuxOpenMode = 'sync' | 'deferred';

/**
 * How the server's writes reach the client.
 *
 * `'immediate'` (the default) hands each frame to `onmessage` inside the call
 * that produced it.
 *
 * `'deferred'` puts it in the socket's outbox and drains on a microtask (or on
 * `FakeMux.drain()`). Only in this mode does the buffer bound mean anything: the
 * server writes every full-state answer before any peer can drain one, so the
 * peak is the burst and not the link. Synchronous delivery empties the buffer
 * before the next frame is written and would report every client as
 * well-behaved.
 */
export type FakeMuxDeliveryMode = 'immediate' | 'deferred';

export interface FakeMuxOptions {
  /**
   * `'sync'` opens the socket inside the factory call, which keeps a test free of
   * awaits. `'deferred'` fires `onopen` on a microtask, which is the only way to
   * exercise the handler a real transport uses.
   */
  openMode?: FakeMuxOpenMode;
  /**
   * Behave like a server without mux support: accept the socket, answer with a
   * raw y-websocket SyncStep1 that is not a mux frame, and ignore every frame
   * sent.
   *
   * Those are the bytes such a server was measured sending,
   * `[0x00, 0x00, 0x01, 0x00]`. They make the legacy detector testable without a
   * second process.
   */
  legacy?: boolean;
  /** See `FakeMuxDeliveryMode`. Defaults to `'immediate'`. */
  deliveryMode?: FakeMuxDeliveryMode;
  /**
   * `MUX_HARD_BUFFERED_BYTES`, in miniature. Zero (the default) is no bound.
   *
   * The server's outbox may not grow past it: a frame that would cross it is not
   * written, the socket is terminated with 1006, and the queue goes with it.
   * As in the shipped rule, the test is `queued + frame.byteLength > bound`,
   * taken before the write. Read after the write, the true bound would be the
   * bound plus one message, which is one whole room's state and capped by
   * nothing.
   */
  hardBufferedBytes?: number;
  /**
   * `MUX_MAX_ROOMS_PER_SOCKET`, in miniature. Zero (the default) is no cap.
   *
   * A socket holding this many rooms silently drops the first frame for a new
   * one (no reply, no error, no close), as `server/mux.js` does. It counts, and
   * it heals: leave a room and the next frame for the refused one opens it. That
   * is the difference between "the client is refused past the cap" and "the
   * client waits forever on a dead handler", which the roster's own ceiling
   * exists to avoid.
   */
  maxRooms?: number;
}

/** The per-room wire counters. See `FakeMux.framesTo` for where each is taken. */
interface RoomCounts {
  framesTo: number;
  framesFrom: number;
  leavesFor: number;
  opens: number;
  step1sFrom: number;
  step2sTo: number;
}

function emptyCounts(): RoomCounts {
  return { framesTo: 0, framesFrom: 0, leavesFor: 0, opens: 0, step1sFrom: 0, step2sTo: 0 };
}

export class FakeMux {
  /** The server's document for each room. */
  readonly docs = new Map<string, Y.Doc>();
  /** Every socket this mux ever handed out, open or not. */
  readonly sockets: FakeMuxSocket[] = [];

  legacy: boolean;
  /** When set, the next `openSocket` throws — a link that cannot even dial. */
  refuseConnect = false;

  /** See `FakeMuxDeliveryMode`. Mutable: a test may switch mid-run. */
  deliveryMode: FakeMuxDeliveryMode;
  /** The buffer bound, in bytes. Zero is unbounded. See `FakeMuxOptions`. */
  hardBufferedBytes: number;
  /** Rooms one socket may hold at once. Zero is uncapped. See `FakeMuxOptions`. */
  maxRooms: number;

  private readonly openMode: FakeMuxOpenMode;
  private readonly cutRooms = new Set<string>();
  private readonly heldRooms = new Set<string>();
  /** Frames parked by `hold`, as `[socket, room, payload, direction]`. */
  private readonly parked: Array<{
    socket: FakeMuxSocket; room: string; payload: Uint8Array; inbound: boolean;
  }> = [];

  /** Rooms whose outbound frames are written twice. Duplicate delivery, on demand. */
  private readonly duplicated = new Set<string>();

  /** Every room's wire counters, by name. Rows are never removed. */
  private readonly perRoom = new Map<string, RoomCounts>();

  readonly stats = {
    framesIn: 0,
    framesOut: 0,
    droppedIn: 0,
    droppedOut: 0,
    /**
     * First frames dropped because the socket already held `maxRooms` rooms.
     *
     * The real endpoint answers such a frame with nothing at all, so this counter
     * is the only way the refusal is visible from anywhere: from the client's
     * side a capped room and a room whose answer is merely slow are the same
     * silence.
     */
    capped: 0,
    /** Sockets terminated at `hardBufferedBytes`. The 1006 the client sees. */
    overflows: 0,
    /**
     * The high-water mark of queued bytes across every socket, ever.
     *
     * Never above `hardBufferedBytes`, by construction rather than by sampling:
     * the bound is tested before a frame joins the queue. The real endpoint
     * promises the same of `bufferedAmount`, on any socket, at any instant.
     */
    peakQueuedBytes: 0,
  };

  constructor(options: FakeMuxOptions = {}) {
    this.legacy = options.legacy ?? false;
    this.deliveryMode = options.deliveryMode ?? 'immediate';
    this.hardBufferedBytes = options.hardBufferedBytes ?? 0;
    this.maxRooms = options.maxRooms ?? 0;
    // A legacy server's tell is a message it writes unprompted on connect, and a
    // socket already open when the link's factory returns has nowhere to put it:
    // the link has not assigned `onmessage` yet. So the legacy fake opens on a
    // later turn, as a real socket does; a test that wants the greeting awaits
    // one microtask.
    this.openMode = options.openMode ?? (this.legacy ? 'deferred' : 'sync');
  }

  /** Hand this to `MuxLink`'s `openSocket`. */
  get openSocket(): (url: string) => FakeMuxSocket {
    return (url: string): FakeMuxSocket => {
      if (this.refuseConnect) throw new Error('FakeMux: refusing to connect');
      const socket = new FakeMuxSocket(this, url, this.openMode);
      this.sockets.push(socket);
      return socket;
    };
  }

  get liveSockets(): FakeMuxSocket[] {
    return this.sockets.filter((s) => s.readyState === 1);
  }

  // ---------------------------------------------------------- the server's rooms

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

  /** Put something in a room before anybody connects — a workspace with history. */
  seed(room: string, text: string): void {
    this.doc(room).getText('content').insert(0, text);
  }

  // ---------------------------------------------------------- partition

  /** Cut one room's traffic, both directions, with the socket still up. */
  cut(room: string): void { this.cutRooms.add(room); }

  heal(room: string): void { this.cutRooms.delete(room); }

  isCut(room: string): boolean { return this.cutRooms.has(room); }

  /** Park one room's frames instead of dropping them. `release` delivers them. */
  hold(room: string): void { this.heldRooms.add(room); }

  /** Deliver everything parked for `room`, in arrival order, and stop parking. */
  release(room: string): void {
    this.heldRooms.delete(room);
    const mine = this.parked.filter((f) => f.room === room);
    for (const frame of mine) this.parked.splice(this.parked.indexOf(frame), 1);
    for (const frame of mine) {
      // Through `dispatch`, not straight at the client: a released frame is the
      // server writing it again, so it meets the buffer like every other write
      // (delivered at once in `'immediate'`, queued and bounded in `'deferred'`).
      // Otherwise a test could move bytes the bound never saw.
      if (frame.inbound) frame.socket.deliverToServer(frame.room, frame.payload);
      else frame.socket.dispatch(frame.room, frame.payload);
    }
  }

  /** Every outbound frame for `room` is written twice from here on. */
  duplicate(room: string): void { this.duplicated.add(room); }

  isDuplicated(room: string): boolean { return this.duplicated.has(room); }

  parkedCount(room?: string): number {
    return room === undefined
      ? this.parked.length
      : this.parked.filter((f) => f.room === room).length;
  }

  /** Kill every live socket, the way a network does. The link's backoff answers. */
  dropSockets(code = 1006): void {
    for (const socket of this.liveSockets) socket.serverClose(code);
  }

  // ---------------------------------------------------------- the cost model

  /**
   * Deliver every queued frame on every live socket, now.
   *
   * The outbox drains on a microtask by itself; this is the same drain taken
   * synchronously, for a test that wants the wave boundary to be a statement
   * rather than an `await`. Both paths deliver in arrival order.
   */
  drain(): void {
    for (const socket of this.liveSockets) socket.drainOutbox();
  }

  /** Bytes queued on every live socket right now. The live gauge under the peak. */
  queuedBytes(): number {
    let total = 0;
    for (const socket of this.liveSockets) total += socket.queuedBytes;
    return total;
  }

  // ---------------------------------------------------------- per-room counters

  /**
   * Frames this room delivered to a client, on any socket.
   *
   * All five client-facing counters are taken at the client's edge of the wire,
   * where `rooms.mjs`'s `framesFor` reads them off a real socket, so a claim
   * means the same against this fake and against the real server. `framesTo`
   * counts what reached `onmessage`: a `cut` room counts none, and a
   * `duplicate`d room counts two per frame, because the client got two.
   */
  framesTo(room: string): number { return this.perRoom.get(room)?.framesTo ?? 0; }

  /** Frames the client wrote for this room, gated or not — what it put on the wire. */
  framesFrom(room: string): number { return this.perRoom.get(room)?.framesFrom ?? 0; }

  /**
   * Leaves the client wrote for this room: frames with an empty payload.
   *
   * Counted whether or not the socket held the room, because the question it
   * answers is "did this client write a leave", and a leave written for a room
   * the server does not hold is exactly the mistake worth seeing.
   */
  leavesFor(room: string): number { return this.perRoom.get(room)?.leavesFor ?? 0; }

  /**
   * Times the server lazily opened this room, cumulative across every socket.
   *
   * Cumulative on purpose: the claim this serves is "the room stayed open on the
   * server across N hydrate/evict cycles", i.e. the switchover never rebuilt the
   * subscription. A per-socket count would miss a reconnect that reopened
   * everything; this one reads 2 after a reconnect.
   */
  openCount(room: string): number { return this.perRoom.get(room)?.opens ?? 0; }

  /** SyncStep1s the client wrote for this room. The outstanding-question numerator. */
  step1sFrom(room: string): number { return this.perRoom.get(room)?.step1sFrom ?? 0; }

  /** SyncStep2s the server delivered for this room. The answers, counted where they land. */
  step2sTo(room: string): number { return this.perRoom.get(room)?.step2sTo ?? 0; }

  // ---------------------------------------------------------- internals

  /** @internal — the row for `room`, created on first mention. */
  counts(room: string): RoomCounts {
    let row = this.perRoom.get(room);
    if (row === undefined) {
      row = emptyCounts();
      this.perRoom.set(room, row);
    }
    return row;
  }

  /** @internal — routed by `FakeMuxSocket`. */
  gate(
    socket: FakeMuxSocket, room: string, payload: Uint8Array, inbound: boolean,
  ): 'pass' | 'drop' | 'park' {
    if (this.cutRooms.has(room)) {
      if (inbound) this.stats.droppedIn += 1;
      else this.stats.droppedOut += 1;
      return 'drop';
    }
    if (this.heldRooms.has(room)) {
      this.parked.push({ socket, room, payload, inbound });
      return 'park';
    }
    return 'pass';
  }

  /** @internal — the other sockets that have this room open. */
  peersOf(room: string, except: FakeMuxSocket): FakeMuxSocket[] {
    return this.liveSockets.filter((s) => s !== except && s.hasRoom(room));
  }
}

const MESSAGE_SYNC = 0;
const MESSAGE_AWARENESS = 1;

const SYNC_STEP1 = 0;
const SYNC_STEP2 = 1;

/**
 * The sync sub-tag of a payload, or null when it is not a sync message at all.
 *
 * Read-only and total: a malformed payload, an empty one and an awareness
 * message all answer null rather than throwing, so the instrument cannot take
 * the run down.
 */
function syncSubTag(payload: Uint8Array): number | null {
  try {
    const dec = decoding.createDecoder(payload);
    if (decoding.readVarUint(dec) !== MESSAGE_SYNC) return null;
    return decoding.readVarUint(dec);
  } catch {
    return null;
  }
}

/**
 * One socket to `FakeMux`, satisfying `MuxLink`'s `MuxSocket` structurally.
 *
 * The server logic lives here rather than in `FakeMux` because a room is opened
 * per socket, as `DocHub.handleConnection` does, which is why the first frame
 * for a room gets a SyncStep1 back before anything else.
 */
export class FakeMuxSocket {
  readyState = 0;
  bufferedAmount = 0;
  binaryType = '';

  onopen: ((event?: unknown) => void) | null = null;
  onmessage: ((event: { data?: unknown }) => void) | null = null;
  onclose: ((event?: unknown) => void) | null = null;
  onerror: ((event?: unknown) => void) | null = null;

  /** Every frame this socket wrote, as `[room, payload]`. The wire, recorded. */
  readonly sent: Array<{ room: string; payload: Uint8Array }> = [];
  /** Raw bytes written that were not decodable frames. Only legacy mode makes any. */
  readonly sentRaw: Uint8Array[] = [];

  /**
   * When true, `bufferedAmount` grows by what is written and never drains.
   *
   * This is the client's send buffer, which `MuxRoom`'s ack reads through
   * `link.rawSocket.bufferedAmount` to decide whether a flush should wait. It is
   * not the server's outbox below, which `MUX_HARD_BUFFERED_BYTES` bounds and
   * which alone can terminate a socket.
   */
  holdsWrites = false;

  private readonly rooms = new Set<string>();
  private readonly updateHandlers = new Map<string, (u: Uint8Array, o: unknown) => void>();

  /**
   * The server's unsent frames for this socket, and their encoded sizes.
   *
   * Only ever non-empty in `'deferred'` delivery. It is the thing the bound
   * bounds, and the thing a burst fills before the client can read a byte of it.
   */
  private readonly outbox: Array<{ room: string; payload: Uint8Array; size: number }> = [];
  private queued = 0;
  private drainScheduled = false;

  constructor(
    private readonly mux: FakeMux,
    readonly url: string,
    openMode: FakeMuxOpenMode,
  ) {
    if (openMode === 'sync') this.openNow();
    else queueMicrotask(() => { this.openNow(); });
  }

  hasRoom(room: string): boolean { return this.rooms.has(room); }

  openRooms(): string[] { return [...this.rooms].sort(); }

  // ---------------------------------------------------------- MuxSocket

  send(data: Uint8Array): void {
    if (this.readyState !== 1) throw new Error('FakeMuxSocket: send on a closed socket');
    if (this.holdsWrites) this.bufferedAmount += data.byteLength;
    const frame = decodeMuxFrame(data);
    if (frame === null) { this.sentRaw.push(data.slice()); return; }
    this.sent.push({ room: frame.room, payload: frame.payload });
    this.mux.stats.framesIn += 1;
    // Counted before the gates and the legacy branch: these three are facts about
    // what the client wrote, and a `cut` room was still written to.
    const from = this.mux.counts(frame.room);
    from.framesFrom += 1;
    if (frame.payload.byteLength === 0) from.leavesFor += 1;
    else if (syncSubTag(frame.payload) === SYNC_STEP1) from.step1sFrom += 1;
    // A server without mux support reads this as a y-websocket message whose tag
    // is the room name's length, finds no handler for it, and does nothing.
    if (this.mux.legacy) return;
    if (this.mux.gate(this, frame.room, frame.payload, true) !== 'pass') return;
    this.deliverToServer(frame.room, frame.payload);
  }

  close(): void {
    this.shut(1000);
  }

  // ---------------------------------------------------------- test controls

  /** Drain whatever `holdsWrites` accumulated, the way a reading peer would. */
  drain(): void { this.bufferedAmount = 0; }

  /** Bytes the server is holding for this socket right now. Never above the bound. */
  get queuedBytes(): number { return this.queued; }

  /**
   * Deliver everything queued, in arrival order, now.
   *
   * It drains what the drain itself produces: handing a frame to the client makes
   * the client answer on this same stack, and the answer makes the server write
   * again. Stopping at the frames found would leave the second half of every
   * handshake in the outbox until a later microtask, which a socket being read
   * does not do. The loop ends because a Step2 is answered with nothing.
   */
  drainOutbox(): void {
    this.drainScheduled = false;
    while (this.outbox.length > 0 && this.readyState === 1) {
      const next = this.outbox.shift();
      if (next === undefined) return;
      this.queued -= next.size;
      this.deliverToClient(next.room, next.payload);
    }
  }

  /** The server hangs up: `MuxLink` sees a close it did not ask for. */
  serverClose(code = 1006): void { this.shut(code); }

  /**
   * The socket is gone but nobody has been told yet.
   *
   * This is what `ws.terminate()` does: `readyState` becomes CLOSED in the
   * calling tick while the close event arrives on a later one. In between,
   * anything that answers "am I current?" from a latched flag is answering about
   * a dead connection. Without this the window is only reachable by racing a
   * real socket.
   */
  dieAbruptly(code = 1006): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    queueMicrotask(() => { this.shut(code); });
  }

  /**
   * The server writing one frame toward this client, through the gates.
   *
   * This is what a test should use to push a frame: `cut`, `hold` and `duplicate`
   * all live on this path, so a test that reached past it into `deliverToClient`
   * would be asserting about a partition that was never applied.
   */
  push(room: string, payload: Uint8Array): void { this.write(room, payload); }

  // ---------------------------------------------------------- server side

  /** @internal */
  deliverToServer(room: string, payload: Uint8Array): void {
    // The leave, where `server/mux.js` puts it: before the lazy open, so a leave
    // for a room this socket does not hold opens nothing. That ordering is
    // security-relevant on the server, and opening a room here would hide it.
    if (payload.byteLength === 0) {
      if (!this.rooms.has(room)) return;
      this.leaveRoom(room);
      return;
    }
    if (!this.rooms.has(room)) {
      // The room cap, where `server/mux.js` puts it: the frame is dropped with no
      // reply, no error and no close, so `stats.capped` is the only place the
      // refusal is visible. Leaving a room frees the slot: the failure is
      // "refused, and may open later", not "dead forever".
      if (this.mux.maxRooms > 0 && this.rooms.size >= this.mux.maxRooms) {
        this.mux.stats.capped += 1;
        return;
      }
      this.openRoom(room);
    }
    const doc = this.mux.doc(room);
    try {
      const dec = decoding.createDecoder(payload);
      const tag = decoding.readVarUint(dec);
      if (tag === MESSAGE_SYNC) {
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, MESSAGE_SYNC);
        syncProtocol.readSyncMessage(dec, enc, doc, this);
        if (encoding.length(enc) > 1) this.write(room, encoding.toUint8Array(enc));
      } else if (tag === MESSAGE_AWARENESS) {
        // Relayed opaquely to the room's other sockets, which is all a relay owes
        // awareness: this fake keeps no awareness state of its own.
        for (const peer of this.mux.peersOf(room, this)) peer.write(room, payload);
      }
    } catch {
      /* a malformed payload is dropped, exactly as DocHub drops one */
    }
  }

  /** @internal — one frame from the server to this client. */
  deliverToClient(room: string, payload: Uint8Array): void {
    if (this.readyState !== 1) return;
    const frame = encodeMuxFrame(room, payload);
    this.arrived(room, payload);
    this.onmessage?.({ data: frame });
    if (!this.mux.isDuplicated(room)) return;
    // Counted twice, because the client received it twice: conservation (every
    // frame the wire delivered has exactly one accounted outcome) can only be
    // checked against what arrived.
    this.arrived(room, payload);
    this.onmessage?.({ data: frame });
  }

  /** @internal — one frame reached `onmessage`. The only place that is counted. */
  private arrived(room: string, payload: Uint8Array): void {
    this.mux.stats.framesOut += 1;
    const to = this.mux.counts(room);
    to.framesTo += 1;
    if (syncSubTag(payload) === SYNC_STEP2) to.step2sTo += 1;
  }

  private openRoom(room: string): void {
    this.rooms.add(room);
    this.mux.counts(room).opens += 1;
    const doc = this.mux.doc(room);
    // DocHub writes its own SyncStep1 the moment a connection joins a room, and
    // that is the frame the legacy detector's positive test looks for.
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MESSAGE_SYNC);
    syncProtocol.writeSyncStep1(enc, doc);
    this.write(room, encoding.toUint8Array(enc));

    const handler = (update: Uint8Array, origin: unknown): void => {
      if (origin === this) return;                // this socket's own write; do not echo
      const uenc = encoding.createEncoder();
      encoding.writeVarUint(uenc, MESSAGE_SYNC);
      syncProtocol.writeUpdate(uenc, update);
      this.write(room, encoding.toUint8Array(uenc));
    };
    this.updateHandlers.set(room, handler);
    doc.on('update', handler);
  }

  /**
   * The client left this room: stop relaying it here, as `VirtualConn.shutdown`
   * does on the real server. Without removing the update handler this socket
   * would go on being written to for a room nobody on this end listens to.
   */
  private leaveRoom(room: string): void {
    const handler = this.updateHandlers.get(room);
    if (handler !== undefined) this.mux.doc(room).off('update', handler);
    this.updateHandlers.delete(room);
    this.rooms.delete(room);
  }

  /** @internal — the server writing one payload toward this client, gated. */
  private write(room: string, payload: Uint8Array): void {
    if (this.readyState !== 1) return;
    if (this.mux.gate(this, room, payload, false) !== 'pass') return;
    this.dispatch(room, payload);
  }

  /**
   * @internal — a frame the gates have already passed, on its way out.
   *
   * The one place delivery mode is decided, so nothing can move bytes toward a
   * client without meeting the buffer. `release` comes through here too.
   */
  dispatch(room: string, payload: Uint8Array): void {
    if (this.readyState !== 1) return;
    if (this.mux.deliveryMode === 'immediate') {
      this.deliverToClient(room, payload);
      return;
    }
    this.enqueue(room, payload);
  }

  /**
   * @internal — the server's write, held until the client is read.
   *
   * `MUX_HARD_BUFFERED_BYTES`'s rule: the size test is taken before the frame
   * joins the queue, so the queue is never observed above the bound, and a socket
   * that would cross it is terminated rather than written to. Terminated, because
   * a graceful close waits for a handshake from a peer that is not reading, and
   * would keep the memory it was meant to release. The queue goes with the
   * socket, so the client sees exactly one thing: close 1006.
   */
  private enqueue(room: string, payload: Uint8Array): void {
    const size = encodeMuxFrame(room, payload).byteLength;
    const bound = this.mux.hardBufferedBytes;
    if (bound > 0 && this.queued + size > bound) {
      this.mux.stats.overflows += 1;
      this.outbox.length = 0;
      this.queued = 0;
      this.shut(1006);
      return;
    }
    this.outbox.push({ room, payload, size });
    this.queued += size;
    if (this.queued > this.mux.stats.peakQueuedBytes) {
      this.mux.stats.peakQueuedBytes = this.queued;
    }
    if (this.drainScheduled) return;
    this.drainScheduled = true;
    queueMicrotask(() => { this.drainOutbox(); });
  }

  private openNow(): void {
    if (this.readyState !== 0) return;
    this.readyState = 1;
    this.onopen?.({});
    if (!this.mux.legacy) return;
    // A server without mux support sends a raw y-websocket SyncStep1 for the room
    // it thinks this socket is, unprompted, on connect. Read as a mux frame it is
    // a zero-length room name, an empty payload and two bytes left over, which
    // `decodeMuxFrame` refuses.
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MESSAGE_SYNC);
    syncProtocol.writeSyncStep1(enc, new Y.Doc());
    this.onmessage?.({ data: encoding.toUint8Array(enc) });
  }

  private shut(code: number): void {
    // Guarded on "has the close event been delivered", not on `readyState`.
    // `dieAbruptly` sets CLOSED first and delivers later, which is what a real
    // `terminate()` does; a guard that read `readyState` would swallow the very
    // event that knob exists to delay.
    if (this.closeDelivered) return;
    this.closeDelivered = true;
    this.readyState = 3;
    // Whatever the server was still holding for this socket dies with it. That
    // is the whole of what a terminate costs a client: the frames it never got
    // are not resent, and the next connection asks again from its own state.
    this.outbox.length = 0;
    this.queued = 0;
    for (const [room, handler] of this.updateHandlers) this.mux.doc(room).off('update', handler);
    this.updateHandlers.clear();
    this.rooms.clear();
    this.onclose?.({ code });
  }

  private closeDelivered = false;
}

// ============================================================ platform numbers

// The platform limits reach the engine as four plain numbers, and every class
// that reads one takes it as a required constructor argument with no fallback:
// a fallback would let `main.ts` forget one and hand a phone the desktop
// ceilings with every test still green.
//
// The three shapes the engine asks for live here so each harness need not spell
// them out, named DESKTOP so a test reading `{ ...DESKTOP_PASS_LIMITS }` can see
// which platform it is standing on. A test about a phone overrides the one
// number it cares about; a test not about sizes gets the desktop values.

/** What `PublishQueue`, `VaultWatcher` and `Deletions` need: the memory cap alone. */
export const DESKTOP_MEMORY_CAP = {
  memoryCapBytes: () => BLOB_MAX_BYTES,
};

/** What `Bootstrap` needs: the cap plus the two auto-fetch gates. */
export const DESKTOP_FETCH_LIMITS = {
  ...DESKTOP_MEMORY_CAP,
  autofetchMaxBytes: () => AUTOFETCH_MAX_BYTES,
  sessionBudgetBytes: () => AUTOFETCH_SESSION_BUDGET,
};

/** What `Reconciler` needs: those three plus the per-pass re-hash budget. */
export const DESKTOP_PASS_LIMITS = {
  ...DESKTOP_FETCH_LIMITS,
  rehashBudgetBytes: () => REHASH_BUDGET_BYTES,
};

