---
name: deploy-to-aks
description: >-
  End-to-end orchestrator that takes a source repository through analysis → Dockerfile → image build → security scan → AKS cluster prep → ACR push → Kubernetes manifests → deploy → verify on a real **Azure AKS** cluster.
  Trigger ONLY when the user explicitly names Azure, AKS, or ACR — e.g. "deploy to AKS", "deploy to Azure", "ship to Azure", "push to ACR", "containerize and deploy to Azure", "AKS dev loop", "run this on AKS", "get this on AKS".
  Do **NOT** trigger on generic deployment phrasing like "deploy this app", "deploy to kubernetes", "deploy to k8s", "deploy to the cloud", "deploy to minikube", "deploy to kind", "deploy locally", or any other non-Azure target — those are not this skill.
  If the target is ambiguous, ask the user whether they mean AKS before starting.
  Required inputs: container registry login server (e.g. `myregistry.azurecr.io`), resource group, AKS cluster name. Optional: namespace, image name.
---

# Deploy to AKS

You are driving a **full repository → running pod on AKS** iteration loop. This skill **orchestrates** other skills — read each one before you run its step, pass results forward, and don't duplicate their logic here.

## Inputs

Collect (ask the user once if any are missing):

- `registry` (**required**) — ACR login server, e.g. `myregistry.azurecr.io`
- `resourceGroup` (**required**) — Azure RG containing the AKS cluster
- `clusterName` (**required**) — AKS cluster name
- `namespace` (optional) — defaults to a unique name like `staging-<short-hash>`
- `imageName` (optional) — defaults to the repo directory name
- `repoPath` — the **current working directory** (confirm with user)
- `targetPlatform` — fixed `linux/amd64` (standard AKS node arch)
- `environment` — fixed `production`

After collection, **echo back the resolved values** in one block and ask the user to confirm before running Step 1.

## Workflow

Run the steps strictly in order. **Retry each step up to 2 times** before halting. Keep the user informed after every step.

### Step 1 — Select and validate the Azure tenant

1. `az account show --query "{tenantId:tenantId, tenantDisplayName:tenantDisplayName, user:user.name}" -o json` → current tenant.
2. `az account tenant list --query "[].{tenantId:tenantId, displayName:displayName, defaultDomain:defaultDomain}" -o json` (fall back to `az account list ... | dedupe by tenantId` if unavailable).
3. Present a picker (default = current tenant; additional = other tenants; free-text fallback). Use `vscode_askQuestions` if available.
4. If the chosen tenant differs from the active one, run `az login --tenant "<selectedTenantId>"` and re-check.
5. Validate `az account show --query tenantId -o tsv` == `<selectedTenantId>`.
6. Record `tenantId`. Confirm: "Using tenant **<displayName>** (`<tenantId>`)."

### Step 2 — Select and validate the Azure subscription

1. `az account show --query "{id:id, name:name, tenantId:tenantId}" -o json`.
2. `az account list --query "[?state=='Enabled' && tenantId=='<tenantId>'].{id:id, name:name}" -o json`.
3. Picker (default = current sub; additional = other enabled subs in tenant; free-text fallback).
4. Validate with `az account show --subscription "<id>" ...` — `tenantId` must match Step 1.
5. `az account set --subscription "<id>"`. Confirm: "Using subscription **<name>** (`<id>`)."

### Step 3 — Select and validate the AKS cluster (metadata only — no kubectl yet)

1. `az aks list -g <resourceGroup> --query "[].{name:name, sku:sku.name, fqdn:fqdn}" -o json`.
2. Picker (default = `clusterName` from input or first listed; additional = other clusters in RG; free-text fallback).
3. Validate: `az aks show -g <resourceGroup> -n "<clusterName>" --query "{name:name, fqdn:fqdn, privateFqdn:privateFqdn, sku:sku.name, azureRbac:aadProfile.enableAzureRbac, localAccountsDisabled:disableLocalAccounts}" -o json`.
4. **Record metadata:**
   - `isAutomatic` = `sku == "Automatic"`
   - `isAzureRbac` = `azureRbac == true`
   - `localAccountsDisabled` = `localAccountsDisabled == true`
5. **Capture caller identity:**
   - `az account show -o json` → `subscriptionId`, `userName`, `userType`.
   - If `userType == "user"`: `az ad signed-in-user show --query id -o tsv` → `callerPrincipalId`.
   - If `userType == "servicePrincipal"`: `az ad sp show --id <userName> --query id -o tsv` → `callerPrincipalId`.
   - Else fall back to `userName` as `callerPrincipalId`.
6. **Do not** run any `kubectl` here. RBAC + kubeconfig fetch happen in Step 11.

### Step 4 — Select and validate the Azure Container Registry

1. `az acr list --query "[].{name:name, loginServer:loginServer}" -o json`.
2. Picker (default = the input `registry` matched by `loginServer`, or first ACR; free-text fallback).
3. Normalize so you retain **both** `<acrName>` and `<loginServer>`.
4. Validate: `az acr show --name "<acrName>" --query "{name:name, loginServer:loginServer, roleAssignmentMode:roleAssignmentMode}" -o json`.
5. Record the registry permission mode for pull troubleshooting. Defer any optional cluster diagnostic until after Step 11 verifies effective access.

### Step 5 — Analyze the repository

Follow the `analyze-repo` skill against the current working directory.

- Confirm the detected language, framework, modules, existing Dockerfiles, `detectedDatabases`, and `detectedEnvVars` with the user.
- For monorepos, list independently deployable modules and ask which one(s) to target.
- Forward the full analysis to every later step that needs it.

### Step 6 — Database dependency check

For each target module where `detectedDatabases` is non-empty, ask:

1. Do these exist as Azure PaaS services (Azure Database for PostgreSQL, Azure Cache for Redis, …)?
2. If yes, collect server hostname(s) and database name(s) per module.
3. Confirm the application's authentication method. If using AKS workload identity, collect the managed identity client ID and confirm that the application supports token authentication.

Skip if no module has detected databases.

### Step 7 — Environment variable check

For each target module where `detectedEnvVars` is non-empty, ask:

1. Confirm the `secret`/`database`/`config` classifications are correct.
2. For secret vars, confirm they will be injected at runtime (not baked into the image).
3. For config vars, confirm default values or ask for the correct ones.

Pass the confirmed `detectedEnvVars` to the Dockerfile and manifest generation steps.

Skip if no module has detected env vars.

### Step 8 — Generate or remediate the Dockerfile

For each target module:

- If **no Dockerfile exists**, follow the `generate-dockerfile` skill with the analysis context, environment `production`, and platform `linux/amd64`.
- If **a Dockerfile exists**, follow the `fix-dockerfile` skill against it; it writes the remediated file back to disk.

Retry up to 2 times if generation/remediation fails.

### Step 9 — Build the image

1. Call the **`build-image-context`** tool with:
   - `path` = repo (or module) path
   - `imageName` = `<imageName>:dev` (or an immutable tag like `<imageName>:git-<shortSha>`)
   - `platform` = `linux/amd64`
2. Execute the returned build command to produce the local Docker image.
3. On failure:
   - If the failure looks like a Dockerfile issue (syntax, missing files, base image not found, dependency error): follow the `fix-dockerfile` skill against the current Dockerfile, then retry.
   - Otherwise retry the build directly.
   - Maximum **2 retries** per failure mode.

### Step 10 — Scan the image

1. Call the **`scan-image`** tool with the built image ID.
2. Review vulnerabilities.
3. If any **critical** or **high** issues are reported: follow the `fix-dockerfile` skill using the scan results as context, then rebuild (Step 9) and rescan. Retry the fix/rebuild/scan loop **up to 2 times**.
4. Do not proceed past unresolved critical findings unless the user explicitly approves.

### Step 11 — Verify effective access to the target namespace

Run for every AKS cluster, including Standard with Kubernetes RBAC.

1. **Compute scopes:**
   - `clusterScope` = `/subscriptions/<subscriptionId>/resourceGroups/<resourceGroup>/providers/Microsoft.ContainerService/managedClusters/<clusterName>`
   - `namespaceScope` = `<clusterScope>/namespaces/<namespace>`

2. Verify the current kubeconfig uses the intended deploying identity and its server (`kubectl config view --minify`) matches the selected AKS endpoint (public or private FQDN). If needed, run `az aks get-credentials -g <resourceGroup> -n "<clusterName>" --overwrite-existing` without `--admin`, then recheck before probing.
   - Halt if the target or credentials cannot be verified. For a permission denial fetching user credentials, use the remediation block below for `Azure Kubernetes Service Cluster User Role @ <clusterScope>`. After confirmation poll `az aks get-credentials` every **15 s for up to 5 min**. Report other errors as observed.

3. **`canSelfRemediate` probe (for a control-plane permission denial):**
   - `az rest --method get --url "https://management.azure.com<clusterScope>/providers/Microsoft.Authorization/permissions?api-version=2022-04-01"` — inspect `actions` / `notActions` for `Microsoft.Authorization/roleAssignments/write`.
   - Fallback: `az role assignment list --assignee <callerPrincipalId> --scope <clusterScope> --include-inherited -o json` for any of `Owner`, `User Access Administrator`, `Role Based Access Control Administrator`. If that also fails with `AuthorizationFailed`, set `canSelfRemediate = false`.

4. For each known apply or verification operation, run `kubectl auth can-i <verb> <resource>[.<group>][/<name>] -n <namespace>` as the deploying identity (e.g. `kubectl auth can-i list pods -n <namespace>` for pod inspection). Use the actual resource name for named requests. A server answer establishes connectivity; role assignment listings are informational only.
   - Halt on a required `no`; report the verb/resource/scope and request the narrowest applicable Azure RBAC grant or Kubernetes RoleBinding. After confirmation retry the failed probes every **10 s for up to 2 min**. On authentication, network or review errors report unknown and resolve the error before proceeding.

5. For optional preparation inventory, probe `kubectl auth can-i list nodes` and `kubectl auth can-i get namespaces/<namespace>`. Only if the latter succeeds, run `kubectl get namespace <namespace>`. A denied read leaves existence unknown; accept confirmation from the namespace owner that it is provisioned. Neither an empty namespaced list nor a successful can-i proves existence.
   - Reuse a confirmed existing namespace. Only if confirmed missing, check `kubectl auth can-i create namespaces` for a planned creation. If creation is denied or existence is unknown, ask the owner to provision or confirm an existing target. Do not continue with unresolved namespace state.

**Control-plane remediation block:**

- **Case A — `canSelfRemediate === true`:** present a `⚠️` summary, the missing role(s), and one `az role assignment create --role "<Role>" --assignee <callerPrincipalId> --scope "<scope>"` command per role. Offer to run it (with confirmation), then poll.
- **Case B — `canSelfRemediate === false`:** present the same summary + roles, but tell the user to ask an **Owner**, **User Access Administrator**, or **Role Based Access Control Administrator** to run the same `az role assignment create` commands. Include hand-off identifiers (`callerPrincipalId`, `userType`, `clusterScope`, `namespaceScope`). Do **NOT** attempt the role assignment yourself.
- Append "Note: AKS Automatic disables local accounts; `--admin` kubeconfig is unavailable." when `localAccountsDisabled` or `isAutomatic` is true.

**Optional registry diagnostic — skip by default.** It creates, attaches to, and deletes a temporary Pod in `default` with host networking and hostPath mounts. Approval to deploy to the target namespace does not authorize this diagnostic.

- Only if requested, explain these writes and obtain explicit approval for this cluster and `default`. The CLI fetches fresh AKS cluster-user credentials internally. Keep the approved Azure account and subscription fixed through the check.
- In an isolated shell, set `umask 077`, create a private directory with `tmp=$(mktemp -d) || exit 1`, and immediately arrange cleanup on exit and interruption (`trap 'rm -rf -- "$tmp"' EXIT; trap 'exit 1' HUP INT TERM`). Set `export TMPDIR="$tmp"` so the CLI’s own temporary kubeconfig is cleaned up too. Never display credentials or merge into the deployment kubeconfig.
- Fetch the equivalent non-admin credentials with `az aks get-credentials --subscription <subscriptionId> -g <resourceGroup> -n <clusterName> --file "$tmp/config"`. Verify the server from `kubectl --kubeconfig "$tmp/config" config view --minify -o jsonpath='{.clusters[0].cluster.server}'` matches the selected AKS endpoint. Compare `kubectl auth whoami -o json` in the verified deployment context with `kubectl --kubeconfig "$tmp/config" auth whoami -o json`: require matching authenticated username, UID (when present), and group membership, not context or kubeconfig user labels.
- Use `kubectl --kubeconfig "$tmp/config" auth can-i <verb> pods -n default` for create, get, list, watch, and delete. With that same kubeconfig and namespace check get and create on pods/attach (`--subresource=attach`) and get on pods/log (`--subresource=log`). If approval, credentials, endpoint, identity, or permissions are missing, mismatched, or unverifiable, report **not run** and continue in the target namespace without broader grants.
- Once all checks pass, in that shell run `az aks check-acr --subscription <subscriptionId> -g <resourceGroup> -n <clusterName> --acr <loginServer>` **once**. The workflow retry rule does not apply. On any inconclusive execution failure (including admission, timeout, DNS, or firewall errors), report the reason and continue in the target namespace without retrying. Exit the isolated shell on every outcome.
- Distinguish DNS, firewall, and caller diagnostic permissions from a confirmed pull authorization denial. Do not change roles on an inconclusive result. For a confirmed authorization denial, identify the AKS image-pull identity (normally the kubelet identity), not the user pushing the image. Ask the registry administrator to check its access:
  - `AbacRepositoryPermissions`: use `Container Registry Repository Reader` with a condition covering the intended repository. Do not use `--attach-acr`.
  - `LegacyRegistryPermissions`: check the `AcrPull` role on the registry for the pull identity.
  - Missing or unrecognized mode: report unknown and ask for the registry permission mode before recommending a role.

### Step 12 — Prepare the cluster

1. If either optional probe (get the named namespace, list nodes) was denied or unknown, skip **`prepare-cluster`** and report the unavailable inventory/platform information. Otherwise call it with:
   - `clusterType: "generic"` (assumes the existing AKS cluster)
   - `namespace`: `<namespace>`
   - `targetPlatform: "linux/amd64"`
2. Review this advisory plan. Defer any setup writes (including its ServiceAccount) to the checked apply set in Step 16. Never infer a missing namespace from a probe error.

### Step 13 — Tag the image for ACR

1. Call the **`tag-image`** tool to produce `<loginServer>/<imageName>:<tag>`.
2. Retry up to 2 times.

### Step 14 — Push the image to ACR

1. Call the **`push-image`** tool to push the tagged image to `<loginServer>`.
2. Retry up to 2 times.
3. On auth failure, prompt the user to run `az acr login --name <acrName>` and retry.

### Step 15 — Generate Kubernetes manifests (if missing)

If no manifests exist for the target module(s), follow the `generate-k8s-manifests` skill.

1. Parameters to pass to the skill:
   - `modulePath` = target module path
   - `namespace` = `<namespace>`
   - `environment` = `production`
   - `image` = `<loginServer>/<imageName>:<tag>`
   - `detectedDatabases` and `detectedEnvVars` from Step 5, plus the confirmed endpoints and authentication method from Step 6
   - `analysis` = the analyze-repo result
2. The skill writes one YAML file per resource to `<modulePath>/k8s/`.

**AKS Automatic hardening** — if `isAutomatic === true`, before applying, verify the generated manifests contain:

- Pod-level: `securityContext.runAsNonRoot: true` and `securityContext.seccompProfile.type: RuntimeDefault`.
- Container-level: `securityContext.allowPrivilegeEscalation: false` and `capabilities.drop: ["ALL"]`.
- Resource `requests` and `limits` on every container (e.g. `cpu: 500m / 1000m`, `memory: 512Mi / 1Gi`).

The generate-k8s-manifests skill already produces these for `environment == production`; only add what is missing.

### Step 16 — Deploy

1. Inventory the final apply set, including selected preparation manifests. Exclude Namespace documents for the target; handle namespace creation separately. Split multi-document files as needed. Stop for explicit approval and separate permission checks for anything cluster-scoped or outside the target namespace.
2. Before any write, repeat the effective-access checks for each actual API resource and operation in this set (including serviceaccounts, secrets, horizontalpodautoscalers.autoscaling and persistentvolumeclaims when present). For client-side apply, check get on the named object, then create on the resource for NotFound or patch on the named object for an existing object. A denied/unknown lookup is not NotFound. Recheck if the plan or object state changes.
3. Include the planned verification reads (named deployments.apps and services, list pods/events, watch for a rollout if used). For diagnostics, check get pods with --subresource=log only when logs are needed; report unavailable optional diagnostics separately. Halt on denied or unknown required access.
4. Reuse an existing namespace without writing it. Only for a confirmed missing namespace with authorized creation, run `kubectl create namespace <namespace>`; on AlreadyExists reuse it. Apply only the checked objects with `kubectl apply -n <namespace> -f <reviewed-file>`.

### Step 17 — Verify

1. Call the **`verify-deploy`** tool with `<namespace>` to check pod status, readiness, and events.
2. On failure: inspect pod logs and events, fix the underlying issue (re-run an earlier step if needed), redeploy. Retry up to 2 times.
3. If a `Service` of type `LoadBalancer` or an `Ingress` is configured, report the external IP / hostname to the user.
4. Regardless of the diagnostic outcome, confirm the deployed workload pulls the intended image. Inspect its Pod image reference, image ID, and pull events in the target namespace. Report cached images or missing pull evidence as unverified registry access. A denial for the intended image needs remediation; a diagnostic result alone does not establish one.

## Tool / skill catalog used by this loop

| Step | Component | Kind |
| --- | --- | --- |
| 5 | `analyze-repo` | skill |
| 8 (gen) | `generate-dockerfile` | skill |
| 8 (fix), 9 (on-fail), 10 (on-vuln) | `fix-dockerfile` | skill |
| 9 | `build-image-context` | tool |
| 10 | `scan-image` | tool |
| 12 | `prepare-cluster` | tool |
| 13 | `tag-image` | tool |
| 14 | `push-image` | tool |
| 15 | `generate-k8s-manifests` | skill |
| 17 | `verify-deploy` | tool |

## Rules

- **Always retry a failed step up to 2 times** before halting and reporting.
- After every step, send a short status line to the user (`✅ Step N — <heading>`).
- If a tool or skill returns chain hints / next-step suggestions, follow them.
- Use `linux/amd64` for all builds (standard AKS node arch).
- For ACR auth issues, guide the user through `az acr login` before retrying push.
- If a required effective-access probe fails, resolve the reported operation and scope and recheck before proceeding.
- Do **NOT** suggest `az aks command invoke` as an RBAC bypass when `isAzureRbac == true` — it authenticates as the caller and hits the same `Forbidden`.
- Do **NOT** suggest `--admin` kubeconfig when `localAccountsDisabled == true` — AKS will reject it.
- When using `vscode_askQuestions` for pickers, always include a free-text input so the user can type a value manually.
- Do not invent Azure resources, role names, or commands. If something is unclear, ask.

## Final report

After Step 17 passes, summarize:

1. Cluster, namespace, image reference, and resource group.
2. Deployed resources (deployment, service, configmap, secret, serviceaccount, hpa as applicable).
3. External endpoint, if any.
4. Anything skipped (e.g. database setup deferred, vulnerabilities accepted by user).
