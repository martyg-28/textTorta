import type { App } from 'aws-cdk-lib';
import { STAGES, STAGE_CONFIG, type Stage } from './config';
import { PlatformStack } from './platform-stack';
import { RegistryStack } from './registry-stack';
import { ServiceStack } from './service-stack';

export interface StageStacks {
  registry: RegistryStack;
  platform: PlatformStack;
  service: ServiceStack;
}

/**
 * Three stacks per stage, deployed in this order: Registry (image repositories), Platform (network, data,
 * identity, IAM and the migration task), then, after the migration has run, Service (load balancer and tasks).
 *
 * The stacks are environment-agnostic (no account, no region, no lookups), so synth needs no credentials.
 */
export function addStage(app: App, stage: Stage): StageStacks {
  const config = STAGE_CONFIG[stage];
  const prefix = `TextTorta-${stage}`;
  const imageTag: unknown = app.node.tryGetContext('imageTag');
  const tag = typeof imageTag === 'string' && imageTag !== '' ? imageTag : 'not-built';

  const registry = new RegistryStack(app, `${prefix}-Registry`, { config });
  const platform = new PlatformStack(app, `${prefix}-Platform`, {
    config,
    registry,
    imageTag: tag,
  });
  const service = new ServiceStack(app, `${prefix}-Service`, {
    config,
    registry,
    platform,
    imageTag: tag,
  });
  return { registry, platform, service };
}

/** `-c stage=staging|production` limits the app to one stage; without it both are defined. */
export function addStages(app: App): void {
  const requested: unknown = app.node.tryGetContext('stage');
  if (requested !== undefined && !(STAGES as readonly unknown[]).includes(requested)) {
    throw new Error(`Unknown stage; expected one of ${STAGES.join(', ')}`);
  }
  for (const stage of STAGES) {
    if (requested === undefined || requested === stage) addStage(app, stage);
  }
}
