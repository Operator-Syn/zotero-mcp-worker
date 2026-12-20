import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The workspace is a real app, not a scaffold with a passing suite. These checks fail if it goes back to being one,
 * and hold the rules that make it safe to leave unguarded: it binds nothing, it holds no secret, and it does not import
 * the shared layer that talks to D1 and decrypts keys.
 */

const root = (path: string) => resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', path);
const read = (path: string) => readFileSync(root(path), 'utf8');

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function wrangler(): Record<string, unknown> {
  const source = read('wrangler.jsonc')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
  const parsed: unknown = JSON.parse(source);
  if (!isRecord(parsed)) throw new Error('wrangler.jsonc did not parse to an object');
  return parsed;
}

function files(dir: string): string[] {
  return readdirSync(root(dir)).flatMap((name) => {
    const path = `${dir}/${name}`;
    return statSync(root(path)).isDirectory() ? files(path) : [path];
  });
}

describe('the Worker configuration', () => {
  /** Every key the Worker may declare. None is a binding, a var or a secret; adding one means adding it here, on purpose. */
  const ALLOWED = ['$schema', 'name', 'main', 'compatibility_date', 'compatibility_flags', 'observability', 'routes'];

  it('declares no binding, no var and no secret', () => {
    const keys = Object.keys(wrangler());
    expect(keys.filter((key) => !ALLOWED.includes(key))).toEqual([]);
    for (const forbidden of ['vars', 'secrets', 'd1_databases', 'kv_namespaces', 'services', 'r2_buckets']) {
      expect(keys, forbidden).not.toContain(forbidden);
    }
  });

  it('serves one custom domain, the dashboard’s, which is the origin the Workers trust', () => {
    // No custom domain: the hostname is nested, Cloudflare issues no free certificate for it,
    // and nginx on the VPS terminates TLS and proxies to the Worker's workers.dev host.
    expect(wrangler().routes).toBeUndefined();
  });

  it('commits no secret file: only templates may sit beside the config', () => {
    const stray = readdirSync(root('.')).filter((name) => name.startsWith('.dev.vars') || name.startsWith('.env'));
    expect(stray).toEqual([]);
  });
});

describe('the package', () => {
  const manifest = JSON.parse(read('package.json')) as {
    name: string;
    description: string;
    scripts: Record<string, string>;
    dependencies: Record<string, string>;
  };

  it('is named for the workspace and no longer calls itself a scaffold', () => {
    expect(manifest.name).toBe('@zmcp/dashboard');
    expect(manifest.description).not.toMatch(/scaffold/i);
    expect(read('AGENTS.md')).not.toMatch(/scaffold/i);
  });

  it('builds, tests and deploys through the scripts the other apps have', () => {
    for (const script of ['dev', 'build', 'deploy', 'cf-typegen', 'typecheck', 'lint', 'test', 'check']) {
      expect(manifest.scripts[script], script).toBeDefined();
    }
  });

  it('depends on no shared data layer', () => {
    expect(Object.keys(manifest.dependencies)).not.toContain('@zmcp/core');
  });

  it('carries three.js as a client dependency only, behind the boundary test', () => {
    // It was once "carries no three.js". The cabinet above the drawers (issue #104) needs it, so the rule became the one
    // `apps/landing` keeps: it lives in src/three/ and the Worker never reaches it. tests/jsdom/threeBoundary.test.ts
    // holds that, and this holds the version to the landing page's so the two cannot drift into two copies of three.
    const landing = JSON.parse(read('../landing/package.json')) as { dependencies: Record<string, string> };
    expect(manifest.dependencies.three).toBe(landing.dependencies.three);
  });

  it('imports nothing from @zmcp/core in the code it ships', () => {
    for (const file of files('src').filter((name) => /\.tsx?$/.test(name))) {
      expect(read(file), file).not.toMatch(/from\s+['"]@zmcp\/core/);
    }
  });
});

describe('the placeholder guard', () => {
  it('has a page, not an empty route', () => {
    expect(existsSync(root('src/routes/index.tsx'))).toBe(true);
    expect(read('src/routes/index.tsx')).toContain('ConnectPage');
    expect(existsSync(root('src/routes/__root.tsx'))).toBe(true);
  });

  it('has no test that cannot fail: every test file asserts something, and none is skipped or a TODO', () => {
    const tests = files('tests').filter((name) => /\.test\.tsx?$/.test(name));
    expect(tests.length).toBeGreaterThanOrEqual(5);
    for (const file of tests) {
      const source = read(file);
      expect(source, file).toMatch(/expect\(/);
      expect(source, file).not.toMatch(/\b(it|test|describe)\.(skip|todo|only)\b/);
      expect(source, file).not.toMatch(/expect\((true|1|'ok')\)\.(toBe|toEqual)\((true|1|'ok')\)/);
    }
  });

  it('writes the key nowhere the page can keep it: no storage call outside the motion switch', () => {
    for (const file of files('src').filter((name) => /\.tsx?$/.test(name))) {
      const source = read(file);
      if (file === 'src/hooks/useMotion.ts') continue;
      expect(source, file).not.toMatch(/localStorage|sessionStorage|document\.cookie|indexedDB/);
    }
  });
});
