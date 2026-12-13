// Git Server (Gitea) Enterprise Repository & Pull Request Seeder
// Phase 1 (--phase=repos): Creates orgs, 8 individual microservice Git repos (each owning its own catalog-info.yaml),
//                          and platform/architecture-catalog so LIVE Backstage ingests everything from Git over HTTP!
// Phase 2 (--phase=prs):   Attaches PR webhooks to all 8 repos pointing to blast-radius-bot and opens 3 real Pull Requests
//                          so the live webhook pipeline runs end-to-end against running Backstage!
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseMultiDocYaml, type BackstageEntity } from './yaml-loader.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = join(__dirname, '..');

const GIT_URL = process.env.GIT_INTERNAL_URL ?? 'http://git-server:3000';
const BACKSTAGE_URL = process.env.BACKSTAGE_INTERNAL_URL ?? 'http://backstage:7007';
const BOT_WEBHOOK_URL = process.env.BOT_WEBHOOK_URL ?? 'http://blast-radius-bot:7070/api/webhooks/gitea';
const ADMIN_USER = process.env.GIT_ADMIN_USER ?? 'demo-admin';
const ADMIN_PASS = process.env.GIT_ADMIN_PASS ?? 'backstage123';

function authHeader(): string {
  return 'Basic ' + Buffer.from(`${ADMIN_USER}:${ADMIN_PASS}`).toString('base64');
}

async function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForUrl(url: string, label: string, timeoutMs = 120000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) {
        console.log(`[Seeder] ${label} is ready (${url})`);
        return;
      }
    } catch {
      // retry
    }
    await sleep(1500);
  }
  throw new Error(`Timed out waiting for ${label} at ${url}`);
}

async function gitApi(method: string, path: string, body?: unknown): Promise<{ status: number; data: any }> {
  const res = await fetch(`${GIT_URL}/api/v1${path}`, {
    method,
    headers: {
      Authorization: authHeader(),
      'Content-Type': 'application/json',
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data };
}

function serializeComponentYaml(entity: BackstageEntity): string {
  const lines: string[] = [
    `apiVersion: ${entity.apiVersion}`,
    `kind: ${entity.kind}`,
    `metadata:`,
    `  name: ${entity.metadata.name}`,
  ];
  if (entity.metadata.description) {
    lines.push(`  description: "${entity.metadata.description.replace(/"/g, '\\"')}"`);
  }
  if (entity.metadata.annotations) {
    lines.push(`  annotations:`);
    for (const [k, v] of Object.entries(entity.metadata.annotations)) {
      lines.push(`    ${k}: ${v}`);
    }
  }
  lines.push(`spec:`);
  for (const field of ['type', 'lifecycle', 'owner', 'system'] as const) {
    if (entity.spec?.[field]) {
      lines.push(`  ${field}: ${entity.spec[field]}`);
    }
  }
  for (const listField of ['providesApis', 'consumesApis', 'dependsOn'] as const) {
    const arr = entity.spec?.[listField];
    if (arr && arr.length > 0) {
      lines.push(`  ${listField}:`);
      for (const item of arr) {
        lines.push(`    - ${item}`);
      }
    }
  }
  return lines.join('\n') + '\n';
}

async function ensureOrg(orgName: string): Promise<void> {
  const check = await gitApi('GET', `/orgs/${orgName}`);
  if (check.status === 200) return;
  const res = await gitApi('POST', '/orgs', {
    username: orgName,
    visibility: 'public',
  });
  if (res.status !== 201 && res.status !== 422) {
    throw new Error(`Failed creating org ${orgName}: ${res.status} ${JSON.stringify(res.data)}`);
  }
}

async function ensureRepo(orgName: string, repoName: string, description: string): Promise<boolean> {
  const check = await gitApi('GET', `/repos/${orgName}/${repoName}`);
  if (check.status === 200) return false;
  const res = await gitApi('POST', `/orgs/${orgName}/repos`, {
    name: repoName,
    description,
    private: false,
    auto_init: true,
    default_branch: 'main',
  });
  if (res.status !== 201) {
    throw new Error(`Failed creating repo ${orgName}/${repoName}: ${res.status} ${JSON.stringify(res.data)}`);
  }
  return true;
}

async function upsertFile(
  slug: string,
  filePath: string,
  content: string,
  branch: string,
  message: string,
  newBranch?: string
): Promise<void> {
  const encodedPath = filePath.split('/').map(encodeURIComponent).join('/');
  const targetBranch = newBranch ?? branch;
  const check = await gitApi('GET', `/repos/${slug}/contents/${encodedPath}?ref=${encodeURIComponent(targetBranch)}`);
  const b64 = Buffer.from(content, 'utf8').toString('base64');

  if (check.status === 200 && check.data?.sha && !newBranch) {
    await gitApi('PUT', `/repos/${slug}/contents/${encodedPath}`, {
      message,
      content: b64,
      sha: check.data.sha,
      branch,
    });
    return;
  }

  const payload: Record<string, any> = {
    message,
    content: b64,
  };
  if (newBranch) {
    payload.branch = branch;
    payload.new_branch = newBranch;
  } else {
    payload.branch = branch;
  }

  // If file already existed on base branch when branching, we pass its sha from base branch
  if (newBranch) {
    const baseCheck = await gitApi(
      'GET',
      `/repos/${slug}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`
    );
    if (baseCheck.status === 200 && baseCheck.data?.sha) {
      payload.sha = baseCheck.data.sha;
      await gitApi('PUT', `/repos/${slug}/contents/${encodedPath}`, payload);
      return;
    }
  }

  await gitApi('POST', `/repos/${slug}/contents/${encodedPath}`, payload);
}

async function seedRepositories(): Promise<void> {
  await waitForUrl(`${GIT_URL}/api/v1/version`, 'Git Server (Gitea)');

  // 1. Seed platform/architecture-catalog (Domains, Groups, Systems, shared APIs & DB Resources)
  await ensureOrg('platform');
  await ensureRepo(
    'platform',
    'architecture-catalog',
    'Shared Backstage Domains, Teams, Systems, API contracts, and Infrastructure Resources'
  );

  for (const file of ['org-and-domains.yaml', 'systems.yaml', 'apis-and-resources.yaml']) {
    const raw = readFileSync(join(ROOT_DIR, 'catalog', file), 'utf8');
    await upsertFile('platform/architecture-catalog', file, raw, 'main', `chore: sync ${file}`);
  }

  // 2. Seed all 8 individual microservice repositories in their real orgs
  const componentsRaw = readFileSync(join(ROOT_DIR, 'catalog', 'components.yaml'), 'utf8');
  const components = parseMultiDocYaml(componentsRaw);

  for (const comp of components) {
    const slug = comp.metadata.annotations?.['gitlab.com/project-slug']!;
    const [org, repo] = slug.split('/');
    await ensureOrg(org);
    await ensureRepo(org, repo, comp.metadata.description ?? repo);

    // Commit service's own catalog-info.yaml right in its repo root!
    await upsertFile(
      slug,
      'catalog-info.yaml',
      serializeComponentYaml(comp),
      'main',
      `docs(backstage): register ${comp.metadata.name} catalog-info.yaml`
    );

    // Commit realistic baseline files so PR diffs are authentic
    if (slug === 'commerce/order-service') {
      await upsertFile(
        slug,
        'api/openapi.yaml',
        `openapi: 3.0.3\ninfo:\n  title: Order Service REST API\n  version: 1.4.0\ncomponents:\n  schemas:\n    OrderResponse:\n      type: object\n      required: [orderId, totalAmount]\n      properties:\n        orderId: { type: string }\n        totalAmount: { type: number }\n`,
        'main',
        'feat: baseline v1 OpenAPI contract'
      );
      await upsertFile(
        slug,
        'events/order-created.asyncapi.yaml',
        `asyncapi: 2.6.0\ninfo:\n  title: OrderCreated Event\n  version: 1.2.0\nchannels:\n  commerce.orders.v1:\n    subscribe:\n      message:\n        payload:\n          required: [orderId, totalAmount]\n          properties:\n            orderId: { type: string }\n            totalAmount: { type: number }\n`,
        'main',
        'feat: baseline v1 AsyncAPI contract'
      );
    } else if (slug === 'legacy-fin/payment-adapter') {
      await upsertFile(
        slug,
        'db/migration/V17__init_settlement_ledger.sql',
        `CREATE TABLE FIN_BILLING.SETTLEMENTS (\n  ID VARCHAR2(36) PRIMARY KEY,\n  SETTLEMENT_REF VARCHAR2(64) NOT NULL,\n  TOTAL_AMOUNT NUMBER(12,2) NOT NULL\n);\n`,
        'main',
        'chore: baseline Oracle schema'
      );
    } else if (slug === 'commerce/storefront-bff') {
      await upsertFile(
        slug,
        'src/components/PromoBanner.tsx',
        `export const PromoBanner = () => <div className="p-4">Free shipping over $50</div>;\n`,
        'main',
        'feat: initial PromoBanner'
      );
    }
  }

  console.log('[Seeder] Phase 1 complete: All 9 Git repositories & catalog-info.yaml files committed!');
}

async function ensureWebhook(slug: string): Promise<void> {
  const list = await gitApi('GET', `/repos/${slug}/hooks`);
  if (
    list.status === 200 &&
    Array.isArray(list.data) &&
    list.data.some((h: any) => h.config?.url === BOT_WEBHOOK_URL)
  ) {
    return;
  }
  await gitApi('POST', `/repos/${slug}/hooks`, {
    type: 'gitea',
    active: true,
    events: ['pull_request'],
    config: {
      url: BOT_WEBHOOK_URL,
      content_type: 'json',
    },
  });
}

async function seedPullRequests(): Promise<void> {
  await waitForUrl(`${GIT_URL}/api/v1/version`, 'Git Server (Gitea)');
  await waitForUrl(`${BOT_WEBHOOK_URL.replace('/api/webhooks/gitea', '/health')}`, 'Blast-Radius Webhook Bot');
  await waitForUrl(`${BACKSTAGE_URL}/api/catalog/entities`, 'Live Backstage Catalog API', 180000);

  // Wait until Backstage has finished ingesting our 8 Component entities from Git!
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    const res = await fetch(`${BACKSTAGE_URL}/api/catalog/entities`);
    if (res.ok) {
      const items = (await res.json()) as any[];
      const compCount = items.filter((e) => e.kind === 'Component').length;
      if (compCount >= 8) {
        console.log(`[Seeder] Live Backstage catalog hydrated (${items.length} entities, ${compCount} components)!`);
        break;
      }
      console.log(`[Seeder] Waiting for Backstage catalog ingestion (currently ${compCount}/8 components)...`);
    }
    await sleep(2000);
  }

  // Attach real PR webhooks on all 8 microservice repos
  const componentsRaw = readFileSync(join(ROOT_DIR, 'catalog', 'components.yaml'), 'utf8');
  for (const comp of parseMultiDocYaml(componentsRaw)) {
    const slug = comp.metadata.annotations?.['gitlab.com/project-slug']!;
    await ensureWebhook(slug);
  }

  // Open 3 realistic Pull/Merge Requests (automatically triggering live PR webhooks!)
  const scenarios = [
    {
      slug: 'commerce/order-service',
      branch: 'feat/tax-breakdown-payload',
      title: 'feat(orders): split totalAmount into subtotal + taxBreakdown in REST & Kafka events',
      body: 'Refactors order monetary fields for itemized tax reporting. New team member PR—checking if any legacy consumers still read `totalAmount`.',
      changes: [
        {
          path: 'api/openapi.yaml',
          content: `openapi: 3.0.3\ninfo:\n  title: Order Service REST API\n  version: 2.0.0\ncomponents:\n  schemas:\n    OrderResponse:\n      type: object\n      required: [orderId, subtotal, taxBreakdown]\n      properties:\n        orderId: { type: string }\n        subtotal: { type: number }\n        taxBreakdown: { type: object }\n`,
        },
        {
          path: 'events/order-created.asyncapi.yaml',
          content: `asyncapi: 2.6.0\ninfo:\n  title: OrderCreated Event\n  version: 2.0.0\nchannels:\n  commerce.orders.v1:\n    subscribe:\n      message:\n        payload:\n          required: [orderId, subtotal, taxBreakdown]\n          properties:\n            orderId: { type: string }\n            subtotal: { type: number }\n`,
        },
      ],
    },
    {
      slug: 'legacy-fin/payment-adapter',
      branch: 'refactor/settlement-column-rename',
      title: 'refactor(db): rename SETTLEMENT_REF column on shared Oracle billing table',
      body: 'Renames `SETTLEMENT_REF` to `BANK_CLEARING_REF` in shared Oracle `FIN_BILLING` schema.',
      changes: [
        {
          path: 'db/migration/V18__rename_settlement_ref.sql',
          content: `ALTER TABLE FIN_BILLING.SETTLEMENTS RENAME COLUMN SETTLEMENT_REF TO BANK_CLEARING_REF;\n`,
        },
      ],
    },
    {
      slug: 'commerce/storefront-bff',
      branch: 'fix/promo-banner-padding',
      title: 'fix(checkout-ui): adjust promo banner padding on mobile Safari',
      body: 'Minor responsive CSS padding fix on the checkout banner.',
      changes: [
        {
          path: 'src/components/PromoBanner.tsx',
          content: `export const PromoBanner = () => <div className="px-6 py-3">Free shipping over $50</div>;\n`,
        },
      ],
    },
  ];

  for (const sc of scenarios) {
    const existingPrs = await gitApi('GET', `/repos/${sc.slug}/pulls?state=open`);
    if (existingPrs.status === 200 && Array.isArray(existingPrs.data) && existingPrs.data.length > 0) {
      continue;
    }

    // Create feature branch on first file edit, commit remaining files onto that branch
    for (let i = 0; i < sc.changes.length; i++) {
      const ch = sc.changes[i];
      if (i === 0) {
        await upsertFile(sc.slug, ch.path, ch.content, 'main', sc.title, sc.branch);
      } else {
        await upsertFile(sc.slug, ch.path, ch.content, sc.branch, sc.title);
      }
    }

    const prRes = await gitApi('POST', `/repos/${sc.slug}/pulls`, {
      title: sc.title,
      body: sc.body,
      head: sc.branch,
      base: 'main',
    });
    console.log(`[Seeder] Opened PR ${sc.slug}#${prRes.data?.number} -> "${sc.title}"`);
  }

  console.log('[Seeder] Phase 2 complete: Webhooks wired & 3 live Pull Requests opened!');
}

const phase = process.argv.find((a) => a.startsWith('--phase='))?.split('=')[1] ?? 'repos';
if (phase === 'repos') {
  seedRepositories().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
} else {
  seedPullRequests().catch((e) => {
    console.error(e);
    process.exitCode = 1;
  });
}
