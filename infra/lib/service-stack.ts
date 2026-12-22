import {
  CfnOutput,
  Duration,
  Stack,
  aws_cloudwatch as cloudwatch,
  aws_cloudwatch_actions as actions,
  aws_ec2 as ec2,
  aws_ecs as ecs,
  aws_elasticloadbalancingv2 as elbv2,
  aws_route53 as route53,
  aws_route53_targets as targets,
  aws_sns as sns,
  aws_sns_subscriptions as subscriptions,
  aws_wafv2 as wafv2,
  type StackProps,
} from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import { WEB_PORT, type StageConfig } from './config';
import { messagingSettings } from './messaging';
import { contextOrParameter } from './params';
import type { PlatformStack } from './platform-stack';
import type { RegistryStack } from './registry-stack';
import { webAclRules } from './waf';

export interface ServiceProps extends StackProps {
  config: StageConfig;
  registry: RegistryStack;
  platform: PlatformStack;
  imageTag: string;
}

export class ServiceStack extends Stack {
  constructor(scope: Construct, id: string, props: ServiceProps) {
    super(scope, id, props);
    const { config, registry, platform, imageTag } = props;
    const name = `texttorta-${config.stage}`;

    const certificateArn = contextOrParameter(
      this,
      'certificateArn',
      'CertificateArn',
      /^arn:aws[a-z-]*:acm:[a-z0-9-]+:[0-9]{12}:certificate\/[A-Za-z0-9-]+$/,
      'ARN of an ACM certificate, in this region, that covers the application host name',
    );

    // Rules live in the platform stack; imported as immutable so that nothing adds more from here.
    const imported = (groupId: string, group: ec2.ISecurityGroup): ec2.ISecurityGroup =>
      ec2.SecurityGroup.fromSecurityGroupId(this, groupId, group.securityGroupId, {
        mutable: false,
      });
    const albSecurityGroup = imported('AlbSecurityGroup', platform.albSecurityGroup);
    const webSecurityGroup = imported('WebSecurityGroup', platform.webSecurityGroup);
    const workerSecurityGroup = imported('WorkerSecurityGroup', platform.workerSecurityGroup);
    const appSubnets = { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS };

    const taskEnvironment = { TT_ENV: 'production', ...platform.databaseAccess.environment };

    const messaging = messagingSettings(this, platform);

    // Web ---------------------------------------------------------------------------------------------
    const webTask = new ecs.FargateTaskDefinition(this, 'WebTask', {
      family: `${name}-web`,
      cpu: config.web.cpu,
      memoryLimitMiB: config.web.memoryMiB,
      taskRole: platform.webTaskRole,
      executionRole: platform.webExecutionRole,
    });
    webTask.addContainer('web', {
      image: ecs.ContainerImage.fromEcrRepository(registry.web, imageTag),
      environment: {
        ...taskEnvironment,
        ...messaging.environment,
        LOG_LEVEL: 'info',
        PORT: String(WEB_PORT),
        // ECS sets HOSTNAME to the container's host name, which Next.js would bind to instead of all interfaces.
        HOSTNAME: '0.0.0.0',
        // Milliseconds. Must outlast the load balancer's 60 s idle timeout, or it reuses closed connections (502).
        KEEP_ALIVE_TIMEOUT: '65000',
        APP_BASE_URL: platform.appBaseUrl,
        AUTH_ISSUER: platform.auth.issuer,
        AUTH_CLIENT_ID: platform.auth.clientId,
        AUTH_REDIRECT_URI: `${platform.appBaseUrl}/api/auth/callback`,
        AUTH_LOGOUT_URL: platform.auth.logoutUrl,
        IMPORT_BUCKET: platform.importBucket.bucketName,
        JOBS_QUEUE_URL: platform.jobsQueue.queueUrl,
      },
      secrets: {
        ...platform.databaseAccess.appSecrets,
        ...messaging.secrets,
        SESSION_SECRET: ecs.Secret.fromSecretsManager(platform.sessionSecret),
      },
      readonlyRootFilesystem: true,
      portMappings: [{ containerPort: WEB_PORT }],
      // Liveness only (no dependencies): a database outage must not restart the process.
      healthCheck: {
        command: [
          'CMD',
          'node',
          '-e',
          `fetch('http://127.0.0.1:${WEB_PORT}/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))`,
        ],
        interval: Duration.seconds(30),
        timeout: Duration.seconds(5),
        retries: 3,
        startPeriod: Duration.seconds(30),
      },
      stopTimeout: Duration.seconds(30),
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: 'web', logGroup: platform.logGroups.web }),
    });
    const webService = new ecs.FargateService(this, 'WebService', {
      cluster: platform.cluster,
      serviceName: `${name}-web`,
      taskDefinition: webTask,
      // No desiredCount: auto scaling owns it, and a value here would reset it on every deployment.
      securityGroups: [webSecurityGroup],
      vpcSubnets: appSubnets,
      assignPublicIp: false,
      circuitBreaker: { rollback: true },
      minHealthyPercent: 100,
      maxHealthyPercent: 200,
      healthCheckGracePeriod: Duration.seconds(60),
    });
    webService
      .autoScaleTaskCount({ minCapacity: config.web.desired, maxCapacity: config.web.max })
      .scaleOnCpuUtilization('Cpu', { targetUtilizationPercent: 60 });

    // Worker ------------------------------------------------------------------------------------------
    const workerTask = new ecs.FargateTaskDefinition(this, 'WorkerTask', {
      family: `${name}-worker`,
      cpu: config.worker.cpu,
      memoryLimitMiB: config.worker.memoryMiB,
      taskRole: platform.workerTaskRole,
      executionRole: platform.workerExecutionRole,
    });
    workerTask.addContainer('worker', {
      image: ecs.ContainerImage.fromEcrRepository(registry.worker, imageTag),
      environment: {
        ...taskEnvironment,
        ...messaging.environment,
        LOG_LEVEL: 'info',
        IMPORT_BUCKET: platform.importBucket.bucketName,
        JOBS_QUEUE_URL: platform.jobsQueue.queueUrl,
      },
      readonlyRootFilesystem: true,
      secrets: { ...platform.databaseAccess.appSecrets, ...messaging.secrets },
      stopTimeout: Duration.seconds(30),
      logging: ecs.LogDrivers.awsLogs({
        streamPrefix: 'worker',
        logGroup: platform.logGroups.worker,
      }),
    });
    new ecs.FargateService(this, 'WorkerService', {
      cluster: platform.cluster,
      serviceName: `${name}-worker`,
      taskDefinition: workerTask,
      desiredCount: config.worker.desired,
      securityGroups: [workerSecurityGroup],
      vpcSubnets: appSubnets,
      assignPublicIp: false,
      circuitBreaker: { rollback: true },
      minHealthyPercent: 100,
      maxHealthyPercent: 200,
    });

    // Load balancer -----------------------------------------------------------------------------------
    const alb = new elbv2.ApplicationLoadBalancer(this, 'Alb', {
      vpc: platform.vpc,
      internetFacing: true,
      securityGroup: albSecurityGroup,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      dropInvalidHeaderFields: true,
      deletionProtection: config.protect,
      idleTimeout: Duration.seconds(60),
    });
    const https = alb.addListener('Https', {
      port: 443,
      protocol: elbv2.ApplicationProtocol.HTTPS,
      certificates: [elbv2.ListenerCertificate.fromArn(certificateArn)],
      sslPolicy: elbv2.SslPolicy.RECOMMENDED_TLS,
      open: false,
    });
    alb.addListener('Http', {
      port: 80,
      protocol: elbv2.ApplicationProtocol.HTTP,
      open: false,
      defaultAction: elbv2.ListenerAction.redirect({
        protocol: 'HTTPS',
        port: '443',
        permanent: true,
      }),
    });
    const targetGroup = https.addTargets('Web', {
      port: WEB_PORT,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targets: [webService],
      deregistrationDelay: Duration.seconds(30),
      healthCheck: {
        path: '/api/ready',
        healthyHttpCodes: '200',
        interval: Duration.seconds(15),
        timeout: Duration.seconds(5),
        healthyThresholdCount: 2,
        unhealthyThresholdCount: 3,
      },
    });

    const webAcl = new wafv2.CfnWebACL(this, 'WebAcl', {
      name,
      scope: 'REGIONAL',
      defaultAction: { allow: {} },
      visibilityConfig: {
        cloudWatchMetricsEnabled: true,
        metricName: name,
        sampledRequestsEnabled: true,
      },
      rules: webAclRules(name, config.rateLimit, config.commonRulesCountOnly),
    });
    new wafv2.CfnWebACLAssociation(this, 'WebAclAssociation', {
      resourceArn: alb.loadBalancerArn,
      webAclArn: webAcl.attrArn,
    });

    // Optional DNS alias, without a lookup: pass both values as context.
    const hostedZoneId: unknown = this.node.tryGetContext('hostedZoneId');
    const hostedZoneName: unknown = this.node.tryGetContext('hostedZoneName');
    if (typeof hostedZoneId === 'string' && typeof hostedZoneName === 'string') {
      new route53.ARecord(this, 'Alias', {
        zone: route53.HostedZone.fromHostedZoneAttributes(this, 'Zone', {
          hostedZoneId,
          zoneName: hostedZoneName,
        }),
        recordName: `${new URL(platform.appBaseUrl).hostname}.`,
        target: route53.RecordTarget.fromAlias(new targets.LoadBalancerTarget(alb)),
      });
    }

    // Alarms ------------------------------------------------------------------------------------------
    const topic = new sns.Topic(this, 'Alarms', { topicName: `${name}-alarms`, enforceSSL: true });
    const email: unknown = this.node.tryGetContext('alarmEmail');
    if (typeof email === 'string' && email !== '') {
      topic.addSubscription(new subscriptions.EmailSubscription(email));
    }
    const alarm = (
      alarmId: string,
      metric: cloudwatch.IMetric,
      threshold: number,
      description: string,
      comparisonOperator = cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
    ): void => {
      new cloudwatch.Alarm(this, alarmId, {
        alarmName: `${name}-${alarmId}`,
        alarmDescription: description,
        metric,
        threshold,
        comparisonOperator,
        evaluationPeriods: 3,
        datapointsToAlarm: 2,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      }).addAlarmAction(new actions.SnsAction(topic));
    };
    const period = { period: Duration.minutes(5) };
    alarm(
      'alb-5xx',
      alb.metrics.httpCodeElb(elbv2.HttpCodeElb.ELB_5XX_COUNT, { ...period, statistic: 'Sum' }),
      10,
      'The load balancer itself is answering 5xx',
    );
    alarm(
      'target-5xx',
      targetGroup.metrics.httpCodeTarget(elbv2.HttpCodeTarget.TARGET_5XX_COUNT, {
        ...period,
        statistic: 'Sum',
      }),
      10,
      'The web application is answering 5xx',
    );
    alarm(
      'unhealthy-targets',
      targetGroup.metrics.unhealthyHostCount({ period: Duration.minutes(1), statistic: 'Maximum' }),
      0,
      'A web task is failing /api/ready',
    );
    alarm(
      'db-cpu',
      platform.database.metricCPUUtilization(period),
      80,
      'Database CPU above 80 percent',
    );
    alarm(
      'db-storage',
      platform.database.metricFreeStorageSpace({ ...period, statistic: 'Minimum' }),
      5 * 1024 ** 3,
      'Database free storage below 5 GiB',
      cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD,
    );
    alarm(
      'dlq-depth',
      platform.deadLetterQueue.metricApproximateNumberOfMessagesVisible({
        ...period,
        statistic: 'Maximum',
      }),
      0,
      'A job failed repeatedly and is in the dead-letter queue',
    );

    new CfnOutput(this, 'LoadBalancerDnsName', { value: alb.loadBalancerDnsName });
    new CfnOutput(this, 'ApplicationUrl', { value: platform.appBaseUrl });
  }
}
