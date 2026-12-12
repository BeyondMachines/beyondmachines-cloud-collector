// List AWS resources with public IPv4 addresses.
//
// `api.call(service, operation, params, region)` runs one AWS API call and
// returns the raw response. index.mjs backs it with the AWS SDK v3 that
// the Lambda runtime provides; tests back it with fakes.
//
// Nearly every public address sits on a network interface (ENI), so ENIs
// are the main source. Each ENI is given to the resource that owns it:
// load balancer (by description), NAT gateway, instance (by attachment),
// or the ENI itself. Elastic IPs not seen on any ENI are listed on their own.
import { CollectorError } from '../common/errors.mjs';

const SKIP_REGION_ERRORS = new Set([
  'AuthFailure',
  'OptInRequired',
  'UnauthorizedOperation',
  'AccessDenied',
  'AccessDeniedException',
  'UnrecognizedClientException',
  'InvalidClientTokenId',
]);

async function allPages(fetchPage, { tokenIn, tokenOut, items }) {
  const out = [];
  let token;
  do {
    const page = await fetchPage(token ? { [tokenIn]: token } : {});
    out.push(...(items(page) || []));
    token = page?.[tokenOut];
  } while (token);
  return out;
}

export async function listRegions(api, configured) {
  if (configured.length) return { regions: configured, fromConfig: true };
  // Without AllRegions, EC2 returns only regions enabled for the account.
  const res = await api.call('ec2', 'DescribeRegions', {});
  const regions = (res.Regions || [])
    .filter((r) => !r.OptInStatus || r.OptInStatus !== 'not-opted-in')
    .map((r) => r.RegionName)
    .sort();
  return { regions, fromConfig: false };
}

export async function fetchRegion(api, region) {
  const ec2 = (op, params) => api.call('ec2', op, params, region);
  const [enis, addresses, instances, loadBalancers] = await Promise.all([
    allPages((p) => ec2('DescribeNetworkInterfaces', { MaxResults: 1000, ...p }), {
      tokenIn: 'NextToken', tokenOut: 'NextToken', items: (r) => r.NetworkInterfaces,
    }),
    ec2('DescribeAddresses', {}).then((r) => r.Addresses || []),
    allPages((p) => ec2('DescribeInstances', { MaxResults: 1000, ...p }), {
      tokenIn: 'NextToken', tokenOut: 'NextToken', items: (r) => (r.Reservations || []).flatMap((x) => x.Instances || []),
    }),
    allPages((p) => api.call('elbv2', 'DescribeLoadBalancers', { PageSize: 400, ...p }, region), {
      tokenIn: 'Marker', tokenOut: 'NextMarker', items: (r) => r.LoadBalancers,
    }),
  ]);
  return { enis, addresses, instances, loadBalancers };
}

function tagMap(list) {
  if (!Array.isArray(list)) return undefined;
  return Object.fromEntries(list.filter((t) => t && t.Key).map((t) => [t.Key, t.Value ?? '']));
}

function eniPublicIps(eni) {
  const ips = [];
  if (eni.Association?.PublicIp) ips.push(eni.Association.PublicIp);
  for (const p of eni.PrivateIpAddresses || []) {
    const ip = p.Association?.PublicIp;
    if (ip && !ips.includes(ip)) ips.push(ip);
  }
  return ips;
}

function toIso(value) {
  if (!value) return undefined;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

// Pure mapping from the four API answers of one region to raw targets.
export function mapRegion({ region, accountId, partition = 'aws' }, { enis = [], addresses = [], instances = [], loadBalancers = [] }) {
  const arn = (service, resource) => `arn:${partition}:${service}:${region}:${accountId}:${resource}`;
  const targets = new Map();
  const covered = new Set();
  const notes = { internalLoadBalancers: 0, loadBalancersWithoutPublicIp: 0 };

  function add(id, init, ips) {
    let t = targets.get(id);
    if (!t) {
      t = { resource_id: id, region, public_ips: [], ...init };
      targets.set(id, t);
    }
    for (const ip of ips) {
      if (!t.public_ips.includes(ip)) t.public_ips.push(ip);
      covered.add(ip);
    }
    return t;
  }

  // Internet-facing ALBs and NLBs, keyed by "app/<name>/<id>" or "net/<name>/<id>".
  const lbByKey = new Map();
  for (const lb of loadBalancers) {
    if (lb.Type !== 'application' && lb.Type !== 'network') continue;
    if (lb.Scheme !== 'internet-facing') {
      notes.internalLoadBalancers += 1;
      continue;
    }
    const key = String(lb.LoadBalancerArn || '').split(':loadbalancer/')[1];
    if (key) lbByKey.set(key, lb);
  }

  const instancesById = new Map(instances.map((i) => [i.InstanceId, i]));
  const instanceInit = (id) => {
    const inst = instancesById.get(id);
    return { resource_type: 'aws.ec2.instance', tags: tagMap(inst?.Tags), createdAt: toIso(inst?.LaunchTime) };
  };

  for (const eni of enis) {
    const ips = eniPublicIps(eni);
    if (ips.length === 0) continue;
    const desc = eni.Description || '';

    const elbv2 = /^ELB ((?:app|net)\/[^/\s]+\/[0-9a-f]+)$/.exec(desc);
    if (elbv2 && lbByKey.has(elbv2[1])) {
      const lb = lbByKey.get(elbv2[1]);
      add(lb.LoadBalancerArn, {
        resource_type: lb.Type === 'application' ? 'aws.elbv2.alb' : 'aws.elbv2.nlb',
        hostname: lb.DNSName ? String(lb.DNSName).toLowerCase() : undefined,
        createdAt: toIso(lb.CreatedTime),
      }, ips);
      continue;
    }

    const classic = /^ELB ([A-Za-z0-9-]+)$/.exec(desc);
    if (classic && eni.RequesterId === 'amazon-elb') {
      add(arn('elasticloadbalancing', `loadbalancer/${classic[1]}`), { resource_type: 'aws.elb.classic' }, ips);
      continue;
    }

    const nat = /\b(nat-[0-9a-f]+)\b/.exec(desc);
    if (eni.InterfaceType === 'nat_gateway' || (nat && /NAT Gateway/i.test(desc))) {
      if (nat) {
        add(arn('ec2', `natgateway/${nat[1]}`), { resource_type: 'aws.ec2.nat_gateway' }, ips);
        continue;
      }
    }

    const instanceId = eni.Attachment?.InstanceId;
    if (instanceId) {
      add(arn('ec2', `instance/${instanceId}`), instanceInit(instanceId), ips);
      continue;
    }

    add(arn('ec2', `network-interface/${eni.NetworkInterfaceId}`), { resource_type: 'aws.ec2.eni', tags: tagMap(eni.TagSet) }, ips);
  }

  // Public addresses DescribeInstances knows but no ENI showed (rare).
  for (const inst of instances) {
    const ip = inst.PublicIpAddress;
    if (ip && !covered.has(ip)) add(arn('ec2', `instance/${inst.InstanceId}`), instanceInit(inst.InstanceId), [ip]);
  }

  // Elastic IPs not already seen on an ENI: unattached, or not attributable.
  for (const addr of addresses) {
    const ip = addr.PublicIp;
    if (!ip || covered.has(ip)) continue;
    if (addr.InstanceId) {
      add(arn('ec2', `instance/${addr.InstanceId}`), instanceInit(addr.InstanceId), [ip]);
    } else if (addr.AllocationId) {
      add(arn('ec2', `elastic-ip/${addr.AllocationId}`), { resource_type: 'aws.ec2.eip', tags: tagMap(addr.Tags) }, [ip]);
    }
  }

  const seenLbs = new Set([...targets.keys()]);
  for (const lb of lbByKey.values()) {
    if (!seenLbs.has(lb.LoadBalancerArn)) notes.loadBalancersWithoutPublicIp += 1;
  }

  const list = [...targets.values()].map((t) => {
    const out = { ...t };
    for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
    return out;
  });
  return { targets: list, notes };
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

function errorName(err) {
  return err?.name || err?.Code || err?.code || 'Error';
}

// List every public resource in every region.
export async function enumerateAws(api, { accountId, partition, regions: configured = [], logger }) {
  const { regions, fromConfig } = await listRegions(api, configured);
  logger?.info('regions to list', { regions: regions.length, from_config: fromConfig });

  const results = await mapLimit(regions, 4, async (region) => {
    try {
      const data = await fetchRegion(api, region);
      const { targets, notes } = mapRegion({ region, accountId, partition }, data);
      logger?.info('region listed', { region, targets: targets.length, network_interfaces: data.enis.length, ...notes });
      return { region, targets };
    } catch (err) {
      const name = errorName(err);
      if (!fromConfig && SKIP_REGION_ERRORS.has(name)) {
        logger?.warn('region skipped, access denied or region disabled', { region, error: name });
        return { region, targets: [], skipped: true };
      }
      throw new CollectorError('aws_list_failed', `Listing resources in ${region} failed (${name}). Nothing was sent. Check the collector role permissions, or limit regions with BM_REGIONS.`);
    }
  });

  if (regions.length > 0 && results.every((r) => r.skipped)) {
    throw new CollectorError('aws_list_failed', 'Listing failed in every region. Nothing was sent. Check the collector role permissions.');
  }
  return results.flatMap((r) => r.targets);
}
