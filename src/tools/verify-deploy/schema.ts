import { z } from 'zod';
import { workspacePath } from '../shared/schemas';

export const httpEndpointSchema = z.object({
  port: z.number().int().min(1).max(65535).describe('Declared TCP container port'),
  path: z
    .string()
    .max(2048)
    .regex(/^\/(?!\/)[A-Za-z0-9._~!$&'()*+,;=:@/-]*$/)
    .describe('Known application GET path, e.g. /version. No host, query, or fragment.'),
});

export const verifyDeploySchema = z.object({
  deploymentName: z.string().describe('Deployment name to verify (required)'),
  workspacePath: workspacePath.optional(),
  namespace: z.string().optional().describe('Kubernetes namespace'),
  httpEndpoint: httpEndpointSchema
    .optional()
    .describe(
      'With the health check enabled, GET this endpoint on one deployment pod via kubectl port-forward. Only 2xx passes; redirects are not followed.',
    ),
  checks: z
    .array(z.enum(['pods', 'services', 'ingress', 'health']))
    .optional()
    .describe('Checks to perform'),
});

export type VerifyDeployParams = z.infer<typeof verifyDeploySchema>;
