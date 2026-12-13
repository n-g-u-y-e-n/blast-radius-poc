# Enterprise Backstage + Self-Hosted Git + Service Herd Blast-Radius PoC

A lean, Dockerized enterprise simulation demonstrating how to eliminate siloed architecture knowledge using **Backstage's System Model**, **Self-Hosted Git Merge/Pull Request Webhooks**, and **Multi-Cluster Kubernetes (`k8s-prod-01`) + Legacy OpenShift (`ocp-legacy-prod`) Domino Blast-Radius Analysis**.

---

## Live Architecture (`compose.yaml`)

| Service | Container | URL | Role in the PoC |
| :--- | :--- | :--- | :--- |
| **Live Backstage (RHDH 1.9)** | `poc-backstage` | http://localhost:7007 | Real Backstage instance on **in-memory SQLite (`:memory:`)**, auto-ingesting `catalog-info.yaml` over HTTP from all 9 Git repositories and rendering the multi-hop **Catalog Graph**. |
| **Self-Hosted Git Server** | `poc-git-server` | http://localhost:3001 | Lean Git server (Gitea on SQLite) hosting 9 real Git repos across 5 orgs (`commerce`, `legacy-fin`, `logistics`, `erp`, `platform`), 3 open Merge/Pull Requests, and live PR Webhooks. *(Login: `demo-admin` / `backstage123`)* |
| **PR Webhook Blast-Radius Bot & Command Center** | `poc-blast-radius-bot` | http://localhost:7070 | Receives real PR webhooks from `git-server`, inspects changed files, queries **LIVE Backstage (`/api/catalog/entities`) + Cluster API**, and posts sticky Blast-Radius + sliced Mermaid comments onto the PRs. |
| **8-Microservice Herd & Cluster API Stub** | `poc-service-herd` | http://localhost:8090 & `:8443` | Executes real distributed order flows across all 8 microservices (showing the exact 3-hop Legacy OpenShift domino outage if PR `#1` is merged uncoordinated!) + serves K8s/OpenShift cluster metadata. |

---

## Quick Start

```bash
# 1. Start the full enterprise PoC stack (~30s startup)
just up
# (or: docker compose up -d)

# 2. Query the LIVE Dockerized Backstage API from your terminal
just live-demo

# 3. Tear down & reset ephemeral state
just down
```

---

## 3-Minute Boss Demo Walkthrough

1. **Show the Automated PR Guardrail in Self-Hosted Git (`:3001`):**
   - Open http://localhost:3001/commerce/order-service/pulls/1 (`feat(orders): split totalAmount into subtotal + taxBreakdown`).
   - Scroll down to the automated sticky comment posted by the **Backstage Blast-Radius Bot**:
     - Flags **HIGH RISK** (`openapi.yaml` + `asyncapi.yaml` modified).
     - Alerts **Hybrid Cluster Boundary Crossing**: 4 workloads on **`ocp-legacy-prod` (Legacy OpenShift `DeploymentConfig` / `CronJob`)** are in the 3-hop domino chain (`order-service → payment-adapter → sap-erp-bridge → tax-audit-batch`).
     - Renders an embedded **sliced Mermaid dependency subgraph** + deep-link straight into Backstage.
   - *(Interactive test)* Edit `api/openapi.yaml` or open a brand-new Pull Request on any repo in http://localhost:3001 (`demo-admin` / `backstage123`) — the webhook posts a fresh Blast-Radius report within 2 seconds!

2. **Explore the Live Multi-Hop Graph in Real Backstage (`:7007`):**
   - Open http://localhost:7007 (click **Enter** under Guest).
   - Click the deep link from the PR comment: `http://localhost:7007/catalog-graph?rootEntityRefs[]=component:default/order-service&maxDepth=3&unidirectional=false&direction=LR` to explore the live interactive Backstage Catalog Graph, OpenAPI/AsyncAPI specs, and owning Team pages.

3. **Watch the Live Service Herd Domino Outage (`:7070` / `:8090`):**
   - Open the Command Center at http://localhost:7070.
   - Click **"1. Send Order (Current v1 Contract — Healthy)"** → all 8 services across K8s and Legacy OpenShift return `200 OK`.
   - Click **"2. Simulate Uncoordinated PR #1 Merge (Domino Outage!)"** → watch `payment-adapter` (`500`) and `invoice-generator` (`ORA-01400`) crash on Legacy OpenShift, cascading into `sap-erp-bridge` (`502`) and `tax-audit-batch` (`503`) across 3 hops—proving why the PR guardrail matters!
