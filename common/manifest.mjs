// Build, trim and validate the manifest sent to POST /cloud/manifests/.
// Validation follows the Manifest schema in openapi.yaml. The platform
// rejects unknown fields, so the collector checks everything first.
import { CollectorError } from './errors.mjs';
import { isIPv4, isPublicIPv4 } from './ip.mjs';
import { COLLECTOR_NAME, COLLECTOR_VERSION } from './version.mjs';

export const MAX_TARGETS = 500;
export const MAX_IPS_PER_TARGET = 16;
export const MAX_TAGS = 20;
export const MAX_TAG_VALUE = 128;
export const MAX_BODY_BYTES = 1024 * 1024;

export const RESOURCE_TYPES = new Set([
  'aws.ec2.instance',
  'aws.ec2.eip',
  'aws.ec2.eni',
  'aws.ec2.nat_gateway',
  'aws.elbv2.alb',
  'aws.elbv2.nlb',
  'aws.elb.classic',
  'aws.cloudfront.distribution',
  'aws.apigateway.api',
  'gcp.compute.instance',
  'gcp.compute.address',
  'gcp.compute.forwarding_rule',
  'gcp.run.service',
  'azure.network.public_ip',
  'azure.frontdoor.endpoint',
]);

const SHARED_EDGE = new Set([
  'aws.cloudfront.distribution',
  'aws.apigateway.api',
  'gcp.run.service',
  'azure.frontdoor.endpoint',
]);

const LOAD_BALANCERS = new Set([
  'aws.elbv2.alb',
  'aws.elbv2.nlb',
  'aws.elb.classic',
  'gcp.compute.forwarding_rule',
]);

const ACCOUNT_FIELD = {
  aws: 'aws_account_id',
  gcp: 'gcp_project_id',
  azure: 'azure_subscription_id',
};

const ACCOUNT_PATTERN = {
  aws_account_id: /^[0-9]{12}$/,
  gcp_project_id: /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/,
  azure_subscription_id: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const HOSTNAME = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/i;

// Provider-native hostname suffixes. Custom domains are refused by the
// platform, so the collector never sends them.
const NATIVE_HOSTNAME = {
  aws: /\.amazonaws\.com(\.cn)?$/i,
  gcp: /\.(run\.app|googleapis\.com|appspot\.com)$/i,
  azure: /\.(azure\.com|azurefd\.net|cloudapp\.net|azurewebsites\.net)$/i,
};

// ISO 8601 UTC, whole seconds: 2026-12-12T09:00:00Z
export function isoSeconds(date) {
  return new Date(date).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// Keep only the tag keys the user allowed. Values are cut to 128 chars.
export function filterTags(tags, tagKeys) {
  if (!tags || tagKeys === undefined || (Array.isArray(tagKeys) && tagKeys.length === 0)) return undefined;
  const out = {};
  const keys = Object.keys(tags).sort();
  for (const key of keys) {
    if (Object.keys(out).length >= MAX_TAGS) break;
    if (tagKeys !== '*' && !tagKeys.includes(key)) continue;
    if (key.startsWith('aws:') || key.startsWith('goog-')) continue; // provider system tags
    if (key.length === 0 || key.length > MAX_TAG_VALUE) continue;
    const value = tags[key];
    if (value === undefined || value === null) continue;
    out[key] = String(value).slice(0, MAX_TAG_VALUE);
  }
  return Object.keys(out).length ? out : undefined;
}

function compareTargets(a, b) {
  const groupA = LOAD_BALANCERS.has(a.resource_type) ? 0 : 1;
  const groupB = LOAD_BALANCERS.has(b.resource_type) ? 0 : 1;
  if (groupA !== groupB) return groupA - groupB;
  const timeA = a.createdAt ? Date.parse(a.createdAt) : Number.POSITIVE_INFINITY;
  const timeB = b.createdAt ? Date.parse(b.createdAt) : Number.POSITIVE_INFINITY;
  if (timeA !== timeB) return timeA - timeB;
  return a.resource_id < b.resource_id ? -1 : a.resource_id > b.resource_id ? 1 : 0;
}

// Turn the raw resources found by a provider into manifest targets:
//   - drop private, reserved and non-IPv4 addresses
//   - give each address to one resource only (load balancers first)
//   - drop resources left with no public address
//   - sort in a stable order: load balancers, then oldest, then by ID
//   - keep at most 500, and say how many were left out
export function prepareTargets(raw, { tagKeys = ['Name', 'name'], max = MAX_TARGETS } = {}) {
  const stats = { found: raw.length, privateIpsDropped: 0, sharedIpsDropped: 0, extraIpsDropped: 0, noPublicIp: 0, leftOut: 0 };
  const sorted = [...raw].sort(compareTargets);
  const claimed = new Set();
  const targets = [];

  for (const r of sorted) {
    const ips = [];
    for (const ip of r.public_ips || []) {
      if (!isPublicIPv4(ip)) {
        stats.privateIpsDropped += 1;
        continue;
      }
      if (claimed.has(ip)) {
        if (!ips.includes(ip)) stats.sharedIpsDropped += 1;
        continue;
      }
      claimed.add(ip);
      ips.push(ip);
    }
    if (ips.length > MAX_IPS_PER_TARGET) {
      stats.extraIpsDropped += ips.length - MAX_IPS_PER_TARGET;
      ips.length = MAX_IPS_PER_TARGET;
    }
    if (ips.length === 0 && !SHARED_EDGE.has(r.resource_type)) {
      stats.noPublicIp += 1;
      continue;
    }
    const target = {
      resource_id: r.resource_id,
      resource_type: r.resource_type,
      region: r.region,
    };
    if (r.hostname) target.hostname = r.hostname;
    target.public_ips = ips;
    const tags = filterTags(r.tags, tagKeys);
    if (tags) target.tags = tags;
    targets.push(target);
  }

  if (targets.length > max) {
    stats.leftOut = targets.length - max;
    targets.length = max;
  }
  return { targets, stats };
}

export function buildManifest({ provider, account, manifestClientId, collectedAt, targets, credentialJwe, credential }) {
  const manifest = {
    schema_version: '1',
    provider,
    account: { [ACCOUNT_FIELD[provider]]: String(account) },
    manifest_client_id: manifestClientId,
    collected_at: collectedAt,
    collector: { name: COLLECTOR_NAME, version: COLLECTOR_VERSION },
  };
  if (credentialJwe !== undefined) manifest.credential_jwe = credentialJwe;
  if (credential !== undefined) manifest.credential = credential;
  manifest.targets = targets;
  return manifest;
}

function unknownKeys(obj, allowed) {
  return Object.keys(obj).filter((k) => !allowed.includes(k));
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// Returns a list of problems. Empty list means valid.
export function manifestProblems(m) {
  const p = [];
  if (!isPlainObject(m)) return ['manifest is not an object'];

  const top = ['schema_version', 'provider', 'account', 'manifest_client_id', 'collected_at', 'collector', 'credential_jwe', 'credential', 'targets'];
  for (const k of unknownKeys(m, top)) p.push(`unknown field: ${k}`);

  if (m.schema_version !== '1') p.push('schema_version must be "1"');
  if (!['aws', 'gcp', 'azure'].includes(m.provider)) p.push('provider must be aws, gcp or azure');

  if (!isPlainObject(m.account)) {
    p.push('account must be an object');
  } else {
    const keys = Object.keys(m.account);
    const expected = ACCOUNT_FIELD[m.provider];
    if (keys.length !== 1 || keys[0] !== expected) {
      p.push(`account must have exactly one key: ${expected}`);
    } else if (typeof m.account[expected] !== 'string' || !ACCOUNT_PATTERN[expected].test(m.account[expected])) {
      p.push(`account.${expected} has the wrong format`);
    }
  }

  if (typeof m.manifest_client_id !== 'string' || !UUID.test(m.manifest_client_id)) p.push('manifest_client_id must be a UUID');
  if (typeof m.collected_at !== 'string' || !DATE_TIME.test(m.collected_at) || Number.isNaN(Date.parse(m.collected_at))) {
    p.push('collected_at must be an ISO 8601 date-time');
  }

  if (m.collector !== undefined) {
    if (!isPlainObject(m.collector)) {
      p.push('collector must be an object');
    } else {
      for (const k of unknownKeys(m.collector, ['name', 'version'])) p.push(`unknown field: collector.${k}`);
      if (m.collector.name !== undefined && (typeof m.collector.name !== 'string' || m.collector.name.length > 64)) p.push('collector.name is too long');
      if (m.collector.version !== undefined && (typeof m.collector.version !== 'string' || m.collector.version.length > 32)) p.push('collector.version is too long');
    }
  }

  const hasJwe = m.credential_jwe !== undefined;
  const hasPlain = m.credential !== undefined;
  if (hasJwe === hasPlain) p.push('exactly one of credential_jwe and credential is required');
  if (hasJwe && (typeof m.credential_jwe !== 'string' || m.credential_jwe.length > 16384 || m.credential_jwe.split('.').length !== 5)) {
    p.push('credential_jwe must be a JWE in compact form, at most 16384 characters');
  }
  if (hasPlain) p.push(...credentialProblems(m.credential));

  if (!Array.isArray(m.targets)) {
    p.push('targets must be a list');
  } else {
    if (m.targets.length > MAX_TARGETS) p.push(`at most ${MAX_TARGETS} targets`);
    m.targets.forEach((t, i) => p.push(...targetProblems(t, i, m.provider)));
  }
  return p;
}

function credentialProblems(c) {
  const p = [];
  if (!isPlainObject(c)) return ['credential must be an object'];
  const limits = { access_key_id: 128, secret_access_key: 128, session_token: 4096, access_token: 4096, expires_at: 64 };
  for (const k of unknownKeys(c, Object.keys(limits))) p.push(`unknown field: credential.${k}`);
  for (const [k, max] of Object.entries(limits)) {
    if (c[k] !== undefined && (typeof c[k] !== 'string' || c[k].length > max)) p.push(`credential.${k} is not a string of at most ${max} characters`);
  }
  if (typeof c.expires_at !== 'string' || !DATE_TIME.test(c.expires_at)) p.push('credential.expires_at is required');
  return p;
}

function targetProblems(t, i, provider) {
  const p = [];
  const at = `targets[${i}]`;
  if (!isPlainObject(t)) return [`${at} is not an object`];
  for (const k of unknownKeys(t, ['resource_id', 'resource_type', 'region', 'hostname', 'public_ips', 'tags'])) p.push(`unknown field: ${at}.${k}`);
  if (typeof t.resource_id !== 'string' || t.resource_id.length === 0 || t.resource_id.length > 512) p.push(`${at}.resource_id must be 1 to 512 characters`);
  if (!RESOURCE_TYPES.has(t.resource_type)) p.push(`${at}.resource_type is not a known type`);
  else if (!t.resource_type.startsWith(`${provider}.`)) p.push(`${at}.resource_type does not match the provider`);
  if (typeof t.region !== 'string' || t.region.length === 0 || t.region.length > 32) p.push(`${at}.region must be 1 to 32 characters`);
  if (t.hostname !== undefined) {
    if (typeof t.hostname !== 'string' || !HOSTNAME.test(t.hostname)) p.push(`${at}.hostname is not a valid host name`);
    else if (NATIVE_HOSTNAME[provider] && !NATIVE_HOSTNAME[provider].test(t.hostname)) p.push(`${at}.hostname is not a provider host name`);
  }
  if (!Array.isArray(t.public_ips)) {
    p.push(`${at}.public_ips must be a list`);
  } else {
    if (t.public_ips.length > MAX_IPS_PER_TARGET) p.push(`${at}.public_ips has more than ${MAX_IPS_PER_TARGET} addresses`);
    if (new Set(t.public_ips).size !== t.public_ips.length) p.push(`${at}.public_ips has duplicates`);
    for (const ip of t.public_ips) {
      if (!isIPv4(ip)) p.push(`${at}.public_ips has a value that is not IPv4`);
      else if (!isPublicIPv4(ip)) p.push(`${at}.public_ips has a private or reserved address: ${ip}`);
    }
    if (t.public_ips.length === 0 && !SHARED_EDGE.has(t.resource_type)) p.push(`${at}.public_ips is empty`);
  }
  if (t.tags !== undefined) {
    if (!isPlainObject(t.tags)) {
      p.push(`${at}.tags must be an object`);
    } else {
      if (Object.keys(t.tags).length > MAX_TAGS) p.push(`${at}.tags has more than ${MAX_TAGS} entries`);
      for (const v of Object.values(t.tags)) {
        if (typeof v !== 'string' || v.length > MAX_TAG_VALUE) p.push(`${at}.tags values must be strings of at most ${MAX_TAG_VALUE} characters`);
      }
    }
  }
  return p;
}

export function validateManifest(m) {
  const problems = manifestProblems(m);
  if (problems.length) {
    throw new CollectorError('invalid_manifest', `The manifest failed local checks (${problems.length} problems). Nothing was sent.`, problems);
  }
  const size = Buffer.byteLength(JSON.stringify(m), 'utf8');
  if (size > MAX_BODY_BYTES) {
    throw new CollectorError('invalid_manifest', `The manifest is ${size} bytes, over the 1 MB limit. Nothing was sent. Use BM_TAGS=none or BM_REGIONS to make it smaller.`);
  }
  return m;
}
