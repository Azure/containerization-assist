import type { V1Deployment } from '@kubernetes/client-node';
import { deploymentStatus } from '../../../../src/infra/kubernetes/client';

jest.unmock('../../../../src/infra/kubernetes/client');
jest.mock('@kubernetes/client-node', () => ({}));

describe('Deployment rollout snapshot', () => {
  const deployment: V1Deployment = {
    metadata: { generation: 3, annotations: { 'deployment.kubernetes.io/revision': '2' } },
    spec: {
      replicas: 2,
      selector: {},
      template: {
        spec: {
          containers: [
            {
              name: 'app',
              ports: [{ containerPort: 8080 }, { containerPort: 53, protocol: 'UDP' }],
            },
          ],
        },
      },
    },
    status: {
      observedGeneration: 3,
      replicas: 2,
      updatedReplicas: 2,
      readyReplicas: 2,
      availableReplicas: 2,
    },
  };

  it('records revision and declared TCP ports for a complete rollout', () => {
    expect(deploymentStatus(deployment)).toMatchObject({
      ready: true,
      revision: '2',
      generation: 3,
      observedGeneration: 3,
      httpPorts: [8080],
    });
  });

  it.each([
    { observedGeneration: 2 },
    { updatedReplicas: 1 },
    { availableReplicas: 1 },
    { replicas: 3 },
    { readyReplicas: 1 },
  ])('does not accept an incomplete rollout: %j', (difference) => {
    expect(
      deploymentStatus({ ...deployment, status: { ...deployment.status, ...difference } }).ready,
    ).toBe(false);
  });

  it('does not call an absent status or a scaled-to-zero deployment ready', () => {
    expect(deploymentStatus({}).ready).toBe(false);
    expect(
      deploymentStatus({
        ...deployment,
        spec: { ...deployment.spec!, replicas: 0 },
        status: { observedGeneration: 3 },
      }).ready,
    ).toBe(false);
  });

  it('does not expose host-network ports for verification', () => {
    const hostNetwork = structuredClone(deployment);
    hostNetwork.spec!.template.spec!.hostNetwork = true;
    expect(deploymentStatus(hostNetwork).httpPorts).toEqual([]);
  });
});
