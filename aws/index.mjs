// AWS Lambda entry point (handler: aws/index.handler, runtime nodejs26.x).
// Uses the AWS SDK v3 that the Lambda runtime already includes, so the
// deployment package has no dependencies.
import { DescribeAddressesCommand, DescribeInstancesCommand, DescribeNetworkInterfacesCommand, DescribeRegionsCommand, EC2Client } from '@aws-sdk/client-ec2';
import { DescribeLoadBalancersCommand, ElasticLoadBalancingV2Client } from '@aws-sdk/client-elastic-load-balancing-v2';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { AssumeRoleCommand, GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { createLogger } from '../common/log.mjs';
import { logFailure } from '../common/run.mjs';
import { runAws } from './collector.mjs';

const SERVICES = {
  ec2: {
    Client: EC2Client,
    ops: {
      DescribeRegions: DescribeRegionsCommand,
      DescribeNetworkInterfaces: DescribeNetworkInterfacesCommand,
      DescribeAddresses: DescribeAddressesCommand,
      DescribeInstances: DescribeInstancesCommand,
    },
  },
  elbv2: { Client: ElasticLoadBalancingV2Client, ops: { DescribeLoadBalancers: DescribeLoadBalancersCommand } },
  sts: { Client: STSClient, ops: { GetCallerIdentity: GetCallerIdentityCommand, AssumeRole: AssumeRoleCommand } },
  secretsmanager: { Client: SecretsManagerClient, ops: { GetSecretValue: GetSecretValueCommand } },
  ssm: { Client: SSMClient, ops: { GetParameter: GetParameterCommand } },
};

export function sdkApi(defaultRegion = process.env.AWS_REGION) {
  const clients = new Map();
  return {
    async call(service, op, params, region = defaultRegion) {
      const def = SERVICES[service];
      const Command = def?.ops[op];
      if (!Command) throw new Error(`unsupported AWS call ${service}.${op}`);
      const key = `${service}:${region}`;
      if (!clients.has(key)) clients.set(key, new def.Client({ region, maxAttempts: 5 }));
      return clients.get(key).send(new Command(params));
    },
  };
}

export async function handler(event = {}) {
  const logger = createLogger();
  try {
    const result = await runAws({ env: process.env, api: sdkApi(), logger });
    return result;
  } catch (err) {
    logFailure(logger, err);
    // Throw so the invocation counts as failed in CloudWatch metrics.
    const e = new Error(logger.scrub(err?.message || 'collector failed'));
    e.name = err?.code ? `CollectorError:${err.code}` : 'CollectorError';
    throw e;
  }
}
