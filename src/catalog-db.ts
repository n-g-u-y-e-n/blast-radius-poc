// In-Memory SQLite Backstage Catalog Stitcher, Multi-Cluster K8s/OpenShift Stub, and GitLab MR Store.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { loadCatalogDirectory, type BackstageEntity } from './yaml-loader.ts';

export interface ClusterWorkload {
  kubernetesId: string;
  cluster: string;
  orchestrator: string;
  namespace: string;
  workloadKind: string;
  endpoint: string;
  replicasReady: number;
  replicasDesired: number;
}

export interface GitLabMergeRequest {
  mrIid: number;
  projectSlug: string;
  title: string;
  author: string;
  sourceBranch: string;
  targetBranch: string;
  webUrl: string;
  changedFiles: string[];
}

export interface GitLabNote {
  noteId: number;
  mrIid: number;
  projectSlug: string;
  author: string;
  createdAt: string;
  body: string;
}

export function toEntityRef(kind: string, name: string, namespace = 'default'): string {
  return `${kind.toLowerCase()}:${namespace}/${name}`;
}

export function normalizeTargetRef(rawRef: string, defaultKind: string): string {
  if (rawRef.includes(':')) {
    const [kind, rest] = rawRef.split(':');
    if (rest.includes('/')) return `${kind.toLowerCase()}:${rest}`;
    return `${kind.toLowerCase()}:default/${rest}`;
  }
  return `${defaultKind.toLowerCase()}:default/${rawRef}`;
}

export class InMemoryBackstagePlatform {
  public readonly db: DatabaseSync;

  constructor() {
    this.db = new DatabaseSync(':memory:');
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE entities (
        entity_ref TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        namespace TEXT NOT NULL,
        name TEXT NOT NULL,
        owner TEXT,
        system_name TEXT,
        type TEXT,
        description TEXT,
        gitlab_slug TEXT,
        kubernetes_id TEXT,
        raw_json TEXT NOT NULL
      );

      CREATE TABLE relations (
        source_ref TEXT NOT NULL,
        relation_type TEXT NOT NULL,
        target_ref TEXT NOT NULL,
        PRIMARY KEY (source_ref, relation_type, target_ref)
      );

      CREATE INDEX idx_relations_source ON relations(source_ref);
      CREATE INDEX idx_relations_target ON relations(target_ref);

      CREATE TABLE cluster_workloads (
        kubernetes_id TEXT PRIMARY KEY,
        cluster TEXT NOT NULL,
        orchestrator TEXT NOT NULL,
        namespace TEXT NOT NULL,
        workload_kind TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        replicas_ready INTEGER NOT NULL,
        replicas_desired INTEGER NOT NULL
      );

      CREATE TABLE gitlab_mrs (
        mr_iid INTEGER PRIMARY KEY,
        project_slug TEXT NOT NULL,
        title TEXT NOT NULL,
        author TEXT NOT NULL,
        source_branch TEXT NOT NULL,
        target_branch TEXT NOT NULL,
        web_url TEXT NOT NULL,
        changed_files_json TEXT NOT NULL
      );

      CREATE TABLE gitlab_mr_notes (
        note_id INTEGER PRIMARY KEY AUTOINCREMENT,
        mr_iid INTEGER NOT NULL,
        project_slug TEXT NOT NULL,
        author TEXT NOT NULL,
        created_at TEXT NOT NULL,
        body TEXT NOT NULL
      );
    `);
  }

  public seedFromFiles(
    catalogDir: string,
    workloadsJsonPath: string,
    gitlabMrsJsonPath: string
  ): void {
    const entities = loadCatalogDirectory(catalogDir);
    const insertEntity = this.db.prepare(`
      INSERT INTO entities (
        entity_ref, kind, namespace, name, owner, system_name, type,
        description, gitlab_slug, kubernetes_id, raw_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertRelation = this.db.prepare(`
      INSERT OR IGNORE INTO relations (source_ref, relation_type, target_ref)
      VALUES (?, ?, ?)
    `);

    for (const entity of entities) {
      const ns = entity.metadata.namespace ?? 'default';
      const ref = toEntityRef(entity.kind, entity.metadata.name, ns);
      const annotations = entity.metadata.annotations ?? {};
      insertEntity.run(
        ref,
        entity.kind,
        ns,
        entity.metadata.name,
        entity.spec?.owner ?? null,
        entity.spec?.system ?? null,
        entity.spec?.type ?? null,
        entity.metadata.description ?? null,
        annotations['gitlab.com/project-slug'] ?? null,
        annotations['backstage.io/kubernetes-id'] ?? null,
        JSON.stringify(entity)
      );

      // Stitch bidirectional relations just like Backstage Catalog Processor
      if (entity.spec?.system) {
        const sysRef = toEntityRef('system', entity.spec.system, ns);
        insertRelation.run(ref, 'partOf', sysRef);
        insertRelation.run(sysRef, 'hasPart', ref);
      }

      for (const api of entity.spec?.providesApis ?? []) {
        const apiRef = normalizeTargetRef(api, 'api');
        insertRelation.run(ref, 'providesApi', apiRef);
        insertRelation.run(apiRef, 'apiProvidedBy', ref);
      }

      for (const api of entity.spec?.consumesApis ?? []) {
        const apiRef = normalizeTargetRef(api, 'api');
        insertRelation.run(ref, 'consumesApi', apiRef);
        insertRelation.run(apiRef, 'apiConsumedBy', ref);
      }

      for (const dep of entity.spec?.dependsOn ?? []) {
        const depRef = normalizeTargetRef(dep, 'component');
        insertRelation.run(ref, 'dependsOn', depRef);
        insertRelation.run(depRef, 'dependencyOf', ref);
      }
    }

    // Seed K8s + Legacy OpenShift multi-cluster runtime stub
    const workloadsRaw = JSON.parse(readFileSync(workloadsJsonPath, 'utf8')) as Record<
      string,
      any
    >;
    const insertWorkload = this.db.prepare(`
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

    // Seed Self-Hosted GitLab Merge Requests stub
    const mrsRaw = JSON.parse(readFileSync(gitlabMrsJsonPath, 'utf8')) as GitLabMergeRequest[];
    const insertMr = this.db.prepare(`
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
  }

  public getAllEntities(): Array<BackstageEntity & { entityRef: string }> {
    const rows = this.db
      .prepare(`SELECT entity_ref, raw_json FROM entities ORDER BY kind, name`)
      .all() as Array<{ entity_ref: string; raw_json: string }>;

    return rows.map((r) => {
      const entity = JSON.parse(r.raw_json) as BackstageEntity;
      const rels = this.db
        .prepare(
          `SELECT relation_type AS type, target_ref AS targetRef
           FROM relations WHERE source_ref = ? ORDER BY relation_type, target_ref`
        )
        .all(r.entity_ref) as Array<{ type: string; targetRef: string }>;
      return { ...entity, entityRef: r.entity_ref, relations: rels };
    });
  }

  public getEntityByRef(entityRef: string): (BackstageEntity & { entityRef: string }) | null {
    const row = this.db
      .prepare(`SELECT entity_ref, raw_json FROM entities WHERE entity_ref = ?`)
      .get(entityRef) as { entity_ref: string; raw_json: string } | undefined;
    if (!row) return null;
    const entity = JSON.parse(row.raw_json) as BackstageEntity;
    const rels = this.db
      .prepare(
        `SELECT relation_type AS type, target_ref AS targetRef
         FROM relations WHERE source_ref = ? ORDER BY relation_type, target_ref`
      )
      .all(entityRef) as Array<{ type: string; targetRef: string }>;
    return { ...entity, entityRef: row.entity_ref, relations: rels };
  }

  public findComponentByGitLabSlug(projectSlug: string): (BackstageEntity & { entityRef: string }) | null {
    const row = this.db
      .prepare(`SELECT entity_ref FROM entities WHERE gitlab_slug = ? LIMIT 1`)
      .get(projectSlug) as { entity_ref: string } | undefined;
    return row ? this.getEntityByRef(row.entity_ref) : null;
  }

  public getWorkload(kubernetesId: string | undefined): ClusterWorkload | null {
    if (!kubernetesId) return null;
    const row = this.db
      .prepare(`SELECT * FROM cluster_workloads WHERE kubernetes_id = ?`)
      .get(kubernetesId) as Record<string, any> | undefined;
    if (!row) return null;
    return {
      kubernetesId: row.kubernetes_id,
      cluster: row.cluster,
      orchestrator: row.orchestrator,
      namespace: row.namespace,
      workloadKind: row.workload_kind,
      endpoint: row.endpoint,
      replicasReady: row.replicas_ready,
      replicasDesired: row.replicas_desired,
    };
  }

  public listMergeRequests(): GitLabMergeRequest[] {
    const rows = this.db
      .prepare(`SELECT * FROM gitlab_mrs ORDER BY mr_iid`)
      .all() as Array<Record<string, any>>;
    return rows.map((r) => ({
      mrIid: r.mr_iid,
      projectSlug: r.project_slug,
      title: r.title,
      author: r.author,
      sourceBranch: r.source_branch,
      targetBranch: r.target_branch,
      webUrl: r.web_url,
      changedFiles: JSON.parse(r.changed_files_json),
    }));
  }

  public getMergeRequest(mrIid: number): GitLabMergeRequest | null {
    const row = this.db
      .prepare(`SELECT * FROM gitlab_mrs WHERE mr_iid = ?`)
      .get(mrIid) as Record<string, any> | undefined;
    if (!row) return null;
    return {
      mrIid: row.mr_iid,
      projectSlug: row.project_slug,
      title: row.title,
      author: row.author,
      sourceBranch: row.source_branch,
      targetBranch: row.target_branch,
      webUrl: row.web_url,
      changedFiles: JSON.parse(row.changed_files_json),
    };
  }

  public upsertMrBotComment(mrIid: number, projectSlug: string, body: string): GitLabNote {
    const now = new Date().toISOString();
    const existing = this.db
      .prepare(
        `SELECT note_id FROM gitlab_mr_notes WHERE mr_iid = ? AND author = 'backstage-blast-radius-bot'`
      )
      .get(mrIid) as { note_id: number } | undefined;

    if (existing) {
      this.db
        .prepare(`UPDATE gitlab_mr_notes SET body = ?, created_at = ? WHERE note_id = ?`)
        .run(body, now, existing.note_id);
      return {
        noteId: existing.note_id,
        mrIid,
        projectSlug,
        author: 'backstage-blast-radius-bot',
        createdAt: now,
        body,
      };
    }

    const res = this.db
      .prepare(
        `INSERT INTO gitlab_mr_notes (mr_iid, project_slug, author, created_at, body)
         VALUES (?, ?, 'backstage-blast-radius-bot', ?, ?)`
      )
      .run(mrIid, projectSlug, now, body);

    return {
      noteId: Number(res.lastInsertRowid),
      mrIid,
      projectSlug,
      author: 'backstage-blast-radius-bot',
      createdAt: now,
      body,
    };
  }

  public getMrNotes(mrIid: number): GitLabNote[] {
    const rows = this.db
      .prepare(`SELECT * FROM gitlab_mr_notes WHERE mr_iid = ? ORDER BY note_id`)
      .all(mrIid) as Array<Record<string, any>>;
    return rows.map((r) => ({
      noteId: r.note_id,
      mrIid: r.mr_iid,
      projectSlug: r.project_slug,
      author: r.author,
      createdAt: r.created_at,
      body: r.body,
    }));
  }
}
