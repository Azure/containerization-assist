import { analyzeRepoToolDefinition } from './analyze-repo/types';
import { buildImageContextToolDefinition } from './build-image-context/types';
import { fixDockerfileToolDefinition } from './fix-dockerfile/types';
import { generateDockerfileToolDefinition } from './generate-dockerfile/types';
import { generateGithubWorkflowToolDefinition } from './generate-github-workflow/types';
import { generateK8sManifestsToolDefinition } from './generate-k8s-manifests/types';
import { opsToolDefinition } from './ops/types';
import { prepareClusterToolDefinition } from './prepare-cluster/types';
import { pushImageToolDefinition } from './push-image/types';
import { scanImageToolDefinition } from './scan-image/types';
import { tagImageToolDefinition } from './tag-image/types';
import { validateDeploymentArtifactsToolDefinition } from './validate-deployment-artifacts/types';
import { validateGithubWorkflowToolDefinition } from './validate-github-workflow/types';
import { verifyDeployToolDefinition } from './verify-deploy/types';

export {
  analyzeRepoToolDefinition,
  buildImageContextToolDefinition,
  fixDockerfileToolDefinition,
  generateDockerfileToolDefinition,
  generateGithubWorkflowToolDefinition,
  generateK8sManifestsToolDefinition,
  opsToolDefinition,
  prepareClusterToolDefinition,
  pushImageToolDefinition,
  scanImageToolDefinition,
  tagImageToolDefinition,
  validateDeploymentArtifactsToolDefinition,
  validateGithubWorkflowToolDefinition,
  verifyDeployToolDefinition,
};

export { TOOL_NAME, WORKFLOW_TOOL_NAME, type IToolDefinition } from './shared/toolDefinition';
export type { ToolName } from './shared/toolDefinition';

export const ALL_TOOL_DEFINITIONS = [
  analyzeRepoToolDefinition,
  buildImageContextToolDefinition,
  fixDockerfileToolDefinition,
  generateDockerfileToolDefinition,
  generateGithubWorkflowToolDefinition,
  generateK8sManifestsToolDefinition,
  opsToolDefinition,
  prepareClusterToolDefinition,
  pushImageToolDefinition,
  scanImageToolDefinition,
  tagImageToolDefinition,
  validateDeploymentArtifactsToolDefinition,
  validateGithubWorkflowToolDefinition,
  verifyDeployToolDefinition,
] as const;
