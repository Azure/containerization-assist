---
layout: doc
---

# Manifest & Deployment Tools

Tools for generating Kubernetes manifests, preparing clusters, and verifying deployments.

## `generate-k8s-manifests` — Manifest Generation

Gathers insights and returns a structured plan with requirements for Kubernetes, Helm, ACA, or Kustomize manifest creation. The AI uses this plan to write the actual manifest files. Configured policies can supply generation defaults. Supports two modes: repository analysis (generate from source) and ACA conversion (convert Azure Container Apps YAML to Kubernetes).

| Input | Required | Description |
| --- | --- | --- |
| `repositoryPath` | One required | Absolute path to the repository root (for generation from source) |
| `acaManifest` | One required | Azure Container Apps manifest content to convert (YAML or JSON) |
| `workspacePath` | No | Current workspace path (for project-scoped policy discovery) |
| `modulePath` | Conditional | Absolute path to module root — required when using `repositoryPath` |
| `name` | No | Module name (defaults to directory basename) |
| `manifestType` | No | Output format: `kubernetes`, `helm`, `aca`, or `kustomize` (default: `kubernetes`) |
| `language` | No | Primary language (e.g., `"java"`, `"python"`) |
| `languageVersion` | No | Language version |
| `framework` | No | Framework (e.g., `"spring"`, `"django"`) |
| `frameworks` | No | Array of `{ name, version }` framework objects |
| `buildSystem` | No | Build system info: `{ type, configFile }` |
| `environment` | No | Target environment (`production`, `development`, etc.) |
| `detectedDependencies` | No | Libraries/features from analysis (e.g., `["redis", "health-checks"]`) |
| `namespace` | No | Target Kubernetes namespace |
| `ports` | No | Ports to expose |
| `entryPoint` | No | Application entry point |
| `targetPlatform` | No | Docker platform (e.g., `linux/amd64`). Defaults to `linux/amd64` |
| `includeComments` | No | Add comments in output (default: `true`, primarily for ACA conversions) |
| `trafficLevel` | No | Expected traffic: `high`, `medium`, or `low` |
| `criticalityTier` | No | Criticality: `tier-1` to `tier-3` |

> Provide either `repositoryPath` + `modulePath` (generate from source) or `acaManifest` (convert ACA manifest), not both.

**Output**: Manifest plan with repository info, security considerations, resource management, best practices, and knowledge matches.

## `validate-deployment-artifacts` — Offline checks before apply

Pass the **final rendered YAML** to the MCP tool or the SDK. For example, save `helm template` or `kubectl kustomize` output as `rendered.yaml`, then:

```js
import { readFile } from 'node:fs/promises';
import { validateDeploymentArtifacts } from 'containerization-assist-mcp/sdk';

const result = await validateDeploymentArtifacts({
  renderedYaml: await readFile('rendered.yaml', 'utf8'),
  target: {
    namespace: 'orders', sku: 'Standard', nodeOperatingSystems: ['linux'],
    noLatestV2: { mode: 'enforce', excludedNamespaces: ['sandbox'] },
    probesV2: { mode: 'warn', required: ['readinessProbe', 'livenessProbe'], excludedImages: ['registry.example.com/sidecars/*'] },
    podSecurity: { mode: 'enforce', level: 'baseline' },
    defaultRequests: { enabled: true }, defaultTopology: { enabled: false },
  },
  imageOperatingSystems: { 'registry.example.com/orders:v1': ['linux'] },
});
if (!result.ok) throw new Error(result.error);
console.log(result.value.findings);
```

Replace the example assignments with facts for **one namespace**. Minimal target: `{ namespace: 'orders', sku: 'unknown' }`. Omit unobserved, unsupported-version or unresolved assignments (including label selectors/exemptions). Use `off` only when known disabled. OS lists are complete observations for the exact reference or target, not guesses from image names. No `az`, registry, kubeconfig or cluster connection is needed.

The report counts resources and inspected pod specs. Findings identify the resource, field pointer, rule and source. An `admission/fail` predicts a policy violation on the pod, including pods a controller will create. `mutation/expected` predicts a change; `unknown` identifies a missing fact; `not-applicable` identifies an inactive/excluded check. `ok` means evaluation completed. Review the findings before applying. Treat `organizationPolicy.passed: false` as a block even when the policy supplied no diagnostic messages.

For MCP, set `workspacePath` to the repository root so project Rego policies are discovered even when the server runs elsewhere. MCP evaluates discovered policies against the supplied bundle text and returns an error if it cannot read an explicit `CUSTOM_POLICY_PATH` or load the evaluator. The direct SDK executor has no Rego context.

Coverage includes v1 Pods/ReplicationControllers, apps/v1 controllers and batch/v1 Jobs/CronJobs, including multi-document streams and v1 Lists. Checks cover v2 no-latest and probe predicates, selected Baseline/Restricted fields, OS compatibility, missing resource pairs/Deployment topology defaults and workload-identity pod labels/ServiceAccount references. This is not exhaustive Kubernetes schema, PSS or quantity validation. It does not discover assignments, dry-run admission, resolve registry manifests, verify FICs, or test application access.

---

## `prepare-cluster` — Cluster Setup

Analyzes a Kubernetes cluster's state read-only and returns a **plan** describing the exact commands and manifests needed to prepare it for deployment. The tool does not run commands or modify state itself — the calling agent executes the plan. For Kind clusters, the plan provisions a local cluster with a Docker registry. For generic clusters (AKS, EKS, GKE, minikube), it validates connectivity and namespace readiness.

| Input | Required | Description |
| --- | --- | --- |
| `clusterType` | No | `kind` (local cluster + registry) or `generic` (existing cluster). Inferred from environment if omitted |
| `workspacePath` | No | Current workspace path (for project-scoped policy discovery) |
| `environment` | No | Target environment for knowledge filtering and policy context |
| `namespace` | No | Kubernetes namespace to prepare |
| `targetPlatform` | No | Platform for cluster validation (e.g., `linux/amd64`). Defaults to `linux/amd64` |
| `strictPlatformValidation` | No | Fail if cluster architecture doesn't match target platform (default: `true`) |

**Output**: A `ClusterPlan` with the detected cluster/host state, ordered `setupCommands` to run, `manifests` to apply, and platform compatibility guidance. After executing the plan, the local registry URL can be derived from the emitted `docker run` command / registry ConfigMap.

---

## `verify-deploy` — Deployment Verification

Waits for the controller to observe the current Deployment generation and for all desired replicas to be updated, ready and available, with no surplus replicas. A scaled-to-zero Deployment is not serving and is reported as not ready.

| Input | Required | Description |
| --- | --- | --- |
| `deploymentName` | **Yes** | Deployment name to verify |
| `workspacePath` | No | Current workspace path (for project-scoped policy discovery) |
| `namespace` | No | Kubernetes namespace (defaults to `default`) |
| `checks` | No | Accepts `pods`, `services`, `ingress`, `health` (default: `pods`, `services`, `health`). Rollout readiness is always checked. `health` enables an explicitly configured HTTP check. |
| `httpEndpoint` | No | Known GET path and declared TCP port on an application container or native sidecar, e.g. `{"path":"/version","port":8080}`. Requires `kubectl`, permission to list ReplicaSets and Pods in the namespace, read the Pod, and use Pod port-forward. |

**Output**: `ready` describes the observed rollout. `status` includes generation, observed generation, revision (if annotated), replica counts and controller conditions. `httpCheck.status` is `pass`, `fail`, or `not-tested`. A pass requires a measured 2xx from a ready Pod controlled by the ReplicaSet for that Deployment UID and revision. If ownership cannot be verified, or the Pod or rollout changes during the check, the result is `not-tested`. Redirects are not followed. No path is assumed, and the check does not exercise Service, ingress, or external client routing. `success` requires rollout readiness and, when an endpoint is supplied with `health` enabled, a passing HTTP check.
