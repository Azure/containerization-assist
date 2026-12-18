/**
 * aks-loop prompt
 *
 * Returns a seeded user message that drives a full AKS remote cluster
 * deployment iteration loop using the containerization-assist MCP tools.
 */

import { TOOL_NAME } from '@/tools';
import {
  acrValidationStep,
  aksClusterValidationStep,
  aksRbacPreDeployCheck,
  analyzeStep,
  assemblePrompt,
  azureSubscriptionStep,
  azureTenantStep,
  databaseCheckStep,
  envVarCheckStep,
  generateDockerfileStep,
  generateGithubWorkflowStep,
  scanStep,
  sharedRules,
  verifyStep,
} from '../shared/steps';
import type { AksRemoteDevLoopArgs } from './schema';

export function buildAksRemoteDevLoopPrompt(args: AksRemoteDevLoopArgs): string {
  const registry = args.registry;
  const nsClause = args.namespace
    ? `Use the namespace **${args.namespace}**.`
    : 'Generate a unique namespace name (e.g., `staging-<short-hash>`) for isolation.';
  const imageClause = args.imageName
    ? `Use the image name **${args.imageName}**.`
    : 'Derive the image name from the repository directory name.';
  const rgClause = args.resourceGroup
    ? `Resource group: **${args.resourceGroup}**.`
    : 'Determine the resource group from the current Azure context or ask the user.';
  const clusterClause = args.clusterName
    ? `AKS cluster: **${args.clusterName}**.`
    : 'Determine the AKS cluster name from the current kubeconfig context or ask the user.';

  return assemblePrompt(
    'AKS remote cluster deployment iteration loop',
    [
      '- Repository: use the **current working directory** (confirm with the user before proceeding).',
      `- Container registry: **${registry}**`,
      `- ${nsClause}`,
      `- ${imageClause}`,
      `- ${rgClause}`,
      `- ${clusterClause}`,
      '- Target environment: **production** (remote AKS cluster with ACR)',
      '- Select the build platform using workload OS requirements and the target node platforms. If the workload requires Windows, Automatic cannot host it.',
    ],
    [
      // Pre-flight: Azure resource selection & validation
      azureTenantStep(),
      azureSubscriptionStep(),
      aksClusterValidationStep(),
      aksRbacPreDeployCheck(),
      acrValidationStep(),

      // Core workflow
      analyzeStep(),
      databaseCheckStep(),
      envVarCheckStep(),
      generateDockerfileStep(),
      {
        heading: 'Build the image',
        body: [
          `1. Call **${TOOL_NAME.BUILD_IMAGE_CONTEXT}** with the repository path, image name, and selected build platform.`,
          '2. Execute the returned build command to produce the Docker image.',
          `3. Retry up to **2 times** on failure; call **${TOOL_NAME.FIX_DOCKERFILE}** if the build fails due to Dockerfile issues.`,
        ].join('\n'),
      },
      scanStep(),
      {
        heading: 'Prepare the AKS cluster',
        body: [
          `1. If either optional probe (get the named namespace, list nodes) was denied or unknown, skip **${TOOL_NAME.PREPARE_CLUSTER}** and report the unavailable inventory/platform information. Otherwise call it with:`,
          '   - `clusterType: "generic"` (assumes existing AKS cluster)',
          '   - `namespace`: the namespace from context above',
          '   - `targetPlatform`: the selected build platform',
          '2. Review this advisory plan. Defer any setup writes (including its ServiceAccount) to the checked apply set below. Never infer a missing namespace from a probe error.',
        ].join('\n'),
      },
      {
        heading: 'Tag the image for ACR',
        body: [
          `1. Call **${TOOL_NAME.TAG_IMAGE}** to tag the image for the Azure Container Registry: \`${registry}/<image>:<tag>\`.`,
          '2. Retry up to **2 times** on failure.',
        ].join('\n'),
      },
      {
        heading: 'Push the image to ACR',
        body: [
          `1. Call **${TOOL_NAME.PUSH_IMAGE}** to push the tagged image to \`${registry}\`.`,
          '2. Retry up to **2 times** on failure.',
          '3. If authentication fails, prompt the user to run `az acr login --name <registry-name>`.',
        ].join('\n'),
      },
      {
        heading: 'Generate Kubernetes manifests (if missing)',
        body: [
          'If no K8s manifests exist for the target module(s):',
          `1. Call **${TOOL_NAME.GENERATE_K8S_MANIFESTS}** with the repository path, namespace, and analysis context. Set the image reference in the manifests to use the ACR registry prefix \`${registry}/\`. Pass the \`detectedDatabases\` array from analyze-repo results directly as the \`detectedDatabases\` parameter so the tool can generate a ServiceAccount with workload identity annotations. Pass the \`detectedEnvVars\` array so the tool can generate ConfigMap for config vars and reference Secrets for secret vars.`,
          "2. Follow the tool's guidance to create manifest files on disk.",
          '3. Retry up to **2 times** if generation fails.',
        ].join('\n'),
      },

      {
        heading: 'Validate the rendered deployment artifacts',
        body: `For existing or newly written files, render Helm/Kustomize first. Include selected preparation manifests in the final apply set; handle the target Namespace separately. Call **${TOOL_NAME.VALIDATE_DEPLOYMENT_ARTIFACTS}** with the final YAML, workspacePath set to the confirmed repository root for project policy discovery, target namespace, observed SKU (or unknown), and known effective assignment facts. Do not infer assignments from SKU. Resolve evaluation failures and organizational blocks, review target failures, expected mutations and unknowns, and resolve failures before apply. Re-render and recheck any edits before applying the same artifacts. Static findings do not establish live admission or readiness.`,
      },

      {
        heading: 'Deploy to AKS',
        body: [
          '1. Inventory the final apply set, including selected preparation manifests. Exclude Namespace documents for the target; handle namespace creation separately. Split multi-document files as needed. Stop for explicit approval and separate permission checks for anything cluster-scoped or outside the target namespace.',
          '2. Before any write, repeat the effective-access checks for each actual API resource and operation in this set (including serviceaccounts, secrets, horizontalpodautoscalers.autoscaling and persistentvolumeclaims when present). For client-side apply, check get on the named object, then create on the resource for NotFound or patch on the named object for an existing object. A denied/unknown lookup is not NotFound. Recheck if the plan or object state changes.',
          '3. Include the planned verification reads (named deployments.apps and services, list pods/events, watch for a rollout if used). For diagnostics, check get pods with --subresource=log only when logs are needed; report unavailable optional diagnostics separately. Halt on denied or unknown required access.',
          '4. Reuse an existing namespace without writing it. Only for a confirmed missing namespace with authorized creation, run `kubectl create namespace <namespace>`; on AlreadyExists reuse it. Apply only the checked objects with `kubectl apply -n <namespace> -f <reviewed-file>`.',
        ].join('\n'),
      },
      verifyStep([
        '3. Report the external IP / ingress endpoint if a LoadBalancer or Ingress is configured.',
        '4. Regardless of the diagnostic outcome, confirm the deployed workload pulls the intended image. Inspect its Pod image reference, image ID, and pull events in the target namespace. Report cached images or missing pull evidence as unverified registry access. A denial for the intended image needs remediation; a diagnostic result alone does not establish one.',
      ]),
      generateGithubWorkflowStep(registry, args.clusterName, args.resourceGroup),
    ],
    [
      ...sharedRules,
      '- For ACR authentication issues, guide the user through `az acr login` before retrying.',
      '- If a required effective-access probe fails, resolve the reported operation and scope and recheck before proceeding.',
      "- Do **NOT** suggest `az aks command invoke` as an RBAC bypass when `isAzureRbac` is true — it authenticates as the caller's identity and hits the same `Forbidden` responses.",
      '- Do **NOT** suggest `--admin` kubeconfig when `localAccountsDisabled` is true — it will be rejected by AKS.',
      '- If using `vscode_askQuestions` for pickers, always include a free-text input option so the user can type a value manually.',
    ],
  );
}
