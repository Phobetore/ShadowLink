// server/snapshotHealth.js
// Whether each room's last snapshot write landed. `DocHub` records a failure in
// `lastPersistError` and no success ever clears it, so the answer is read from
// outside, at the one method every write but the shutdown flush goes through.

const RETRY_MS = 30_000;

export function watchSnapshots(hub, { retryMs = RETRY_MS } = {}) {
  /** docName → the error its last write failed with. */
  const failing = new Map();

  const failed = (docName, err) => {
    if (!failing.has(docName)) {
      console.error(`[snapshot] ${docName}: write failed: ${err?.message ?? err}`);
    }
    failing.set(docName, err);
  };

  const landed = (docName) => {
    if (failing.delete(docName)) console.log(`[snapshot] ${docName}: write recovered`);
  };

  const write = hub._writeSnapshot.bind(hub);
  hub._writeSnapshot = async (docName, doc) => {
    try {
      await write(docName, doc);
    } catch (err) {
      failed(docName, err);
      throw err;
    }
    landed(docName);
  };

  const flushAllSync = hub.flushAllSync.bind(hub);
  hub.flushAllSync = () => {
    const before = new Map(hub.lastPersistError);
    flushAllSync();
    for (const docName of hub.docs.keys()) {
      const err = hub.lastPersistError.get(docName);
      if (err !== before.get(docName)) failed(docName, err);
      else landed(docName);
    }
  };

  // Nothing else writes a quiet room again, so it would stay failed after the disk recovers.
  const retry = setInterval(() => {
    for (const docName of failing.keys()) void hub.flush(docName);
  }, retryMs);
  retry.unref();

  return {
    /** The answer for `/health`. It names no room and no path: the route takes no key. */
    health() {
      if (failing.size === 0) return { status: 200, body: '{"status":"ok"}' };
      const [error] = failing.values();
      return {
        status: 503,
        body: JSON.stringify({
          status: 'snapshot-write-failing',
          failingRooms: failing.size,
          error: error?.code ?? 'UNKNOWN',
        }),
      };
    },
    stop() { clearInterval(retry); },
  };
}
