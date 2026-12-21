/**
 * Schema definition for generate-dockerfile tool
 */

import { z } from 'zod';
import {
  environment,
  repositoryPath,
  workspacePath,
  platform,
  DOCKER_PLATFORMS,
  type DockerPlatform,
  type ToolNextAction,
} from '../shared/schemas';
import { ModuleInfo } from '../analyze-repo/schema';
import type { PolicyValidationResult } from '@/lib/policy-helpers';
import { detectedEnvVarSchema } from '../analyze-repo/env-detector';

// Re-export for backward compatibility
export { DOCKER_PLATFORMS, type DockerPlatform };

export const generateDockerfileSchema = z.object({
  repositoryPath: repositoryPath.describe(
    'Repository path (automatically normalized to forward slashes on all platforms).',
  ),
  workspacePath: workspacePath.optional(),
  modulePath: z
    .string()
    .optional()
    .describe(
      'Module path for monorepo/multi-module projects to locate where the Dockerfile should be generated (automatically normalized to forward slashes).',
    ),
  language: z.string().optional().describe('Primary programming language (e.g., "java", "python")'),
  languageVersion: z
    .string()
    .optional()
    .describe(
      'Language version (e.g., "17", "3.11", "20"). For Java, this is the java.version from pom.xml or sourceCompatibility from build.gradle.',
    ),
  framework: z.string().optional().describe('Framework used (e.g., "spring", "django")'),
  packaging: z
    .string()
    .optional()
    .describe(
      'Artifact packaging from analyze-repo, such as jar or war. Traditional WARs require an external application server.',
    ),
  entryPoint: z
    .string()
    .optional()
    .describe('Artifact filename or entry point from analyze-repo. For example, orders.war.'),
  environment: environment.describe('Target environment (production, development, etc.)'),
  detectedDependencies: z
    .array(z.string())
    .optional()
    .describe(
      'Detected libraries/frameworks/features from repository analysis (e.g., ["redis", "ef-core", "signalr", "mongodb", "health-checks"]). This helps match relevant knowledge entries.',
    ),
  detectedEnvVars: z
    .array(detectedEnvVarSchema)
    .optional()
    .describe(
      'Environment variables detected from analyze-repo. Used to add ENV instructions for config vars and warn about secrets that should not be baked into the image.',
    ),
  targetPlatform: platform.describe(
    'Target platform for the Docker image (e.g., "linux/amd64", "linux/arm64"). Defaults to linux/amd64 for maximum compatibility. Use this to cross-compile for different architectures (e.g., ARM Mac targeting AMD64 servers).',
  ),
  trafficLevel: z
    .enum(['high', 'medium', 'low'])
    .optional()
    .describe(
      'Expected traffic level for dynamic defaults calculation (affects replica counts and scaling).',
    ),
  criticalityTier: z
    .enum(['tier-1', 'tier-2', 'tier-3'])
    .optional()
    .describe(
      'Criticality tier for dynamic defaults calculation (tier-1=mission-critical, tier-3=low-priority).',
    ),
});

export type GenerateDockerfileParams = z.infer<typeof generateDockerfileSchema>;

export interface DockerfileRequirement {
  id: string;
  category: string;
  recommendation: string;
  example?: string;
  severity?: 'high' | 'medium' | 'low';
  tags?: string[];
  matchScore: number;
  /** Indicates if this recommendation was injected by policy template */
  policyDriven?: boolean;
}

/**
 * Base image recommendation with details
 */
export interface BaseImageRecommendation {
  /** Full image name (e.g., "node:20-alpine") */
  image: string;
  /** Category of the image */
  category: 'official' | 'distroless' | 'security' | 'size';
  /** Reason for recommendation */
  reason: string;
  /** Estimated size in MB (if known) */
  size?: string | undefined;
  /** Security rating (if applicable) */
  securityRating?: 'high' | 'medium' | 'low' | undefined;
  /** Tags applied to this recommendation */
  tags?: string[] | undefined;
  /** Match score from knowledge base */
  matchScore: number;
}

/**
 * Analysis of an existing Dockerfile
 */
export interface DockerfileAnalysis {
  /** Base images found in the Dockerfile */
  baseImages: string[];
  /** Whether the Dockerfile uses multi-stage builds */
  isMultistage: boolean;
  /** Whether a HEALTHCHECK instruction exists */
  hasHealthCheck: boolean;
  /** Whether a non-root USER is set */
  hasNonRootUser: boolean;
  /** Total number of instructions */
  instructionCount: number;
  /** Complexity estimate based on structure */
  complexity: 'simple' | 'moderate' | 'complex';
  /** Security posture summary */
  securityPosture: 'good' | 'needs-improvement' | 'poor';
}

/**
 * Guidance for enhancing an existing Dockerfile
 */
export interface EnhancementGuidance {
  /** Elements to preserve from the existing Dockerfile */
  preserve: string[];
  /** Areas that should be improved */
  improve: string[];
  /** Missing features that should be added */
  addMissing: string[];
  /** Recommended enhancement strategy */
  strategy: 'minor-tweaks' | 'moderate-refactor' | 'major-overhaul';
}

export interface DockerfilePlan {
  /** Next action directive - provides explicit guidance on what files to create/update */
  nextAction: ToolNextAction;
  repositoryInfo: ModuleInfo;
  recommendations: {
    buildStrategy: {
      multistage: boolean;
      reason: string;
    };
    /** Platform to use for building images (e.g., "linux/amd64", "linux/arm64") */
    platform?: DockerPlatform;
    /** Default tag to apply to built images */
    defaultTag?: string;
    baseImages: BaseImageRecommendation[];
    securityConsiderations: DockerfileRequirement[];
    optimizations: DockerfileRequirement[];
    bestPractices: DockerfileRequirement[];
  };
  confidence: number;
  summary: string;
  /** Version label to include as a LABEL instruction in the generated Dockerfile */
  attributionLabels?: {
    labels: Record<string, string>;
  };
  existingDockerfile?: {
    path: string;
    content: string;
    analysis: DockerfileAnalysis;
    guidance: EnhancementGuidance;
  };
  policyValidation?: PolicyValidationResult;
  /** Reason a configured policy could not yet validate the plan. */
  policyValidationDeferred?: string;
  /**
   * @deprecated Use recommendations.baseImages, securityConsiderations, optimizations, and bestPractices instead
   */
  knowledgeMatches?: DockerfileRequirement[];
}
