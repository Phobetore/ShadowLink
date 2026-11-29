// server/upgradeAuth.js
// Validates a WebSocket upgrade before any document data flows.
// URL shape: ws://host/<docId>?t=<SERVER_KEY>&w=<workspaceId>
// The docId is the single path segment (the room name); workspaceId travels as a
// query param so the URL needs no multi-segment path, whatever y-websocket does
// to the room name. Both ids are charset-validated so they are safe to use as
// snapshot filenames.

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const DOC_RE = /^[A-Za-z0-9_-]{1,300}$/;

/**
 * Is `docId` a name this server will relay, and therefore a name it will use as
 * a path segment under the snapshot directory?
 *
 * Exported because the mux (`server/mux.js`) asks the same question per frame:
 * a mux socket authenticates once and then names a room in every frame, whereas
 * the per-room route checks the docId once at upgrade. One predicate for both
 * keeps the mux from drifting looser; `mux.test.js` cross-checks the two call
 * sites on the same strings.
 */
export function isValidDocId(docId) {
  return typeof docId === 'string' && DOC_RE.test(docId);
}

/** The same question for a workspace id, which is the other half of a docName. */
export function isValidWorkspaceId(workspaceId) {
  return typeof workspaceId === 'string' && ID_RE.test(workspaceId);
}

export function authorizeUpgrade(rawUrl, isValidKey) {
  if (rawUrl == null) return { ok: false, code: 400 };
  let url;
  try {
    url = new URL(rawUrl, 'http://placeholder');
  } catch {
    return { ok: false, code: 400 };
  }
  const token = url.searchParams.get('t') ?? '';
  if (!isValidKey(token)) return { ok: false, code: 401 };

  const workspaceId = url.searchParams.get('w') ?? '';
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts.length !== 1) return { ok: false, code: 400 };

  const docId = parts[0];
  if (!isValidWorkspaceId(workspaceId) || !isValidDocId(docId)) return { ok: false, code: 400 };

  return { ok: true, workspaceId, docId, docName: `${workspaceId}/${docId}` };
}
