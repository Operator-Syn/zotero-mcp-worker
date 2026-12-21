import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PRODUCT_HOST, PRODUCT_NAME } from '~/content/site';

const WRANGLER = fileURLToPath(new URL('../wrangler.jsonc', import.meta.url));
const WORKFLOW = fileURLToPath(new URL('../../../.github/workflows/landing.yml', import.meta.url));
/** The MCP Worker's canonical host: the deploy tells customers the legal pages changed by calling it. */
const MCP_HOST = 'zotero-mcp.syn-forge.com';

/** Every key this Worker may declare. None of them is a binding; adding a binding means adding a key here. */
const ALLOWED_KEYS: readonly string[] = [
  '$schema',
  'name',
  'main',
  'compatibility_date',
  'compatibility_flags',
  'observability',
  'routes',
  'workers_dev',
  'preview_urls',
];

/** Keys the deploy cannot work without. */
const REQUIRED_KEYS: readonly string[] = ['name', 'main', 'compatibility_date', 'routes'];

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

  it('declares only keys that carry no binding and no secret, and the keys a deploy needs', () => {
    const keys = Object.keys(readWranglerConfig());
    expect(keys.filter((key) => !ALLOWED_KEYS.includes(key))).toEqual([]);
    expect(REQUIRED_KEYS.filter((key) => !keys.includes(key))).toEqual([]);
  });

  it('serves one custom domain, and it is the product host', () => {
    expect(readWranglerConfig().routes).toEqual([{ pattern: PRODUCT_HOST, custom_domain: true }]);
  });

  it('puts the product host on the syn-forge.com zone, named for the product', () => {
    expect(PRODUCT_HOST).toBe(`${PRODUCT_NAME.toLowerCase()}.syn-forge.com`);
  });
});

describe('the landing workflow', () => {
  /** The file without comment lines, so a rule that is commented out does not count as a rule. */
  const workflow = readFileSync(WORKFLOW, 'utf8')
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');

  /** One job's text: from its two-space header to the next job at that indent, or the end of the file. */
  function job(name: string): string {
    const header = `\n  ${name}:\n`;
    const start = workflow.indexOf(header);
    if (start === -1) throw new Error(`the workflow has no job named ${name}`);
    const body = workflow.slice(start + 1);
    const next = body.slice(1).search(/\n {2}[\w-]+:\n/);
    return next === -1 ? body : body.slice(0, next + 1);
  }

  const count = (text: string, pattern: RegExp) => (text.match(pattern) ?? []).length;

  it('pins every action to a full commit SHA', () => {
    const uses = workflow.match(/^\s*(?:-\s+)?uses:\s*\S+/gm) ?? [];
    expect(uses.length).toBeGreaterThan(0);
    for (const line of uses) expect(line).toMatch(/uses:\s*[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
  });

  it('never runs with pull_request_target, which would hand secrets to a fork', () => {
    expect(workflow).not.toContain('pull_request_target');
  });

  it('asks for read-only repository access and never for write', () => {
    expect(workflow).toMatch(/^permissions:\n {2}contents: read$/m);
    expect(workflow).not.toMatch(/:\s*write\b/);
  });

  it('does not leave the checkout token in the working tree', () => {
    const checkouts = count(workflow, /uses:\s*actions\/checkout@/g);
    expect(checkouts).toBeGreaterThan(0);
    expect(count(workflow, /persist-credentials:\s*false/g)).toBe(checkouts);
  });

  it('reads the Cloudflare credentials in the deploy job and nowhere else', () => {
    const secrets = /secrets\.CLOUDFLARE_[A-Z_]+/g;
    const everywhere = count(workflow, secrets);
    expect(everywhere).toBeGreaterThan(0);
    expect(count(job('deploy'), secrets)).toBe(everywhere);
  });

  it('triggers on pushes to main only, never on a branch push', () => {
    expect(workflow).toMatch(/^ {2}push:\n {4}branches: \[main\]$/m);
  });

  it('deploys only from main, only outside a pull request, and only after the check job', () => {
    const deploy = job('deploy');
    const gate = deploy.match(/^\s*if:\s*(.+)$/m);
    expect(gate?.[1]?.trim()).toBe("github.event_name != 'pull_request' && github.ref == 'refs/heads/main'");
    expect(deploy).toMatch(/^\s*needs:\s*check\s*$/m);
  });

  it('names only canonical product hosts, so a rename cannot leave a stale one', () => {
    // Two Workers serve the product. This deploy publishes the site at PRODUCT_HOST and smoke-tests it
    // there; it also tells customers the legal pages changed, by calling the MCP Worker on its own
    // canonical host (`apps/mcp/AGENTS.md`, "One canonical hostname"). Any other syn-forge address in
    // this workflow is a host nobody maintains, which is the failure this test exists for.
    const canonical = [`https://${PRODUCT_HOST}`, `https://${MCP_HOST}`].sort();
    const named = [...new Set(workflow.match(/https:\/\/[\w.-]+\.syn-forge\.com/g) ?? [])].sort();
    expect(named).toEqual(canonical);
  });
});
