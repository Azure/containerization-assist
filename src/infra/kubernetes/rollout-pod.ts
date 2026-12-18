import type { V1ObjectMeta, V1Pod, V1PodSpec, V1ReplicaSet } from '@kubernetes/client-node';

export interface RolloutPod {
  name: string;
  uid: string;
  replicaSetUid: string;
}

export function declaredTcpPorts(spec?: V1PodSpec): number[] {
  if (!spec || spec.hostNetwork) return [];
  const sidecars = (spec.initContainers ?? []).filter((c) => c.restartPolicy === 'Always');
  return [...spec.containers, ...sidecars].flatMap((container) =>
    (container.ports ?? [])
      .filter((port) => (port.protocol ?? 'TCP') === 'TCP')
      .map((port) => port.containerPort),
  );
}

function controlledBy(metadata: V1ObjectMeta | undefined, kind: string, uid: string): boolean {
  return !!metadata?.ownerReferences?.some(
    (owner) => owner.controller && owner.kind === kind && owner.uid === uid,
  );
}

export function selectRolloutPod(
  deploymentUid: string,
  revision: string,
  sets: V1ReplicaSet[],
  pods: V1Pod[],
  port: number,
): RolloutPod | undefined {
  const matchingSets = sets.filter(
    ({ metadata }) =>
      !metadata?.deletionTimestamp &&
      metadata?.annotations?.['deployment.kubernetes.io/revision'] === revision &&
      controlledBy(metadata, 'Deployment', deploymentUid),
  );
  const replicaSetUid = matchingSets[0]?.metadata?.uid;
  if (matchingSets.length !== 1 || !replicaSetUid) return undefined;

  const pod = pods.find(
    ({ metadata, status, spec }) =>
      metadata?.uid &&
      metadata.name &&
      !metadata.deletionTimestamp &&
      controlledBy(metadata, 'ReplicaSet', replicaSetUid) &&
      status?.phase === 'Running' &&
      status.conditions?.some((c) => c.type === 'Ready' && c.status === 'True') &&
      declaredTcpPorts(spec).includes(port),
  );
  const { name, uid } = pod?.metadata ?? {};
  return name && uid ? { name, uid, replicaSetUid } : undefined;
}
