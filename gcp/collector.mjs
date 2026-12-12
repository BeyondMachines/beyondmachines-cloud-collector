// GCP collector run. Uses REST calls with the function's own token from
// the metadata server. No Google client libraries.
import { loadCommonConfig } from '../common/config.mjs';
import { CollectorError } from '../common/errors.mjs';
import { getJson, readJson } from '../common/http.mjs';
import { isoSeconds } from '../common/manifest.mjs';
import { runCollector } from '../common/run.mjs';
import { enumerateGcp } from './enumerate.mjs';

export const METADATA = 'http://metadata.google.internal/computeMetadata/v1';
export const VERIFY_SCOPE = 'https://www.googleapis.com/auth/compute.readonly';
export const VERIFY_LIFETIME = '900s';

export function loadGcpConfig(env = process.env) {
  const common = loadCommonConfig(env);
  const config = {
    ...common,
    projectId: (env.GCP_PROJECT_ID || '').trim(),
    verifyServiceAccount: (env.BM_VERIFY_SERVICE_ACCOUNT || '').trim(),
    secretName: (env.BM_API_KEY_SECRET || '').trim(),
    apiKey: env.BM_API_KEY,
  };
  if (!common.dryRun && !config.verifyServiceAccount) {
    throw new CollectorError('config', 'BM_VERIFY_SERVICE_ACCOUNT is not set. It names the read-only service account the platform uses to check your resources.');
  }
  if (!common.dryRun && !config.secretName && !config.apiKey) {
    throw new CollectorError('config', 'No collector key configured. Set BM_API_KEY_SECRET to the Secret Manager secret, for example projects/my-project/secrets/bm-cloud-collector-api-key.');
  }
  return config;
}

// Calls Google APIs with the function's token. Registers every token
// with the logger so it can never be printed.
export function gcpClient({ fetchImpl = fetch, logger, now = () => Date.now() }) {
  let cached = null;

  async function token() {
    if (cached && cached.expiresAt - 60_000 > now()) return cached.value;
    let body;
    try {
      body = await getJson(fetchImpl, `${METADATA}/instance/service-accounts/default/token`, {
        headers: { 'Metadata-Flavor': 'Google' },
        what: 'The metadata server',
      });
    } catch (err) {
      throw new CollectorError('gcp_token', `Could not get a token from the metadata server (${err.message || err.name}). The collector must run inside Google Cloud.`);
    }
    logger?.addSecret(body.access_token);
    cached = { value: body.access_token, expiresAt: now() + (Number(body.expires_in) || 300) * 1000 };
    return cached.value;
  }

  async function request(method, url, body) {
    const res = await fetchImpl(url, {
      method,
      headers: { Authorization: `Bearer ${await token()}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    const json = await readJson(res);
    if (!res.ok) {
      const reason = json?.error?.message || json?.error?.status || '';
      const err = new CollectorError('gcp_api', `${new URL(url).hostname} answered HTTP ${res.status}${reason ? `: ${reason}` : ''}`);
      err.status = res.status;
      throw err;
    }
    return json;
  }

  return {
    token,
    get: (url) => request('GET', url),
    post: (url, body) => request('POST', url, body),
    async metadata(path) {
      const res = await fetchImpl(`${METADATA}/${path}`, { headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new CollectorError('gcp_metadata', `The metadata server answered HTTP ${res.status} for ${path}.`);
      return (await res.text()).trim();
    },
  };
}

export async function readGcpApiKey(client, config) {
  if (!config.secretName) return config.apiKey;
  const name = config.secretName.includes('/versions/') ? config.secretName : `${config.secretName}/versions/latest`;
  try {
    const res = await client.get(`https://secretmanager.googleapis.com/v1/${name}:access`);
    return Buffer.from(res?.payload?.data || '', 'base64').toString('utf8');
  } catch (err) {
    throw new CollectorError('api_key_unreadable', `Could not read the collector key from Secret Manager. ${err.message}. Check the secret name and that the function service account has roles/secretmanager.secretAccessor on it.`);
  }
}

export async function gcpProject(client, config) {
  const id = config.projectId || (await client.metadata('project/project-id'));
  return { id };
}

// A 15-minute compute.readonly token of the separate verify service account.
export async function gcpVerifyCredential(client, config) {
  const sa = encodeURIComponent(config.verifyServiceAccount);
  let res;
  try {
    res = await client.post(`https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${sa}:generateAccessToken`, {
      scope: [VERIFY_SCOPE],
      lifetime: VERIFY_LIFETIME,
    });
  } catch (err) {
    throw new CollectorError('verify_account', `Could not make a token for the verify service account. ${err.message}. Check BM_VERIFY_SERVICE_ACCOUNT and that the function service account has roles/iam.serviceAccountTokenCreator on it.`);
  }
  return { access_token: res.accessToken, expires_at: isoSeconds(res.expireTime) };
}

export async function runGcp({ env = process.env, fetchImpl = fetch, logger, now, sleep, randomUUID, pinnedKeys }) {
  const config = loadGcpConfig(env);
  const client = gcpClient({ fetchImpl, logger });
  return runCollector({
    provider: 'gcp',
    config,
    logger,
    fetchImpl,
    now,
    sleep,
    randomUUID,
    pinnedKeys,
    getApiKey: () => readGcpApiKey(client, config),
    getAccount: () => gcpProject(client, config),
    enumerate: async (account) => {
      try {
        return await enumerateGcp(client.get, { projectId: account.id, logger });
      } catch (err) {
        if (err instanceof CollectorError && err.status === 403) {
          throw new CollectorError('gcp_list_failed', `Listing Compute Engine resources was refused. ${err.message}. Check that the Compute Engine API is enabled and the function service account has the collector role.`);
        }
        throw err;
      }
    },
    getCredential: () => gcpVerifyCredential(client, config),
  });
}
