// Live PR/MR Webhook Blast-Radius Bot + Enterprise PoC Command Center
// Receives real webhooks from git-server (Gitea), queries LIVE Backstage (:7007) + LIVE Cluster API (:8443),
// and posts sticky Domino Blast-Radius reports directly onto Pull/Merge Requests!
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InMemoryBackstagePlatform, toEntityRef, type GitLabMergeRequest } from './catalog-db.ts';
import { analyzeBlastRadius, buildComponentImpactEdges } from './blast-radius.ts';
import type { BackstageEntity } from './yaml-loader.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = join(__dirname, '..');

const BACKSTAGE_INTERNAL_URL = process.env.BACKSTAGE_INTERNAL_URL ?? 'http://backstage:7007';
const CLUSTER_API_INTERNAL_URL = process.env.CLUSTER_API_INTERNAL_URL ?? 'http://service-herd:8443';
const HERD_INTERNAL_URL = process.env.HERD_INTERNAL_URL ?? 'http://service-herd:8090';
const GIT_INTERNAL_URL = process.env.GIT_INTERNAL_URL ?? 'http://git-server:3000';
const GIT_PUBLIC_URL = process.env.GIT_PUBLIC_URL ?? 'http://localhost:3001';
const GIT_ADMIN_USER = process.env.GIT_ADMIN_USER ?? 'demo-admin';
const GIT_ADMIN_PASS = process.env.GIT_ADMIN_PASS ?? 'backstage123';

const BOT_MARKER = '<!-- backstage-domino-blast-radius-bot -->';
const recentWebhookEvents: Array<Record<string, any>> = [];

function gitAuthHeader(): string {
  return 'Basic ' + Buffer.from(`${GIT_ADMIN_USER}:${GIT_ADMIN_PASS}`).toString('base64');
}

async function buildLivePlatformSnapshot(): Promise<InMemoryBackstagePlatform> {
  const [entitiesRes, workloadsRes] = await Promise.all([
    fetch(`${BACKSTAGE_INTERNAL_URL}/api/catalog/entities`),
    fetch(`${CLUSTER_API_INTERNAL_URL}/api/workloads`),
  ]);

  if (!entitiesRes.ok) {
    throw new Error(`Live Backstage returned HTTP ${entitiesRes.status}`);
  }
  const liveEntities = (await entitiesRes.json()) as BackstageEntity[];
  const workloadsRaw = workloadsRes.ok
    ? ((await workloadsRes.json()) as Record<string, any>)
    : {};

  const platform = new InMemoryBackstagePlatform();
  const insertEntity = platform.db.prepare(`
    INSERT OR REPLACE INTO entities (
      entity_ref, kind, namespace, name, owner, system_name, type,
      description, gitlab_slug, kubernetes_id, raw_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const insertRelation = platform.db.prepare(`
    INSERT OR IGNORE INTO relations (source_ref, relation_type, target_ref)
    VALUES (?, ?, ?)
  `);

  for (const entity of liveEntities) {
    const ns = entity.metadata.namespace ?? 'default';
    const ref = toEntityRef(entity.kind, entity.metadata.name, ns);
    const annotations = entity.metadata.annotations ?? {};
    insertEntity.run(
      ref,
      entity.kind,
      ns,
      entity.metadata.name,
      entity.spec?.owner?.replace(/^group:(default\/)?/i, '') ?? null,
      entity.spec?.system?.replace(/^system:(default\/)?/i, '') ?? null,
      entity.spec?.type ?? null,
      entity.metadata.description ?? null,
      annotations['gitlab.com/project-slug'] ?? null,
      annotations['backstage.io/kubernetes-id'] ?? null,
      JSON.stringify(entity)
    );

    for (const rel of entity.relations ?? []) {
      insertRelation.run(ref, rel.type, rel.targetRef);
    }
  }

  const insertWorkload = platform.db.prepare(`
    INSERT OR REPLACE INTO cluster_workloads (
      kubernetes_id, cluster, orchestrator, namespace, workload_kind,
      endpoint, replicas_ready, replicas_desired
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const [k8sId, w] of Object.entries(workloadsRaw)) {
    insertWorkload.run(
      k8sId,
      w.cluster,
      w.orchestrator,
      w.namespace,
      w.workloadKind,
      w.endpoint,
      w.replicas.ready,
      w.replicas.desired
    );
  }

  return platform;
}

async function fetchPrChangedFiles(projectSlug: string, prIndex: number): Promise<string[]> {
  const res = await fetch(
    `${GIT_INTERNAL_URL}/api/v1/repos/${projectSlug}/pulls/${prIndex}/files`,
    { headers: { Authorization: gitAuthHeader() } }
  );
  if (!res.ok) return [];
  const files = (await res.json()) as Array<{ filename: string }>;
  return files.map((f) => f.filename);
}

async function upsertGitPrComment(
  projectSlug: string,
  prIndex: number,
  markdownBody: string
): Promise<number> {
  const bodyWithMarker = `${BOT_MARKER}\n${markdownBody}`;
  const listRes = await fetch(
    `${GIT_INTERNAL_URL}/api/v1/repos/${projectSlug}/issues/${prIndex}/comments`,
    { headers: { Authorization: gitAuthHeader() } }
  );

  if (listRes.ok) {
    const existing = (await listRes.json()) as Array<{ id: number; body: string }>;
    const botComment = existing.find((c) => c.body.includes(BOT_MARKER));
    if (botComment) {
      await fetch(
        `${GIT_INTERNAL_URL}/api/v1/repos/${projectSlug}/issues/comments/${botComment.id}`,
        {
          method: 'PATCH',
          headers: {
            Authorization: gitAuthHeader(),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ body: bodyWithMarker }),
        }
      );
      return botComment.id;
    }
  }

  const createRes = await fetch(
    `${GIT_INTERNAL_URL}/api/v1/repos/${projectSlug}/issues/${prIndex}/comments`,
    {
      method: 'POST',
      headers: {
        Authorization: gitAuthHeader(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ body: bodyWithMarker }),
    }
  );
  const created = (await createRes.json()) as { id: number };
  return created.id;
}

async function listLiveGitPullRequests(): Promise<GitLabMergeRequest[]> {
  const searchRes = await fetch(`${GIT_INTERNAL_URL}/api/v1/repos/search?limit=50`, {
    headers: { Authorization: gitAuthHeader() },
  });
  if (!searchRes.ok) return [];
  const reposJson = (await searchRes.json()) as { data: Array<{ full_name: string }> };

  const allPrs: GitLabMergeRequest[] = [];
  for (const repo of reposJson.data ?? []) {
    const prRes = await fetch(
      `${GIT_INTERNAL_URL}/api/v1/repos/${repo.full_name}/pulls?state=open`,
      { headers: { Authorization: gitAuthHeader() } }
    );
    if (!prRes.ok) continue;
    const prs = (await prRes.json()) as Array<any>;
    for (const pr of prs) {
      const files = await fetchPrChangedFiles(repo.full_name, pr.number);
      allPrs.push({
        mrIid: pr.number,
        projectSlug: repo.full_name,
        title: pr.title,
        author: pr.user?.login ?? 'developer',
        sourceBranch: pr.head?.ref ?? 'feature',
        targetBranch: pr.base?.ref ?? 'main',
        webUrl: `${GIT_PUBLIC_URL}/${repo.full_name}/pulls/${pr.number}`,
        changedFiles: files,
      });
    }
  }
  return allPrs;
}

async function readJsonBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(JSON.stringify(payload, null, 2));
}

const port = Number(process.env.PORT ?? 7070);

createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', `http://localhost:${port}`);
    const path = url.pathname;

    if (req.method === 'GET' && path === '/health') {
      sendJson(res, 200, { status: 'ok', webhookEventsProcessed: recentWebhookEvents.length });
      return;
    }

    if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
      const html = readFileSync(join(ROOT_DIR, 'public', 'command-center.html'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    // Real Gitea / GitLab Pull Request Webhook Receiver
    if (req.method === 'POST' && path === '/api/webhooks/gitea') {
      const payload = await readJsonBody(req);
      const action = payload.action;
      const pr = payload.pull_request;
      const projectSlug = payload.repository?.full_name;

      if (!pr || !projectSlug) {
        sendJson(res, 200, { ignored: true, reason: 'Not a pull_request event' });
        return;
      }
      if (!['opened', 'synchronized', 'edited', 'reopened'].includes(action)) {
        sendJson(res, 200, { ignored: true, action });
        return;
      }

      const prIndex = Number(pr.number);
      const changedFiles = await fetchPrChangedFiles(projectSlug, prIndex);
      const platform = await buildLivePlatformSnapshot();
      const comp = platform.findComponentByGitLabSlug(projectSlug);

      if (!comp) {
        sendJson(res, 200, {
          ignored: true,
          reason: `Repo ${projectSlug} not mapped in live Backstage catalog`,
        });
        return;
      }

      const mrModel: GitLabMergeRequest = {
        mrIid: prIndex,
        projectSlug,
        title: pr.title,
        author: pr.user?.login ?? 'developer',
        sourceBranch: pr.head?.ref ?? 'feature',
        targetBranch: pr.base?.ref ?? 'main',
        webUrl: `${GIT_PUBLIC_URL}/${projectSlug}/pulls/${prIndex}`,
        changedFiles,
      };

      const report = analyzeBlastRadius(platform, comp.entityRef, { mr: mrModel });
      const commentId = await upsertGitPrComment(
        projectSlug,
        prIndex,
        report.gitlabMarkdownComment
      );

      const eventRecord = {
        timestamp: new Date().toISOString(),
        action,
        projectSlug,
        prIndex,
        title: pr.title,
        webUrl: mrModel.webUrl,
        riskLevel: report.riskLevel,
        impactedCount: report.impactedComponents.length,
        crossClusterCount: report.crossClusterImpacts.length,
        commentId,
      };
      recentWebhookEvents.unshift(eventRecord);
      console.log(`[Webhook Bot] Posted Blast-Radius comment #${commentId} on ${projectSlug}#${prIndex} (${report.riskLevel})`);

      sendJson(res, 200, { ok: true, eventRecord, report });
      return;
    }

    // Live Topology API (sourced from real running Backstage + Cluster API!)
    if (req.method === 'GET' && path === '/api/live/topology') {
      const platform = await buildLivePlatformSnapshot();
      const entities = platform.getAllEntities().map((e) => {
        const k8sId = e.metadata.annotations?.['backstage.io/kubernetes-id'];
        return { ...e, workload: platform.getWorkload(k8sId) };
      });
      const prs = await listLiveGitPullRequests();
      sendJson(res, 200, {
        entities,
        componentEdges: buildComponentImpactEdges(platform, true),
        pullRequests: prs,
        recentWebhookEvents,
      });
      return;
    }

    // Inspect Blast Radius for a live PR or Component against LIVE Backstage
    if (req.method === 'POST' && path === '/api/live/analyze') {
      const body = await readJsonBody(req);
      const platform = await buildLivePlatformSnapshot();
      const comp = body.projectSlug
        ? platform.findComponentByGitLabSlug(body.projectSlug)
        : platform.getEntityByRef(toEntityRef('component', body.componentName));
      if (!comp) {
        sendJson(res, 404, { error: 'Component not found in live Backstage catalog' });
        return;
      }
      const report = analyzeBlastRadius(platform, comp.entityRef, { mr: body.mr });
      sendJson(res, 200, { report });
      return;
    }

    // Proxy live Service Herd order execution for browser Command Center
    if (req.method === 'POST' && path === '/api/live/herd-order') {
      const body = await readJsonBody(req);
      const breaking = Boolean(body.simulateBreakingChange);
      const herdRes = await fetch(
        `${HERD_INTERNAL_URL}/demo/order?simulateBreakingChange=${breaking}`
      );
      const data = await herdRes.json();
      sendJson(res, 200, data);
      return;
    }

    sendJson(res, 404, { error: `Unknown endpoint: ${path}` });
  } catch (err: any) {
    console.error('[Webhook Bot Error]', err);
    sendJson(res, 500, { error: err?.message ?? String(err) });
  }
}).listen(port, '0.0.0.0', () => {
  console.log(`[Blast-Radius Webhook Bot & Command Center] listening on :${port}`);
});
