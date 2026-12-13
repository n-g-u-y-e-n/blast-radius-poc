// Live Service Herd Runtime (8 Microservices) + Mock Multi-Cluster K8s & Legacy OpenShift API Server
import { createServer, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = join(__dirname, '..');

const WORKLOADS = JSON.parse(
  readFileSync(join(ROOT_DIR, 'mocks', 'cluster-workloads.json'), 'utf8')
) as Record<string, any>;

interface TraceStep {
  hop: number;
  service: string;
  system: string;
  cluster: string;
  workloadKind: string;
  namespace: string;
  trigger: string;
  status: 'OK' | 'CRASHED' | 'CASCADED_FAILURE';
  httpCode: number;
  detail: string;
}

function simulateLiveOrderFlow(simulateBreakingChange: boolean) {
  const orderId = `ORD-${Math.floor(100000 + Math.random() * 900000)}`;
  const orderPayload = simulateBreakingChange
    ? {
        orderId,
        // Breaking contract change from MR #1: totalAmount removed!
        subtotal: 109.09,
        taxBreakdown: { vatRate: 0.1, vatAmount: 10.91 },
        items: [{ sku: 'SKU-LAPTOP-14', qty: 1 }],
      }
    : {
        orderId,
        totalAmount: 120.0,
        items: [{ sku: 'SKU-LAPTOP-14', qty: 1 }],
      };

  const trace: TraceStep[] = [];

  // Hop 0: order-service (k8s-prod-01)
  trace.push({
    hop: 0,
    service: 'order-service',
    system: 'checkout-system',
    cluster: WORKLOADS['order-service'].cluster,
    workloadKind: WORKLOADS['order-service'].workloadKind,
    namespace: WORKLOADS['order-service'].namespace,
    trigger: 'POST /v1/orders + emit Kafka commerce.orders.v1',
    status: 'OK',
    httpCode: 201,
    detail: simulateBreakingChange
      ? `Created ${orderId} using NEW v2 schema (subtotal + taxBreakdown; totalAmount omitted)`
      : `Created ${orderId} using v1 schema (totalAmount: 120.00)`,
  });

  // Hop 1a: storefront-bff (k8s-prod-01)
  trace.push({
    hop: 1,
    service: 'storefront-bff',
    system: 'checkout-system',
    cluster: WORKLOADS['storefront-bff'].cluster,
    workloadKind: WORKLOADS['storefront-bff'].workloadKind,
    namespace: WORKLOADS['storefront-bff'].namespace,
    trigger: 'REST response from order-rest-api',
    status: 'OK',
    httpCode: 200,
    detail: `Rendered checkout confirmation page for ${orderId}`,
  });

  // Hop 1b: inventory-worker (k8s-prod-01) -> only inspects items[]
  trace.push({
    hop: 1,
    service: 'inventory-worker',
    system: 'logistics-system',
    cluster: WORKLOADS['inventory-worker'].cluster,
    workloadKind: WORKLOADS['inventory-worker'].workloadKind,
    namespace: WORKLOADS['inventory-worker'].namespace,
    trigger: 'Kafka consume order-events-asyncapi',
    status: 'OK',
    httpCode: 200,
    detail: `Reserved 1x SKU-LAPTOP-14 and emitted StockReserved on logistics.inventory.v1`,
  });

  // Hop 2a: shipping-notifier (k8s-prod-01)
  trace.push({
    hop: 2,
    service: 'shipping-notifier',
    system: 'logistics-system',
    cluster: WORKLOADS['shipping-notifier'].cluster,
    workloadKind: WORKLOADS['shipping-notifier'].workloadKind,
    namespace: WORKLOADS['shipping-notifier'].namespace,
    trigger: 'Kafka consume inventory-events-asyncapi',
    status: 'OK',
    httpCode: 200,
    detail: `Dispatched carrier pickup webhook for ${orderId}`,
  });

  // Hop 1c: Legacy OpenShift payment-adapter (reads orderPayload.totalAmount!)
  const hasNumericTotal = typeof (orderPayload as any).totalAmount === 'number';
  if (hasNumericTotal) {
    trace.push({
      hop: 1,
      service: 'payment-adapter',
      system: 'billing-system',
      cluster: WORKLOADS['payment-adapter'].cluster,
      workloadKind: WORKLOADS['payment-adapter'].workloadKind,
      namespace: WORKLOADS['payment-adapter'].namespace,
      trigger: 'REST + Kafka order-events-asyncapi (cross-cluster Route)',
      status: 'OK',
      httpCode: 200,
      detail: `Captured $120.00 and wrote SETTLEMENT_REF into shared-billing-oracle-db`,
    });
    trace.push({
      hop: 1,
      service: 'invoice-generator',
      system: 'billing-system',
      cluster: WORKLOADS['invoice-generator'].cluster,
      workloadKind: WORKLOADS['invoice-generator'].workloadKind,
      namespace: WORKLOADS['invoice-generator'].namespace,
      trigger: 'Kafka consume order-events-asyncapi + shared-billing-oracle-db',
      status: 'OK',
      httpCode: 200,
      detail: `Generated VAT PDF invoice #INV-${orderId} from shared Oracle schema`,
    });
    trace.push({
      hop: 2,
      service: 'sap-erp-bridge',
      system: 'erp-system',
      cluster: WORKLOADS['sap-erp-bridge'].cluster,
      workloadKind: WORKLOADS['sap-erp-bridge'].workloadKind,
      namespace: WORKLOADS['sap-erp-bridge'].namespace,
      trigger: 'OpenShift Route call from payment-adapter',
      status: 'OK',
      httpCode: 200,
      detail: `Posted FI journal entry for ${orderId} to SAP ERP`,
    });
    trace.push({
      hop: 3,
      service: 'tax-audit-batch',
      system: 'erp-system',
      cluster: WORKLOADS['tax-audit-batch'].cluster,
      workloadKind: WORKLOADS['tax-audit-batch'].workloadKind,
      namespace: WORKLOADS['tax-audit-batch'].namespace,
      trigger: 'Nightly reconciliation against sap-erp-bridge',
      status: 'OK',
      httpCode: 200,
      detail: `Reconciled statutory tax ledger balanced ($120.00)`,
    });
  } else {
    // Uncoordinated breaking change causes 3-hop Legacy OpenShift domino failure!
    trace.push({
      hop: 1,
      service: 'payment-adapter',
      system: 'billing-system',
      cluster: WORKLOADS['payment-adapter'].cluster,
      workloadKind: WORKLOADS['payment-adapter'].workloadKind,
      namespace: WORKLOADS['payment-adapter'].namespace,
      trigger: 'REST + Kafka order-events-asyncapi (cross-cluster Route)',
      status: 'CRASHED',
      httpCode: 500,
      detail: `ContractMismatchError: Legacy OpenShift worker expected numeric 'totalAmount', received undefined`,
    });
    trace.push({
      hop: 1,
      service: 'invoice-generator',
      system: 'billing-system',
      cluster: WORKLOADS['invoice-generator'].cluster,
      workloadKind: WORKLOADS['invoice-generator'].workloadKind,
      namespace: WORKLOADS['invoice-generator'].namespace,
      trigger: 'Kafka consume order-events-asyncapi + shared-billing-oracle-db',
      status: 'CRASHED',
      httpCode: 500,
      detail: `ORA-01400: cannot insert NULL into ("FIN_BILLING"."INVOICES"."TOTAL_AMOUNT")`,
    });
    trace.push({
      hop: 2,
      service: 'sap-erp-bridge',
      system: 'erp-system',
      cluster: WORKLOADS['sap-erp-bridge'].cluster,
      workloadKind: WORKLOADS['sap-erp-bridge'].workloadKind,
      namespace: WORKLOADS['sap-erp-bridge'].namespace,
      trigger: 'Depends on payment-adapter settlement',
      status: 'CASCADED_FAILURE',
      httpCode: 502,
      detail: `UpstreamSettlementAborted: payment-adapter failed to produce SAP posting batch`,
    });
    trace.push({
      hop: 3,
      service: 'tax-audit-batch',
      system: 'erp-system',
      cluster: WORKLOADS['tax-audit-batch'].cluster,
      workloadKind: WORKLOADS['tax-audit-batch'].workloadKind,
      namespace: WORKLOADS['tax-audit-batch'].namespace,
      trigger: 'Depends on sap-erp-bridge FI ledger',
      status: 'CASCADED_FAILURE',
      httpCode: 503,
      detail: `ComplianceDriftError: Nightly statutory tax batch halted due to missing SAP FI postings`,
    });
  }

  const failures = trace.filter((t) => t.status !== 'OK');
  return {
    overallStatus: failures.length === 0 ? 'HEALTHY_FLOW' : 'DOMINO_OUTAGE_DETECTED',
    simulateBreakingChange,
    orderPayload,
    summary:
      failures.length === 0
        ? `All 8 services across k8s-prod-01 and ocp-legacy-prod processed ${orderId} cleanly.`
        : `DOMINO OUTAGE: ${failures.length} Legacy OpenShift workloads failed across 3 hops because 'totalAmount' was removed without coordinating downstream consumers!`,
    trace,
  };
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(JSON.stringify(body, null, 2));
}

const herdPort = Number(process.env.HERD_PORT ?? 8090);
const clusterApiPort = Number(process.env.CLUSTER_API_PORT ?? 8443);

// 1. Live Service Herd HTTP Server
createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://localhost:${herdPort}`);
  if (url.pathname === '/health') {
    sendJson(res, 200, {
      status: 'ok',
      runningServices: Object.keys(WORKLOADS).length,
      clusters: ['k8s-prod-01', 'ocp-legacy-prod'],
    });
    return;
  }

  if (url.pathname === '/demo/order' || url.pathname === '/checkout/orders') {
    const breaking =
      url.searchParams.get('simulateBreakingChange') === 'true' ||
      url.searchParams.get('simulateMr142') === 'true';
    const result = simulateLiveOrderFlow(breaking);
    sendJson(res, result.overallStatus === 'HEALTHY_FLOW' ? 200 : 502, result);
    return;
  }

  sendJson(res, 404, { error: `Unknown Service Herd route: ${url.pathname}` });
}).listen(herdPort, '0.0.0.0', () => {
  console.log(`[Service Herd] 8 simulated microservices listening on :${herdPort}`);
});

// 2. Mock Multi-Cluster Kubernetes (k8s-prod-01) & Legacy OpenShift (ocp-legacy-prod) API Server
createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://localhost:${clusterApiPort}`);

  if (url.pathname === '/api/workloads') {
    sendJson(res, 200, WORKLOADS);
    return;
  }

  const singleMatch = url.pathname.match(/^\/api\/workloads\/([^/]+)$/);
  if (singleMatch) {
    const id = decodeURIComponent(singleMatch[1]);
    const wl = WORKLOADS[id];
    if (!wl) {
      sendJson(res, 404, { error: `Workload ${id} not found` });
      return;
    }
    sendJson(res, 200, { kubernetesId: id, ...wl });
    return;
  }

  // Mock Kubernetes /api/v1/pods list for cluster inspection
  const podsMatch = url.pathname.match(/^\/clusters\/([^/]+)\/api\/v1\/pods$/);
  if (podsMatch) {
    const clusterName = podsMatch[1];
    const items = Object.entries(WORKLOADS)
      .filter(([, w]) => w.cluster === clusterName)
      .flatMap(([svcName, w]) =>
        Array.from({ length: w.replicas.ready }, (_, idx) => ({
          apiVersion: 'v1',
          kind: 'Pod',
          metadata: {
            name: `${svcName}-${w.workloadKind === 'DeploymentConfig' ? 'dc' : 'dep'}-${idx + 1}`,
            namespace: w.namespace,
            labels: {
              'backstage.io/kubernetes-id': svcName,
              app: svcName,
            },
          },
          status: { phase: 'Running' },
        }))
      );
    sendJson(res, 200, { apiVersion: 'v1', kind: 'PodList', items });
    return;
  }

  sendJson(res, 200, { status: 'Mock Multi-Cluster K8s/OpenShift API Ready', clusters: ['k8s-prod-01', 'ocp-legacy-prod'] });
}).listen(clusterApiPort, '0.0.0.0', () => {
  console.log(`[Cluster API Stub] Mock K8s & OpenShift API server listening on :${clusterApiPort}`);
});
