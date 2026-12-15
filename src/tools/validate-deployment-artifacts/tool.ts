import { Failure, Success, type Result } from '@/types/core';
import { tool } from '@/types/tool';
import { extractErrorMessage } from '@/lib/errors';
import { validateContentAgainstPolicy, type PolicyValidationResult } from '@/lib/policy-helpers';
import type { ArtifactFinding } from './schema';
import { checkPod, type Report } from './checks';
import { readResources, readPod, type Resource } from './manifests';
import { validateDeploymentArtifactsToolDefinition } from './types';

export interface ArtifactReport {
  resourceCount: number;
  checkedPodSpecs: number;
  findings: ArtifactFinding[];
  organizationPolicy?: PolicyValidationResult;
}

export default tool({
  ...validateDeploymentArtifactsToolDefinition,
  async handler(input, ctx): Promise<Result<ArtifactReport>> {
    try {
      const resources = readResources(input.renderedYaml);
      const accounts = new Map<string, Resource>();
      for (const resource of resources) {
        if (
          resource.apiVersion === 'v1' &&
          resource.kind === 'ServiceAccount' &&
          resource.metadata.name
        ) {
          const key = `${resource.metadata.namespace ?? input.target.namespace}/${resource.metadata.name}`;
          if (accounts.has(key)) {
            return Failure(`Duplicate ServiceAccount ${key}`);
          }
          accounts.set(key, resource);
        }
      }
      const result: ArtifactReport = {
        resourceCount: resources.length,
        checkedPodSpecs: 0,
        findings: [],
      };
      for (const resource of resources) {
        const id = `${resource.kind}/${resource.metadata.name ?? resource.metadata.generateName} (${resource.metadata.namespace ?? input.target.namespace})`;
        const report: Report = (ruleId, category, status, field, evidence, source) =>
          result.findings.push({ resource: id, ruleId, category, status, field, evidence, source });
        const template = readPod(resource);
        if (template) {
          result.checkedPodSpecs++;
          checkPod(resource, template.pod, template.path, input, accounts, report);
        } else if (!(resource.apiVersion === 'v1' && resource.kind === 'ServiceAccount')) {
          report(
            'coverage.resource',
            'coverage',
            'unknown',
            '/kind',
            `No artifact checks for ${resource.apiVersion}/${resource.kind}.`,
            'validate-deployment-artifacts',
          );
        }
      }
      if (ctx.policy) {
        result.organizationPolicy = await validateContentAgainstPolicy(
          input.renderedYaml,
          ctx.policy,
          ctx.logger,
          'rendered Kubernetes bundle',
        );
      }
      return Success(result);
    } catch (error) {
      return Failure(`Could not validate rendered artifacts: ${extractErrorMessage(error)}`);
    }
  },
});
