// Fake AWS API answers shaped like the AWS SDK v3 responses.
export const ACCOUNT = '123456789012';
export const REGION = 'eu-central-1';

export const albArn = `arn:aws:elasticloadbalancing:${REGION}:${ACCOUNT}:loadbalancer/app/web/50dc6c495c0c9188`;
export const nlbArn = `arn:aws:elasticloadbalancing:${REGION}:${ACCOUNT}:loadbalancer/net/edge/7a1b2c3d4e5f6a7b`;
export const internalArn = `arn:aws:elasticloadbalancing:${REGION}:${ACCOUNT}:loadbalancer/app/internal-api/1111111111111111`;

export const regionData = {
  loadBalancers: [
    { LoadBalancerArn: albArn, Type: 'application', Scheme: 'internet-facing', DNSName: 'web-123456.eu-central-1.elb.amazonaws.com', CreatedTime: new Date('2024-01-01T00:00:00Z') },
    { LoadBalancerArn: nlbArn, Type: 'network', Scheme: 'internet-facing', DNSName: 'edge-7a1b.elb.eu-central-1.amazonaws.com', CreatedTime: new Date('2023-06-01T00:00:00Z') },
    { LoadBalancerArn: internalArn, Type: 'application', Scheme: 'internal', DNSName: 'internal-api.eu-central-1.elb.amazonaws.com' },
  ],
  enis: [
    // ALB, two AZs
    { NetworkInterfaceId: 'eni-alb1', Description: 'ELB app/web/50dc6c495c0c9188', InterfaceType: 'interface', RequesterId: 'amazon-elb', Association: { PublicIp: '3.120.40.20' }, PrivateIpAddress: '10.0.1.10' },
    { NetworkInterfaceId: 'eni-alb2', Description: 'ELB app/web/50dc6c495c0c9188', InterfaceType: 'interface', RequesterId: 'amazon-elb', Association: { PublicIp: '3.120.40.21' }, PrivateIpAddress: '10.0.2.10' },
    // NLB with an Elastic IP
    { NetworkInterfaceId: 'eni-nlb1', Description: 'ELB net/edge/7a1b2c3d4e5f6a7b', InterfaceType: 'network_load_balancer', Association: { PublicIp: '18.192.0.5', AllocationId: 'eipalloc-nlb' } },
    // Internal ALB: private only
    { NetworkInterfaceId: 'eni-int', Description: 'ELB app/internal-api/1111111111111111', InterfaceType: 'interface', RequesterId: 'amazon-elb', PrivateIpAddress: '10.0.3.3' },
    // NAT gateway
    { NetworkInterfaceId: 'eni-nat', Description: 'Interface for NAT Gateway nat-0a1b2c3d4e5f60718', InterfaceType: 'nat_gateway', Association: { PublicIp: '52.28.1.1' } },
    // Instance with a primary public IP and a secondary public IP
    { NetworkInterfaceId: 'eni-web', Description: '', InterfaceType: 'interface', Attachment: { InstanceId: 'i-0abc123def4567890' },
      Association: { PublicIp: '3.120.88.45' },
      PrivateIpAddresses: [{ Primary: true, Association: { PublicIp: '3.120.88.45' } }, { Primary: false, Association: { PublicIp: '3.120.88.46' } }] },
    // Private-only instance: skipped
    { NetworkInterfaceId: 'eni-db', Description: '', InterfaceType: 'interface', Attachment: { InstanceId: 'i-0private000000001' }, PrivateIpAddress: '10.0.9.9' },
    // Public ENI nobody owns we know of (for example a public RDS instance)
    { NetworkInterfaceId: 'eni-0rds', Description: 'RDSNetworkInterface', InterfaceType: 'interface', RequesterId: 'amazon-rds', Association: { PublicIp: '35.157.1.2' }, TagSet: [{ Key: 'Name', Value: 'db' }] },
  ],
  instances: [
    { InstanceId: 'i-0abc123def4567890', LaunchTime: new Date('2022-03-01T00:00:00Z'), PublicIpAddress: '3.120.88.45', Tags: [{ Key: 'Name', Value: 'web-1' }, { Key: 'env', Value: 'prod' }] },
    { InstanceId: 'i-0private000000001', LaunchTime: new Date('2021-03-01T00:00:00Z'), PrivateIpAddress: '10.0.9.9' },
  ],
  addresses: [
    // Attached to the NLB: already covered by its ENI
    { PublicIp: '18.192.0.5', AllocationId: 'eipalloc-nlb', NetworkInterfaceId: 'eni-nlb1' },
    // Unattached Elastic IP
    { PublicIp: '3.64.10.10', AllocationId: 'eipalloc-0free', Tags: [{ Key: 'Name', Value: 'spare' }] },
  ],
};

// A fake `api` for enumerate/collector. `answers` maps "service.Op" or
// "service.Op@region" to a function (params) => response or an object.
export function fakeApi(answers) {
  const calls = [];
  return {
    calls,
    async call(service, op, params = {}, region) {
      calls.push({ service, op, params, region });
      const handler = answers[`${service}.${op}@${region}`] ?? answers[`${service}.${op}`];
      if (handler === undefined) throw Object.assign(new Error(`no fake for ${service}.${op}@${region}`), { name: 'NoFake' });
      if (typeof handler === 'function') return handler(params, region);
      return handler;
    },
  };
}

export function regionAnswers(data = regionData) {
  return {
    'ec2.DescribeNetworkInterfaces': { NetworkInterfaces: data.enis },
    'ec2.DescribeAddresses': { Addresses: data.addresses },
    'ec2.DescribeInstances': { Reservations: [{ Instances: data.instances }] },
    'elbv2.DescribeLoadBalancers': { LoadBalancers: data.loadBalancers },
  };
}

export const stsAnswers = {
  'sts.GetCallerIdentity': { Account: ACCOUNT, Arn: `arn:aws:sts::${ACCOUNT}:assumed-role/bm-cloud-collector/fn` },
  'sts.AssumeRole': {
    Credentials: {
      AccessKeyId: 'ASIAVERIFYEXAMPLE123',
      SecretAccessKey: 'verify-secret-access-key-0123456789abcdefghij',
      SessionToken: 'IQoJb3JpZ2luX2VjEVERIFYSESSIONTOKEN'.repeat(20),
      Expiration: new Date('2026-12-12T09:15:00.000Z'),
    },
  },
};
