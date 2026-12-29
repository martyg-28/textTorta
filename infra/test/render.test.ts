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

  it('migrates before the web deploy, checks liveness only and leaves the worker to follow by hand', () => {
    const web = service('web');
    expect(web.preDeployCommand).toBe('node --import /app/db-env.mjs /app/migrate.mjs');
    expect(web.healthCheckPath).toBe('/api/health');
    expect(vars(web).get('READY_LOCAL_ONLY')?.value).toBe('true');
    expect(service('worker').preDeployCommand).toBeUndefined();
    expect(service('worker').autoDeployTrigger).toBe('off');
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
      'DB_OWNER_USER',
      'DB_OWNER_PASSWORD',
    ]) {
      expect(web.has(key), key).toBe(true);
    }
    expect(web.get('DB_PASSWORD_ENCODING')?.value).toBe('plain');
    // The worker never holds the owner credentials.
    expect([...vars(service('worker')).keys()].filter((k) => k.startsWith('DB_OWNER'))).toEqual([]);
  });
});
