// Send the manifest and turn the platform's answer into log lines or a
// clear error.
import { CollectorError } from './errors.mjs';
import { readJson } from './http.mjs';

export const RETRY_DELAYS_MS = [10_000, 30_000]; // used when there is no Retry-After
export const RETRY_BUDGET_MS = 110_000; // all waiting stays under 2 minutes
const POST_TIMEOUT_MS = 60_000;

export function parseRetryAfter(value, nowMs) {
  if (value === null || value === undefined || value === '') return null;
  if (/^\d+$/.test(String(value).trim())) return Number(value) * 1000;
  const at = Date.parse(value);
  if (Number.isNaN(at)) return null;
  return Math.max(0, at - nowMs);
}

function retryable(status) {
  return status === 429 || (status >= 500 && status <= 599);
}

function serverMessage(body) {
  if (!body) return '';
  return body.message || (Array.isArray(body.details) ? body.details.join('; ') : '') || body.error || '';
}

// makeBody() is called for every attempt. Each attempt gets a fresh
// manifest_client_id (and a fresh JWE bound to it), because the platform
// rejects a manifest_client_id it has seen before.
export async function submitManifest({
  apiUrl,
  apiKey,
  makeBody,
  fetchImpl = fetch,
  logger,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  nowMs = () => Date.now(),
  retryDelays = RETRY_DELAYS_MS,
  budgetMs = RETRY_BUDGET_MS,
}) {
  const url = `${apiUrl}/cloud/manifests/`;
  let waited = 0;
  for (let attempt = 0; ; attempt += 1) {
    const body = makeBody();
    let res;
    let networkError = null;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(POST_TIMEOUT_MS),
      });
    } catch (err) {
      networkError = err;
    }

    const status = res?.status;
    const canRetry = networkError || retryable(status);
    if (!canRetry) {
      return { status, body: await readJson(res), headers: res.headers };
    }

    const parsedBody = res ? await readJson(res) : null;
    if (attempt >= retryDelays.length) {
      if (networkError) {
        throw new CollectorError('network', `Could not reach the platform after ${attempt + 1} attempts (${networkError.name}). Check outbound HTTPS access and run again.`);
      }
      return { status, body: parsedBody, headers: res.headers };
    }

    const fromHeader = res ? parseRetryAfter(res.headers.get('retry-after'), nowMs()) : null;
    const delay = fromHeader ?? retryDelays[attempt];
    if (waited + delay > budgetMs) {
      if (networkError) {
        throw new CollectorError('network', `Could not reach the platform (${networkError.name}). Check outbound HTTPS access and run again.`);
      }
      const seconds = Math.ceil(delay / 1000);
      throw new CollectorError(
        status === 429 ? 'rate_limited' : 'server_error',
        `The platform answered HTTP ${status} and asked to wait ${seconds} seconds, which is longer than this run waits. Run the collector again later.${serverMessage(parsedBody) ? ` Platform message: ${serverMessage(parsedBody)}` : ''}`,
      );
    }
    logger?.warn('platform busy, retrying', {
      attempt: attempt + 1,
      http_status: status ?? null,
      network_error: networkError ? networkError.name : null,
      wait_seconds: Math.round(delay / 1000),
    });
    waited += delay;
    await sleep(delay);
  }
}

const BAD_REQUEST_HELP = {
  manifest_stale: 'The manifest reached the platform more than 15 minutes after it was collected, or the clock is wrong. Run the collector again. It collects a new credential each run.',
  encryption_required: 'The platform now requires an encrypted credential. Run the collector again. If this repeats, update the collector to the latest release.',
  unknown_key: 'The platform no longer accepts the encryption key this collector used. Update the collector to the latest release.',
  bad_envelope: 'The platform could not decrypt the credential, or its header did not match the manifest. Update the collector to the latest release. If this repeats, contact BeyondMachines support.',
  replayed: 'The platform has already seen this manifest ID. Run the collector again.',
  invalid: 'The platform refused the manifest format. Update the collector to the latest release.',
};

const REJECTED_HELP = {
  account_mismatch: 'The credential belongs to a different cloud account than the manifest names. Check that the collector runs in the account registered in the platform.',
  credential_invalid: 'The platform could not use the cloud credential. Check that the verify role (AWS) or verify service account (GCP) exists and is unchanged.',
  credential_expired: 'The cloud credential expired before the platform used it. Run the collector again.',
  permission_denied: 'The cloud credential lacks a permission the platform needs. Check the verify role or service account permissions against docs/permissions.md.',
};

const MAX_REJECTED_LINES = 50;

// Returns { outcome, ... } for a successful run. Throws CollectorError otherwise.
export function handleResponse({ status, body, headers }, logger) {
  const msg = serverMessage(body);

  if (status >= 200 && status < 300) {
    const rejected = Array.isArray(body?.rejected) ? body.rejected : [];
    rejected.slice(0, MAX_REJECTED_LINES).forEach((r) => {
      logger?.warn('resource rejected', { resource_id: r.resource_id, reason: r.reason });
    });
    if (rejected.length > MAX_REJECTED_LINES) {
      logger?.warn('more resources rejected', { not_listed: rejected.length - MAX_REJECTED_LINES });
    }
    const summary = {
      manifest_id: body?.manifest_id ?? null,
      status: body?.status ?? null,
      accepted: body?.accepted ?? null,
      rejected: rejected.length,
      scan_status: body?.scan?.status ?? null,
      scan_task_id: body?.scan?.task_id ?? null,
      resources_scanned: body?.scan?.resources_scanned ?? null,
      over_limit: body?.scan?.over_limit ?? null,
      location: headers?.get?.('location') ?? null,
    };
    if (body?.status === 'rejected') {
      logger?.error('manifest rejected', { ...summary, error: body?.error ?? null });
      const help = REJECTED_HELP[body?.error] || 'The platform rejected the manifest as a whole.';
      throw new CollectorError(`rejected_${body?.error || 'unknown'}`, help);
    }
    logger?.info('manifest submitted', summary);
    return { outcome: body?.status || 'submitted', ...summary };
  }

  if (status === 409 && body?.error === 'already_scanned') {
    logger?.info('already scanned this week, nothing to do', {
      message: body.message ?? null,
      last_scan_started_at: body.last_scan_started_at ?? null,
      next_scan_allowed_at: body.next_scan_allowed_at ?? null,
    });
    return { outcome: 'already_scanned', next_scan_allowed_at: body.next_scan_allowed_at ?? null };
  }

  if (status === 400) {
    const code = body?.error || 'invalid';
    const help = BAD_REQUEST_HELP[code] || 'The platform refused the manifest.';
    throw new CollectorError(code, `${help}${msg && msg !== code ? ` Platform message: ${msg}` : ''}`, body?.details || []);
  }
  if (status === 401) {
    throw new CollectorError('unauthorized', `The collector key was refused: it is missing, unknown, expired or revoked. Create a new collector key in the platform and update the stored secret.${msg ? ` Platform message: ${msg}` : ''}`);
  }
  if (status === 403) {
    throw new CollectorError('forbidden', `The platform refused this cloud account. Register the account in the platform, check it is not paused, and check that your plan includes extra IP addresses.${msg ? ` Platform message: ${msg}` : ''}`);
  }
  if (status === 413) {
    throw new CollectorError('too_large', 'The manifest is over 1 MB or has more than 500 targets. Use BM_TAGS=none or BM_REGIONS to make it smaller.');
  }
  if (status === 429) {
    throw new CollectorError('rate_limited', `The platform is still processing an earlier manifest, or one was sent less than 5 minutes ago. Run again later.${msg ? ` Platform message: ${msg}` : ''}`);
  }
  if (status >= 500) {
    throw new CollectorError('server_error', `The platform answered HTTP ${status}. Run again later. If this repeats, contact BeyondMachines support.${msg ? ` Platform message: ${msg}` : ''}`);
  }
  throw new CollectorError('unexpected', `The platform answered HTTP ${status}.${msg ? ` Platform message: ${msg}` : ''}`);
}
