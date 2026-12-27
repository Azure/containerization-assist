import { scanImageSchema } from './schema';
import { TOOL_NAME, type IToolDefinition } from '../shared/toolDefinition';

export const scanImageToolDefinition = {
  name: TOOL_NAME.SCAN_IMAGE,
  description:
    'Scan Docker images for security vulnerabilities with knowledge-based remediation guidance',
  category: 'security' as const,
  version: '2.0.0',
  schema: scanImageSchema,
  metadata: {
    knowledgeEnhanced: true,
  },
  chainHints: {
    success:
      'Check the scan gate before publishing. Proceed with push-image only when passed is true.',
    failure: 'Review the scan error and resolve it before publishing.',
  },
} satisfies IToolDefinition;
