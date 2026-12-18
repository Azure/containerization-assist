/**
 * Verify Deployment Tool - Standardized Implementation
 *
 * Verifies the current deployment rollout and optionally checks a known pod HTTP endpoint.
 *
 * This is a deterministic operational tool with no AI calls.
 *
 * @example
 * ```typescript
 * const result = await verifyDeployment({
 *   deploymentName: 'my-app',
 *   namespace: 'production',
 *   checks: ['health'],
 *   httpEndpoint: { port: 8080, path: '/version' }
 * }, context);
 *
 * if (result.success) {
 *   logger.info('Deployment verified', {
 *     ready: result.ready,
 *     endpoints: result.endpoints
 *   });
 * }
 * ```
 */

import { setupToolContext } from '@/lib/tool-context-helpers';
import { extractErrorMessage } from '@/lib/errors';
import type { ToolContext } from '@/core/context';
import {
  createKubernetesClient,
  type DeploymentResult,
  type KubernetesClient,
} from '@/infra/kubernetes/client';
import { verifyDeployToolDefinition } from './types';

import { DEFAULT_TIMEOUTS } from '@/config/constants';
import { Success, Failure, type Result } from '@/types';
import { type VerifyDeployParams } from './schema';
import { checkPodHttp, type HttpCheck } from './http-check';

export interface VerifyDeploymentResult extends Record<string, unknown> {
  /**
   * Natural language summary for user display.
   * 1-3 sentences describing the deployment verification outcome.
   * @example "Deployment myapp rollout ready. 3/3 replicas ready. HTTP not tested."
   */
  summary?: string;
  success: boolean;
  namespace: string;
  deploymentName: string;
  serviceName: string;
  endpoints: Array<{
    type: 'internal' | 'external';
    url: string;
    port: number;
    healthy?: boolean;
  }>;
  ready: boolean;
  replicas: number;
  pods?: Array<{
    name: string;
    status: string;
    ready: boolean;
    healthy: boolean;
    restarts: number;
    age: string;
    port?: number;
  }>;
  httpCheck?: HttpCheck;
  status: {
    uid?: string;
    generation?: number;
    observedGeneration?: number;
    revision?: string;
    updatedReplicas?: number;
    availableReplicas?: number;
    currentReplicas?: number;
    readyReplicas: number;
    totalReplicas: number;
    conditions: Array<{
      type: string;
      status: string;
      message: string;
    }>;
  };
  healthCheck?: {
    status: 'healthy' | 'unhealthy' | 'unknown';
    message: string;
    checks?: Array<{
      name: string;
      status: 'pass' | 'fail';
      message?: string;
    }>;
  };
  workflowHints?: {
    nextStep: string;
    message: string;
  };
}

async function verifyHttp(
  params: VerifyDeployParams,
  namespace: string,
  client: KubernetesClient,
  rollout: DeploymentResult,
  signal?: AbortSignal,
): Promise<HttpCheck> {
  if (params.checks && !params.checks.includes('health')) {
    return { status: 'not-tested', message: 'HTTP not tested: health check not requested.' };
  }
  if (!params.httpEndpoint) {
    return {
      status: 'not-tested',
      message: 'HTTP not tested: no application path and port supplied.',
    };
  }
  if (!rollout.ready) {
    return { status: 'not-tested', message: 'HTTP not tested: rollout is not ready.' };
  }
  if (!rollout.httpPorts.includes(params.httpEndpoint.port)) {
    return {
      status: 'not-tested',
      message:
        'HTTP not tested: requires a declared TCP container port on a pod without host networking.',
    };
  }
  const { port } = params.httpEndpoint;
  try {
    const pod = await client.findRolloutPod(namespace, rollout, port);
    if (!pod)
      return {
        status: 'not-tested',
        message: 'HTTP not tested: no eligible ready Pod owned by the verified revision.',
      };
    signal?.throwIfAborted();
    const http = await checkPodHttp(
      client.portForwardContext,
      namespace,
      pod.name,
      params.httpEndpoint,
      signal,
    );
    signal?.throwIfAborted();
    if (http.status === 'not-tested') return http;

    // Kubernetes port-forward addresses a Pod by name. Verify its UID and ownership
    // after the request before attributing the response to this rollout snapshot.
    const observed = await client.findRolloutPod(namespace, rollout, port, pod.name);
    const current = await client.getDeploymentStatus(namespace, params.deploymentName);
    if (!current.ok) throw new Error(current.error);
    if (
      observed?.uid !== pod.uid ||
      observed.replicaSetUid !== pod.replicaSetUid ||
      !current.value.ready ||
      current.value.uid !== rollout.uid ||
      current.value.generation !== rollout.generation ||
      current.value.revision !== rollout.revision
    ) {
      return {
        status: 'not-tested',
        message: 'HTTP result discarded: the verified rollout or Pod changed during the check.',
      };
    }
    return { ...http, podName: pod.name, podUid: pod.uid, replicaSetUid: pod.replicaSetUid };
  } catch (error) {
    signal?.throwIfAborted();
    return {
      status: 'not-tested',
      message: `HTTP target could not be verified: ${extractErrorMessage(error)}`,
    };
  }
}

/**
 * Deployment verification implementation - direct execution without wrapper
 */
async function handleVerifyDeployment(
  params: VerifyDeployParams,
  context: ToolContext,
): Promise<Result<VerifyDeploymentResult>> {
  if (!params || typeof params !== 'object') {
    return Failure('Invalid parameters provided', {
      message: 'Parameters must be a valid object',
      hint: 'Tool received invalid or missing parameters',
      resolution: 'Ensure parameters are provided as a JSON object',
    });
  }
  const { logger, timer } = setupToolContext(context, 'verify-deploy');

  const {
    deploymentName: configDeploymentName,
    namespace: configNamespace,
    checks = ['pods', 'services', 'health'],
  } = params;

  const timeout = Math.floor(DEFAULT_TIMEOUTS.verification / 1000); // Convert ms to seconds

  try {
    logger.info({ checks }, 'Starting Kubernetes deployment verification');

    const { signal } = context;
    signal?.throwIfAborted();
    const k8sClient = createKubernetesClient(logger, undefined, undefined, signal);

    if (!configDeploymentName) {
      return Failure('Deployment name is required. Provide deploymentName parameter.', {
        message: 'Missing required parameter: deploymentName',
        hint: 'Deployment name must be specified to verify the deployment',
        resolution: 'Add deploymentName parameter with the name of the deployment to verify',
      });
    }

    const namespace = configNamespace ?? 'default';
    const deploymentName = configDeploymentName;
    const serviceName = deploymentName;

    logger.info({ namespace, deploymentName }, 'Checking deployment health');

    const wait = await k8sClient.waitForDeploymentReady(namespace, deploymentName, timeout);
    signal?.throwIfAborted();
    const snapshot = wait.ok
      ? wait
      : await k8sClient.getDeploymentStatus(namespace, deploymentName);
    signal?.throwIfAborted();
    if (!snapshot.ok) return Failure(snapshot.error, snapshot.guidance);
    const rollout = snapshot.value;
    const { ready, httpPorts: _httpPorts, labelSelector: _labelSelector, ...status } = rollout;
    const httpCheck = await verifyHttp(params, namespace, k8sClient, rollout, signal);
    signal?.throwIfAborted();
    const requiresHttp = checks.includes('health') && params.httpEndpoint !== undefined;
    const isSuccessful = ready && (!requiresHttp || httpCheck.status === 'pass');
    const healthStatus = { pass: 'healthy', fail: 'unhealthy', 'not-tested': 'unknown' } as const;
    const summary = `Deployment ${deploymentName} rollout ${ready ? 'ready' : 'not ready'}. ${status.readyReplicas}/${status.totalReplicas} replicas ready. ${httpCheck.message}`;

    // Prepare the result
    const result: VerifyDeploymentResult = {
      summary,
      success: isSuccessful,
      namespace,
      deploymentName,
      serviceName,
      endpoints: [], // A temporary pod port-forward is not a published Service/Ingress endpoint.
      ready,
      replicas: status.totalReplicas,
      status,
      httpCheck,
      healthCheck: {
        status: healthStatus[httpCheck.status],
        message: httpCheck.message,
        ...(httpCheck.status !== 'not-tested' && {
          checks: [{ name: 'pod-http', status: httpCheck.status, message: httpCheck.message }],
        }),
      },
      workflowHints: {
        nextStep: isSuccessful ? 'ops' : 'fix-deployment-issues',
        message: isSuccessful
          ? `Rollout completed successfully. ${httpCheck.message}`
          : 'Deployment verification found issues. Review the status and fix deployment problems.',
      },
    };

    logger.info({ deploymentName, ready, httpStatus: httpCheck.status }, 'Verification complete');

    timer.end({ deploymentName, ready });

    return Success(result);
  } catch (error) {
    timer.error(error);

    return Failure(extractErrorMessage(error), {
      message: extractErrorMessage(error),
      hint: 'An unexpected error occurred during deployment verification',
      resolution:
        'Check the error message for details. Verify the deployment exists, cluster is accessible, and you have proper permissions',
    });
  }
}

import { tool } from '@/types/tool';

export default tool({
  ...verifyDeployToolDefinition,
  handler: handleVerifyDeployment,
});
