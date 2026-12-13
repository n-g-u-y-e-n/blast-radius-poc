// Mock Backstage + Multi-Cluster K8s/OpenShift + Self-Hosted GitLab Router & HTTP Server (In-Memory SQLite).
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InMemoryBackstagePlatform, toEntityRef, type GitLabMergeRequest } from './catalog-db.ts';
import { analyzeBlastRadius, buildComponentImpactEdges } from './blast-radius.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = join(__dirname, '..');

export function createSeededPlatform(): InMemoryBackstagePlatform {
  const platform = new InMemoryBackstagePlatform();
  platform.seedFromFiles(
    join(ROOT_DIR, 'catalog'),
    join(ROOT_DIR, 'mocks', 'cluster-workloads.json'),
    join(ROOT_DIR, 'mocks', 'gitlab-mrs.json')
  );
  return platform;
}

export interface ApiResponse {
  status: number;
  contentType: string;
  body: any;
}

export function handleRequest(
  platform: InMemoryBackstagePlatform,
  method: string,
  rawUrl: string,
  body: Record<string, any> = {}
): ApiResponse {
  try {
    const url = new URL(rawUrl, 'http://localhost');
    const path = url.pathname;

    // Interactive PoC Web UI (100% offline/self-contained)
    if (method === 'GET' && (path === '/' || path === '/index.html')) {
      const html = readFileSync(join(ROOT_DIR, 'public', 'index.html'), 'utf8');
      return { status: 200, contentType: 'text/html; charset=utf-8', body: html };
    }

    // 1. Backstage Software Catalog REST API stubs
    if (method === 'GET' && path === '/api/catalog/entities') {
      const entities = platform.getAllEntities().map((e) => {
        const k8sId = e.metadata.annotations?.['backstage.io/kubernetes-id'];
        return { ...e, workload: platform.getWorkload(k8sId) };
      });
      return {
        status: 200,
        contentType: 'application/json; charset=utf-8',
        body: {
          items: entities,
          componentEdges: buildComponentImpactEdges(platform, true),
        },
      };
    }

    if (method === 'GET' && path === '/api/catalog/entities/by-gitlab') {
      const slug = url.searchParams.get('slug') ?? '';
      const entity = platform.findComponentByGitLabSlug(slug);
      if (!entity) {
        return {
          status: 404,
          contentType: 'application/json; charset=utf-8',
          body: { error: `No Backstage entity mapped to gitlab slug '${slug}'` },
        };
      }
      return { status: 200, contentType: 'application/json; charset=utf-8', body: entity };
    }

    // 2. Backstage Multi-Cluster Kubernetes + Legacy OpenShift Plugin API stub
    if (method === 'GET' && path.startsWith('/api/kubernetes/services/')) {
      const k8sId = decodeURIComponent(path.replace('/api/kubernetes/services/', ''));
      const workload = platform.getWorkload(k8sId);
      if (!workload) {
        return {
          status: 404,
          contentType: 'application/json; charset=utf-8',
          body: { error: `No cluster workload found for '${k8sId}'` },
        };
      }
      return { status: 200, contentType: 'application/json; charset=utf-8', body: workload };
    }

    // 3. Direct Component Blast-Radius Explorer API
    if (method === 'GET' && path.startsWith('/api/blast-radius/')) {
      const compName = decodeURIComponent(path.replace('/api/blast-radius/', ''));
      const maxDepth = Number(url.searchParams.get('maxDepth') ?? '4');
      const report = analyzeBlastRadius(platform, toEntityRef('component', compName), {
        maxDepth,
      });
      return { status: 200, contentType: 'application/json; charset=utf-8', body: report };
    }

    // 4. Self-Hosted GitLab Merge Requests & CI Blast-Radius Bot APIs
    if (method === 'GET' && path === '/api/gitlab/mrs') {
      const mrs = platform.listMergeRequests().map((mr) => ({
        ...mr,
        notes: platform.getMrNotes(mr.mrIid),
      }));
      return { status: 200, contentType: 'application/json; charset=utf-8', body: { items: mrs } };
    }

    const mrAnalyzeMatch = path.match(/^\/api\/gitlab\/mrs\/(\d+)\/analyze$/);
    if (method === 'POST' && mrAnalyzeMatch) {
      const mrIid = Number(mrAnalyzeMatch[1]);
      const mr = platform.getMergeRequest(mrIid);
      if (!mr) {
        return {
          status: 404,
          contentType: 'application/json; charset=utf-8',
          body: { error: `GitLab MR !${mrIid} not found` },
        };
      }
      const comp = platform.findComponentByGitLabSlug(mr.projectSlug);
      if (!comp) {
        return {
          status: 404,
          contentType: 'application/json; charset=utf-8',
          body: { error: `GitLab repo '${mr.projectSlug}' is not registered in Backstage` },
        };
      }

      const report = analyzeBlastRadius(platform, comp.entityRef, { mr });
      const postedNote = platform.upsertMrBotComment(
        mr.mrIid,
        mr.projectSlug,
        report.gitlabMarkdownComment
      );
      return {
        status: 200,
        contentType: 'application/json; charset=utf-8',
        body: { report, postedNote },
      };
    }

    if (method === 'POST' && path === '/api/gitlab/simulate-custom') {
      const projectSlug = String(body.projectSlug ?? '');
      const changedFiles = Array.isArray(body.changedFiles)
        ? body.changedFiles.map(String).filter(Boolean)
        : [];
      const title = String(body.title ?? 'Custom simulated Merge Request');

      const comp = platform.findComponentByGitLabSlug(projectSlug);
      if (!comp) {
        return {
          status: 404,
          contentType: 'application/json; charset=utf-8',
          body: { error: `GitLab repo '${projectSlug}' is not registered in Backstage` },
        };
      }

      const customMr: GitLabMergeRequest = {
        mrIid: 999,
        projectSlug,
        title,
        author: 'interactive.user',
        sourceBranch: 'feat/custom-simulation',
        targetBranch: 'main',
        webUrl: `https://gitlab.company.internal/${projectSlug}/-/merge_requests/999`,
        changedFiles,
      };

      const report = analyzeBlastRadius(platform, comp.entityRef, { mr: customMr });
      return { status: 200, contentType: 'application/json; charset=utf-8', body: { report } };
    }

    return {
      status: 404,
      contentType: 'application/json; charset=utf-8',
      body: { error: `Route not found: ${method} ${path}` },
    };
  } catch (err: any) {
    return {
      status: 500,
      contentType: 'application/json; charset=utf-8',
      body: { error: err?.message ?? String(err) },
    };
  }
}

async function readJsonBody(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function createPocServer(platform = createSeededPlatform()): {
  server: Server;
  platform: InMemoryBackstagePlatform;
} {
  const server = createServer(async (req, res: ServerResponse) => {
    const body = req.method === 'POST' ? await readJsonBody(req) : {};
    const result = handleRequest(platform, req.method ?? 'GET', req.url ?? '/', body);
    res.writeHead(result.status, { 'Content-Type': result.contentType });
    res.end(
      typeof result.body === 'string' ? result.body : JSON.stringify(result.body, null, 2)
    );
  });

  return { server, platform };
}

// Start standalone HTTP server when invoked directly
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.env.PORT ?? 7070);
  const { server } = createPocServer();
  server.listen(port, '127.0.0.1', () => {
    console.log(`Backstage Domino Blast-Radius PoC running at http://127.0.0.1:${port}`);
    console.log(`- In-memory SQLite Backstage Catalog: http://127.0.0.1:${port}/api/catalog/entities`);
    console.log(`- Mock Self-Hosted GitLab MRs:        http://127.0.0.1:${port}/api/gitlab/mrs`);
  });
}
