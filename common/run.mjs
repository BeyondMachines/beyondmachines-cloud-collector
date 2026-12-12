// The provider-neutral collector run:
//   1. read the collector key
//   2. ask the platform how to protect the credential (keys endpoint)
//   3. find the account and its public resources
//   4. make the short-lived read-only credential
//   5. build, check, encrypt and send the manifest
//   6. log the answer
// Providers supply getApiKey, getAccount, enumerate and getCredential.
import { randomUUID as nodeRandomUUID } from 'node:crypto';
import { CollectorError } from './errors.mjs';
import { encryptCredential } from './jwe.mjs';
import { resolveEncryption } from './keys.mjs';
import { buildManifest, isoSeconds, prepareTargets, validateManifest } from './manifest.mjs';
import { handleResponse, submitManifest } from './submit.mjs';
import { COLLECTOR_VERSION } from './version.mjs';

export async function runCollector({
  provider,
  config,
  logger,
  getApiKey,
  getAccount,
  enumerate,
  getCredential,
  fetchImpl = fetch,
  now = () => new Date(),
  sleep,
  randomUUID = nodeRandomUUID,
  pinnedKeys,
}) {
  logger.info('collector started', { provider, version: COLLECTOR_VERSION, api_url: config.apiUrl, dry_run: config.dryRun });

  let apiKey;
  let encryption;
  if (!config.dryRun) {
    apiKey = await getApiKey();
    if (typeof apiKey !== 'string' || apiKey.trim() === '' || /\s/.test(apiKey.trim())) {
      throw new CollectorError('config', 'The stored collector key is empty or malformed. Store the key exactly as the platform showed it.');
    }
    apiKey = apiKey.trim();
    logger.addSecret(apiKey);
    encryption = await resolveEncryption({ apiUrl: config.apiUrl, fetchImpl, logger, pinned: pinnedKeys });
  }

  const account = await getAccount();
  logger.info('account found', { account: account.id });

  const raw = await enumerate(account);
  const { targets, stats } = prepareTargets(raw, { tagKeys: config.tagKeys });
  logger.info('resources listed', { targets: targets.length, ...stats });
  if (stats.leftOut > 0) {
    logger.warn('over 500 resources, some left out of the manifest', { left_out: stats.leftOut });
  }

  if (config.dryRun) {
    for (const t of targets) {
      logger.info('target', { resource_id: t.resource_id, resource_type: t.resource_type, region: t.region, public_ips: t.public_ips.length });
    }
    logger.info('dry run, nothing sent', { targets: targets.length });
    return { outcome: 'dry_run', targets: targets.length };
  }

  const collectedAt = isoSeconds(now());
  const credential = await getCredential();
  logger.addSecret(credential);
  logger.info('cloud credential created', { expires_at: credential.expires_at });

  const makeBody = () => {
    const manifestClientId = randomUUID();
    const common = { provider, account: account.id, manifestClientId, collectedAt, targets };
    const manifest = encryption.mode === 'jwe'
      ? buildManifest({ ...common, credentialJwe: encryptCredential({ jwk: encryption.key, provider, account: account.id, manifestClientId, collectedAt, credential }) })
      : buildManifest({ ...common, credential });
    return validateManifest(manifest);
  };

  // Check once before the first network call, so a bad manifest never leaves.
  makeBody();
  logger.info('sending manifest', {
    targets: targets.length,
    encrypted: encryption.mode === 'jwe',
    kid: encryption.key?.kid ?? null,
    collected_at: collectedAt,
  });

  const res = await submitManifest({ apiUrl: config.apiUrl, apiKey, makeBody, fetchImpl, logger, sleep });
  const result = handleResponse(res, logger);
  return { ...result, targets: targets.length };
}

// Log a failure without secrets. Returns a short object safe to return
// from a function handler.
export function logFailure(logger, err) {
  if (err instanceof CollectorError) {
    logger.error('collector failed', { code: err.code, message: err.message, details: err.details?.slice(0, 50) });
    return { outcome: 'error', code: err.code, message: logger.scrub(err.message) };
  }
  logger.error('collector failed', { code: 'internal', error: err?.name || 'Error', message: err?.message || String(err) });
  return { outcome: 'error', code: 'internal', message: logger.scrub(err?.message || 'internal error') };
}
