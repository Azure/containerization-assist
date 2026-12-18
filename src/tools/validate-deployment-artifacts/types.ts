import { TOOL_NAME, type IToolDefinition } from '../shared/toolDefinition';
import { validateDeploymentArtifactsSchema } from './schema';

export const validateDeploymentArtifactsToolDefinition = {
  name: TOOL_NAME.VALIDATE_DEPLOYMENT_ARTIFACTS,
  description:
    'Check rendered Kubernetes YAML offline against supplied effective AKS target facts. Returns field-level predictions, not live admission or rollout results.',
  schema: validateDeploymentArtifactsSchema,
  metadata: { knowledgeEnhanced: false },
  category: 'kubernetes',
} satisfies IToolDefinition;
