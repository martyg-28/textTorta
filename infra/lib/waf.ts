import type { aws_wafv2 as wafv2 } from 'aws-cdk-lib';

const visibility = (metricName: string): wafv2.CfnWebACL.VisibilityConfigProperty => ({
  cloudWatchMetricsEnabled: true,
  metricName,
  sampledRequestsEnabled: true,
});

const noTransform = [{ priority: 0, type: 'NONE' }];

export function webAclRules(
  name: string,
  rateLimit: number,
  commonRulesCountOnly: boolean,
): wafv2.CfnWebACL.RuleProperty[] {
  return [
    {
      // Next.js answers TRACE with a 500 before any application code runs (docs/ARCHITECTURE.md, HTTP methods).
      name: 'block-trace',
      priority: 0,
      action: { block: {} },
      statement: {
        byteMatchStatement: {
          fieldToMatch: { method: {} },
          positionalConstraint: 'EXACTLY',
          searchString: 'TRACE',
          textTransformations: noTransform,
        },
      },
      visibilityConfig: visibility(`${name}-block-trace`),
    },
    {
      // Readiness is for the load balancer's own health check, which does not pass through WAF.
      name: 'block-public-readiness',
      priority: 1,
      action: { block: {} },
      statement: {
        byteMatchStatement: {
          fieldToMatch: { uriPath: {} },
          positionalConstraint: 'STARTS_WITH',
          searchString: '/api/ready',
          textTransformations: [
            { priority: 0, type: 'URL_DECODE' },
            { priority: 1, type: 'NORMALIZE_PATH' },
          ],
        },
      },
      visibilityConfig: visibility(`${name}-block-public-readiness`),
    },
    {
      name: 'rate-limit-per-ip',
      priority: 2,
      action: { block: {} },
      statement: {
        rateBasedStatement: { limit: rateLimit, aggregateKeyType: 'IP', evaluationWindowSec: 300 },
      },
      visibilityConfig: visibility(`${name}-rate-limit`),
    },
    {
      name: 'aws-common-rules',
      priority: 3,
      overrideAction: commonRulesCountOnly ? { count: {} } : { none: {} },
      statement: {
        managedRuleGroupStatement: {
          vendorName: 'AWS',
          name: 'AWSManagedRulesCommonRuleSet',
          // Blocks bodies over 8 KB; the API accepts 16 KiB and enforces that itself, so only count.
          ruleActionOverrides: [{ name: 'SizeRestrictions_BODY', actionToUse: { count: {} } }],
        },
      },
      visibilityConfig: visibility(`${name}-common-rules`),
    },
  ];
}
