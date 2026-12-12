// Small fetch helpers with timeouts. Uses the global fetch of Node 22.
import { CollectorError } from './errors.mjs';

export async function readJson(res) {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// GET a JSON document. Throws CollectorError on HTTP errors, and lets
// network errors (TypeError from fetch, timeouts) through unchanged.
export async function getJson(fetchImpl, url, { headers = {}, timeoutMs = 30000, what = url } = {}) {
  const res = await fetchImpl(url, { method: 'GET', headers, signal: AbortSignal.timeout(timeoutMs) });
  const body = await readJson(res);
  if (!res.ok) {
    const reason = body?.error?.message || body?.message || body?.error || '';
    throw new CollectorError('http_error', `${what} answered HTTP ${res.status}${reason ? `: ${reason}` : ''}`);
  }
  return body;
}
