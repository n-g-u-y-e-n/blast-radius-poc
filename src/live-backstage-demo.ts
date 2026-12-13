// Live Backstage Integration Runner:
// Queries the REAL Dockerized Backstage Catalog REST API (http://127.0.0.1:7007/api/catalog/entities),
// hydrates the stitched Backstage relations into our analyzer, and generates GitLab MR Blast-Radius reports!
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { InMemoryBackstagePlatform, toEntityRef, type GitLabMergeRequest } from './catalog-db.ts';
import { analyzeBlastRadius } from './blast-radius.ts';
import type { BackstageEntity } from './yaml-loader.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = join(__dirname, '..');

async function hydrateFromLiveBackstage(backstageUrl: string): Promise<InMemoryBackstagePlatform> {
  const res = await fetch(`${backstageUrl}/api/catalog/entities`);
  if (!res.ok) {
    throw new Error(`Backstage API returned HTTP ${res.status}: ${await res.text()}`);
  }
  const liveEntities = (await res.json()) as BackstageEntity[];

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

    // Use the ACTUAL relations stitched by the running Backstage backend container!
    for (const rel of entity.relations ?? []) {
      insertRelation.run(ref, rel.type, rel.targetRef);
    }
  }

  // Load K8s + Legacy OpenShift multi-cluster runtime stub & GitLab MRs
  const workloadsRaw = JSON.parse(
    readFileSync(join(ROOT_DIR, 'mocks', 'cluster-workloads.json'), 'utf8')
  ) as Record<string, any>;
  const insertWorkload = platform.db.prepare(`
    INSERT INTO cluster_workloads (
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

  const mrsRaw = JSON.parse(
    readFileSync(join(ROOT_DIR, 'mocks', 'gitlab-mrs.json'), 'utf8')
  ) as GitLabMergeRequest[];
  const insertMr = platform.db.prepare(`
    INSERT INTO gitlab_mrs (
      mr_iid, project_slug, title, author, source_branch,
      target_branch, web_url, changed_files_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const mr of mrsRaw) {
    insertMr.run(
      mr.mrIid,
      mr.projectSlug,
      mr.title,
      mr.author,
      mr.sourceBranch,
      mr.targetBranch,
      mr.webUrl,
      JSON.stringify(mr.changedFiles)
    );
  }

  return platform;
}

async function main(): Promise<void> {
  const backstageUrl = process.env.BACKSTAGE_BASE_URL ?? 'http://127.0.0.1:7007';
  console.log(`Querying LIVE Dockerized Backstage Catalog API at ${backstageUrl}/api/catalog/entities ...`);

  const platform = await hydrateFromLiveBackstage(backstageUrl);
  const allEntities = platform.getAllEntities();
  console.log(`Fetched ${allEntities.length} live entities stitched by Backstage!\n`);

  for (const mr of platform.listMergeRequests()) {
    const comp = platform.findComponentByGitLabSlug(mr.projectSlug);
    if (!comp) continue;
    const report = analyzeBlastRadius(platform, comp.entityRef, { mr });
    console.log(`[LIVE Backstage -> GitLab MR !${mr.mrIid}] ${mr.projectSlug}`);
    console.log(
      `  -> Risk: ${report.riskLevel} | Impacted: ${report.impactedComponents.length} components across [${report.affectedSystems.join(', ')}] | Cross-Cluster (K8s<->OCP): ${report.crossClusterImpacts.length}`
    );
  }

  const mr142 = platform.getMergeRequest(142)!;
  const orderComp = platform.findComponentByGitLabSlug(mr142.projectSlug)!;
  const fullReport = analyzeBlastRadius(platform, orderComp.entityRef, { mr: mr142 });
  console.log('\n--- LIVE BACKSTAGE GITLAB MR !142 REPORT ---\n');
  console.log(fullReport.gitlabMarkdownComment);
}

main().catch((err) => {
  console.error('Failed to query live Backstage instance:', err.message);
  process.exitCode = 1;
});
