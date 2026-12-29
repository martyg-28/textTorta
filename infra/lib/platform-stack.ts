import {
  Aws,
  CfnOutput,
  Duration,
  RemovalPolicy,
  Stack,
  aws_cognito as cognito,
  aws_ec2 as ec2,
  aws_ecs as ecs,
  aws_iam as iam,
  aws_kms as kms,
  aws_logs as logs,
  aws_rds as rds,
  aws_s3 as s3,
  aws_secretsmanager as secretsmanager,
  aws_sqs as sqs,
  type StackProps,
} from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import {
  DB_APP_LOGIN,
  DB_NAME,
  DB_OWNER,
  DB_SYSTEM_LOGIN,
  WEB_PORT,
  type StageConfig,
} from './config';
import { contextOrParameter } from './params';
import type { RegistryStack } from './registry-stack';

export interface PlatformProps extends StackProps {
  config: StageConfig;
  registry: RegistryStack;
  imageTag: string;
}

/** The environment variables and secrets that every task uses to build its database URLs (docker/db-env.mjs). */
export interface DatabaseAccess {
  environment: Record<string, string>;
  appSecrets: Record<string, ecs.Secret>;
}

export interface LogGroups {
  web: logs.LogGroup;
  worker: logs.LogGroup;
  migrate: logs.LogGroup;
}

export class PlatformStack extends Stack {
  readonly vpc: ec2.Vpc;
  readonly albSecurityGroup: ec2.SecurityGroup;
  readonly webSecurityGroup: ec2.SecurityGroup;
  readonly workerSecurityGroup: ec2.SecurityGroup;
  readonly cluster: ecs.Cluster;
  readonly database: rds.DatabaseInstance;
  readonly databaseAccess: DatabaseAccess;
  readonly sessionSecret: secretsmanager.Secret;
  /** Placeholders for the Telnyx settings, keyed by the environment variable each one fills. */
  readonly telnyxSecrets: Readonly<
    Record<
      'TELNYX_API_KEY' | 'TELNYX_PUBLIC_KEY' | 'TELNYX_MESSAGING_PROFILE_ID',
      secretsmanager.Secret
    >
  >;
  readonly importBucket: s3.Bucket;
  readonly jobsQueue: sqs.Queue;
  readonly deadLetterQueue: sqs.Queue;
  readonly logGroups: LogGroups;
  readonly webTaskRole: iam.Role;
  readonly webExecutionRole: iam.Role;
  readonly workerTaskRole: iam.Role;
  readonly workerExecutionRole: iam.Role;
  readonly appBaseUrl: string;
  readonly auth: { issuer: string; clientId: string; logoutUrl: string };

  constructor(scope: Construct, id: string, props: PlatformProps) {
    super(scope, id, props);
    const { config, registry, imageTag } = props;
    const name = `texttorta-${config.stage}`;
    const removal = config.protect ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY;

    const domainName = contextOrParameter(
      this,
      'domainName',
      'DomainName',
      /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/,
      'Public host name of the application, lower case, for example app.example.com',
    );
    this.appBaseUrl = `https://${domainName}`;

    // Network -----------------------------------------------------------------------------------------
    this.vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: config.natGateways,
      subnetConfiguration: [
        { name: 'public', subnetType: ec2.SubnetType.PUBLIC, cidrMask: 24 },
        { name: 'app', subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS, cidrMask: 22 },
        { name: 'db', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 },
      ],
    });
    // Free, and keeps S3 traffic (imports, ECR layers) off the NAT gateway.
    this.vpc.addGatewayEndpoint('S3', { service: ec2.GatewayVpcEndpointAwsService.S3 });

    // Every security group rule is declared here; nothing is open to the internet except the load balancer.
    const securityGroup = (groupId: string, description: string): ec2.SecurityGroup =>
      new ec2.SecurityGroup(this, groupId, {
        vpc: this.vpc,
        description,
        allowAllOutbound: false,
      });
    this.albSecurityGroup = securityGroup('AlbSecurityGroup', 'Load balancer');
    this.webSecurityGroup = securityGroup('WebSecurityGroup', 'Web tasks');
    this.workerSecurityGroup = securityGroup('WorkerSecurityGroup', 'Worker tasks');
    const migrateSecurityGroup = securityGroup('MigrateSecurityGroup', 'One-off migration task');
    const databaseSecurityGroup = securityGroup('DatabaseSecurityGroup', 'PostgreSQL');

    this.albSecurityGroup.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), 'HTTPS');
    this.albSecurityGroup.addIngressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(80), 'HTTP redirect');
    this.albSecurityGroup.addEgressRule(this.webSecurityGroup, ec2.Port.tcp(WEB_PORT), 'To web');
    this.webSecurityGroup.addIngressRule(
      this.albSecurityGroup,
      ec2.Port.tcp(WEB_PORT),
      'From load balancer',
    );
    for (const group of [this.webSecurityGroup, this.workerSecurityGroup, migrateSecurityGroup]) {
      // AWS APIs, Cognito and (later) the SMS provider, through the NAT gateway.
      group.addEgressRule(ec2.Peer.anyIpv4(), ec2.Port.tcp(443), 'HTTPS out');
      group.addEgressRule(databaseSecurityGroup, ec2.Port.tcp(5432), 'PostgreSQL');
      databaseSecurityGroup.addIngressRule(group, ec2.Port.tcp(5432), 'PostgreSQL');
    }

    // Database ----------------------------------------------------------------------------------------
    const databaseKey = new kms.Key(this, 'DatabaseKey', {
      description: `${name} database storage`,
      enableKeyRotation: true,
      // Every stage keeps the instance or a final snapshot, and neither can be read without this key.
      removalPolicy: RemovalPolicy.RETAIN,
    });
    const engine = rds.DatabaseInstanceEngine.postgres({
      version: rds.PostgresEngineVersion.VER_16,
    });
    const parameterGroup = new rds.ParameterGroup(this, 'DatabaseParameters', {
      engine,
      parameters: { 'rds.force_ssl': '1' },
    });
    const databaseLogs = new logs.LogGroup(this, 'DatabaseLogs', {
      logGroupName: `/aws/rds/instance/${name}/postgresql`,
      retention: config.logRetention,
      removalPolicy: removal,
    });
    this.database = new rds.DatabaseInstance(this, 'Database', {
      instanceIdentifier: name,
      engine,
      instanceType: config.db.instanceType,
      vpc: this.vpc,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_ISOLATED },
      securityGroups: [databaseSecurityGroup],
      publiclyAccessible: false,
      databaseName: DB_NAME,
      credentials: rds.Credentials.fromGeneratedSecret(DB_OWNER),
      parameterGroup,
      caCertificate: rds.CaCertificate.RDS_CA_RSA2048_G1,
      storageEncrypted: true,
      storageEncryptionKey: databaseKey,
      storageType: rds.StorageType.GP3,
      allocatedStorage: config.db.allocatedGiB,
      maxAllocatedStorage: config.db.maxAllocatedGiB,
      multiAz: config.db.multiAz,
      backupRetention: Duration.days(config.db.backupDays),
      deleteAutomatedBackups: !config.protect,
      copyTagsToSnapshot: true,
      autoMinorVersionUpgrade: true,
      deletionProtection: config.protect,
      removalPolicy: config.protect ? RemovalPolicy.RETAIN : RemovalPolicy.SNAPSHOT,
      cloudwatchLogsExports: ['postgresql'],
    });
    this.database.node.addDependency(databaseLogs);

    // Secrets -----------------------------------------------------------------------------------------
    // A deleted secret keeps its name for days, so a fixed name would stop staging from being recreated.
    const secretName = (suffix: string): { secretName?: string } =>
      config.protect ? { secretName: `${name}/${suffix}` } : {};
    const login = (secretId: string, username: string): secretsmanager.Secret =>
      new secretsmanager.Secret(this, secretId, {
        ...secretName(`db/${username}`),
        description: `Database login ${username} (created in PostgreSQL by the migration task)`,
        generateSecretString: {
          secretStringTemplate: JSON.stringify({ username }),
          generateStringKey: 'password',
          passwordLength: 40,
          excludePunctuation: true,
        },
        removalPolicy: removal,
      });
    const appLogin = login('AppLogin', DB_APP_LOGIN);
    const systemLogin = login('SystemLogin', DB_SYSTEM_LOGIN);
    this.sessionSecret = new secretsmanager.Secret(this, 'SessionSecret', {
      ...secretName('session-secret'),
      description: 'SESSION_SECRET of the web application',
      generateSecretString: { passwordLength: 64, excludePunctuation: true },
      removalPolicy: removal,
    });
    const providerApiKey = new secretsmanager.Secret(this, 'ProviderApiKey', {
      ...secretName('provider-api-key'),
      description: 'Placeholder for TELNYX_API_KEY. Set by an operator',
      removalPolicy: removal,
    });
    const providerSetting = (secretId: string, suffix: string, variable: string) =>
      new secretsmanager.Secret(this, secretId, {
        ...secretName(suffix),
        description: `Placeholder for ${variable}. Set by an operator`,
        removalPolicy: removal,
      });
    this.telnyxSecrets = {
      TELNYX_API_KEY: providerApiKey,
      TELNYX_PUBLIC_KEY: providerSetting(
        'TelnyxPublicKey',
        'telnyx-public-key',
        'TELNYX_PUBLIC_KEY',
      ),
      TELNYX_MESSAGING_PROFILE_ID: providerSetting(
        'TelnyxProfileId',
        'telnyx-messaging-profile-id',
        'TELNYX_MESSAGING_PROFILE_ID',
      ),
    };

    const field = (secret: secretsmanager.ISecret, key: string): ecs.Secret =>
      ecs.Secret.fromSecretsManager(secret, key);
    this.databaseAccess = {
      environment: {
        DB_HOST: this.database.dbInstanceEndpointAddress,
        DB_PORT: this.database.dbInstanceEndpointPort,
        DB_NAME,
        // RDS certificates chain to Amazon's own authorities, which the images carry (see the Dockerfiles).
        DB_CA_PATH: '/app/rds-ca.pem',
      },
      appSecrets: {
        DB_APP_USER: field(appLogin, 'username'),
        DB_APP_PASSWORD: field(appLogin, 'password'),
        DB_SYSTEM_USER: field(systemLogin, 'username'),
        DB_SYSTEM_PASSWORD: field(systemLogin, 'password'),
      },
    };

    // Identity ----------------------------------------------------------------------------------------
    const userPool = new cognito.UserPool(this, 'Users', {
      userPoolName: name,
      selfSignUpEnabled: true,
      signInAliases: { email: true },
      autoVerify: { email: true },
      // A changed address does not replace the verified one until it has been verified itself.
      keepOriginal: { email: true },
      standardAttributes: { email: { required: true, mutable: true } },
      passwordPolicy: {
        minLength: 12,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: false,
      },
      mfa: cognito.Mfa.OPTIONAL,
      mfaSecondFactor: { otp: true, sms: false },
      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,
      deletionProtection: config.protect,
      removalPolicy: removal,
    });
    // Unique per region across all AWS accounts, hence the account id (resolved at deploy time).
    const domainPrefix = `${name}-${Aws.ACCOUNT_ID}`;
    userPool.addDomain('Domain', { cognitoDomain: { domainPrefix } });
    // A public client: the application authenticates the code exchange with PKCE and has no client secret.
    const client = userPool.addClient('WebClient', {
      generateSecret: false,
      preventUserExistenceErrors: true,
      supportedIdentityProviders: [cognito.UserPoolClientIdentityProvider.COGNITO],
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL],
        callbackUrls: [`${this.appBaseUrl}/api/auth/callback`],
        logoutUrls: [this.appBaseUrl],
      },
    });
    this.auth = {
      issuer: userPool.userPoolProviderUrl,
      clientId: client.userPoolClientId,
      logoutUrl: `https://${domainPrefix}.auth.${Aws.REGION}.amazoncognito.com/logout`,
    };

    // Storage and queues ------------------------------------------------------------------------------
    this.importBucket = new s3.Bucket(this, 'Imports', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      lifecycleRules: [
        {
          // Uploaded CSV files hold contact data: keep them only as long as an import could need them.
          expiration: Duration.days(30),
          abortIncompleteMultipartUploadAfter: Duration.days(7),
        },
      ],
      removalPolicy: removal,
      // Staging only: lets the stack delete a bucket that still holds uploads.
      autoDeleteObjects: !config.protect,
    });
    this.deadLetterQueue = new sqs.Queue(this, 'JobsDeadLetter', {
      queueName: `${name}-jobs-dlq`,
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(14),
    });
    this.jobsQueue = new sqs.Queue(this, 'Jobs', {
      queueName: `${name}-jobs`,
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      visibilityTimeout: Duration.minutes(5),
      deadLetterQueue: { queue: this.deadLetterQueue, maxReceiveCount: 5 },
    });

    // IAM ---------------------------------------------------------------------------------------------
    const role = (roleId: string, roleName?: string): iam.Role =>
      new iam.Role(this, roleId, {
        ...(roleName === undefined ? {} : { roleName }),
        assumedBy: new iam.ServicePrincipal('ecs-tasks.amazonaws.com'),
      });
    this.webTaskRole = role('WebTaskRole');
    this.workerTaskRole = role('WorkerTaskRole');
    this.webExecutionRole = role('WebExecutionRole');
    this.workerExecutionRole = role('WorkerExecutionRole');
    // Named, so that the deploy role's iam:PassRole can list exactly these two (docs/DEPLOYMENT.md);
    // generated names are truncated to 64 characters and match no useful pattern.
    const migrateTaskRole = role('MigrateTaskRole', `${name}-migrate-task`);
    const migrateExecutionRole = role('MigrateExecutionRole', `${name}-migrate-exec`);

    const allow = (target: iam.Role, actions: string[], resources: string[]): void => {
      target.addToPolicy(new iam.PolicyStatement({ actions, resources }));
    };
    const imports = this.importBucket.arnForObjects('imports/*');
    // Web hands out presigned uploads and queues jobs; the worker consumes both.
    allow(this.webTaskRole, ['s3:PutObject'], [imports]);
    allow(this.webTaskRole, ['sqs:SendMessage'], [this.jobsQueue.queueArn]);
    allow(this.workerTaskRole, ['s3:GetObject', 's3:DeleteObject'], [imports]);
    allow(
      this.workerTaskRole,
      [
        'sqs:SendMessage',
        'sqs:ReceiveMessage',
        'sqs:DeleteMessage',
        'sqs:ChangeMessageVisibility',
        'sqs:GetQueueAttributes',
      ],
      [this.jobsQueue.queueArn],
    );

    // Compute shared pieces ---------------------------------------------------------------------------
    this.cluster = new ecs.Cluster(this, 'Cluster', {
      vpc: this.vpc,
      clusterName: name,
      containerInsightsV2: config.containerInsights
        ? ecs.ContainerInsights.ENABLED
        : ecs.ContainerInsights.DISABLED,
    });
    const logGroup = (groupId: string, service: string): logs.LogGroup =>
      new logs.LogGroup(this, groupId, {
        logGroupName: `/texttorta/${config.stage}/${service}`,
        retention: config.logRetention,
        removalPolicy: removal,
      });
    this.logGroups = {
      web: logGroup('WebLogs', 'web'),
      worker: logGroup('WorkerLogs', 'worker'),
      migrate: logGroup('MigrateLogs', 'migrate'),
    };

    // One-off migration task: applies db/migrations as the owner, then creates the two runtime logins.
    const migrateTask = new ecs.FargateTaskDefinition(this, 'MigrateTask', {
      family: `${name}-migrate`,
      cpu: 256,
      memoryLimitMiB: 512,
      taskRole: migrateTaskRole,
      executionRole: migrateExecutionRole,
    });
    const ownerSecret = this.database.secret as secretsmanager.ISecret;
    migrateTask.addContainer('migrate', {
      image: ecs.ContainerImage.fromEcrRepository(registry.worker, imageTag),
      command: ['node', '--import', '/app/db-env.mjs', '/app/migrate.mjs'],
      readonlyRootFilesystem: true,
      // AUTH_ISSUER: migration 0034 binds existing users to it, and fails without it when there are any.
      environment: {
        TT_ENV: 'production',
        AUTH_ISSUER: this.auth.issuer,
        ...this.databaseAccess.environment,
      },
      secrets: {
        DB_OWNER_USER: field(ownerSecret, 'username'),
        DB_OWNER_PASSWORD: field(ownerSecret, 'password'),
        ...this.databaseAccess.appSecrets,
      },
      logging: ecs.LogDrivers.awsLogs({
        streamPrefix: 'migrate',
        logGroup: this.logGroups.migrate,
      }),
    });

    new CfnOutput(this, 'ClusterName', { value: this.cluster.clusterName });
    new CfnOutput(this, 'MigrationTaskDefinitionArn', { value: migrateTask.taskDefinitionArn });
    new CfnOutput(this, 'MigrationSecurityGroupId', {
      value: migrateSecurityGroup.securityGroupId,
    });
    new CfnOutput(this, 'AppSubnetIds', {
      value: this.vpc
        .selectSubnets({ subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS })
        .subnetIds.join(','),
    });
    new CfnOutput(this, 'MigrationLogGroup', { value: this.logGroups.migrate.logGroupName });
    new CfnOutput(this, 'UserPoolId', { value: userPool.userPoolId });
    // Staging secrets have generated names; these say which is which.
    new CfnOutput(this, 'AppLoginSecretArn', { value: appLogin.secretArn });
    new CfnOutput(this, 'SystemLoginSecretArn', { value: systemLogin.secretArn });
    new CfnOutput(this, 'SessionSecretArn', { value: this.sessionSecret.secretArn });
    new CfnOutput(this, 'ProviderApiKeySecretArn', { value: providerApiKey.secretArn });
    new CfnOutput(this, 'TelnyxPublicKeySecretArn', {
      value: this.telnyxSecrets.TELNYX_PUBLIC_KEY.secretArn,
    });
    new CfnOutput(this, 'TelnyxProfileIdSecretArn', {
      value: this.telnyxSecrets.TELNYX_MESSAGING_PROFILE_ID.secretArn,
    });
  }
}
