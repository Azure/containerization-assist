/**
 * Unit Tests: Verify Deployment Tool
 * Tests the verify-deploy tool functionality with Kubernetes client mocking
 */

import { jest } from '@jest/globals';

// Result Type Helpers for Testing
function createSuccessResult<T>(value: T) {
  return {
    ok: true as const,
    value,
  };
}

function createFailureResult(error: string) {
  return {
    ok: false as const,
    error,
  };
}

function createMockLogger() {
  return {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    trace: jest.fn(),
    fatal: jest.fn(),
    child: jest.fn().mockReturnThis(),
  } as any;
}

// Mock Kubernetes client
const mockK8sClient = {
  portForwardContext: { name: 'test-context', server: 'https://test.example' },
  waitForDeploymentReady: jest.fn(),
  getDeploymentStatus: jest.fn(),
  findRolloutPod: jest.fn(),
  listServices: jest.fn(),
  getService: jest.fn(),
};

jest.mock('../../../src/infra/kubernetes/client', () => ({
  createKubernetesClient: jest.fn(() => mockK8sClient),
}));

// Mock lib modules
jest.mock('../../../src/lib/logger', () => ({
  createTimer: jest.fn(() => ({
    end: jest.fn(),
    error: jest.fn(),
  })),
  createLogger: jest.fn(() => createMockLogger()),
}));

function createMockToolContext() {
  return {
    logger: createMockLogger(),
  } as any;
}

// Import these after mocks are set up
import { default as verifyDeploymentTool } from '../../../src/tools/verify-deploy/tool';
import type { VerifyDeployParams } from '../../../src/tools/verify-deploy/schema';
import { checkPodHttp } from '../../../src/tools/verify-deploy/http-check';
import { formatVerifyDeployNarrative } from '../../../src/mcp/formatters/natural-language-formatters';
jest.mock('../../../src/tools/verify-deploy/http-check');

describe('verify-deploy', () => {
  let mockLogger: ReturnType<typeof createMockLogger>;
  let config: VerifyDeployParams;

  beforeEach(() => {
    mockLogger = createMockLogger();
    config = {
      deploymentName: 'test-app',
      namespace: 'production',
      checks: ['pods', 'services', 'health'],
    };

    // Reset all mocks
    jest.clearAllMocks();
    mockK8sClient.findRolloutPod.mockResolvedValue({
      name: 'app-pod',
      uid: 'pod-1',
      replicaSetUid: 'rs-1',
    });

    // Default successful deployment status
    mockK8sClient.waitForDeploymentReady.mockResolvedValue(
      createSuccessResult({
        ready: true,
        readyReplicas: 2,
        totalReplicas: 2,
        generation: 7,
        uid: 'deploy-1',
        observedGeneration: 7,
        revision: '4',
        updatedReplicas: 2,
        availableReplicas: 2,
        httpPorts: [8080],
        conditions: [{ type: 'Available', status: 'True', message: 'Available' }],
      }),
    );

    mockK8sClient.getDeploymentStatus.mockResolvedValue(
      createSuccessResult({
        uid: 'deploy-1',
        revision: '4',
        generation: 7,
        readyReplicas: 2,
        totalReplicas: 2,
        ready: true,
      }),
    );
  });

  describe('Happy Path', () => {
    it('should successfully verify a healthy deployment', async () => {
      const mockContext = createMockToolContext();
      const result = await verifyDeploymentTool.handler(config, mockContext);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.success).toBe(true);
        expect(result.value.ready).toBe(true);
        expect(result.value.deploymentName).toBe('test-app');
        expect(result.value.namespace).toBe('production');
        expect(result.value.status.readyReplicas).toBe(2);
        expect(result.value.status.totalReplicas).toBe(2);
        expect(result.value.status).toMatchObject({
          generation: 7,
          observedGeneration: 7,
          revision: '4',
          updatedReplicas: 2,
          availableReplicas: 2,
        });
        expect(result.value.healthCheck?.status).toBe('unknown');
        expect(result.value.workflowHints?.nextStep).toBe('ops');
      }
    });

    it('should use default namespace when not provided', async () => {
      delete config.namespace;

      const mockContext = createMockToolContext();
      const result = await verifyDeploymentTool.handler(config, mockContext);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.namespace).toBe('default');
      }
    });

    it('should use default checks when not provided', async () => {
      delete config.checks;

      const mockContext = createMockToolContext();
      const result = await verifyDeploymentTool.handler(config, mockContext);

      expect(result.ok).toBe(true);
      expect(mockK8sClient.waitForDeploymentReady).toHaveBeenCalled();
    });

    it('should handle minimal configuration', async () => {
      const minimalConfig: VerifyDeployParams = {
        deploymentName: 'minimal-app',
      };

      const mockContext = createMockToolContext();
      const result = await verifyDeploymentTool.handler(minimalConfig, mockContext);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.deploymentName).toBe('minimal-app');
        expect(result.value.namespace).toBe('default');
      }
    });
  });

  describe('Error Handling', () => {
    it('should fail when deploymentName is not provided', async () => {
      config.deploymentName = '' as any;

      const mockContext = createMockToolContext();
      const result = await verifyDeploymentTool.handler(config, mockContext);

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain('Deployment name is required');
      }
    });

    it('should handle deployment not ready', async () => {
      mockK8sClient.waitForDeploymentReady.mockResolvedValue(
        createFailureResult('Deployment not ready: waiting for replicas'),
      );

      mockK8sClient.getDeploymentStatus.mockResolvedValue(
        createSuccessResult({
          readyReplicas: 1,
          totalReplicas: 3,
          ready: false,
        }),
      );

      const mockContext = createMockToolContext();
      const result = await verifyDeploymentTool.handler(config, mockContext);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.success).toBe(false);
        expect(result.value.ready).toBe(false);
        expect(result.value.status.readyReplicas).toBe(1);
        expect(result.value.status.totalReplicas).toBe(3);
        expect(result.value.healthCheck?.status).toBe('unknown');
        expect(result.value.workflowHints?.nextStep).toBe('fix-deployment-issues');
      }
    });

    it('should handle Kubernetes client errors', async () => {
      mockK8sClient.waitForDeploymentReady.mockRejectedValue(
        new Error('Failed to connect to Kubernetes cluster'),
      );

      const mockContext = createMockToolContext();
      const result = await verifyDeploymentTool.handler(config, mockContext);

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain('Failed to connect to Kubernetes cluster');
      }
    });

    it('should handle invalid parameters', async () => {
      const mockContext = createMockToolContext();
      const result = await verifyDeploymentTool.handler(null as any, mockContext);

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain('Invalid parameters');
      }
    });
  });

  describe('Deployment Status', () => {
    it('should handle deployment with no ready replicas', async () => {
      mockK8sClient.waitForDeploymentReady.mockResolvedValue(
        createSuccessResult({
          ready: false,
          readyReplicas: 0,
          totalReplicas: 2,
        }),
      );

      mockK8sClient.getDeploymentStatus.mockResolvedValue(
        createSuccessResult({
          readyReplicas: 0,
          totalReplicas: 2,
          ready: false,
        }),
      );

      const mockContext = createMockToolContext();
      const result = await verifyDeploymentTool.handler(config, mockContext);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.ready).toBe(false);
        expect(result.value.status.readyReplicas).toBe(0);
        expect(result.value.healthCheck?.status).toBe('unknown');
      }
    });

    it('should handle deployment with partial readiness', async () => {
      mockK8sClient.waitForDeploymentReady.mockResolvedValue(
        createSuccessResult({
          ready: false,
          readyReplicas: 2,
          totalReplicas: 5,
        }),
      );

      mockK8sClient.getDeploymentStatus.mockResolvedValue(
        createSuccessResult({
          readyReplicas: 2,
          totalReplicas: 5,
          ready: false,
        }),
      );

      const mockContext = createMockToolContext();
      const result = await verifyDeploymentTool.handler(config, mockContext);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.ready).toBe(false);
        expect(result.value.status.readyReplicas).toBe(2);
        expect(result.value.status.totalReplicas).toBe(5);
      }
    });
  });

  describe('Check Types', () => {
    it('should handle pods check', async () => {
      config.checks = ['pods'];

      const mockContext = createMockToolContext();
      const result = await verifyDeploymentTool.handler(config, mockContext);

      expect(result.ok).toBe(true);
      expect(mockK8sClient.waitForDeploymentReady).toHaveBeenCalled();
    });

    it('should handle services check', async () => {
      config.checks = ['services'];

      const mockContext = createMockToolContext();
      const result = await verifyDeploymentTool.handler(config, mockContext);

      expect(result.ok).toBe(true);
    });

    it('should handle ingress check', async () => {
      config.checks = ['ingress'];

      const mockContext = createMockToolContext();
      const result = await verifyDeploymentTool.handler(config, mockContext);

      expect(result.ok).toBe(true);
    });

    it('should handle multiple check types', async () => {
      config.checks = ['pods', 'services', 'ingress', 'health'];

      const mockContext = createMockToolContext();
      const result = await verifyDeploymentTool.handler(config, mockContext);

      expect(result.ok).toBe(true);
    });
  });

  describe('Health Check', () => {
    it.each(['pass', 'fail', 'not-tested'] as const)(
      'reports an explicit endpoint check: %s',
      async (status) => {
        config.httpEndpoint = { port: 8080, path: '/version' };
        jest.mocked(checkPodHttp).mockResolvedValueOnce({ status, message: 'HTTP result' });
        const result = await verifyDeploymentTool.handler(config, createMockToolContext());
        expect(checkPodHttp).toHaveBeenCalledWith(
          mockK8sClient.portForwardContext,
          'production',
          'app-pod',
          config.httpEndpoint,
          undefined,
        );
        expect(result).toMatchObject({
          ok: true,
          value: { ready: true, success: status === 'pass', httpCheck: { status } },
        });
        if (status !== 'not-tested') {
          expect(result).toMatchObject({
            value: { httpCheck: { podUid: 'pod-1', replicaSetUid: 'rs-1' } },
          });
        }
      },
    );

    it.each([{ generation: 8 }, { uid: 'replacement' }, { revision: '5' }, { ready: false }])(
      'discards a 2xx when the rollout changes: %j',
      async (change) => {
        config.httpEndpoint = { port: 8080, path: '/' };
        mockK8sClient.getDeploymentStatus.mockResolvedValueOnce(
          createSuccessResult({
            uid: 'deploy-1',
            revision: '4',
            generation: 7,
            ready: true,
            ...change,
          }),
        );
        jest.mocked(checkPodHttp).mockResolvedValueOnce({ status: 'pass', message: 'HTTP 200' });
        expect(await verifyDeploymentTool.handler(config, createMockToolContext())).toMatchObject({
          value: { success: false, httpCheck: { status: 'not-tested' } },
        });
      },
    );

    it('discards a response from a replaced Pod with the same name', async () => {
      config.httpEndpoint = { port: 8080, path: '/' };
      mockK8sClient.findRolloutPod
        .mockResolvedValueOnce({ name: 'pod', uid: 'before', replicaSetUid: 'rs' })
        .mockResolvedValueOnce({ name: 'pod', uid: 'after', replicaSetUid: 'rs' });
      jest.mocked(checkPodHttp).mockResolvedValueOnce({ status: 'pass', message: 'HTTP 200' });
      expect(await verifyDeploymentTool.handler(config, createMockToolContext())).toMatchObject({
        value: { success: false, httpCheck: { status: 'not-tested' } },
      });
    });

    it('does not start a probe after cancellation during the rollout wait', async () => {
      config.httpEndpoint = { port: 8080, path: '/' };
      const controller = new AbortController();
      mockK8sClient.waitForDeploymentReady.mockImplementationOnce(async () => {
        controller.abort(new Error('verification cancelled'));
        return createFailureResult('aborted');
      });
      const result = await verifyDeploymentTool.handler(config, {
        ...createMockToolContext(),
        signal: controller.signal,
      });
      expect(result).toMatchObject({ ok: false, error: 'verification cancelled' });
      expect(mockK8sClient.getDeploymentStatus).not.toHaveBeenCalled();
      expect(checkPodHttp).not.toHaveBeenCalled();
    });

    it('does not contact an endpoint if health was not requested', async () => {
      config.checks = [];
      config.httpEndpoint = { port: 8080, path: '/version' };
      const result = await verifyDeploymentTool.handler(config, createMockToolContext());
      expect(checkPodHttp).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        value: {
          success: true,
          httpCheck: { status: 'not-tested', message: expect.stringContaining('not requested') },
        },
      });
    });

    it('does not probe an undeclared port', async () => {
      config.httpEndpoint = { port: 9090, path: '/version' };
      const result = await verifyDeploymentTool.handler(config, createMockToolContext());
      expect(checkPodHttp).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        value: { success: false, httpCheck: { status: 'not-tested' } },
      });
    });
    it('should include health check status in result', async () => {
      const mockContext = createMockToolContext();
      const result = await verifyDeploymentTool.handler(config, mockContext);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.healthCheck).toBeDefined();
        expect(result.value.httpCheck?.status).toBe('not-tested');
        expect(result.value.summary).toContain('HTTP not tested');
        const narrative = formatVerifyDeployNarrative(result.value);
        expect(narrative).toContain('NOT-TESTED');
        expect(narrative).not.toContain('serving traffic');
        expect(result.value.healthCheck?.status).toBe('unknown');
        expect(result.value.healthCheck?.message).toBeDefined();
      }
    });

    it('should mark health as unhealthy when deployment is not ready', async () => {
      mockK8sClient.waitForDeploymentReady.mockResolvedValue(
        createFailureResult('Timeout waiting for deployment'),
      );

      mockK8sClient.getDeploymentStatus.mockResolvedValue(
        createSuccessResult({
          readyReplicas: 0,
          totalReplicas: 3,
          ready: false,
        }),
      );

      const mockContext = createMockToolContext();
      const result = await verifyDeploymentTool.handler(config, mockContext);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.healthCheck?.status).toBe('unknown');
      }
    });
  });

  describe('Workflow Hints', () => {
    it('should provide next steps for successful deployment', async () => {
      const mockContext = createMockToolContext();
      const result = await verifyDeploymentTool.handler(config, mockContext);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.workflowHints?.nextStep).toBe('ops');
        expect(result.value.workflowHints?.message).toContain('successful');
      }
    });

    it('should provide next steps for failed deployment', async () => {
      mockK8sClient.waitForDeploymentReady.mockResolvedValue(
        createSuccessResult({
          ready: false,
          readyReplicas: 0,
          totalReplicas: 2,
        }),
      );

      const mockContext = createMockToolContext();
      const result = await verifyDeploymentTool.handler(config, mockContext);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.workflowHints?.nextStep).toBe('fix-deployment-issues');
        expect(result.value.workflowHints?.message).toContain('found issues');
      }
    });
  });

  describe('Endpoints', () => {
    it('should include endpoints in result', async () => {
      const mockContext = createMockToolContext();
      const result = await verifyDeploymentTool.handler(config, mockContext);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.endpoints).toBeDefined();
        expect(Array.isArray(result.value.endpoints)).toBe(true);
      }
    });

    it('should handle deployment with no endpoints', async () => {
      const mockContext = createMockToolContext();
      const result = await verifyDeploymentTool.handler(config, mockContext);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.endpoints).toEqual([]);
      }
    });
  });

  describe('Status Conditions', () => {
    it('should include deployment conditions in status', async () => {
      const mockContext = createMockToolContext();
      const result = await verifyDeploymentTool.handler(config, mockContext);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.status.conditions).toBeDefined();
        expect(Array.isArray(result.value.status.conditions)).toBe(true);
        expect(result.value.status.conditions.length).toBeGreaterThan(0);
        expect(result.value.status.conditions[0]).toHaveProperty('type');
        expect(result.value.status.conditions[0]).toHaveProperty('status');
        expect(result.value.status.conditions[0]).toHaveProperty('message');
      }
    });

    it('should mark condition as False when deployment not ready', async () => {
      mockK8sClient.waitForDeploymentReady.mockResolvedValue(
        createSuccessResult({
          ready: false,
          readyReplicas: 1,
          totalReplicas: 3,
          conditions: [{ type: 'Available', status: 'False', message: 'Unavailable' }],
        }),
      );

      const mockContext = createMockToolContext();
      const result = await verifyDeploymentTool.handler(config, mockContext);

      expect(result.ok).toBe(true);
      if (result.ok) {
        const availableCondition = result.value.status.conditions.find(
          (c) => c.type === 'Available',
        );
        expect(availableCondition?.status).toBe('False');
      }
    });
  });
});
