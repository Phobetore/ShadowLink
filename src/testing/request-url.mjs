// src/testing/request-url.mjs
// Obsidian's `requestUrl` over Node's `fetch`, so the blob port can be tested against
// the real routes. Not shipped.
//
// It keeps what the desktop implementation does to a caller: a body that is not a
// string or an ArrayBuffer is dropped, a status of 400 or more rejects unless
// `throw` is false, header names come back in lower case, and nothing can cancel a
// request. It cannot express CORS or the HTTP cache: those need the real application.

/**
 * @param {{ url: string, method?: string, contentType?: string,
 *   headers?: Record<string, string>, body?: unknown, throw?: boolean }} param
 * @returns {Promise<{ status: number, headers: Record<string, string>, arrayBuffer: ArrayBuffer }>}
 */
export async function nodeRequestUrl(param) {
  const { url, method = 'GET', contentType, headers = {}, body } = param;
  const res = await fetch(url, {
    method,
    headers: contentType === undefined ? headers : { 'content-type': contentType, ...headers },
    body: typeof body === 'string' || body instanceof ArrayBuffer ? body : undefined,
  });
  const arrayBuffer = await res.arrayBuffer();
  if (param.throw !== false && res.status >= 400) {
    throw new Error(`Request failed, status ${res.status}`);
  }
  return { status: res.status, headers: Object.fromEntries(res.headers), arrayBuffer };
}
