import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { beforeAll, describe, expect, it } from 'vitest';
import { STAGES, type Stage } from '../lib/config';
import { addStage } from '../lib/stages';

interface Resource {
  Type: string;
  Properties: Record<string, unknown>;
  DeletionPolicy?: string;
}
interface Statement {
  Effect: string;
  Action: string | string[];
  Resource: unknown;
}

interface Synthesised {
  registry: Template;
  platform: Template;
  service: Template;
}

const synthesised = new Map<Stage, Synthesised>();

beforeAll(() => {
  for (const stage of STAGES) {
    const stacks = addStage(new App({ context: { imageTag: 'abc123' } }), stage);
    synthesised.set(stage, {
      registry: Template.fromStack(stacks.registry),
      platform: Template.fromStack(stacks.platform),
      service: Template.fromStack(stacks.service),
    });
  }
}, 120_000);

const templates = (stage: Stage): Synthesised => synthesised.get(stage) as Synthesised;

const resources = (stage: Stage, type?: string): Resource[] =>
  Object.values(templates(stage)).flatMap((template: Template) =>
    Object.values(template.toJSON().Resources as Record<string, Resource>).filter(
      (r) => type === undefined || r.Type === type,
    ),
  );

const asList = <T>(value: T | T[]): T[] => (Array.isArray(value) ? value : [value]);

describe.each(STAGES)('%s', (stage) => {
  const production = stage === 'production';

  it('encrypts the database, forces TLS and keeps backups', () => {
    const { platform } = templates(stage);
    platform.resourceCountIs('AWS::RDS::DBInstance', 1);
    platform.hasResourceProperties('AWS::RDS::DBInstance', {
      Engine: 'postgres',
      EngineVersion: '16',
      StorageEncrypted: true,
      KmsKeyId: Match.anyValue(),
      BackupRetentionPeriod: production ? 14 : 7,
      PubliclyAccessible: false,
      MultiAZ: production,
      DeletionProtection: production,
      DBParameterGroupName: Match.anyValue(),
    });
    platform.hasResourceProperties('AWS::RDS::DBParameterGroup', {
      Family: 'postgres16',
      Parameters: { 'rds.force_ssl': '1' },
    });
  });

  it(`${production ? 'protects' : 'does not protect'} data against deletion`, () => {
    const { platform, service } = templates(stage);
    platform.hasResource('AWS::RDS::DBInstance', {
      DeletionPolicy: production ? 'Retain' : 'Snapshot',
    });
    platform.hasResourceProperties('AWS::Cognito::UserPool', {
      DeletionProtection: production ? 'ACTIVE' : 'INACTIVE',
    });
    service.hasResourceProperties('AWS::ElasticLoadBalancingV2::LoadBalancer', {
      LoadBalancerAttributes: Match.arrayWith([
        { Key: 'deletion_protection.enabled', Value: String(production) },
      ]),
    });
  });

  it('opens nothing to the internet except ports 443 and 80 of the load balancer', () => {
    const open: { group: string; port: unknown }[] = [];
    const isWorld = (rule: Record<string, unknown>): boolean =>
      rule.CidrIp === '0.0.0.0/0' || rule.CidrIpv6 === '::/0';
    for (const template of Object.values(templates(stage)) as Template[]) {
      const all = template.toJSON().Resources as Record<string, Resource>;
      for (const [id, resource] of Object.entries(all)) {
        if (resource.Type === 'AWS::EC2::SecurityGroup') {
          const inline = (resource.Properties.SecurityGroupIngress ?? []) as Record<
            string,
            unknown
          >[];
          for (const rule of inline.filter(isWorld)) open.push({ group: id, port: rule.FromPort });
        }
        if (resource.Type === 'AWS::EC2::SecurityGroupIngress' && isWorld(resource.Properties)) {
          open.push({
            group: JSON.stringify(resource.Properties.GroupId),
            port: resource.Properties.FromPort,
          });
        }
      }
    }
    expect(open.map((o) => o.port).sort()).toEqual([443, 80]);
    for (const { group } of open) expect(group).toMatch(/AlbSecurityGroup/);
  });

  it('health-checks /api/ready, serves HTTPS and redirects HTTP', () => {
    const { service } = templates(stage);
    service.hasResourceProperties('AWS::ElasticLoadBalancingV2::TargetGroup', {
      HealthCheckPath: '/api/ready',
      Matcher: { HttpCode: '200' },
    });
    service.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', {
      Port: 443,
      Protocol: 'HTTPS',
      Certificates: [{ CertificateArn: { Ref: 'CertificateArn' } }],
    });
    service.hasResourceProperties('AWS::ElasticLoadBalancingV2::Listener', {
      Port: 80,
      DefaultActions: [
        { Type: 'redirect', RedirectConfig: Match.objectLike({ Protocol: 'HTTPS' }) },
      ],
    });
  });

  it('puts a WAF on the load balancer that blocks TRACE and rate limits', () => {
    const { service } = templates(stage);
    service.resourceCountIs('AWS::WAFv2::WebACLAssociation', 1);
    service.hasResourceProperties('AWS::WAFv2::WebACLAssociation', {
      ResourceArn: { Ref: Match.stringLikeRegexp('^Alb') },
    });
    service.hasResourceProperties('AWS::WAFv2::WebACL', {
      Scope: 'REGIONAL',
      Rules: Match.arrayWith([
        Match.objectLike({
          Action: { Block: {} },
          Statement: {
            ByteMatchStatement: Match.objectLike({
              FieldToMatch: { Method: {} },
              SearchString: 'TRACE',
            }),
          },
        }),
        Match.objectLike({
          Action: { Block: {} },
          Statement: { RateBasedStatement: Match.objectLike({ AggregateKeyType: 'IP' }) },
        }),
        Match.objectLike({
          Statement: {
            ManagedRuleGroupStatement: Match.objectLike({ Name: 'AWSManagedRulesCommonRuleSet' }),
          },
        }),
      ]),
    });
  });

  it('blocks all public access to every bucket, encrypts it and expires imports', () => {
    const buckets = resources(stage, 'AWS::S3::Bucket');
    expect(buckets).toHaveLength(1);
    for (const bucket of buckets) {
      expect(bucket.Properties).toMatchObject({
        PublicAccessBlockConfiguration: {
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        },
        BucketEncryption: expect.anything(),
        LifecycleConfiguration: expect.anything(),
      });
    }
  });

  it('gives the job queue a dead-letter queue', () => {
    const { platform } = templates(stage);
    platform.hasResourceProperties('AWS::SQS::Queue', {
      QueueName: `texttorta-${stage}-jobs`,
      RedrivePolicy: { deadLetterTargetArn: Match.anyValue(), maxReceiveCount: 5 },
    });
    platform.resourceCountIs('AWS::SQS::Queue', 2);
  });

  it('grants no wildcard actions, and no role a managed policy', () => {
    const policies = resources(stage, 'AWS::IAM::Policy');
    expect(policies.length).toBeGreaterThan(0);
    for (const policy of policies) {
      const document = policy.Properties.PolicyDocument as { Statement: Statement[] };
      for (const statement of document.Statement) {
        for (const action of asList(statement.Action)) expect(action).not.toContain('*');
        if (asList(statement.Resource).includes('*')) {
          // The one call that has no resource-level permissions.
          expect(asList(statement.Action)).toEqual(['ecr:GetAuthorizationToken']);
        }
      }
    }
    for (const role of resources(stage, 'AWS::IAM::Role')) {
      expect(role.Properties.ManagedPolicyArns).toBeUndefined();
      expect(role.Properties.Policies).toBeUndefined();
    }
  });

  it('keeps tasks in private subnets and injects secrets, never values', () => {
    const { service, platform } = templates(stage);
    for (const resource of resources(stage, 'AWS::ECS::Service')) {
      expect(JSON.stringify(resource.Properties.NetworkConfiguration)).toContain('DISABLED');
    }
    const definitions = resources(stage, 'AWS::ECS::TaskDefinition').flatMap(
      (t) => t.Properties.ContainerDefinitions as Record<string, unknown>[],
    );
    expect(definitions).toHaveLength(3);
    for (const definition of definitions) {
      expect(definition.ReadonlyRootFilesystem).toBe(true);
      const environment = definition.Environment as { Name: string; Value: unknown }[];
      expect(environment).toContainEqual({ Name: 'TT_ENV', Value: 'production' });
      for (const { Name } of environment) {
        expect(Name).not.toMatch(/PASSWORD|SECRET|DATABASE_URL/);
      }
    }
    service.resourceCountIs('AWS::ECS::Service', 2);
    platform.hasResourceProperties('AWS::ECS::TaskDefinition', {
      Family: `texttorta-${stage}-migrate`,
    });
  });

  it('uses a public PKCE client with the callback the application expects', () => {
    templates(stage).platform.hasResourceProperties('AWS::Cognito::UserPoolClient', {
      GenerateSecret: false,
      AllowedOAuthFlows: ['code'],
      AllowedOAuthScopes: ['openid', 'email'],
      CallbackURLs: [
        { 'Fn::Join': ['', ['https://', { Ref: 'DomainName' }, '/api/auth/callback']] },
      ],
    });
  });

  it('keeps logs for a limited time and raises the alarms', () => {
    const groups = resources(stage, 'AWS::Logs::LogGroup');
    expect(groups).toHaveLength(4);
    for (const group of groups) {
      expect(group.Properties.RetentionInDays).toBe(production ? 90 : 30);
    }
    const names = resources(stage, 'AWS::CloudWatch::Alarm').map((a) => a.Properties.AlarmName);
    expect(names.sort()).toEqual(
      ['alb-5xx', 'db-cpu', 'db-storage', 'dlq-depth', 'target-5xx', 'unhealthy-targets'].map(
        (n) => `texttorta-${stage}-${n}`,
      ),
    );
  });
});

describe('context values', () => {
  it('takes the certificate and domain from context without creating parameters', () => {
    const app = new App({
      context: {
        domainName: 'app.example.com',
        certificateArn: 'arn:aws:acm:us-east-1:000000000000:certificate/example',
      },
    });
    const { platform, service } = addStage(app, 'staging');
    expect(Template.fromStack(platform).findParameters('DomainName')).toEqual({});
    expect(Template.fromStack(service).findParameters('CertificateArn')).toEqual({});
  });

  it('refuses a host name that the application would reject', () => {
    const app = new App({ context: { domainName: 'https://App.example.com/' } });
    expect(() => addStage(app, 'staging')).toThrow(/domainName/);
  });
});
