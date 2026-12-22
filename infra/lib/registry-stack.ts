import { RemovalPolicy, Stack, aws_ecr as ecr, type StackProps } from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import type { StageConfig } from './config';

export class RegistryStack extends Stack {
  readonly web: ecr.Repository;
  readonly worker: ecr.Repository;

  constructor(scope: Construct, id: string, props: StackProps & { config: StageConfig }) {
    super(scope, id, props);
    const repository = (name: 'web' | 'worker'): ecr.Repository =>
      new ecr.Repository(this, name === 'web' ? 'Web' : 'Worker', {
        repositoryName: `texttorta-${props.config.stage}/${name}`,
        imageScanOnPush: true,
        imageTagMutability: ecr.TagMutability.IMMUTABLE,
        encryption: ecr.RepositoryEncryption.AES_256,
        lifecycleRules: [{ maxImageCount: 30 }],
        removalPolicy: RemovalPolicy.RETAIN,
      });
    this.web = repository('web');
    this.worker = repository('worker');
  }
}
