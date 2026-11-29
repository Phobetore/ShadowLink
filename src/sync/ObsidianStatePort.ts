// src/sync/ObsidianStatePort.ts
// `StatePort` and the local tree snapshot over `vault.adapter`.
//
// One of only three files in `src/sync/` allowed to import `obsidian`.
//
// Both files live under `.obsidian/plugins/shadowlink/`. A torn device-state file
// read back on the next start is indistinguishable from a corrupt one, so
// `DeviceState.load` cold-starts: `materialized`, `owned` and `declinedPaths` are
// rebuilt from scratch, and until the first reconcile finishes the client believes
// it owns nothing. A truncated tree snapshot is worse: `Y.applyUpdate` throws on
// it, and the snapshot exists so that full tree history can be re-merged into a
// server whose own snapshot was lost.
//
// What this port can and cannot promise. Read this before "restoring" atomicity.
//
// Writing `.tmp` and then `adapter.rename` does not give an atomic replace,
// because `vault.adapter` is not `node:fs`:
//
//   * `FileSystemAdapter.prototype.rename` tests the destination itself and
//     throws before it reaches `fsPromises.rename` —
//         if (await this._exists(newPath, false)
//             && (!this.insensitive || path.toLowerCase() !== newPath.toLowerCase()))
//           throw new Error('Destination file already exists!');
//     — so an occupied destination is refused deterministically, on every
//     platform, mobile adapter included. It is not a transient Windows `EPERM`
//     and no retry will clear it. Node's own `fs.rename` does replace, so a fake
//     built on it hides this.
//   * `adapter.write` / `adapter.writeBinary` are a bare `fsPromises.writeFile`:
//     truncate, then fill, so the live file is the half-written one while it runs.
//   * The adapter's `remove` would free the destination for the rename, but
//     `banned-calls.test.ts` bans it in shipped source (nothing is ever
//     hard-deleted), and the ban is kept here on purpose — see below.
//
// Without a removal call a name cannot be recycled, and without recycling a name
// there is no atomic replace. So:
//
//   CREATE (destination free)  — atomic. Staged, then linked into place. The
//                                file appears whole or not at all.
//   OVERWRITE (destination in use) — not atomic, and cannot be made so here.
//
// Why not `adapter.remove`. `banned-calls.test.ts` exempts this file from the ban
// on `adapter.writeBinary`, because it writes only the plugin's own two files in
// the plugin's own data directory; that ground would cover `adapter.remove` too.
// It is not taken, for two reasons:
//
//   1. Remove-then-rename is not atomic either: it opens a window in which the
//      target does not exist at all. It trades "target torn" for "target absent,
//      complete `.tmp` beside it". Better, but still not atomic, and not worth a
//      hole in the no-hard-delete guard.
//   2. That guard is three tests, not one: the literal needle, a rule that no
//      destructive call may be written on a vault- or adapter-shaped receiver,
//      and an allowlist whose own guard asserts that such a receiver "may never
//      be allowlisted". Turning that never into a sometimes, in the file that
//      holds the `DataAdapter`, costs more than the failure it removes.
//
// So the plugin's own state is written non-atomically whenever the target already
// exists, which is every write after the first. A crash or a power loss inside
// one `writeFile` leaves the live file torn, and the read path prefers an
// existing target, so the torn copy is the one read back. What that costs, and
// why it is survivable:
//   * device state — `DeviceState.load` cannot parse it and cold-starts.
//     `materialized`, `owned`, `declinedPaths`, `contentHash` and the deletion
//     budget are rebuilt from nothing. Ignorance, not a wrong answer: every
//     reader of a missing base defaults to rescue, so the direction is safe.
//   * tree snapshot — `Bootstrap.loadSnapshot` catches the `Y.applyUpdate` throw,
//     tells the user, and refetches from the server. The offline baseline is lost
//     until then.
// Neither loses the user's content. An adapter whose `rename` replaces would
// give this file an atomic overwrite with no change at all — see `link`.
//
// The `.tmp` sibling is therefore not an atomicity mechanism on the overwrite
// path; it is the read path's fallback copy, rewritten before the live file on
// every write so that it can never be stale. A stale device state is worse than a
// missing one, because it is read as authoritative: it carries `contentHash`,
// `declinedPaths` and the deletion budget, and rolling those back by one revision
// can prove deletable a file that should have been rescued.
//
// Both files therefore keep a `.tmp` sibling on disk from the second write
// onward, on purpose: removing it would need the same removal call.
//
// If the target is absent but its `.tmp` sibling is there, the process died
// between the write and the rename, or the target was lost after one, and the
// `.tmp` copy is a complete file holding the most recent bytes this port was
// given. Reading it is recovery; reading it in preference to an existing target
// would not be, so it is only ever the fallback.

import { normalizePath } from 'obsidian';
import type { DataAdapter } from 'obsidian';

import { isValidWorkspaceId } from '../tree/ids.ts';
import type { StatePort } from './DeviceState.ts';

/**
 * `tree-<workspaceId>.bin`, beside the device state.
 *
 * Checked and refused the same way as `deviceStateKey`: this name too is built
 * from a string typed into a settings box, and joined onto the plugin's directory
 * by a `normalizePath` that tidies slashes without resolving `..`.
 */
export function treeSnapshotKey(workspaceId: string): string {
  if (!isValidWorkspaceId(workspaceId)) {
    throw new Error(
      'ShadowLink: refusing to name a tree snapshot after an unusable workspace id: '
      + JSON.stringify(workspaceId),
    );
  }
  return `tree-${workspaceId}.bin`;
}

/** Tuning for the rename retry. Defaults mirror `server/blobStore.js`. */
export interface StatePortOptions {
  /** Total rename attempts before the write is failed outright. */
  readonly renameAttempts?: number;
  /** Backoff base; attempt _n_ waits `renameDelayMs * n`. */
  readonly renameDelayMs?: number;
}

export class ObsidianStatePort implements StatePort {
  private readonly adapter: DataAdapter;
  private readonly dir: string;
  private readonly renameAttempts: number;
  private readonly renameDelayMs: number;

  /**
   * @param dir The plugin's data directory, normally `plugin.manifest.dir`
   *            (`.obsidian/plugins/shadowlink`).
   */
  constructor(adapter: DataAdapter, dir: string, options: StatePortOptions = {}) {
    this.adapter = adapter;
    this.dir = normalizePath(dir.replace(/\/+$/, ''));
    this.renameAttempts = options.renameAttempts ?? 5;
    this.renameDelayMs = options.renameDelayMs ?? 25;
  }

  // ---------------------------------------------------------- StatePort

  async read(key: string): Promise<string | null> {
    const target = this.pathFor(key);
    if (await this.adapter.exists(target)) return this.adapter.read(target);
    const tmp = `${target}.tmp`;
    if (await this.adapter.exists(tmp)) return this.adapter.read(tmp);
    return null;
  }

  async write(key: string, data: string): Promise<void> {
    await this.put(this.pathFor(key), (path) => this.adapter.write(path, data));
  }

  // ---------------------------------------------------------- tree snapshot

  async readBinary(key: string): Promise<Uint8Array | null> {
    const target = this.pathFor(key);
    const source = (await this.adapter.exists(target))
      ? target
      : (await this.adapter.exists(`${target}.tmp`)) ? `${target}.tmp` : null;
    if (source === null) return null;
    return new Uint8Array(await this.adapter.readBinary(source));
  }

  async writeBinary(key: string, data: Uint8Array): Promise<void> {
    const target = this.pathFor(key);
    const buffer = data.buffer.slice(
      data.byteOffset,
      data.byteOffset + data.byteLength,
    ) as ArrayBuffer;
    await this.put(target, (path) => this.adapter.writeBinary(path, buffer));
  }

  // ---------------------------------------------------------- internals

  /**
   * `<dir>/<key>`: the one place in this file where a name becomes a path.
   *
   * `normalizePath` collapses separators and does not resolve `..`, so a key
   * carrying one is joined verbatim and addresses a file outside the plugin's own
   * directory. Both keys this port is handed are built from a charset-checked
   * workspace id, so this should never fire; it checks anyway because the callers
   * include a `deviceId` this file has no rule for.
   *
   * A throw, never a repaired name: silently writing device state or a tree
   * snapshot into some other file is worse than not writing it at all.
   */
  private pathFor(key: string): string {
    if (key === '' || key === '.' || key === '..' || /[/\\]/.test(key)) {
      throw new Error(
        `ShadowLink: refusing a state key that is not a plain filename: ${JSON.stringify(key)}`,
      );
    }
    return normalizePath(`${this.dir}/${key}`);
  }

  private async ensureDir(): Promise<void> {
    if (await this.adapter.exists(this.dir)) return;
    try {
      await this.adapter.mkdir(this.dir);
    } catch {
      // A concurrent creation is the only expected failure, and it produced the
      // directory we wanted. A real failure resurfaces on the write below.
    }
  }

  /**
   * One write of one file: staged and linked into place when the destination is
   * free, in place otherwise (see the header).
   *
   * The staged copy is written first in both cases, so that if the live file is
   * then overwritten non-atomically, the read path's fallback already holds the
   * new bytes rather than the previous revision.
   *
   * @param writeAt Writes the caller's bytes at whatever path it is handed — the
   *                text and binary arms differ in nothing else.
   */
  private async put(target: string, writeAt: (path: string) => Promise<void>): Promise<void> {
    const tmp = `${target}.tmp`;
    await this.ensureDir();
    await writeAt(tmp);
    if (await this.link(tmp, target)) return;
    await writeAt(target);
  }

  /**
   * Try to link the staged copy into place, and say whether it worked.
   *
   * The rename is attempted rather than predicted from `exists(target)`, so an
   * adapter that does replace a destination gets a truly atomic overwrite here
   * with no code change.
   *
   * Failures split in two:
   *
   *   * the destination exists afterwards — the adapter's own occupancy check
   *     refused it. Deterministic, and identical on every retry. Report it so the
   *     caller falls back to the in-place write.
   *   * the destination is still free — the rename failed for a reason that has
   *     nothing to do with occupancy: a scanner, a backup agent or an indexer
   *     holding a handle, which on Windows surfaces as `EPERM`/`EACCES`/`EBUSY`
   *     and clears on its own. This is `server/blobStore.js`'s `renameWithRetry`
   *     case, so it gets the same short backoff and few tries.
   *
   * When the budget runs out the error is thrown, not swallowed. The staged copy
   * is complete and on disk for the read path, and `DeviceState` only records
   * `lastWritten` once this returns, so the throw is what makes the next flush
   * try again. Writing the live file in place instead would turn a self-clearing
   * failure into a silent non-atomic write.
   *
   * Unlike `server/blobStore.js`, this does not delete the temporary file on
   * give-up: that store's `.part` is an incomplete upload, while this port's
   * `.tmp` is a complete copy and the only place the caller's bytes exist at
   * that moment.
   *
   * @returns true when the staged copy is now the live file.
   */
  private async link(tmp: string, target: string): Promise<boolean> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.adapter.rename(tmp, target);
        return true;
      } catch (err) {
        if (await this.occupied(target)) return false;
        if (attempt >= this.renameAttempts) throw err;
        await sleep(this.renameDelayMs * attempt);
      }
    }
  }

  /**
   * Whether the rename above failed because something is already at `target`.
   *
   * An `exists` that throws answers neither way, and must not become the error
   * the caller sees: the rename failure is the interesting one. Reporting "not
   * occupied" hands the decision back to the retry budget, which either clears
   * the problem or rethrows the original.
   */
  private async occupied(target: string): Promise<boolean> {
    try {
      return await this.adapter.exists(target);
    } catch {
      return false;
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}
