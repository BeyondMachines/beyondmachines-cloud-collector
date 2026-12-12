// AWS collector run. Talks to AWS only through `api` (see enumerate.mjs).
import { loadCommonConfig, parseList } from '../common/config.mjs';
import { CollectorError } from '../common/errors.mjs';
import { isoSeconds } from '../common/manifest.mjs';
import { runCollector } from '../common/run.mjs';
import { enumerateAws } from './enumerate.mjs';

export const VERIFY_SESSION_NAME = 'bm-verify';
export const VERIFY_DURATION_SECONDS = 900;

export function loadAwsConfig(env = process.env) {
  const common = loadCommonConfig(env);
  const config = {
    ...common,
    regions: parseList(env.BM_REGIONS),
    verifyRoleArn: (env.BM_VERIFY_ROLE_ARN || '').trim(),
    secretArn: (env.BM_API_KEY_SECRET_ARN || '').trim(),
    parameterName: (env.BM_API_KEY_PARAMETER || '').trim(),
    apiKey: env.BM_API_KEY,
  };
  if (!common.dryRun && !config.verifyRoleArn) {
    throw new CollectorError('config', 'BM_VERIFY_ROLE_ARN is not set. It names the read-only role the platform uses to check your resources.');
  }
  if (!common.dryRun && !config.secretArn && !config.parameterName && !config.apiKey) {
    throw new CollectorError('config', 'No collector key configured. Set BM_API_KEY_SECRET_ARN (Secrets Manager) or BM_API_KEY_PARAMETER (SSM Parameter Store).');
  }
  return config;
}

// Read the collector key from Secrets Manager or SSM Parameter Store.
// BM_API_KEY (plain environment variable) exists for local testing only.
export async function readAwsApiKey(api, config) {
  try {
    if (config.secretArn) {
      const res = await api.call('secretsmanager', 'GetSecretValue', { SecretId: config.secretArn });
      return res.SecretString;
    }
    if (config.parameterName) {
      const res = await api.call('ssm', 'GetParameter', { Name: config.parameterName, WithDecryption: true });
      return res.Parameter?.Value;
    }
  } catch (err) {
    throw new CollectorError('api_key_unreadable', `Could not read the collector key (${err?.name || 'Error'}). Check that the secret exists and the collector role may read it.`);
  }
  return config.apiKey;
}

export async function awsAccount(api) {
  const id = await api.call('sts', 'GetCallerIdentity', {});
  const partition = String(id.Arn || 'arn:aws:').split(':')[1] || 'aws';
  return { id: String(id.Account), partition };
}

// Assume the separate read-only verify role for 15 minutes.
export async function awsVerifyCredential(api, config) {
  let res;
  try {
    res = await api.call('sts', 'AssumeRole', {
      RoleArn: config.verifyRoleArn,
      RoleSessionName: VERIFY_SESSION_NAME,
      DurationSeconds: VERIFY_DURATION_SECONDS,
    });
  } catch (err) {
    throw new CollectorError('verify_role', `Could not assume the verify role (${err?.name || 'Error'}). Check BM_VERIFY_ROLE_ARN and that the role trusts the collector role.`);
  }
  const c = res.Credentials || {};
  return {
    access_key_id: c.AccessKeyId,
    secret_access_key: c.SecretAccessKey,
    session_token: c.SessionToken,
    expires_at: isoSeconds(c.Expiration),
  };
}

export async function runAws({ env = process.env, api, logger, fetchImpl, now, sleep, randomUUID, pinnedKeys }) {
  const config = loadAwsConfig(env);
  return runCollector({
    provider: 'aws',
    config,
    logger,
    fetchImpl,
    now,
    sleep,
    randomUUID,
    pinnedKeys,
    getApiKey: () => readAwsApiKey(api, config),
    getAccount: () => awsAccount(api),
    enumerate: (account) => enumerateAws(api, { accountId: account.id, partition: account.partition, regions: config.regions, logger }),
    getCredential: () => awsVerifyCredential(api, config),
  });
}
