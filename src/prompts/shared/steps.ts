/**
 * Shared step helpers and prompt assembly for dev-loop prompts.
 *
 * Each helper returns a { heading, body } pair for one workflow step.
 * `assemblePrompt` numbers them dynamically and joins everything.
 */

import { TOOL_NAME } from '@/tools';

export interface Step {
  heading: string;
  body: string;
}

// ---------------------------------------------------------------------------
// Shared constants and snippet helpers (deduped across steps)
// ---------------------------------------------------------------------------

/** ARM scope template for an AKS managed cluster (used in remediation messages). */
const CLUSTER_SCOPE_TEMPLATE =
  '/subscriptions/<subscriptionId>/resourceGroups/<resourceGroup>/providers/Microsoft.ContainerService/managedClusters/<clusterName>';

/** ARM sub-scope template for a single namespace within a managed cluster. */
const NAMESPACE_SCOPE_TEMPLATE = `${CLUSTER_SCOPE_TEMPLATE}/namespaces/<namespace>`;

/** Note appended to remediation messages on AKS Automatic clusters. */
const LOCAL_ACCOUNTS_NOTE =
  'When local accounts are disabled (including AKS Automatic), --admin kubeconfig is unavailable.';

/** Identity / privilege roles that imply `Microsoft.Authorization/roleAssignments/write`. */
const ROLE_ASSIGNMENT_WRITER_ROLES =
  '`Owner`, `User Access Administrator`, or `Role Based Access Control Administrator`';

/**
 * Standard picker block used by tenant / subscription / cluster / ACR pickers.
 * Keeps wording consistent and centralizes the free-text-fallback rule.
 */
function pickerBlock(opts: {
  defaultLabel: string;
  additionalLabel: string;
  freeTextLabel: string;
}): string {
  return [
    'Present a picker to the user (use `vscode_askQuestions` if available, otherwise plain text):',
    `   - **Default option (pre-selected):** ${opts.defaultLabel}`,
    `   - **Additional options:** ${opts.additionalLabel}`,
    `   - **Free-text input:** ${opts.freeTextLabel}`,
  ].join('\n');
}

/**
 * Snippet describing how to determine whether the caller can grant role
 * assignments themselves after a control-plane authorization failure.
 */
function canSelfRemediateProbeSnippet(): string {
  return [
    '   - **Determine whether the caller can self-remediate** (sets/refreshes `canSelfRemediate`):',
    '     - Run: `az rest --method get --url "https://management.azure.com<clusterScope>/providers/Microsoft.Authorization/permissions?api-version=2022-04-01"` and inspect `actions` / `notActions` for `Microsoft.Authorization/roleAssignments/write`.',
    `     - If that command fails or is unavailable, fall back to inspecting \`az role assignment list --assignee <callerPrincipalId> --scope <clusterScope> --include-inherited -o json\` for any of: ${ROLE_ASSIGNMENT_WRITER_ROLES}. If that listing also fails with \`AuthorizationFailed\`, set \`canSelfRemediate = false\`.`,
  ].join('\n');
}

/**
 * Render a Case A / Case B remediation block. The two branches differ only
 * in whether the caller is told to run the command themselves or to ask
 * an admin, plus the identifier hand-off list — everything else (failed
 * probe summary, role list, `az role assignment create` commands) is shared.
 */
function rbacRemediationBlock(opts: {
  /** One-line summary of what failed (e.g. "Cannot fetch kubeconfig…"). */
  failureSummary: string;
  /** Optional 1+ extra "Failed probes:" lines to inject in the diagnostic. */
  failedProbesLines?: string[];
  /** Missing roles, in `Role Name @ <scope>` format. */
  missingRoles: Array<{ role: string; scope: string; note?: string }>;
  /** Whether to append the AKS Automatic local-accounts note. */
  includeLocalAccountsNote?: boolean;
  /** Identifiers to include in Case B's hand-off block. */
  handOffIdentifiers: Array<{ label: string; placeholder: string }>;
}): string {
  const failureBlock = [
    `     ⚠️ ${opts.failureSummary}`,
    '     Caller: <userName> (principalId=<callerPrincipalId>, type=<userType>)',
    ...(opts.failedProbesLines ?? []),
  ].join('\n');

  const roleBullets = opts.missingRoles
    .map((r) => `       • ${r.role}  @ ${r.scope}${r.note ? `   (${r.note})` : ''}`)
    .join('\n');

  const azCommands = opts.missingRoles
    .map((r) =>
      [
        '       az role assignment create \\',
        `         --role "${r.role}" \\`,
        '         --assignee <callerPrincipalId> \\',
        `         --scope "${r.scope}"`,
      ].join('\n'),
    )
    .join('\n\n');

  const handOff = opts.handOffIdentifiers
    .map((id) => `       ${id.label.padEnd(20)} ${id.placeholder}`)
    .join('\n');

  const localNote = opts.includeLocalAccountsNote ? `     ${LOCAL_ACCOUNTS_NOTE}` : '';

  return [
    '   - **Branch the remediation message based on `canSelfRemediate`:**',
    '',
    '     **Case A — `canSelfRemediate === true` (caller can grant the role(s) themselves):**',
    '     ```',
    failureBlock,
    '     Missing role(s) — you have permission to grant these yourself:',
    roleBullets,
    '     Run the appropriate command(s):',
    azCommands,
    ...(localNote ? [localNote] : []),
    '     ```',
    '     Offer to run the command(s) for the user (with confirmation), then poll.',
    '',
    '     **Case B — `canSelfRemediate === false` (caller cannot grant role assignments):**',
    '     ```',
    failureBlock,
    '     Missing role(s):',
    roleBullets,
    '',
    '     You do **not** have `Microsoft.Authorization/roleAssignments/write` on this cluster, so you cannot grant these roles yourself.',
    `     Please ask an **Owner**, **User Access Administrator**, or **Role Based Access Control Administrator** on the cluster (or the parent resource group / subscription) to run:`,
    '',
    azCommands,
    '',
    '     Identifiers to share with the admin:',
    handOff,
    ...(localNote ? [localNote] : []),
    '     ```',
    '     Do NOT attempt `az role assignment create` yourself in this case — it will fail with `AuthorizationFailed`.',
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Azure pre-flight steps (used by aks-loop, available to kind-loop)
// ---------------------------------------------------------------------------

/**
 * Pre-flight step: Azure tenant (directory) selection and validation.
 *
 * Many users have access to multiple Entra ID tenants. The active tenant
 * determines which subscriptions `az account list` returns and which identity
 * is used for AKS Azure RBAC checks. Pin the tenant **before** the
 * subscription so the rest of the loop operates on a deterministic identity.
 */
export function azureTenantStep(): Step {
  return {
    heading: 'Select and validate the Azure tenant (directory)',
    body: [
      '1. Run `az account show --query "{tenantId:tenantId, tenantDisplayName:tenantDisplayName, user:user.name}" -o json` to detect the **current active tenant** and signed-in user.',
      '2. Run `az account tenant list --query "[].{tenantId:tenantId, displayName:displayName, defaultDomain:defaultDomain}" -o json` to list all tenants the caller can access. (If unavailable on the installed `az` version, fall back to `az account list --query "[].{tenantId:tenantId, name:name}" -o json` deduped by `tenantId`.)',
      `3. ${pickerBlock({
        defaultLabel: 'the current tenant (`<displayName> (<tenantId>)`)',
        additionalLabel: 'other tenants from the list (if any)',
        freeTextLabel: 'allow the user to type a tenant ID or domain manually',
      })}`,
      '4. **If the selected tenant differs from the current active tenant**, re-authenticate against it:',
      '   - Run `az login --tenant "<selectedTenantId>"` (interactive). For non-interactive / CI contexts, instruct the user to run this themselves and re-invoke the prompt.',
      '   - On success, `az account show` should now report `tenantId == <selectedTenantId>`.',
      '5. **Validate** the selected tenant is active:',
      '   - Run `az account show --query tenantId -o tsv` and confirm it equals `<selectedTenantId>`.',
      '   - If it does not match, re-prompt or abort with a clear error.',
      '6. Record the selection as `tenantId` (used implicitly by all subsequent `az` commands and by Azure RBAC scope construction).',
      '7. Confirm to the user: "Using tenant **<displayName>** (`<tenantId>`)."',
    ].join('\n'),
  };
}

/**
 * Pre-flight step: Azure subscription selection and validation.
 *
 * Runs **after** `azureTenantStep()` so subscription enumeration is scoped to
 * the chosen tenant.
 */
export function azureSubscriptionStep(): Step {
  return {
    heading: 'Select and validate the Azure subscription',
    body: [
      '1. Run `az account show --query "{id:id, name:name, tenantId:tenantId}" -o json` to detect the **current default subscription** within the previously selected tenant.',
      "2. Run `az account list --query \"[?state=='Enabled' && tenantId=='<tenantId>'].{id:id, name:name}\" -o json` to list all enabled subscriptions in the selected tenant.",
      `3. ${pickerBlock({
        defaultLabel: 'the current subscription (`<name> (<id>)`)',
        additionalLabel: 'other subscriptions from the list (if any)',
        freeTextLabel: 'allow the user to type a subscription ID or name manually',
      })}`,
      '4. **Validate** the selected subscription:',
      '   - Run `az account show --subscription "<selected-id>" --query "{id:id, tenantId:tenantId}" -o json`',
      '   - Confirm `tenantId` matches the tenant selected in the previous step. If not, re-prompt — the subscription belongs to a different tenant.',
      '   - If the command fails, inform the user the subscription was not found or is not accessible, and re-prompt.',
      '5. **Set** the subscription as the active context: `az account set --subscription "<selected-id>"`',
      '6. Confirm to the user: "Using subscription **<name>** (`<id>`) in tenant `<tenantId>`."',
    ].join('\n'),
  };
}

/**
 * Pre-flight step: AKS cluster selection, identity capture, and metadata recording.
 *
 * Lists clusters, picks one, fetches metadata, captures the caller's identity.
 * **No `kubectl` calls** here — kubeconfig fetch and all kubectl probes
 * (`auth can-i`, optional namespace lookup) are deferred to
 * `aksRbacPreDeployCheck()` so missing-RBAC failures surface as actionable
 * role-assignment errors rather than opaque `Forbidden` responses.
 */
export function aksClusterValidationStep(): Step {
  return {
    heading: 'Select and validate the AKS cluster (metadata only — no kubectl yet)',
    body: [
      '1. Run `az aks list -g <resourceGroup> --query "[].{name:name, sku:sku.name, fqdn:fqdn}" -o json`.',
      `2. ${pickerBlock({
        defaultLabel:
          'the cluster name from the prompt arguments (if any), or the first cluster in the list',
        additionalLabel: 'other clusters in the resource group',
        freeTextLabel: 'allow the user to type a cluster name manually',
      })}`,
      '3. **Validate** the selected cluster exists:',
      '   - Run `az aks show -g <resourceGroup> -n "<selectedCluster>" --query "{name:name, fqdn:fqdn, privateFqdn:privateFqdn, sku:sku.name, azureRbac:aadProfile.enableAzureRbac, localAccountsDisabled:disableLocalAccounts}" -o json`.',
      '   - If the command fails, inform the user and re-prompt.',
      '4. **Record cluster metadata** for downstream steps:',
      '   - `isAutomatic` = (`sku` == `"Automatic"`) — affects manifest generation and RBAC strategy',
      '   - `isAzureRbac` = (`azureRbac` == `true`) — affects permission checks and `command invoke` guidance',
      '   - `localAccountsDisabled` = (`localAccountsDisabled` == `true`) — suppresses `--admin` kubeconfig suggestions',
      '5. **Capture caller identity** (used by the next step to build remediation messages):',
      '   - Run `az account show -o json` and record `subscriptionId` (`id`), `userName` (`user.name`), and `userType` (`user.type`).',
      '   - If `userType` == `"user"`: run `az ad signed-in-user show --query id -o tsv` → record as `callerPrincipalId`.',
      '   - If `userType` == `"servicePrincipal"`: run `az ad sp show --id <userName> --query id -o tsv` → record as `callerPrincipalId`.',
      '   - If neither lookup succeeds, fall back to `userName` as `callerPrincipalId`.',
      '6. **No kubectl calls in this step** — see `Verify effective access` next.',
    ].join('\n'),
  };
}

/**
 * Check the selected context and known operations before optional cluster probes.
 * The deployment step refines these checks once concrete manifests exist.
 */
export function aksRbacPreDeployCheck(): Step {
  return {
    heading: 'Verify effective access to the target namespace',
    body: [
      'Run for every AKS cluster, including Standard with Kubernetes RBAC.',
      '',
      '1. **Compute scopes** for diagnostics and remediation:',
      `   - \`clusterScope\` = \`${CLUSTER_SCOPE_TEMPLATE}\``,
      `   - \`namespaceScope\` = \`${NAMESPACE_SCOPE_TEMPLATE}\``,
      '',
      '2. Verify the current kubeconfig uses the intended deploying identity and its server (`kubectl config view --minify`) matches the selected AKS endpoint (public or private FQDN). If needed, run `az aks get-credentials -g <resourceGroup> -n "<clusterName>" --overwrite-existing` without `--admin`, then recheck before probing.',
      '   - Halt if the target or credentials cannot be verified. For a permission denial fetching user credentials, use this control-plane remediation; report other errors as observed:',
      canSelfRemediateProbeSnippet(),
      rbacRemediationBlock({
        failureSummary: 'Cannot fetch user credentials for AKS cluster <clusterName>.',
        missingRoles: [
          { role: 'Azure Kubernetes Service Cluster User Role', scope: '<clusterScope>' },
        ],
        includeLocalAccountsNote: true,
        handOffIdentifiers: [
          { label: 'Caller principal id:', placeholder: '<callerPrincipalId>' },
          { label: 'Caller type:', placeholder: '<userType>' },
          { label: 'Cluster scope:', placeholder: '<clusterScope>' },
        ],
      }),
      '',
      '   - In **either** case, **wait for the user** to confirm the role has been granted, then **poll** by re-running `az aks get-credentials` every **15 seconds for up to 5 minutes** until it succeeds.',
      '   - If polling exceeds the timeout, report the timeout to the user and stop.',
      '',
      '3. For each known apply or verification operation, run `kubectl auth can-i <verb> <resource>[.<group>][/<name>] -n <namespace>` as the deploying identity (e.g. `kubectl auth can-i list pods -n <namespace>` for pod inspection). Use the actual resource name for named requests. A server answer establishes connectivity; role assignment listings are informational only.',
      '   - Halt on a required no; report the verb/resource/scope and request the narrowest applicable Azure RBAC grant or Kubernetes RoleBinding. After confirmation retry the failed probes every 10 seconds for up to 2 minutes. On authentication, network or review errors report unknown and resolve the error before proceeding.',
      '4. For optional preparation inventory, probe `kubectl auth can-i list nodes` and `kubectl auth can-i get namespaces/<namespace>`. Only if the latter succeeds, run `kubectl get namespace <namespace>`. A denied read leaves existence unknown; accept confirmation from the namespace owner that it is provisioned. Neither an empty namespaced list nor a successful can-i proves existence.',
      '   - Reuse a confirmed existing namespace. Only if confirmed missing, check `kubectl auth can-i create namespaces` for a planned creation. If creation is denied or existence is unknown, ask the owner to provision or confirm an existing target. Do not continue with unresolved namespace state.',
    ].join('\n'),
  };
}

/**
 * Pre-flight step: ACR selection and validation.
 *
 * Lists registries in the subscription, presents a picker, validates
 * the registry exists and offers an optional cluster diagnostic.
 */
export function acrValidationStep(): Step {
  return {
    heading: 'Select and validate the Azure Container Registry',
    body: [
      '1. Run `az acr list --query "[].{name:name, loginServer:loginServer}" -o json` to list all ACRs in the subscription.',
      `2. ${pickerBlock({
        defaultLabel:
          'the registry from the prompt arguments (if any, matched by login server), or the first ACR in the list',
        additionalLabel: 'other ACRs in the subscription',
        freeTextLabel:
          'allow the user to type a registry login server manually (e.g., `myregistry.azurecr.io`)',
      })}`,
      '   - Normalize the selection so you always retain both values: `<acrName>` and `<loginServer>`.',
      '   - If the user selected an item from `az acr list`, use its `name` as `<acrName>` and its `loginServer` as `<loginServer>`.',
      '   - If the user typed a login server manually, derive `<acrName>` from it (for example, strip `.azurecr.io`) or look it up from the `az acr list` results by matching `loginServer`.',
      '3. **Validate** the selected ACR exists:',
      '   - Run `az acr show --name "<acrName>" --query "{name:name, loginServer:loginServer, roleAssignmentMode:roleAssignmentMode}" -o json`',
      '   - If the command fails, inform the user and re-prompt.',
      '4. **Optional registry diagnostic — skip by default.** It creates, attaches to, and deletes a temporary Pod in `default` with host networking and hostPath mounts. Approval to deploy to the target namespace does not authorize this diagnostic.',
      '   - Only if requested, explain these writes and obtain explicit approval for this cluster and `default`. The CLI fetches fresh AKS cluster-user credentials internally. Keep the approved Azure account and subscription fixed through the check.',
      '   - In an isolated shell, set `umask 077`, create a private directory with `tmp=$(mktemp -d) || exit 1`, and immediately arrange cleanup on exit and interruption (`trap \'rm -rf -- "$tmp"\' EXIT; trap \'exit 1\' HUP INT TERM`). Set `export TMPDIR="$tmp"` so the CLI’s own temporary kubeconfig is cleaned up too. Never display credentials or merge into the deployment kubeconfig.',
      '   - Fetch the equivalent non-admin credentials with `az aks get-credentials --subscription <subscriptionId> -g <resourceGroup> -n <clusterName> --file "$tmp/config"`. Verify the server from `kubectl --kubeconfig "$tmp/config" config view --minify -o jsonpath=\'{.clusters[0].cluster.server}\'` matches the selected AKS endpoint. Compare `kubectl auth whoami -o json` in the verified deployment context with `kubectl --kubeconfig "$tmp/config" auth whoami -o json`: require matching authenticated username, UID (when present), and group membership, not context or kubeconfig user labels.',
      '   - Use `kubectl --kubeconfig "$tmp/config" auth can-i <verb> pods -n default` for create, get, list, watch, and delete. With that same kubeconfig and namespace check get and create on pods/attach (`--subresource=attach`) and get on pods/log (`--subresource=log`). If approval, credentials, endpoint, identity, or permissions are missing, mismatched, or unverifiable, report **not run** and continue in the target namespace without broader grants.',
      '   - Once all checks pass, in that shell run `az aks check-acr --subscription <subscriptionId> -g <resourceGroup> -n <clusterName> --acr <loginServer>` **once**. The workflow retry rule does not apply. On any inconclusive execution failure (including admission, timeout, DNS, or firewall errors), report the reason and continue in the target namespace without retrying. Exit the isolated shell on every outcome.',
      '   - If the diagnostic fails, distinguish DNS, firewall, and caller diagnostic permissions from an image pull authorization denial. Do not change roles on an inconclusive result.',
      '   - For a confirmed pull authorization denial, identify the AKS image-pull identity (normally the kubelet identity), not the user pushing the image. Ask the registry administrator to check its access:',
      '     - `AbacRepositoryPermissions`: use `Container Registry Repository Reader` with a condition covering the intended repository. Do not use `--attach-acr`.',
      '     - `LegacyRegistryPermissions`: check the `AcrPull` role on the registry for the pull identity.',
      '     - Missing or unrecognized mode: report unknown and ask for the registry permission mode before recommending a role.',
    ].join('\n'),
  };
}

// ---------------------------------------------------------------------------
// Kind kubeconfig validation
// ---------------------------------------------------------------------------

export function kindContextValidationStep(): Step {
  return {
    heading: 'Validate kubeconfig context targets the Kind cluster',
    body: [
      '1. Run `kubectl config current-context` to get the active context name.',
      '2. The expected context for a containerization-assist Kind cluster is `kind-containerization-assist`.',
      '3. If the current context does **not** match:',
      '   - Run `kind get clusters` to check if the `containerization-assist` cluster exists.',
      '   - If it exists, switch context: `kubectl config use-context kind-containerization-assist`',
      '   - If it does not exist, note this — the prepare-cluster step will create it.',
      '4. If the context matches, verify connectivity: `kubectl get nodes --no-headers`.',
      '   - If this fails, the cluster may be stopped or deleted — the prepare-cluster step will handle recreation.',
    ].join('\n'),
  };
}

// ---------------------------------------------------------------------------
// Shared steps (identical across loops)
// ---------------------------------------------------------------------------

export function analyzeStep(): Step {
  return {
    heading: 'Analyze the repository',
    body: [
      `Call **${TOOL_NAME.ANALYZE_REPO}** using the current working directory as the repository path.`,
      '- Confirm the detected repository, language, framework, modules, and existing Dockerfiles with the user before proceeding.',
      '- If the repository is a monorepo, list all independently deployable modules and ask the user which ones to target.',
    ].join('\n'),
  };
}

export function generateDockerfileStep(): Step {
  return {
    heading: 'Generate Dockerfile (if missing)',
    body: [
      'If no Dockerfile exists for the target module(s):',
      `1. Call **${TOOL_NAME.GENERATE_DOCKERFILE}** with the repository path and analysis context.`,
      "2. Follow the tool's guidance to create the Dockerfile(s) on disk.",
      '3. Retry up to **2 times** if generation fails.',
    ].join('\n'),
  };
}

export function scanStep(): Step {
  return {
    heading: 'Scan the image',
    body: [
      `1. Call **${TOOL_NAME.SCAN_IMAGE}** with the built image ID.`,
      `2. Review vulnerabilities. If critical/high issues are found, call **${TOOL_NAME.FIX_DOCKERFILE}** and rebuild. Retry up to **2 times**.`,
    ].join('\n'),
  };
}

export function deployStep(target: string): Step {
  return {
    heading: `Deploy to ${target}`,
    body: [
      '1. Ensure the namespace exists (idempotent): `kubectl create namespace <namespace> --dry-run=client -o yaml | kubectl apply -f -`',
      '2. Apply the generated manifests: `kubectl apply -f <manifest-folder> --namespace <namespace>`.',
      '3. Retry up to **2 times** on failure.',
    ].join('\n'),
  };
}

export function verifyStep(extraLines?: string[]): Step {
  const lines = [
    `1. Call **${TOOL_NAME.VERIFY_DEPLOY}** with the namespace to check pod status, readiness, and events.`,
    '2. If verification fails, inspect pod logs and events, fix issues, and re-deploy. Retry up to **2 times**.',
  ];
  if (extraLines) {
    lines.push(...extraLines);
  }
  return {
    heading: 'Verify the deployment',
    body: lines.join('\n'),
  };
}

export function databaseCheckStep(): Step {
  return {
    heading: 'Check for database dependencies',
    body: [
      'Review the `modules[].detectedDatabases` field in the analyze-repo results for each module.',
      '- For each module where `detectedDatabases` is non-empty, ask the user:',
      '  1. Do these databases exist as Azure PaaS services (e.g., Azure Database for PostgreSQL, Azure Cache for Redis)?',
      '  2. If yes, collect the server hostname(s) and database name(s) for the affected module(s).',
      '  3. Confirm the managed identity client ID to use for workload identity authentication.',
      '- If no modules have any detected databases, skip this step.',
    ].join('\n'),
  };
}

export function envVarCheckStep(): Step {
  return {
    heading: 'Check for detected environment variables',
    body: [
      'Review the `modules[].detectedEnvVars` field in the analyze-repo results for each module.',
      '- For each module where `detectedEnvVars` is non-empty, ask the user:',
      '  1. Confirm the classifications (secret, database, config) are correct.',
      '  2. For secret-classified vars, confirm they will be injected at runtime (not baked into the image).',
      '  3. For config-classified vars, confirm default values or ask for correct values.',
      `- Pass the confirmed \`detectedEnvVars\` to downstream tools (**${TOOL_NAME.GENERATE_DOCKERFILE}**, **${TOOL_NAME.GENERATE_K8S_MANIFESTS}**).`,
      '- If no modules have any detected environment variables, skip this step.',
    ].join('\n'),
  };
}

export function generateGithubWorkflowStep(
  registry: string,
  clusterName: string,
  resourceGroup: string,
): Step {
  return {
    heading: 'Generate GitHub Actions workflow (optional)',
    body: [
      '**Only run this step after the deployment has been verified healthy.** This is an optional, post-deployment convenience step.',
      '1. Ask the user whether they want a GitHub Actions workflow generated for CI/CD. If they decline, skip this step entirely.',
      '2. Before generating, check whether a workflow file already exists under `.github/workflows/`. If one exists, ask the user before overwriting it — do **NOT** clobber it silently.',
      `3. Call **${TOOL_NAME.GENERATE_GITHUB_WORKFLOW}** with the repository path, registry (\`${registry}\`), clusterName (\`${clusterName}\`), resourceGroup (\`${resourceGroup}\`), and analysis context.`,
      "4. Follow the tool's instruction exactly when creating the file. Critical constraints (the tool will restate them): use the literal job keys `buildImage` and `deploy`, use `az acr build` only (never `docker/build-push-action`), and do **NOT** add an `environment:` key to any job (it breaks OIDC federated-credential auth).",
      '5. After creating the file, remind the user to:',
      '   - Configure GitHub repository secrets: `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`',
      '   - Set up a branch-scoped OIDC federated credential in Azure Entra ID for the repository',
      '6. This step is **non-fatal**: the deployment has already succeeded, so if workflow generation fails, report it and finish normally rather than treating it as a loop failure.',
    ].join('\n'),
  };
}

// ---------------------------------------------------------------------------
// Shared rules
// ---------------------------------------------------------------------------

export const sharedRules = [
  '- **Retry failed steps at least 2 times** before reporting failure.',
  '- **Follow the chain hints** returned by each tool to determine next steps.',
  '- If a tool suggests calling another tool, follow that suggestion.',
  '- Keep the user informed of progress at each step.',
  '- If all retry attempts for a step are exhausted, report the failure clearly with diagnostic details.',
];

// ---------------------------------------------------------------------------
// Prompt assembly
// ---------------------------------------------------------------------------

/**
 * Assemble a complete loop prompt with dynamically numbered steps.
 */
export function assemblePrompt(
  title: string,
  contextLines: string[],
  steps: Step[],
  rules: string[],
): string {
  const numberedSteps = steps
    .map((s, i) => `### Step ${i + 1} — ${s.heading}\n${s.body}`)
    .join('\n\n');

  return `You are driving a **${title}** using the containerization-assist MCP server tools.

## Context
${contextLines.join('\n')}

## Workflow — follow each step in order

${numberedSteps}

## Important rules
${rules.join('\n')}`;
}
