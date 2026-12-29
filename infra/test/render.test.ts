import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

/** Render publishes no schema this repository can check against, so the parts that matter are asserted here. */
const root = path.resolve(import.meta.dirname, '../..');

interface EnvVar {
  key: string;
  value?: string;
  sync?: boolean;
  generateValue?: boolean;
}
interface Service {
  type: string;
  name: string;
  runtime: string;
  plan: string;
  region: string;
  dockerfilePath: string;
  dockerContext: string;
  autoDeployTrigger: string;
  preDeployCommand?: string;
  initialDeployHook?: string;
  healthCheckPath?: string;
  envVars: EnvVar[];
}

const blueprint = parse(readFileSync(path.join(root, 'render.yaml'), 'utf8')) as {
  services: Service[];
};
const service = (type: string): Service => {
  const found = blueprint.services.filter((s) => s.type === type);
  expect(found).toHaveLength(1);
  return found[0] as Service;
};
const vars = (s: Service): Map<string, EnvVar> => new Map(s.envVars.map((v) => [v.key, v]));

const SECRET = /(PASSWORD|SECRET)$/;
const DB_KEYS = [
  'DB_HOST',
  'DB_NAME',
  'DB_APP_USER',
  'DB_APP_PASSWORD',
  'DB_SYSTEM_USER',
  'DB_SYSTEM_PASSWORD',
];

describe('render.yaml', () => {
  it('declares exactly a web service and a worker, from the committed Dockerfiles', () => {
    expect(blueprint.services.map((s) => s.type).sort()).toEqual(['web', 'worker']);
    for (const s of blueprint.services) {
      expect(s.runtime).toBe('docker');
      expect(s.dockerContext).toBe('.');
      expect(existsSync(path.join(root, s.dockerfilePath))).toBe(true);
    }
    expect(service('web').dockerfilePath).toBe('./infra/docker/web.Dockerfile');
    expect(service('worker').dockerfilePath).toBe('./infra/docker/worker.Dockerfile');
  });

  it('uses paid Starter instances in the database region', () => {
    for (const s of blueprint.services) {
      expect(s.plan).toBe('starter');
      expect(s.region).toBe('virginia');
    }
  });

  it('leaves migrating and deploying to the workflow, and checks liveness only', () => {
    for (const s of blueprint.services) {
      expect(s.preDeployCommand).toBeUndefined();
      expect(s.initialDeployHook).toBeUndefined();
      expect(s.autoDeployTrigger).toBe('off');
    }
    const web = service('web');
    expect(web.healthCheckPath).toBe('/api/health');
    expect(vars(web).get('READY_LOCAL_ONLY')?.value).toBe('true');
  });

  it('gives no service the database owner credentials', () => {
    for (const s of blueprint.services) {
      expect([...vars(s).keys()].filter((k) => /OWNER|ADMIN/.test(k))).toEqual([]);
      for (const v of s.envVars) expect(v.value).not.toBe('tt_owner');
    }
  });

  it('holds no secret value: every password and secret is asked for, on the service itself', () => {
    expect(Object.keys(blueprint)).toEqual(['services']);
    for (const s of blueprint.services) {
      for (const v of s.envVars) {
        expect(Object.keys(v).sort(), v.key).toEqual(
          v.sync === false ? ['key', 'sync'] : ['key', 'value'],
        );
        if (SECRET.test(v.key)) expect(v.sync, v.key).toBe(false);
        expect(v.value ?? '', v.key).not.toMatch(/:\/\/[^/]*@/);
      }
    }
  });

  it('gives each service what it reads, with messaging and live sending off', () => {
    for (const s of blueprint.services) {
      const env = vars(s);
      expect(env.get('TT_ENV')?.value).toBe('production');
      expect(env.get('MESSAGING_PROVIDER')?.value).toBe('none');
      expect(env.get('LIVE_SENDING_ENABLED')?.value).toBe('false');
      for (const key of DB_KEYS) expect(env.has(key), key).toBe(true);
    }
    const web = vars(service('web'));
    for (const key of [
      'APP_BASE_URL',
      'AUTH_REDIRECT_URI',
      'AUTH_ISSUER',
      'AUTH_CLIENT_ID',
      'SESSION_SECRET',
    ]) {
      expect(web.has(key), key).toBe(true);
    }
  });
});

describe('.github/workflows/deploy-render.yml', () => {
  interface Step {
    run?: string;
    if?: string;
    env?: Record<string, string>;
  }
  const text = readFileSync(path.join(root, '.github/workflows/deploy-render.yml'), 'utf8');
  const workflow = parse(text) as {
    on: Record<string, unknown>;
    permissions: Record<string, string>;
    jobs: { deploy: { environment: string; if: string; steps: Step[] } };
  };
  const { deploy } = workflow.jobs;
  const at = (found: (step: Step) => boolean): number => {
    const index = deploy.steps.findIndex(found);
    expect(index).toBeGreaterThanOrEqual(0);
    return index;
  };
  const MIGRATE = 'infra/scripts/render-migrate.sh texttorta-web:migrate';

  it('runs by hand or after CI passed on main, with read access only, in a per-stage environment', () => {
    expect(Object.keys(workflow.on).sort()).toEqual(['workflow_dispatch', 'workflow_run']);
    expect(workflow.permissions).toEqual({ contents: 'read' });
    expect(Object.keys(workflow.jobs)).toEqual(['deploy']);
    expect(deploy).not.toHaveProperty('permissions');
    expect(deploy.environment).toMatch(/^render-\$\{\{/);
    for (const condition of ["conclusion == 'success'", "event == 'push'", 'head_repository']) {
      expect(deploy.if).toContain(condition);
    }
  });

  it('pins every action to a commit', () => {
    const uses = [...text.matchAll(/uses:\s*(.+)/g)].map((m) => m[1]);
    expect(uses.length).toBeGreaterThan(0);
    for (const u of uses) expect(u).toMatch(/^\S+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
  });

  it('migrates, then deploys the web service, then the worker, each at the migrated commit', () => {
    const hook = (name: string) => (s: Step) => s.env?.HOOK === `\${{ secrets.${name} }}`;
    const migrate = at((s) => s.run === MIGRATE);
    const web = at(hook('RENDER_WEB_DEPLOY_HOOK'));
    const worker = at(hook('RENDER_WORKER_DEPLOY_HOOK'));
    expect(migrate).toBeLessThan(web);
    expect(web).toBeLessThan(worker);
    for (const step of [deploy.steps[web], deploy.steps[worker]]) {
      expect(step?.run).toContain('"${HOOK}&ref=${SHA}"');
      // Only migrate_only skips it, so a failed migration (which fails the job) stops it too.
      expect(step?.if).toBe("env.MIGRATE_ONLY != 'true'");
    }
  });

  it('gives the owner password to the migration step only, from the environment secrets', () => {
    const holders = deploy.steps.filter((s) => s.env?.DB_OWNER_PASSWORD !== undefined);
    expect(holders.map((s) => s.run)).toEqual([MIGRATE]);
    const env = holders[0]?.env ?? {};
    for (const key of ['DB_OWNER_PASSWORD', 'DB_APP_PASSWORD', 'DB_SYSTEM_PASSWORD']) {
      expect(env[key]).toBe(`\${{ secrets.${key} }}`);
    }
    expect(env.AUTH_ISSUER).toBe('${{ vars.AUTH_ISSUER }}');
    // The logins the services sign in as are the ones the migration creates.
    for (const key of ['DB_APP_USER', 'DB_SYSTEM_USER']) {
      expect(env[key]).toBe(vars(service('web')).get(key)?.value);
    }
  });

  it('runs the web image migration entrypoint with the settings it expects', () => {
    const script = readFileSync(path.join(root, 'infra/scripts/render-migrate.sh'), 'utf8');
    expect(script).toContain('-e TT_ENV=production -e DB_PASSWORD_ENCODING=plain');
    expect(script).toContain('node --import /app/db-env.mjs /app/migrate.mjs');
  });
});
