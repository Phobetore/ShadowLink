// src/sync/ObsidianDocPort.ts
// The per-room `y-websocket` route, one socket per room, expressed as a
// `RoomTransport`, plus the `DocPort` façade on top of it.
//
// This is the compatibility implementation and nothing else. The route current
// servers take is `MuxRoomTransport`, one socket for the whole vault. This file
// is what a client falls back to when the server does not speak `/_mux`, and what
// the compatibility lever selects; it goes when `LegacyTreeTransport` goes.
//
// One of only three files in `src/sync/` allowed to import `obsidian`, and it
// does not need to, so it does not. It sits here rather than beside the session
// because it is the network half of the same pair, and because `flush` is the
// most dangerous method in the whole port surface.
//
// Why `flush` is dangerous. `FakeDocs.flush` defaults to confirming, so every
// test passes whatever this returns. The publish queue advances two watermarks on
// a confirmation, the node's `s` flag and this device's `contentHash`, and both
// claim that the workspace now holds the content. A node whose `s` is set is never
// offered for publication again by anybody, so a premature confirmation is
// permanent content loss rather than a retry. `Promise.resolve(true)` and a bare
// `await provider.whenSynced` (which a timeout also satisfies) are both wrong in a
// way nothing would catch.
//
// What is used instead is a real SyncStep1 → SyncStep2 round trip, the mechanism
// `server/test/harness/net.mjs` uses, kept in `ProviderAck.ts` because `MuxRoom`
// needs the same guarantee. Anything short of that acknowledgement (a closed
// socket, a reconnect mid-flush, no reply before the deadline) returns false.
// y-websocket's own `synced` flag latches true after the first sync and says
// nothing about an update sent ten seconds later.
//
// `openHeadless` reports `synced` the same way: a timeout is not a sync, and a
// document whose sync could not be proven is handed back empty and unsynced so
// the caller retries instead of seeding into it.
//
// Pooling belongs to `RoomRegistry`, so the editing session and this port borrow
// the same `Y.Doc` per room from one map, and `insertIfEmpty`'s emptiness check
// asks of the one document the room has. A claim per handle, the connection
// released with the last one. This file's pooling tests are therefore assertions
// about the registry, made over real sockets against the real server process.
//
// No `obsidian` import.

import type * as Y from 'yjs';
import type * as awarenessProtocol from 'y-protocols/awareness';
import { WebsocketProvider } from 'y-websocket';

import type { DocHandle, DocPort } from './DocPort.ts';
import { ProviderAck } from './ProviderAck.ts';
import {
  RegistryDocPort, RoomRegistry, type RoomConnection, type RoomTransport,
} from './RoomRegistry.ts';

export interface ObsidianDocPortConfig {
  /** `ws://host:port`, no trailing slash. */
  serverUrl: string;
  serverKey: string;
  workspaceId: string;
  syncTimeoutMs?: number;
  flushTimeoutMs?: number;
}

// ============================================================ the legacy route

/**
 * One room, one socket.
 *
 * The document and the `Awareness` are handed in by `RoomRegistry`, which is what
 * lets the registry swap a live room between this route and the mux without the
 * editor's binding or the awareness field noticing. `WebsocketProvider` accepts
 * both, so nothing is added to it.
 */
class LegacyRoomConnection implements RoomConnection {
  private readonly provider: WebsocketProvider;

  /** The round trip, shared with `MuxRoom`. */
  private readonly ack: ProviderAck;

  private destroyed = false;

  constructor(
    room: string,
    doc: Y.Doc,
    awareness: awarenessProtocol.Awareness,
    config: ObsidianDocPortConfig,
  ) {
    this.provider = new WebsocketProvider(config.serverUrl, room, doc, {
      connect: true,
      params: { t: config.serverKey, w: config.workspaceId },
      disableBc: true,
      awareness,
    });
    this.ack = new ProviderAck(this.provider, doc);
  }

  get synced(): boolean {
    return this.provider.synced;
  }

  on(event: 'sync', handler: (isSynced: boolean) => void): void {
    this.provider.on(event, handler);
  }

  off(event: 'sync', handler: (isSynced: boolean) => void): void {
    this.provider.off(event, handler);
  }

  /** True only once the update round trip is acknowledged; see the header. */
  async flush(ms: number): Promise<boolean> {
    if (this.destroyed) return false;
    return this.ack.flush(ms);
  }

  /**
   * The provider and its acknowledgement, and nothing else.
   *
   * Not the document and not the awareness: both are the registry's, and both
   * outlive this object whenever a room is moved between routes. This relies on
   * y-websocket's `destroy()` never touching an `Awareness` it was handed.
   */
  destroy(): void {
    this.destroyed = true;
    this.ack.destroy();
    try {
      this.provider.destroy();
    } catch {
      /* already gone */
    }
  }
}

/**
 * `RoomTransport` over one `WebsocketProvider` per room.
 *
 * The compatibility route. Constructed by `main.ts` when the user has thrown the
 * compatibility lever, and swapped in by `RoomRegistry.switchTransport` when the
 * bridge concludes the server does not speak the multiplexed one. Note rooms are
 * on `MuxLink`, so without this swap an old server loses note sync entirely.
 */
export class LegacyRoomTransport implements RoomTransport {
  constructor(private readonly config: ObsidianDocPortConfig) {}

  open(
    room: string,
    doc: Y.Doc,
    awareness: awarenessProtocol.Awareness,
  ): RoomConnection {
    return new LegacyRoomConnection(room, doc, awareness, this.config);
  }
}

// ============================================================ ObsidianDocPort

/**
 * `DocPort` over the legacy route, with its own private registry.
 *
 * Private because this class is a self-contained compatibility object: `main.ts`
 * reaches the same connection through the shared registry, so that the session and
 * the queue borrow one document. Here the registry serves one consumer, which is
 * the degenerate case of the same rule and is what makes this file's real-socket
 * tests a proof about the registry rather than about a copy of it.
 */
export class ObsidianDocPort implements DocPort {
  private readonly registry: RoomRegistry;
  private readonly port: RegistryDocPort;

  constructor(config: ObsidianDocPortConfig) {
    this.registry = new RoomRegistry(new LegacyRoomTransport(config));
    this.port = new RegistryDocPort(this.registry, {
      syncTimeoutMs: config.syncTimeoutMs,
      flushTimeoutMs: config.flushTimeoutMs,
    });
  }

  openHeadless(room: string): Promise<{ text: string; synced: boolean; handle: DocHandle }> {
    return this.port.openHeadless(room);
  }

  insertIfEmpty(handle: DocHandle, text: string): Promise<boolean> {
    return this.port.insertIfEmpty(handle, text);
  }

  flush(handle: DocHandle): Promise<boolean> {
    return this.port.flush(handle);
  }

  close(handle: DocHandle): void {
    this.port.close(handle);
  }

  /** Tear every pooled connection down. Called from the plugin's `onunload`. */
  destroy(): void {
    this.port.destroy();
    this.registry.destroy();
  }
}
