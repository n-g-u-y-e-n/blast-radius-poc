// End-to-End CLI Demo Runner: Boots the In-Memory Backstage + K8s/OpenShift + GitLab Platform and simulates GitLab CI checks.
import { createSeededPlatform, handleRequest } from './server.ts';

function runDemo(): void {
  const platform = createSeededPlatform();

  console.log('================================================================================');
  console.log(' BACKSTAGE SERVICE GRAPH & SELF-HOSTED GITLAB MR BLAST-RADIUS PoC (IN-MEMORY)');
  console.log('================================================================================\n');

  const mrsRes = handleRequest(platform, 'GET', '/api/gitlab/mrs').body as {
    items: Array<{ mrIid: number; projectSlug: string; title: string }>;
  };

  console.log(`Loaded ${platform.getAllEntities().length} Backstage entities into SQLite (:memory:)`);
  console.log(`Simulating GitLab CI pipeline across ${mrsRes.items.length} Merge Requests...\n`);

  for (const mr of mrsRes.items) {
    const res = handleRequest(platform, 'POST', `/api/gitlab/mrs/${mr.mrIid}/analyze`).body;
    const { report, postedNote } = res;
    console.log(`[GitLab MR !${mr.mrIid}] ${mr.projectSlug} — "${mr.title}"`);
    console.log(
      `  -> Risk: ${report.riskLevel} | Impacted Components: ${report.impactedComponents.length} | Systems: [${report.affectedSystems.join(', ')}] | Cross-Cluster (K8s<->OCP): ${report.crossClusterImpacts.length} | Sticky Note #${postedNote.noteId} saved\n`
    );
  }

  // Print the full Markdown MR comment for Scenario 1 (MR !142: K8s order-service -> OpenShift domino)
  const mr142Notes = platform.getMrNotes(142);
  console.log('--------------------------------------------------------------------------------');
  console.log(' SAMPLE STICKY COMMENT POSTED TO SELF-HOSTED GITLAB MR !142:');
  console.log('--------------------------------------------------------------------------------\n');
  console.log(mr142Notes[0]?.body);
}

runDemo();
