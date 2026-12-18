/**
 * Schema definition for analyze-repo tool
 */

import { z } from 'zod';
import { repositoryPath, workspacePath, analysisOptions } from '../shared/schemas';
import { detectedDatabaseSchema } from './database-detector';
export type { DetectedDatabase } from './database-detector';
import { detectedEnvVarSchema } from './env-detector';
export type { DetectedEnvVar } from './env-detector';

const moduleInfo = z.object({
  name: z.string().describe('The name of the module'),
  modulePath: z
    .string()
    .describe(
      'Absolute path to module root. Paths are automatically normalized to forward slashes on all platforms.',
    ),
  dockerfilePath: z.string().optional().describe('Path where the Dockerfile should be generated'),
  language: z
    .enum(['java', 'dotnet', 'javascript', 'typescript', 'python', 'rust', 'go', 'other'])
    .optional()
    .describe('Primary programming language used in the module'),
  frameworks: z
    .array(
      z.object({
        name: z
          .string()
          .describe('Frameworks used in project like Java Spring, SpringBoot, Hibernate etc.'),
        version: z.string().optional(),
      }),
    )
    .optional(),
  buildSystems: z
    .array(
      z.object({
        type: z.string(),
        languageVersion: z.string().optional(),
      }),
    )
    .optional()
    .describe('All detected build systems with their language versions'),
  dependencies: z
    .array(z.string())
    .optional()
    .describe('List of module dependencies including database drivers and system libraries'),
  detectedDatabases: z
    .array(detectedDatabaseSchema)
    .optional()
    .describe('Databases detected from module dependencies'),
  detectedEnvVars: z
    .array(detectedEnvVarSchema)
    .optional()
    .describe(
      'Environment variables detected from config files (.env, docker-compose, Spring config) and framework inference',
    ),
  ports: z.array(z.number()).optional(),
  entryPoint: z.string().optional(),
  packaging: z.string().optional().describe('Build artifact packaging, such as jar, war or pom.'),
});
export type ModuleInfo = z.infer<typeof moduleInfo>;

export const analyzeRepoSchema = z.object({
  repositoryPath,
  workspacePath: workspacePath.optional(),
  ...analysisOptions,
  modules: z
    .array(moduleInfo)
    .optional()
    .describe('Optional pre-analyzed modules. If not provided, AI will analyze the repository.'),
});

export interface RepositoryAnalysis {
  /**
   * Natural language summary for user display.
   * 1-3 sentences describing the analysis outcome, detected modules, and next steps.
   * @example "✅ Analyzed repository at /app/myproject. Detected node 18.x project with Express framework. Ready for Dockerfile generation."
   */
  summary?: string;
  modules?: ModuleInfo[];
  isMonorepo?: boolean;
  analyzedPath?: string;
  // Fields from AI response (for parsing)
  language?: string;
  languageVersion?: string;
  framework?: string;
  frameworkVersion?: string;
  buildSystem?: {
    type?: string;
    buildFile?: string;
    configFile?: string;
    buildCommand?: string;
    testCommand?: string;
  };
  dependencies?: string[];
  devDependencies?: string[];
  entryPoint?: string;
  suggestedPorts?: number[];
}
