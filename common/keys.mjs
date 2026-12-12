// Decide how the cloud credential travels: encrypted (JWE) or, only while
// the platform says so, plaintext over HTTPS.
//
// The platform decides. The collector never chooses plaintext on its own:
//   - keys call works, a "current" key exists  -> encrypt to it
//     (no current key: the newest "next" key)
//   - keys call works, no keys, plaintext_allowed true -> plaintext
//   - keys call works, anything else             -> stop with an error
//   - keys call fails with a network error       -> pinned key, else stop
//   - keys call fails any other way              -> stop with an error
import { readFileSync } from 'node:fs';
import { CollectorError } from './errors.mjs';
import { getJson } from './http.mjs';
import { importRsaPublicJwk } from './jwe.mjs';

export function loadPinnedKeys() {
  const url = new URL('./keys.pinned.json', import.meta.url);
  return JSON.parse(readFileSync(url, 'utf8'));
}

// The "current" key; with none, the newest "next" key (the platform lists
// keys newest first). A key set with only "retiring" keys is an error.
function currentKey(keySet) {
  const keys = (keySet?.keys || []).filter(Boolean);
  const key = keys.find((k) => k.status === 'current') || keys.find((k) => k.status === 'next');
  if (key) importRsaPublicJwk(key); // throws if unusable
  return key || null;
}

function isNetworkError(err) {
  if (err instanceof CollectorError) return false;
  return err?.name === 'TypeError' || err?.name === 'AbortError' || err?.name === 'TimeoutError';
}

// Returns { mode: 'jwe', key, source } or { mode: 'plaintext' }.
export async function resolveEncryption({ apiUrl, fetchImpl = fetch, logger, pinned = loadPinnedKeys() }) {
  let keySet;
  try {
    keySet = await getJson(fetchImpl, `${apiUrl}/cloud/keys/`, { what: 'The key endpoint' });
  } catch (err) {
    if (!isNetworkError(err)) {
      throw new CollectorError(
        'keys_unavailable',
        `Could not read the platform encryption keys. ${err.message}. Nothing was sent.`,
      );
    }
    const key = currentKey(pinned);
    if (!key) {
      throw new CollectorError(
        'keys_unavailable',
        'Could not reach the platform to read its encryption keys, and this release has no pinned key. Nothing was sent. Check outbound HTTPS access and run again.',
      );
    }
    logger?.warn('key endpoint unreachable, using the key pinned in this release', { kid: key.kid });
    return { mode: 'jwe', key, source: 'pinned' };
  }

  if (!keySet || !Array.isArray(keySet.keys) || typeof keySet.plaintext_allowed !== 'boolean') {
    throw new CollectorError('keys_unavailable', 'The platform key endpoint gave an answer the collector does not understand. Nothing was sent. Update the collector.');
  }

  const key = currentKey(keySet);
  if (key) return { mode: 'jwe', key, source: 'live' };

  if (keySet.keys.length === 0 && keySet.plaintext_allowed === true) {
    logger?.warn('platform has no encryption key yet, credential sent over HTTPS only');
    return { mode: 'plaintext' };
  }

  throw new CollectorError(
    'no_usable_key',
    'The platform publishes no current encryption key and does not allow plaintext. Nothing was sent. Run again later or update the collector.',
  );
}
