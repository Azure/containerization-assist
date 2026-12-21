import type { V1Deployment } from '@kubernetes/client-node';
import { deploymentStatus } from '../../../../src/infra/kubernetes/client';
import { selectRolloutPod } from '../../../../src/infra/kubernetes/rollout-pod';
import type { V1Pod, V1ReplicaSet } from '@kubernetes/client-node';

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

  it('only considers application containers and running native sidecars for a TCP check', () => {
    const withSidecar = structuredClone(deployment);
    withSidecar.spec!.template.spec!.initContainers = [
      { name: 'setup', ports: [{ containerPort: 9000 }] },
      { name: 'proxy', restartPolicy: 'Always', ports: [{ containerPort: 8443 }] },
    ];
    expect(deploymentStatus(withSidecar).httpPorts).toEqual([8080, 8443]);
  });
});

describe('owned rollout Pod selection', () => {
  const owner = (kind: string, uid: string) => ({
    kind,
    uid,
    name: kind,
    apiVersion: 'apps/v1',
    controller: true,
  });
  const set: V1ReplicaSet = {
    metadata: {
      uid: 'rs',
      ownerReferences: [owner('Deployment', 'd')],
      annotations: { 'deployment.kubernetes.io/revision': '2' },
    },
  };
  const pod: V1Pod = {
    metadata: { name: 'app-pod', uid: 'p', ownerReferences: [owner('ReplicaSet', 'rs')] },
    status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }] },
    spec: {
      containers: [{ name: 'app' }],
      initContainers: [
        { name: 'proxy', restartPolicy: 'Always', ports: [{ containerPort: 8080 }] },
      ],
    },
  };

  it('follows controller UIDs and the revision, checking the live Pod spec', () => {
    const foreign = {
      ...pod,
      metadata: { ...pod.metadata, uid: 'other', ownerReferences: [owner('ReplicaSet', 'old')] },
    };
    expect(selectRolloutPod('d', '2', [set], [foreign, pod], 8080)).toEqual({
      name: 'app-pod',
      uid: 'p',
      replicaSetUid: 'rs',
    });
    expect(selectRolloutPod('d', '2', [set], [foreign], 8080)).toBeUndefined();
    expect(selectRolloutPod('other-deployment', '2', [set], [pod], 8080)).toBeUndefined();
    expect(selectRolloutPod('d', '1', [set], [pod], 8080)).toBeUndefined();
    expect(selectRolloutPod('d', '2', [set], [pod], 80)).toBeUndefined();
    expect(
      selectRolloutPod(
        'd',
        '2',
        [set],
        [{ ...pod, spec: { ...pod.spec!, hostNetwork: true } }],
        8080,
      ),
    ).toBeUndefined();
  });
});
