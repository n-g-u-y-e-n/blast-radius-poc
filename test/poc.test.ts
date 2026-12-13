import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createSeededPlatform, handleRequest } from '../src/server.ts';

describe('Backstage Service Graph & GitLab MR Blast-Radius PoC', () => {
  const platform = createSeededPlatform();

  it('stitches bidirectional relations into in-memory SQLite catalog', () => {
    const res = handleRequest(platform, 'GET', '/api/catalog/entities');
    assert.equal(res.status, 200);
    const data = res.body;

    assert.equal(data.items.length, 27); // 3 Domains + 7 Groups + 4 Systems + 3 APIs + 2 Resources + 8 Components
    const orderApi = data.items.find(
      (e: any) => e.entityRef === 'api:default/order-events-asyncapi'
    );
    assert.ok(orderApi);
    const consumers = orderApi.relations
      .filter((r: any) => r.type === 'apiConsumedBy')
      .map((r: any) => r.targetRef)
      .sort();
    assert.deepEqual(consumers, [
      'component:default/inventory-worker',
      'component:default/invoice-generator',
      'component:default/payment-adapter',
    ]);
  });

  it('returns multi-cluster K8s Deployment and Legacy OpenShift DeploymentConfig details', () => {
    const k8sRes = handleRequest(platform, 'GET', '/api/kubernetes/services/order-service');
    assert.equal(k8sRes.status, 200);
    assert.equal(k8sRes.body.cluster, 'k8s-prod-01');
    assert.equal(k8sRes.body.workloadKind, 'Deployment');

    const ocpRes = handleRequest(platform, 'GET', '/api/kubernetes/services/payment-adapter');
    assert.equal(ocpRes.status, 200);
    assert.equal(ocpRes.body.cluster, 'ocp-legacy-prod');
    assert.equal(ocpRes.body.workloadKind, 'DeploymentConfig');
  });

  it('detects 3-hop K8s -> Legacy OpenShift domino blast radius on MR !142 (order-service)', () => {
    const res = handleRequest(platform, 'POST', '/api/gitlab/mrs/142/analyze');
    assert.equal(res.status, 200);
    const { report, postedNote } = res.body;

    assert.equal(report.riskLevel, 'HIGH');
    assert.equal(report.impactedComponents.length, 7);
    assert.deepEqual(report.affectedSystems, [
      'billing-system',
      'checkout-system',
      'erp-system',
      'logistics-system',
    ]);
    // 4 Legacy OpenShift workloads impacted from a modern K8s MR!
    assert.equal(report.crossClusterImpacts.length, 4);

    const taxBatch = report.impactedComponents.find((c: any) => c.name === 'tax-audit-batch');
    assert.ok(taxBatch);
    assert.equal(taxBatch.hop, 3);
    assert.deepEqual(taxBatch.path, [
      'order-service',
      'payment-adapter',
      'sap-erp-bridge',
      'tax-audit-batch',
    ]);

    assert.match(postedNote.body, /Hybrid Cluster Boundary Alert/);
    assert.match(postedNote.body, /```mermaid/);
  });

  it('catches hidden shared Oracle DB coupling on Legacy OpenShift MR !89 (payment-adapter)', () => {
    const res = handleRequest(platform, 'POST', '/api/gitlab/mrs/89/analyze');
    assert.equal(res.status, 200);
    const { report } = res.body;

    assert.equal(report.riskLevel, 'HIGH');
    const invoiceGen = report.impactedComponents.find(
      (c: any) => c.name === 'invoice-generator'
    );
    assert.ok(invoiceGen, 'Expected invoice-generator via shared-billing-oracle-db');
    assert.equal(invoiceGen.hop, 1);
    assert.equal(invoiceGen.triggerEdge.mechanism, 'shared-resource');
    assert.equal(invoiceGen.triggerEdge.viaName, 'shared-billing-oracle-db');
  });

  it('marks leaf component UI tweak MR !305 (storefront-bff) as LOW risk with 0 downstream impact', () => {
    const res = handleRequest(platform, 'POST', '/api/gitlab/mrs/305/analyze');
    assert.equal(res.status, 200);
    const { report } = res.body;

    assert.equal(report.riskLevel, 'LOW');
    assert.equal(report.impactedComponents.length, 0);
  });
});
