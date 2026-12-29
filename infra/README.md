# infra

The Dockerfiles (`docker/`, used by both Render and AWS), and the AWS CDK app and deploy scripts of the alternative
hosting. Implemented and synthesised, not deployed. The default hosting is Render: `../render.yaml`.
See [`docs/DEPLOYMENT.md`](../docs/DEPLOYMENT.md).

```
npm -w infra run synth
npm -w infra test
```
