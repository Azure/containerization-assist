import { generateK8sManifestsSchema } from './schema';
import { TOOL_NAME, type IToolDefinition } from '../shared/toolDefinition';

export const generateK8sManifestsToolDefinition = {
  name: TOOL_NAME.GENERATE_K8S_MANIFESTS,
  description:
    'Gather insights from knowledgebase and return requirements for Kubernetes/Helm/ACA/Kustomize manifest creation. Supports repository analysis or ACA manifest conversion.',
  category: 'kubernetes' as const,
  version: '2.0.0',
  schema: generateK8sManifestsSchema,
  metadata: {
    knowledgeEnhanced: true,
  },
  chainHints: {
    success:
      'Write the planned files, then validate the rendered Kubernetes YAML with validate-deployment-artifacts before deployment.',
    failure: 'Manifest planning failed. Review manifest requirements.',
  },
} satisfies IToolDefinition;
