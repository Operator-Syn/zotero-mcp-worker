import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PRODUCT_HOST, PRODUCT_NAME } from '~/content/site';

const WRANGLER = fileURLToPath(new URL('../wrangler.jsonc', import.meta.url));
const WORKFLOW = fileURLToPath(new URL('../../../.github/workflows/landing.yml', import.meta.url));

/** Every key this Worker may declare. Adding a binding means adding a key here, which is the decision. */
const ALLOWED_KEYS = [
  '$schema',
  'name',
  'main',
  'compatibility_date',
  'compatibility_flags',
  'observability',
  'routes',
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** wrangler.jsonc carries comments, which JSON.parse refuses; strip them first. */
function readWranglerConfig(): Record<string, unknown> {
  const source = readFileSync(WRANGLER, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
  const parsed: unknown = JSON.parse(source);
  if (!isRecord(parsed)) throw new Error('wrangler.jsonc did not parse to an object');
  return parsed;
}

describe('the landing Worker configuration', () => {
  it('is named after the product', () => {
    expect(readWranglerConfig().name).toBe(PRODUCT_NAME.toLowerCase());
  });

  it('declares only keys that carry no binding and no secret', () => {
    expect(Object.keys(readWranglerConfig()).sort()).toEqual([...ALLOWED_KEYS].sort());
  });

  it('serves one custom domain, and it is the product host', () => {
    const { routes } = readWranglerConfig();
    expect(routes).toEqual([{ pattern: PRODUCT_HOST, custom_domain: true }]);
  });

  it('puts the product host on the syn-forge.com zone, named for the product', () => {
    expect(PRODUCT_HOST).toBe(`${PRODUCT_NAME.toLowerCase()}.syn-forge.com`);
  });
});

describe('the landing workflow', () => {
  const workflow = readFileSync(WORKFLOW, 'utf8');

  it('pins every action to a full commit SHA', () => {
    const uses = workflow.match(/^\s*(?:-\s+)?uses:\s*\S+/gm) ?? [];
    expect(uses.length).toBeGreaterThan(0);
    for (const line of uses) expect(line).toMatch(/uses:\s*[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
  });

  it('never runs with pull_request_target, which would hand secrets to a fork', () => {
    expect(workflow).not.toContain('pull_request_target');
  });

  it('keeps the Cloudflare credentials out of the check job', () => {
    const deployJob = workflow.indexOf('\n  deploy:');
    expect(deployJob).toBeGreaterThan(0);
    expect(workflow.indexOf('CLOUDFLARE_API_TOKEN')).toBeGreaterThan(deployJob);
    expect(workflow.indexOf('CLOUDFLARE_ACCOUNT_ID')).toBeGreaterThan(deployJob);
  });

  it('deploys only from main, and only after the check job', () => {
    const deployJob = workflow.slice(workflow.indexOf('\n  deploy:'));
    expect(deployJob).toContain("github.ref == 'refs/heads/main'");
    expect(deployJob).toContain('needs: check');
  });
});
