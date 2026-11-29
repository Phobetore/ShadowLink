// server/index.js
import { createServer } from 'node:http';
import { mkdirSync } from 'node:fs';
import { WebSocketServer } from 'ws';
import { loadConfig } from './config.js';
import { Auth } from './auth.js';
import { DocHub } from './DocHub.js';
import { watchSnapshots } from './snapshotHealth.js';
import { authorizeUpgrade } from './upgradeAuth.js';
import { attachMux, MAX_FRAME_BYTES, MUX_DOC_ID } from './mux.js';
import { BlobStore } from './blobStore.js';
import { createBlobRoutes } from './blobRoutes.js';

const config = loadConfig();
mkdirSync(config.persistenceDir, { recursive: true });

const auth = new Auth(config.persistenceDir);
await auth.bootstrap(`ws://0.0.0.0:${config.port}`);

console.log('\n========================================');
console.log('  SHADOWLINK SERVER (P0 — text sync)');
console.log('========================================');
console.log(`  Port:       ${config.port}`);
console.log(`  Creds file: ${config.persistenceDir}/SHADOWLINK_ADMIN_CREDS.txt`);
console.log('========================================\n');

const docHub = new DocHub(config.persistenceDir);
const snapshots = watchSnapshots(docHub);

// The content-addressed attachment store. It shares this process and this port
// with the relay, and nothing else: it never calls into `DocHub`.
const blobStore = new BlobStore(config.persistenceDir, {
  maxFileBytes: config.maxFileSizeMb * 1024 * 1024,
  maxTotalBytes: config.maxTotalStorageGb * 1024 * 1024 * 1024,
  incompleteUploadTtlHours: config.incompleteUploadTtlHours,
});
await blobStore.start();

const blobRoutes = createBlobRoutes({
  store: blobStore,
  isValidKey: (key) => auth.validateServerKey(key),
  maxConcurrency: config.maxBlobConcurrency,
});

const httpServer = createServer((req, res) => {
  if (req.url === '/health') {
    const { status, body } = snapshots.health();
    res.writeHead(status, { 'content-type': 'application/json' }).end(body);
  } else if (!blobRoutes.handle(req, res)) {
    res.writeHead(404).end();
  }
});

const muxWss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
// The per-room route keeps ws's own limit: its client sends a note's whole state in one
// message and cannot tell a refusal from a dropped connection, so it would resend for ever.
const roomWss = new WebSocketServer({ noServer: true });

httpServer.on('upgrade', (req, socket, head) => {
  const result = authorizeUpgrade(req.url, (key) => auth.validateServerKey(key));
  if (!result.ok) {
    socket.write(`HTTP/1.1 ${result.code} Unauthorized\r\n\r\n`);
    socket.destroy();
    return;
  }
  const wss = result.docId === MUX_DOC_ID ? muxWss : roomWss;
  wss.handleUpgrade(req, socket, head, (ws) => {
    // `_mux` matches the upgrade's `DOC_RE`, so this route needs no grammar change
    // and a client that never names it takes the branch below unaffected. The
    // socket is authenticated once, here, by the check every other socket faces,
    // and `result.workspaceId` is the only workspace its frames can reach.
    if (result.docId === MUX_DOC_ID) {
      attachMux(ws, { hub: docHub, workspaceId: result.workspaceId });
      return;
    }
    docHub.handleConnection(ws, result.docName);
  });
});

process.on('uncaughtException', (err) => console.error('[uncaughtException]', err));
process.on('unhandledRejection', (err) => console.error('[unhandledRejection]', err));

// DocHub writes snapshots on a trailing debounce, so an orderly shutdown must
// write the tail of the window before the process goes. Synchronous, and still
// temp-file-then-rename, so an interrupted shutdown cannot leave a truncated
// snapshot behind.
let shuttingDown = false;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      docHub.flushAllSync();
    } catch (err) {
      console.error('[shutdown] snapshot flush failed', err);
    }
    // A partial upload needs nothing written on the way out: it is already on
    // disk, keyed by its content hash, and resumes from a HEAD ?partial=1.
    blobStore.stop();
    process.exit(0);
  });
}

httpServer.listen(config.port, () => {
  console.log(`ShadowLink server listening on ws://0.0.0.0:${config.port}`);
});
