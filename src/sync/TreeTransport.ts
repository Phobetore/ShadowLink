// src/sync/TreeTransport.ts
// What the plugin needs from whatever carries `_tree`, and the mux implementation
// of it.
//
// The interface exists so that `main.ts` names one thing and the legacy bridge
// (`LegacyTreeTransport.ts`) is a file that can be deleted rather than a mode that
// has to be untangled. This is the whole surface the plugin uses from the tree's
// transport:
//
//   connect()      Bootstrap's `connectTree`, which is idempotent by design
//   whenSynced()   a genuine sync event, never a timeout
//   onConnected()  the transition that runs `onReconnect`
//   connected      whether that transition has already happened
//   destroy()      teardown, which must never throw
//
// `connected` is there because `onConnected` is a transition. Something that
// takes over an already-connected transport (which is what the bridge does when
// it adopts its own probe) never sees the transition, and `onConnected` is the
// only exit from read-only. A transition is only usable by a late arrival if the
// state behind it can be read.
//
// The provider's other members (`awareness`, `wsconnected`, `ws`, `disconnect`)
// are not read for the tree, and naming them here would only make the bridge
// harder to remove.
//
// No `obsidian` import, no node builtins.

import type * as Y from 'yjs';

import type { MuxLink } from './MuxLink.ts';
import { MuxRoom } from './MuxRoom.ts';

/** The room the structural document has always lived in; the name does not change. */
export const TREE_ROOM = '_tree';

export interface TreeTransport {
  /** True only after a genuine handshake completed on the current connection. */
  readonly synced: boolean;
  /**
   * True while the transport is in the state `onConnected` announces entering.
   *
   * Read by anything that registers a handler late and would otherwise wait for
   * ever on a transition that already happened.
   */
  readonly connected: boolean;
  /**
   * Idempotent: `Bootstrap.connectTree` calls it on every attempt.
   *
   * `immediate` means somebody is waiting — a bootstrap, a reconnect pass — so
   * the backoff rung, which exists to protect a server from a retry loop, must
   * not also be what makes that person wait.
   */
  connect(options?: { immediate?: boolean }): void;
  /** Resolves true only on a genuine sync. A timeout resolves false. */
  whenSynced(ms: number): Promise<boolean>;
  /** Fires on every transition into connected. Returns an unsubscribe. */
  onConnected(handler: () => void): () => void;
  destroy(): void;
}

/** `_tree` over the vault's one socket. */
export class MuxTreeTransport implements TreeTransport {
  private readonly room: MuxRoom;

  constructor(private readonly link: MuxLink, doc: Y.Doc, room: string = TREE_ROOM) {
    this.room = new MuxRoom(link, room, doc);
  }

  /** The room, for a flush or an awareness read. */
  get muxRoom(): MuxRoom {
    return this.room;
  }

  get synced(): boolean {
    return this.room.synced;
  }

  get connected(): boolean {
    return this.link.connected;
  }

  connect(options: { immediate?: boolean } = {}): void {
    this.link.connect(options);
  }

  whenSynced(ms: number): Promise<boolean> {
    return this.room.whenSynced(ms);
  }

  onConnected(handler: () => void): () => void {
    return this.link.onStatus((status) => {
      if (status === 'connected') handler();
    });
  }

  /**
   * Releases the room, never the link: the link is the vault's, and it carries
   * every note's room as well.
   */
  destroy(): void {
    this.room.destroy();
  }
}
