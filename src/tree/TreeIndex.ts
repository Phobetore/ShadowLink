// src/tree/TreeIndex.ts
// The desired state one reconcile pass needs, projected from a tree snapshot.
//
// A pure, wholesale derivation: never patch it incrementally from Yjs deltas.
// Collision suffixes and cascade escapes depend on the whole live set, so a
// per-event patch would drift from what a rebuild computes, and nothing would
// notice. Always recompute.
//
// Every path here is share-relative. Prefixing shareRoot is the reconciler's
// job (`vaultPathOf`), so this module never needs to know it.

import type { NodeFields, NodeKind } from './types.ts';
import {
  fold, isLive, isPublished, parseBlobRef, relPath, splitRel, suffixedVaultPath, validateRel,
  type BlobRef,
} from './paths.ts';

export interface DerivedTree {
  /**
   * nodeId -> share-relative path, for live, valid, published content nodes,
   * notes and attachments alike. "Published" is `isPublished`, one predicate for
   * both kinds.
   */
  files: Map<string, string>;
  /** share-relative paths of every live valid directory node, plus every ancestor implied by a file. */
  folders: Set<string>;
  /** fold(path) -> nodeId for files, or DIR_SENTINEL for a folder path. */
  wantAtFold: Map<string, string>;
  /** fold(path) of nodes that are dead (tombstoned and not escaped). */
  deadFold: Set<string>;
  /** dead directory paths, for the empty-folder sweep. */
  deadFolders: Set<string>;
  /**
   * live valid content nodes that are not published, which nothing materializes.
   *
   * A note is here while `s` is unset. An attachment is here while `s` is unset or
   * its `b` does not parse: such a node is not invalid, because its path is
   * good; it names no bytes anybody could fetch, so it is reported here, never
   * materialized and never deleted.
   */
  pending: string[];
  /** node ids rejected by validateRel — skipped entirely, never deleted. */
  invalid: string[];

  // ------------------------------------------------- watcher-facing
  //
  // The three lookups a local vault event needs. They are part of this derivation
  // rather than a parallel index because two views of one tree drift apart, and
  // nothing notices.

  /**
   * fold(relPath) -> nodeId, for every live valid node, files and dirs, keyed on
   * the stored path (`d` + '/' + `n`) rather than the collision-suffixed one.
   *
   * Unseeded files are in here. Being unpublished stops materialization, not
   * identity: the node exists, so a local create at its path must bind to it,
   * never fork it. Collisions resolve to the lowest nodeId.
   */
  liveByFoldRel: Map<string, string>;

  /**
   * fold(relPath) -> the most recently deleted node at that path, for the bounded
   * resurrect. Greatest `xa` wins; a tie breaks on the lowest nodeId, so the
   * answer never depends on iteration order.
   *
   * `k` travels with the entry so a resurrect can refuse to cross kinds: a `.png`
   * recreated where a note died is a different file that merely shares a name.
   */
  deadByFoldRel: Map<string, { nodeId: string; k: NodeKind; xa?: number; xh?: string }>;

  /**
   * nodeId -> share-relative path with collision suffixes applied, for every live
   * valid node. The idempotence oracle: a handler compares it to what it just
   * observed on disk and writes nothing when the two already agree.
   */
  derivedPath: Map<string, string>;

  /**
   * nodeId -> the parsed `b` of every live, valid, published `'b'` node.
   *
   * Parsed once here so the reconciler never re-parses per pass, and so "which
   * bytes belong at this path" has one answer per derivation. A node missing
   * from this map is one nothing may fetch bytes for.
   */
  blobs: Map<string, BlobRef>;
}

/**
 * Occupancy marker for a folder in `wantAtFold`. Contains characters a nodeId
 * cannot (nodeIds are exactly 22 chars of [A-Za-z0-9]), so it can never be
 * mistaken for one.
 */
export const DIR_SENTINEL = '__dir__';

/** `x/y/z.md` -> `['x', 'x/y']`. Every directory a path needs to already exist. */
function ancestorsOf(rel: string): string[] {
  const parts = rel.split('/');
  const out: string[] = [];
  for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join('/'));
  return out;
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Every directory path the reconciler will put on disk for this tree,
 * share-relative and fold-deduplicated.
 *
 * Only ancestors are collected. A dir node's own path is already reserved by
 * `suffixedVaultPath`; its ancestors are not, and `ensureDirs` creates them all
 * the same by walking down from the share root. `folders` leaves them out, as it
 * answers a different question: what to create, not what to reserve.
 *
 * Unpublished and dead nodes contribute nothing: an unpublished node reserves
 * neither its path nor the folders that path would need, and a dead node's
 * folder is one nobody will create. Either would otherwise push a materializable
 * file off the path it is entitled to.
 *
 * The published test here must be the same predicate the main loop uses. If the
 * two disagree (say this one accepts an attachment whose `b` does not parse), the
 * folder that node implies is reserved for a directory `folders` never contains,
 * and the file that wanted the name is suffixed off it for ever.
 *
 * Computed from the stored path rather than the derived one, which is exact:
 * `suffixedVaultPath` splits the directory off before suffixing, so a collision
 * suffix only changes a basename. That also keeps this non-circular: the folder
 * set does not depend on the file paths it constrains.
 */
function impliedDirPaths(valid: Array<[string, NodeFields]>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];

  for (const [, f] of valid) {
    if (!isLive(f)) continue;
    if (f.k !== 'd' && !isPublished(f)) continue;
    for (const anc of ancestorsOf(relPath(f))) {
      const key = fold(anc);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(anc);
    }
  }
  return out;
}

/** Deletion recency, total and order-independent: later `xa` first, then lowest nodeId. */
function wins(xa: number | undefined, id: string, bestXa: number | undefined, bestId: string): boolean {
  const a = xa ?? Number.NEGATIVE_INFINITY;
  const b = bestXa ?? Number.NEGATIVE_INFINITY;
  if (a !== b) return a > b;
  return compareIds(id, bestId) < 0;
}

/**
 * Pure. The same snapshot yields a deeply-equal result whatever order the
 * entries arrive in — `pending` and `invalid` are sorted for that reason, and
 * everything else is a Map or Set keyed by content.
 */
export function deriveTree(entries: Array<[string, NodeFields]>): DerivedTree {
  const files = new Map<string, string>();
  const folders = new Set<string>();
  const wantAtFold = new Map<string, string>();
  const deadFold = new Set<string>();
  const deadFolders = new Set<string>();
  const pending: string[] = [];
  const invalid: string[] = [];
  const liveByFoldRel = new Map<string, string>();
  const deadByFoldRel = new Map<string, { nodeId: string; k: NodeKind; xa?: number; xh?: string }>();
  const blobs = new Map<string, BlobRef>();

  // Validity gate first. An invalid node is skipped entirely: never
  // materialized, never renamed to, never counted as occupying a path, and
  // never deleted. It must not even contribute a tombstoned path, which is why
  // this runs before the liveness test.
  const valid: Array<[string, NodeFields]> = [];
  for (const [id, f] of entries) {
    if (!validateRel(f.d, f.n, f.k)) { invalid.push(id); continue; }
    valid.push([id, f]);
  }

  // Collision resolution runs over the whole live valid set, unseeded files
  // included. An unseeded node holds its slot, so the disk path of a file that
  // is materialized does not shift the day its unpublished sibling seeds.
  //
  // The set is extended with a stand-in dir node for every folder the tree only
  // implies. `suffixedVaultPath` reserves paths for explicit dir nodes only, so
  // without these a file node `Notes.md` and a folder `Notes.md` implied by
  // another node's `d` would claim the same path: `files` would give it to the
  // file, `wantAtFold` to the folder, and the reconciler's `adopt` would refuse
  // the folder as "not a file" on every pass. The folder wins: other nodes live
  // inside it, so suffixing it would orphan them, while suffixing the file costs
  // nothing. Reserving in the resolver keeps `files` and `wantAtFold` from ever
  // disagreeing.
  //
  // The stand-ins are discarded right after; their ids are impossible for a real
  // node (a nodeId is exactly 22 characters of [A-Za-z0-9]), and they change
  // nothing else, because `suffixedVaultPath` never suffixes a directory and
  // orders files among themselves by id.
  const standIns: Array<[string, NodeFields]> = [];
  const implied = impliedDirPaths(valid);
  for (let i = 0; i < implied.length; i++) {
    const { d, n } = splitRel(implied[i]);
    standIns.push([`_implied-dir-${i}`, { k: 'd', d, n, g: 1, c: 0 }]);
  }
  const derivedPath = suffixedVaultPath(standIns.length === 0 ? valid : [...valid, ...standIns]);
  for (const [id] of standIns) derivedPath.delete(id);

  for (const [id, f] of valid) {
    if (!isLive(f)) {
      // Dead nodes get no derived path; their last known path is the plain one.
      const rel = relPath(f);
      const key = fold(rel);
      deadFold.add(key);
      if (f.k === 'd') deadFolders.add(rel);
      // The resurrect needs one candidate per path, and which one must not depend
      // on the order Yjs hands the nodes back. A missing `xa` sorts below every
      // real timestamp: such a node can never pass the resurrect window anyway.
      const previous = deadByFoldRel.get(key);
      if (previous === undefined || wins(f.xa, id, previous.xa, previous.nodeId)) {
        deadByFoldRel.set(key, { nodeId: id, k: f.k, xa: f.xa, xh: f.xh });
      }
      continue;
    }

    // Keyed on the stored path, before any collision suffix, and filled for dirs
    // and unseeded files too: this map answers "does the tree already have a node
    // here?", a question about identity, not materialization.
    const relKey = fold(relPath(f));
    const claimed = liveByFoldRel.get(relKey);
    if (claimed === undefined || compareIds(id, claimed) < 0) liveByFoldRel.set(relKey, id);

    const path = derivedPath.get(id);
    if (path === undefined) continue;   // unreachable: every live node is assigned one

    // Directories are never suffixed: two live dir nodes at one path are one
    // directory, so duplicates deduplicate here for free.
    if (f.k === 'd') { folders.add(path); continue; }

    // An unpublished node is never materialized, so it reserves nothing: not the
    // path, and not the folders that path would need. `isPublished` is the same
    // predicate `impliedDirPaths` uses above; the two gates are one rule.
    if (!isPublished(f)) { pending.push(id); continue; }

    if (f.k === 'b') {
      // Non-null, since `isPublished` just proved this parses; narrowed rather
      // than asserted.
      const ref = parseBlobRef(f.b);
      if (ref !== null) blobs.set(id, ref);
    }

    files.set(id, path);
    wantAtFold.set(fold(path), id);
    for (const anc of ancestorsOf(path)) folders.add(anc);
  }

  // Folders claim their path last: a directory outranks a file at the same
  // folded path, matching suffixedVaultPath's ranking.
  for (const p of folders) wantAtFold.set(fold(p), DIR_SENTINEL);

  pending.sort(compareIds);
  invalid.sort(compareIds);

  return {
    files, folders, wantAtFold, deadFold, deadFolders, pending, invalid,
    liveByFoldRel, deadByFoldRel, derivedPath, blobs,
  };
}
