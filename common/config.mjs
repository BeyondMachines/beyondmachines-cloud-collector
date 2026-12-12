// Settings shared by every provider, read from environment variables.
import { CollectorError } from './errors.mjs';

export const DEFAULT_API_URL = 'https://beyondmachines.net/api/v1';

export function loadCommonConfig(env = process.env) {
  const apiUrl = (env.BM_API_URL || DEFAULT_API_URL).trim().replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(apiUrl);
  } catch {
    throw new CollectorError('config', `BM_API_URL is not a valid URL: ${apiUrl}`);
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
  if (parsed.protocol !== 'https:' && !(local && parsed.protocol === 'http:')) {
    throw new CollectorError('config', 'BM_API_URL must use https.');
  }
  return {
    apiUrl,
    tagKeys: parseTagKeys(env.BM_TAGS),
    dryRun: /^(1|true|yes)$/i.test(env.BM_DRY_RUN || ''),
  };
}

// BM_TAGS controls which resource tags (AWS) or labels (GCP) are sent.
//   unset    -> only "Name" (AWS) / "name" (GCP)
//   "none"   -> no tags
//   "*"      -> all tags, up to 20 per resource
//   "a,b,c"  -> only these keys
export function parseTagKeys(value) {
  if (value === undefined) return ['Name', 'name'];
  const v = value.trim();
  if (v === '' || v.toLowerCase() === 'none') return [];
  if (v === '*') return '*';
  return v.split(',').map((s) => s.trim()).filter(Boolean);
}

export function parseList(value) {
  if (!value) return [];
  return value.split(',').map((s) => s.trim()).filter(Boolean);
}
