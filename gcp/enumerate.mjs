// List GCP resources with public IPv4 addresses, using the Compute
// Engine REST API (aggregated lists cover every region and zone).
//
// Forwarding rules (external load balancers) and instances own their
// addresses. A reserved external address is listed on its own only when
// no forwarding rule or instance shows its IP (unused reserved addresses,
// or addresses used by something the collector does not list).
import { isIPv4 } from '../common/ip.mjs';

export const COMPUTE = 'https://compute.googleapis.com/compute/v1';

// "https://www.googleapis.com/compute/v1/projects/p/zones/z/instances/n"
//   -> "projects/p/zones/z/instances/n"
export function selfLinkPath(link) {
  const m = /\/compute\/(?:v1|beta|alpha)\/(projects\/.+)$/.exec(String(link || ''));
  return m ? m[1] : null;
}

const last = (url) => String(url).split('/').pop();

// Zone "europe-west3-a" -> region "europe-west3".
export function regionOf(item) {
  if (item.region) return last(item.region);
  if (item.zone) return last(item.zone).replace(/-[a-z]$/, '');
  return 'global';
}

async function listAll(get, url, collect) {
  const out = [];
  let pageToken;
  do {
    const sep = url.includes('?') ? '&' : '?';
    const page = await get(`${url}${sep}maxResults=500${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`);
    out.push(...collect(page));
    pageToken = page?.nextPageToken;
  } while (pageToken);
  return out;
}

function fromAggregated(field) {
  return (page) => Object.values(page?.items || {}).flatMap((scope) => scope?.[field] || []);
}

function dedupeBySelfLink(items) {
  const seen = new Map();
  for (const i of items) if (i?.selfLink && !seen.has(i.selfLink)) seen.set(i.selfLink, i);
  return [...seen.values()];
}

export async function fetchProject(get, projectId) {
  const p = `${COMPUTE}/projects/${encodeURIComponent(projectId)}`;
  const [addresses, globalAddresses, instances, forwardingRules, globalForwardingRules] = await Promise.all([
    listAll(get, `${p}/aggregated/addresses`, fromAggregated('addresses')),
    listAll(get, `${p}/global/addresses`, (page) => page?.items || []),
    listAll(get, `${p}/aggregated/instances`, fromAggregated('instances')),
    listAll(get, `${p}/aggregated/forwardingRules`, fromAggregated('forwardingRules')),
    listAll(get, `${p}/global/forwardingRules`, (page) => page?.items || []),
  ]);
  return {
    addresses: dedupeBySelfLink([...addresses, ...globalAddresses]),
    instances: dedupeBySelfLink(instances),
    forwardingRules: dedupeBySelfLink([...forwardingRules, ...globalForwardingRules]),
  };
}

const EXTERNAL_SCHEMES = new Set(['EXTERNAL', 'EXTERNAL_MANAGED']);

// Pure mapping from the API answers to raw targets.
export function mapGcp({ addresses = [], instances = [], forwardingRules = [] }) {
  const targets = [];
  const covered = new Set();
  const notes = { internalForwardingRules: 0 };

  for (const rule of forwardingRules) {
    if (!EXTERNAL_SCHEMES.has(rule.loadBalancingScheme)) {
      notes.internalForwardingRules += 1;
      continue;
    }
    const ip = rule.IPAddress;
    const id = selfLinkPath(rule.selfLink);
    if (!id || rule.ipVersion === 'IPV6' || !isIPv4(ip)) continue;
    targets.push({ resource_id: id, resource_type: 'gcp.compute.forwarding_rule', region: regionOf(rule), public_ips: [ip], tags: rule.labels, createdAt: rule.creationTimestamp });
    covered.add(ip);
  }

  for (const inst of instances) {
    const id = selfLinkPath(inst.selfLink);
    if (!id) continue;
    const ips = [];
    for (const ni of inst.networkInterfaces || []) {
      for (const ac of ni.accessConfigs || []) {
        if (ac.natIP && isIPv4(ac.natIP) && !ips.includes(ac.natIP)) ips.push(ac.natIP);
      }
    }
    if (ips.length === 0) continue;
    targets.push({ resource_id: id, resource_type: 'gcp.compute.instance', region: regionOf(inst), public_ips: ips, tags: inst.labels, createdAt: inst.creationTimestamp });
    ips.forEach((ip) => covered.add(ip));
  }

  for (const addr of addresses) {
    if ((addr.addressType || 'EXTERNAL') !== 'EXTERNAL') continue;
    if (addr.status !== 'IN_USE' && addr.status !== 'RESERVED') continue;
    if (addr.ipVersion === 'IPV6' || !isIPv4(addr.address) || covered.has(addr.address)) continue;
    const id = selfLinkPath(addr.selfLink);
    if (!id) continue;
    targets.push({ resource_id: id, resource_type: 'gcp.compute.address', region: regionOf(addr), public_ips: [addr.address], tags: addr.labels, createdAt: addr.creationTimestamp });
    covered.add(addr.address);
  }

  return {
    targets: targets.map((t) => Object.fromEntries(Object.entries(t).filter(([, v]) => v !== undefined))),
    notes,
  };
}

export async function enumerateGcp(get, { projectId, logger }) {
  const data = await fetchProject(get, projectId);
  const { targets, notes } = mapGcp(data);
  logger?.info('project listed', {
    project: projectId,
    targets: targets.length,
    addresses: data.addresses.length,
    instances: data.instances.length,
    forwarding_rules: data.forwardingRules.length,
    ...notes,
  });
  return targets;
}
