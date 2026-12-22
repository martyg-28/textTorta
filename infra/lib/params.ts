import { CfnParameter, type Stack } from 'aws-cdk-lib';

/**
 * A deployment value taken from context (`-c name=value`) or, when absent, from a CloudFormation parameter that
 * the deploy must supply. Nothing is defaulted, so no environment-specific value lives in the repository.
 */
export function contextOrParameter(
  stack: Stack,
  contextKey: string,
  parameterId: string,
  pattern: RegExp,
  description: string,
): string {
  const value: unknown = stack.node.tryGetContext(contextKey);
  if (typeof value === 'string' && value !== '') {
    if (!pattern.test(value)) throw new Error(`Context value ${contextKey} is not valid`);
    return value;
  }
  return new CfnParameter(stack, parameterId, {
    type: 'String',
    allowedPattern: pattern.source,
    description,
  }).valueAsString;
}
