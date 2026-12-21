import { aws_ec2 as ec2, aws_logs as logs } from 'aws-cdk-lib';

export const STAGES = ['staging', 'production'] as const;
export type Stage = (typeof STAGES)[number];

export interface TaskSize {
  cpu: number;
  memoryMiB: number;
}

export interface StageConfig {
  stage: Stage;
  natGateways: number;
  db: {
    instanceType: ec2.InstanceType;
    multiAz: boolean;
    allocatedGiB: number;
    maxAllocatedGiB: number;
    backupDays: number;
  };
  /** Deletion protection on the database, load balancer and user pool; data is retained on stack removal. */
  protect: boolean;
  web: TaskSize & { desired: number; max: number };
  worker: TaskSize & { desired: number };
  logRetention: logs.RetentionDays;
  containerInsights: boolean;
  /** Requests per 5 minutes from one IP address before WAF blocks it. */
  rateLimit: number;
  /** WAF only counts what the AWS common rule set matches, to find false positives before blocking. */
  commonRulesCountOnly: boolean;
}

export const STAGE_CONFIG: Record<Stage, StageConfig> = {
  staging: {
    stage: 'staging',
    natGateways: 1,
    db: {
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.MICRO),
      multiAz: false,
      allocatedGiB: 20,
      maxAllocatedGiB: 100,
      backupDays: 7,
    },
    protect: false,
    web: { cpu: 256, memoryMiB: 512, desired: 1, max: 2 },
    worker: { cpu: 256, memoryMiB: 512, desired: 1 },
    logRetention: logs.RetentionDays.ONE_MONTH,
    containerInsights: false,
    rateLimit: 2000,
    commonRulesCountOnly: true,
  },
  production: {
    stage: 'production',
    natGateways: 2,
    db: {
      instanceType: ec2.InstanceType.of(ec2.InstanceClass.T4G, ec2.InstanceSize.MEDIUM),
      multiAz: true,
      allocatedGiB: 50,
      maxAllocatedGiB: 200,
      backupDays: 14,
    },
    protect: true,
    web: { cpu: 512, memoryMiB: 1024, desired: 2, max: 6 },
    worker: { cpu: 256, memoryMiB: 512, desired: 1 },
    logRetention: logs.RetentionDays.THREE_MONTHS,
    containerInsights: true,
    rateLimit: 2000,
    commonRulesCountOnly: false,
  },
};

/** Database name and the login names the application connects with (see db/migrations and core). */
export const DB_NAME = 'texttorta';
export const DB_OWNER = 'tt_owner';
export const DB_APP_LOGIN = 'tt_app_login';
export const DB_SYSTEM_LOGIN = 'tt_system_login';
export const WEB_PORT = 3000;
