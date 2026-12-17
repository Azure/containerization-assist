import { z } from 'zod';
import { workspacePath } from '../shared/schemas';

const names = z.array(z.string().min(1));
const assignment = z
  .object({
    mode: z.enum(['enforce', 'warn', 'off']),
    excludedNamespaces: names.optional(),
  })
  .strict();
const mutator = z.object({ enabled: z.boolean(), excludedNamespaces: names.optional() }).strict();

export const validateDeploymentArtifactsSchema = z.object({
  workspacePath: workspacePath.optional(),
  renderedYaml: z
    .string()
    .min(1)
    .max(4 * 1024 * 1024)
    .describe('Final multi-document Kubernetes YAML or v1/List; render Helm/Kustomize first.'),
  target: z
    .object({
      namespace: z
        .string()
        .min(1)
        .describe('Apply namespace and scope of the supplied policy facts.'),
      sku: z.enum(['Automatic', 'Standard', 'unknown']),
      nodeOperatingSystems: z
        .array(z.enum(['linux', 'windows']))
        .nonempty()
        .optional()
        .describe('Complete observed workload node OS set on Standard.'),
      noLatestV2: assignment.optional(),
      probesV2: assignment
        .extend({
          required: z.array(z.enum(['livenessProbe', 'readinessProbe'])),
          excludedContainers: names.optional(),
          excludedImages: names.optional(),
        })
        .optional(),
      podSecurity: assignment.extend({ level: z.enum(['baseline', 'restricted']) }).optional(),
      defaultRequests: mutator.optional(),
      defaultTopology: mutator.optional(),
    })
    .strict()
    .describe(
      'Offline effective facts. Omit an assignment if its version, parameters or applicability are unknown. No SKU-based safeguard defaults.',
    ),
  imageOperatingSystems: z
    .record(z.string(), z.array(z.enum(['linux', 'windows'])).nonempty())
    .optional()
    .describe('Complete observed OS sets keyed by exact rendered image reference.'),
});

export type ArtifactInput = z.infer<typeof validateDeploymentArtifactsSchema>;
export interface ArtifactFinding {
  resource: string;
  field: string;
  ruleId: string;
  source: string;
  category:
    'platform' | 'admission' | 'mutation' | 'recommendation' | 'runtime-prerequisite' | 'coverage';
  status: 'fail' | 'warn' | 'expected' | 'unknown' | 'not-applicable';
  evidence: string;
}
