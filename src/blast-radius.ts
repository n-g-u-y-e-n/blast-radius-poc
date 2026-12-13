// Multi-hop Domino Blast-Radius Analyzer & Sliced Subgraph Generator for GitLab Merge Requests.
import type {
  InMemoryBackstagePlatform,
  ClusterWorkload,
  GitLabMergeRequest,
} from './catalog-db.ts';

export type CouplingMechanism =
  | 'sync-api'
  | 'async-event'
  | 'direct-dependency'
  | 'shared-resource';

export interface ImpactEdge {
  fromComponentRef: string;
  toComponentRef: string;
  mechanism: CouplingMechanism;
  viaEntityRef?: string;
  viaName: string;
  crossesCluster: boolean;
  crossesSystem: boolean;
}

export interface ImpactedComponent {
  entityRef: string;
  name: string;
  system: string;
  owner: string;
  hop: number;
  path: string[];
  triggerEdge: ImpactEdge;
  workload: ClusterWorkload | null;
}

export interface BlastRadiusReport {
  rootComponent: {
    entityRef: string;
    name: string;
    system: string;
    owner: string;
    workload: ClusterWorkload | null;
  };
  mr?: GitLabMergeRequest;
  riskLevel: 'HIGH' | 'MEDIUM' | 'LOW';
  riskReasons: string[];
  impactedComponents: ImpactedComponent[];
  affectedSystems: string[];
  affectedOwners: string[];
  crossClusterImpacts: ImpactedComponent[];
  subgraphEdges: ImpactEdge[];
  mermaidDiagram: string;
  gitlabMarkdownComment: string;
}

const CONTRACT_PATTERNS: Array<{ regex: RegExp; label: string; touchesDb?: boolean }> = [
  { regex: /openapi\.(ya?ml|json)$/i, label: 'OpenAPI REST contract modified' },
  { regex: /asyncapi\.(ya?ml|json)$/i, label: 'AsyncAPI event contract modified' },
  { regex: /\.proto$/i, label: 'gRPC Protobuf schema modified' },
  { regex: /\.graphqls?$/i, label: 'GraphQL schema modified' },
  {
    regex: /(db\/migration|migrations|flyway|liquibase).*\.(sql|ya?ml|xml)$/i,
    label: 'Database schema migration modified',
    touchesDb: true,
  },
];

export function classifyChangeRisk(
  changedFiles: string[],
  downstreamCount: number
): { riskLevel: 'HIGH' | 'MEDIUM' | 'LOW'; reasons: string[]; touchesDb: boolean } {
  const reasons: string[] = [];
  let touchesContract = false;
  let touchesDb = false;

  for (const file of changedFiles) {
    for (const pat of CONTRACT_PATTERNS) {
      if (pat.regex.test(file)) {
        touchesContract = true;
        if (pat.touchesDb) touchesDb = true;
        reasons.push(`${pat.label} (\`${file}\`)`);
      }
    }
  }

  if (touchesContract && downstreamCount > 0) {
    return { riskLevel: 'HIGH', reasons, touchesDb };
  }
  if (downstreamCount > 0) {
    return {
      riskLevel: 'MEDIUM',
      reasons:
        reasons.length > 0
          ? reasons
          : [`Internal service code changed with ${downstreamCount} downstream consumer(s)`],
      touchesDb,
    };
  }
  return {
    riskLevel: 'LOW',
    reasons:
      reasons.length > 0
        ? reasons
        : ['Leaf component change with 0 downstream dependent components'],
    touchesDb,
  };
}

export function buildComponentImpactEdges(
  platform: InMemoryBackstagePlatform,
  includeSharedResources = true
): ImpactEdge[] {
  const db = platform.db;
  const edges: ImpactEdge[] = [];

  const getCompMeta = db.prepare(
    `SELECT name, system_name, kubernetes_id FROM entities WHERE entity_ref = ?`
  );

  const makeEdge = (
    fromRef: string,
    toRef: string,
    mechanism: CouplingMechanism,
    viaName: string,
    viaEntityRef?: string
  ): ImpactEdge | null => {
    if (fromRef === toRef) return null;
    const fromMeta = getCompMeta.get(fromRef) as Record<string, any> | undefined;
    const toMeta = getCompMeta.get(toRef) as Record<string, any> | undefined;
    if (!fromMeta || !toMeta) return null;

    const fromWl = platform.getWorkload(fromMeta.kubernetes_id);
    const toWl = platform.getWorkload(toMeta.kubernetes_id);

    return {
      fromComponentRef: fromRef,
      toComponentRef: toRef,
      mechanism,
      viaEntityRef,
      viaName,
      crossesCluster: Boolean(fromWl && toWl && fromWl.cluster !== toWl.cluster),
      crossesSystem: fromMeta.system_name !== toMeta.system_name,
    };
  };

  // 1. API & Async Event contracts: Provider -> API -> Consumer
  const apiLinks = db
    .prepare(
      `SELECT
         p.source_ref AS provider_ref,
         p.target_ref AS api_ref,
         a.name AS api_name,
         a.type AS api_type,
         c.target_ref AS consumer_ref
       FROM relations p
       JOIN entities a ON a.entity_ref = p.target_ref AND a.kind = 'API'
       JOIN relations c ON c.source_ref = p.target_ref AND c.relation_type = 'apiConsumedBy'
       WHERE p.relation_type = 'providesApi'`
    )
    .all() as Array<Record<string, string>>;

  for (const row of apiLinks) {
    const mechanism: CouplingMechanism =
      row.api_type === 'asyncapi' ? 'async-event' : 'sync-api';
    const edge = makeEdge(
      row.provider_ref,
      row.consumer_ref,
      mechanism,
      row.api_name,
      row.api_ref
    );
    if (edge) edges.push(edge);
  }

  // 2. Direct component-to-component runtime dependency: Target --dependencyOf--> Dependent
  const directDeps = db
    .prepare(
      `SELECT r.source_ref AS provider_ref, r.target_ref AS dependent_ref
       FROM relations r
       JOIN entities src ON src.entity_ref = r.source_ref AND src.kind = 'Component'
       JOIN entities dst ON dst.entity_ref = r.target_ref AND dst.kind = 'Component'
       WHERE r.relation_type = 'dependencyOf'`
    )
    .all() as Array<{ provider_ref: string; dependent_ref: string }>;

  for (const row of directDeps) {
    const edge = makeEdge(row.provider_ref, row.dependent_ref, 'direct-dependency', 'dependsOn');
    if (edge) edges.push(edge);
  }

  // 3. Shared Resource / Database coupling: Component A & Component B share Resource R
  if (includeSharedResources) {
    const sharedResources = db
      .prepare(
        `SELECT
           r1.source_ref AS comp_a,
           r2.source_ref AS comp_b,
           res.entity_ref AS res_ref,
           res.name AS res_name
         FROM relations r1
         JOIN entities res ON res.entity_ref = r1.target_ref AND res.kind = 'Resource'
         JOIN relations r2 ON r2.target_ref = res.entity_ref AND r2.relation_type = 'dependsOn'
         WHERE r1.relation_type = 'dependsOn' AND r1.source_ref <> r2.source_ref`
      )
      .all() as Array<Record<string, string>>;

    for (const row of sharedResources) {
      const edge = makeEdge(
        row.comp_a,
        row.comp_b,
        'shared-resource',
        row.res_name,
        row.res_ref
      );
      if (edge) edges.push(edge);
    }
  }

  return edges;
}

export function analyzeBlastRadius(
  platform: InMemoryBackstagePlatform,
  rootComponentRef: string,
  options: { maxDepth?: number; mr?: GitLabMergeRequest } = {}
): BlastRadiusReport {
  const maxDepth = options.maxDepth ?? 4;
  const rootEntity = platform.getEntityByRef(rootComponentRef);
  if (!rootEntity) {
    throw new Error(`Component not found in Backstage catalog: ${rootComponentRef}`);
  }

  const rootK8sId = rootEntity.metadata.annotations?.['backstage.io/kubernetes-id'];
  const rootWorkload = platform.getWorkload(rootK8sId);

  const allEdges = buildComponentImpactEdges(platform, true);
  const adj = new Map<string, ImpactEdge[]>();
  for (const edge of allEdges) {
    const list = adj.get(edge.fromComponentRef) ?? [];
    list.push(edge);
    adj.set(edge.fromComponentRef, list);
  }

  // Breadth-First Search for shortest N-hop domino impact paths
  const visited = new Set<string>([rootComponentRef]);
  const queue: Array<{ ref: string; hop: number; path: string[] }> = [
    { ref: rootComponentRef, hop: 0, path: [rootEntity.metadata.name] },
  ];

  const impactedComponents: ImpactedComponent[] = [];
  const subgraphEdges: ImpactEdge[] = [];

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.hop >= maxDepth) continue;

    for (const edge of adj.get(current.ref) ?? []) {
      const targetEntity = platform.getEntityByRef(edge.toComponentRef);
      if (!targetEntity) continue;

      subgraphEdges.push(edge);

      if (!visited.has(edge.toComponentRef)) {
        visited.add(edge.toComponentRef);
        const targetName = targetEntity.metadata.name;
        const nextPath = [...current.path, targetName];
        const k8sId = targetEntity.metadata.annotations?.['backstage.io/kubernetes-id'];

        impactedComponents.push({
          entityRef: edge.toComponentRef,
          name: targetName,
          system: targetEntity.spec?.system ?? 'unassigned',
          owner: targetEntity.spec?.owner ?? 'unowned',
          hop: current.hop + 1,
          path: nextPath,
          triggerEdge: edge,
          workload: platform.getWorkload(k8sId),
        });

        queue.push({
          ref: edge.toComponentRef,
          hop: current.hop + 1,
          path: nextPath,
        });
      }
    }
  }

  const changedFiles = options.mr?.changedFiles ?? [];
  const risk = classifyChangeRisk(changedFiles, impactedComponents.length);

  const affectedSystems = Array.from(
    new Set(impactedComponents.map((c) => c.system))
  ).sort();
  const affectedOwners = Array.from(
    new Set(
      impactedComponents
        .map((c) => c.owner)
        .filter((o) => o !== (rootEntity.spec?.owner ?? ''))
    )
  ).sort();

  const crossClusterImpacts = impactedComponents.filter(
    (c) => rootWorkload && c.workload && c.workload.cluster !== rootWorkload.cluster
  );

  const rootSummary = {
    entityRef: rootComponentRef,
    name: rootEntity.metadata.name,
    system: rootEntity.spec?.system ?? 'unassigned',
    owner: rootEntity.spec?.owner ?? 'unowned',
    workload: rootWorkload,
  };

  const allComponents = platform
    .getAllEntities()
    .filter((e) => e.kind === 'Component')
    .map((e) => {
      const k8sId = e.metadata.annotations?.['backstage.io/kubernetes-id'];
      return {
        entityRef: e.entityRef,
        name: e.metadata.name,
        system: e.spec?.system ?? 'unassigned',
        workload: platform.getWorkload(k8sId),
      };
    });

  const mermaidDiagram = renderMermaidSubgraph(
    rootSummary,
    impactedComponents,
    subgraphEdges,
    allComponents,
    risk.riskLevel
  );
  const gitlabMarkdownComment = renderGitLabMrComment({
    rootComponent: rootSummary,
    mr: options.mr,
    riskLevel: risk.riskLevel,
    riskReasons: risk.reasons,
    impactedComponents,
    affectedSystems,
    affectedOwners,
    crossClusterImpacts,
    mermaidDiagram,
  });

  return {
    rootComponent: rootSummary,
    mr: options.mr,
    riskLevel: risk.riskLevel,
    riskReasons: risk.reasons,
    impactedComponents,
    affectedSystems,
    affectedOwners,
    crossClusterImpacts,
    subgraphEdges,
    mermaidDiagram,
    gitlabMarkdownComment,
  };
}

function sanitizeId(name: string): string {
  return name.replace(/[^a-zA-Z0-9_]/g, '_');
}

function formatClusterSubtitle(workload: ClusterWorkload | null): string {
  if (!workload) return 'Unscheduled';
  const orchShort = workload.cluster.includes('ocp') ? 'OpenShift' : 'K8s';
  const kindShort = workload.workloadKind.replace(/\s*\(.*\)/, '');
  return `${orchShort} ${kindShort} • ${workload.namespace}`;
}

function formatEdgeLabel(edge: ImpactEdge): string {
  const prefix = edge.crossesCluster ? 'Cross-Cluster ' : '';
  switch (edge.mechanism) {
    case 'sync-api':
      return `${prefix}REST: ${edge.viaName}`;
    case 'async-event':
      return `${prefix}Event: ${edge.viaName}`;
    case 'shared-resource':
      return `${prefix}Shared DB: ${edge.viaName}`;
    case 'direct-dependency':
      return `${prefix}Depends On`;
  }
}

function renderMermaidSubgraph(
  root: BlastRadiusReport['rootComponent'],
  impacted: ImpactedComponent[],
  edges: ImpactEdge[],
  allComponents: Array<{
    entityRef: string;
    name: string;
    system: string;
    workload: ClusterWorkload | null;
  }>,
  riskLevel: 'HIGH' | 'MEDIUM' | 'LOW'
): string {
  const lines: string[] = [
    'flowchart TD',
    '    %% Styling classes for impact severity',
    '    classDef origin fill:#d32f2f,stroke:#b71c1c,color:#fff,font-weight:bold',
    '    classDef critical fill:#f57c00,stroke:#e65100,color:#fff',
    '    classDef degraded fill:#fbc02d,stroke:#f57f17,color:#000',
    '    classDef safe fill:#388e3c,stroke:#1b5e20,color:#fff',
    '',
  ];

  // 1. Origin Subgraph
  const originClass = riskLevel === 'LOW' && impacted.length === 0 ? 'safe' : 'origin';
  lines.push(`    subgraph Origin ["Change Origin (MR Target — ${riskLevel} Risk)"]`);
  lines.push(
    `        ${sanitizeId(root.name)}["${root.name}<br/>${formatClusterSubtitle(root.workload)}"]:::${originClass}`
  );
  lines.push('    end', '');

  // 2. Tier 1: Direct Impact (1st Hop)
  const tier1 = impacted.filter((c) => c.hop === 1);
  if (tier1.length > 0) {
    lines.push('    subgraph Tier1 ["Tier 1: Direct Impact (1st Hop Consumers)"]');
    for (const comp of tier1) {
      lines.push(
        `        ${sanitizeId(comp.name)}["${comp.name}<br/>${formatClusterSubtitle(comp.workload)}"]:::critical`
      );
    }
    lines.push('    end', '');
  }

  // 3. Tier 2+: Downstream Domino Cascade (2nd+ Hops)
  const tier2Plus = impacted.filter((c) => c.hop >= 2);
  if (tier2Plus.length > 0) {
    lines.push('    subgraph Tier2 ["Tier 2+: Downstream Domino Cascade (Transitive Hops)"]');
    for (const comp of tier2Plus) {
      lines.push(
        `        ${sanitizeId(comp.name)}["${comp.name} (Hop ${comp.hop})<br/>${formatClusterSubtitle(comp.workload)}"]:::degraded`
      );
    }
    lines.push('    end', '');
  }

  // 4. Isolated / Contained Components (Outside Blast Radius)
  const activeRefs = new Set<string>([
    root.entityRef,
    ...impacted.map((c) => c.entityRef),
  ]);
  const isolated = allComponents.filter((c) => !activeRefs.has(c.entityRef));
  if (isolated.length > 0) {
    lines.push('    subgraph Isolated ["Contained (Outside Blast Radius)"]');
    for (const comp of isolated) {
      lines.push(
        `        ${sanitizeId(comp.name)}["${comp.name}<br/>${formatClusterSubtitle(comp.workload)}"]:::safe`
      );
    }
    lines.push('    end', '');
  }

  // 5. Edges (deduplicated per pair, combining mechanisms if multiple contracts link the same pair)
  const pairMechanisms = new Map<
    string,
    { fromName: string; toName: string; labels: string[]; crossesCluster: boolean }
  >();

  // Avoid cluttered bidirectional arrows on shared-DB peers: only draw along increasing/equal hop direction from root
  const hopByRef = new Map<string, number>([[root.entityRef, 0]]);
  for (const c of impacted) {
    hopByRef.set(c.entityRef, c.hop);
  }

  for (const e of edges) {
    if (!activeRefs.has(e.fromComponentRef) || !activeRefs.has(e.toComponentRef)) continue;
    const fromHop = hopByRef.get(e.fromComponentRef) ?? 99;
    const toHop = hopByRef.get(e.toComponentRef) ?? 99;
    if (fromHop > toHop) continue;
    if (fromHop === toHop && e.mechanism === 'shared-resource' && e.fromComponentRef > e.toComponentRef) {
      continue;
    }

    const fromName = e.fromComponentRef.split('/').pop()!;
    const toName = e.toComponentRef.split('/').pop()!;
    const pairKey = `${fromName}->${toName}`;
    const label = formatEdgeLabel(e);

    const existing = pairMechanisms.get(pairKey);
    if (existing) {
      if (!existing.labels.includes(label)) existing.labels.push(label);
      existing.crossesCluster = existing.crossesCluster || e.crossesCluster;
    } else {
      pairMechanisms.set(pairKey, {
        fromName,
        toName,
        labels: [label],
        crossesCluster: e.crossesCluster,
      });
    }
  }

  for (const link of pairMechanisms.values()) {
    const arrow = link.crossesCluster ? '==>' : '-->';
    const combinedLabel = link.labels.join(' + ');
    lines.push(
      `    ${sanitizeId(link.fromName)} ${arrow}|"${combinedLabel}"| ${sanitizeId(link.toName)}`
    );
  }

  return lines.join('\n');
}

function renderGitLabMrComment(params: {
  rootComponent: BlastRadiusReport['rootComponent'];
  mr?: GitLabMergeRequest;
  riskLevel: 'HIGH' | 'MEDIUM' | 'LOW';
  riskReasons: string[];
  impactedComponents: ImpactedComponent[];
  affectedSystems: string[];
  affectedOwners: string[];
  crossClusterImpacts: ImpactedComponent[];
  mermaidDiagram: string;
}): string {
  const {
    rootComponent,
    mr,
    riskLevel,
    riskReasons,
    impactedComponents,
    affectedSystems,
    affectedOwners,
    crossClusterImpacts,
    mermaidDiagram,
  } = params;

  const headerTitle = mr
    ? `### Backstage Domino Blast-Radius Report — MR !${mr.mrIid} (\`${rootComponent.name}\`)`
    : `### Backstage Domino Blast-Radius Report — \`${rootComponent.name}\``;

  const rootRuntime = rootComponent.workload
    ? `\`${rootComponent.workload.cluster}\` (${rootComponent.workload.orchestrator}, \`${rootComponent.workload.workloadKind}\` in \`${rootComponent.workload.namespace}\`)`
    : 'Unscheduled';

  const backstageBaseUrl = process.env.BACKSTAGE_BASE_URL ?? 'http://localhost:7007';
  // Backstage's CatalogGraphPage uses qs with arrayFormat='brackets' (Array.isArray(query.rootEntityRefs)).
  // Pre-filter kinds (component, api, resource) & technical dependency relations so the graph opens crisp and uncluttered!
  const graphQuery = [
    `rootEntityRefs%5B%5D=${encodeURIComponent(rootComponent.entityRef)}`,
    'maxDepth=4',
    'unidirectional=false',
    'mergeRelations=true',
    'direction=LR',
    'showFilters=true',
    'selectedKinds%5B%5D=component',
    'selectedKinds%5B%5D=api',
    'selectedKinds%5B%5D=resource',
    'selectedRelations%5B%5D=providesApi',
    'selectedRelations%5B%5D=apiProvidedBy',
    'selectedRelations%5B%5D=consumesApi',
    'selectedRelations%5B%5D=apiConsumedBy',
    'selectedRelations%5B%5D=dependsOn',
    'selectedRelations%5B%5D=dependencyOf',
  ].join('&');
  const graphDeepLink = `${backstageBaseUrl}/catalog-graph?${graphQuery}`;
  const entityDeepLink = `${backstageBaseUrl}/catalog/default/component/${encodeURIComponent(rootComponent.name)}`;

  const lines: string[] = [
    headerTitle,
    `- **Change Risk:** **${riskLevel}**`,
    `- **Source Component:** [\`${rootComponent.name}\`](${entityDeepLink}) (System: \`${rootComponent.system}\`, Owner: \`@${rootComponent.owner}\`)`,
    `- **Live Backstage Graph:** [Open 3-Hop Domino Graph in Backstage](${graphDeepLink})`,
    `- **Runtime Location:** ${rootRuntime}`,
  ];

  if (riskReasons.length > 0) {
    lines.push(`- **Risk Signals:** ${riskReasons.join('; ')}`);
  }

  if (impactedComponents.length === 0) {
    lines.push(
      '',
      '> **No downstream domino dependencies detected** in the Backstage Software Catalog. Safe to review locally.',
      '',
      '#### Blast-Radius Impact Map',
      '```mermaid',
      mermaidDiagram,
      '```'
    );
    return lines.join('\n');
  }

  lines.push(
    `- **Blast Radius Summary:** **${impactedComponents.length} downstream component(s)** across **${affectedSystems.length} system(s)** (${affectedSystems.map((s) => `\`${s}\``).join(', ')})`
  );

  if (crossClusterImpacts.length > 0) {
    lines.push(
      '',
      `> **Hybrid Cluster Boundary Alert:** This change crosses cluster boundaries and impacts **${crossClusterImpacts.length} workload(s)** running on **${Array.from(new Set(crossClusterImpacts.map((c) => c.workload?.cluster))).join(', ')}**!`
    );
  }

  lines.push('', '#### Blast-Radius Impact Map', '```mermaid', mermaidDiagram, '```');

  const hop1 = impactedComponents.filter((c) => c.hop === 1);
  const transitive = impactedComponents.filter((c) => c.hop > 1);

  if (hop1.length > 0) {
    lines.push(
      '',
      '#### Direct Impact (Tier 1 — 1st Hop)',
      '| Component | System | Coupling / Contract | Cluster & Workload | Namespace | Owner |',
      '| :--- | :--- | :--- | :--- | :--- | :--- |'
    );
    for (const c of hop1) {
      const clusterInfo = c.workload
        ? `\`${c.workload.cluster}\` (${c.workload.workloadKind})`
        : 'N/A';
      const ns = c.workload ? `\`${c.workload.namespace}\`` : 'N/A';
      lines.push(
        `| **\`${c.name}\`** | \`${c.system}\` | \`${c.triggerEdge.mechanism}\` via \`${c.triggerEdge.viaName}\` | ${clusterInfo} | ${ns} | \`@${c.owner}\` |`
      );
    }
  }

  if (transitive.length > 0) {
    lines.push('', '#### Downstream Domino Cascade (Tier 2+ — Transitive Hops)');
    for (const c of transitive) {
      const clusterInfo = c.workload
        ? `\`${c.workload.cluster}\` / \`${c.workload.namespace}\` (${c.workload.workloadKind})`
        : 'N/A';
      lines.push(
        `- **Hop ${c.hop}:** \`${c.path.join(' → ')}\` — System: \`${c.system}\` | Runtime: ${clusterInfo} | Owner: \`@${c.owner}\``
      );
    }
  }

  if (affectedOwners.length > 0 && riskLevel === 'HIGH') {
    lines.push(
      '',
      `**Recommended Reviewers to Notify:** ${affectedOwners.map((o) => `\`@${o}\``).join(', ')}`
    );
  }

  return lines.join('\n');
}
