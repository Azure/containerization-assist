import type { ArtifactFinding, ArtifactInput } from './schema';
import { isIPv6 } from 'node:net';
import type { Container, Pod, Resource } from './manifests';

const safeguards = 'https://learn.microsoft.com/azure/aks/deployment-safeguards';
const pss = 'https://kubernetes.io/docs/concepts/security/pod-security-standards/';
const identity = 'https://learn.microsoft.com/azure/aks/workload-identity-overview';
const images = 'https://kubernetes.io/docs/concepts/containers/images/';
const latestV2 =
  'https://store.policy.core.windows.net/kubernetes/container-no-latest-image/v2/template.yaml';
const probesV2 =
  'https://store.policy.core.windows.net/kubernetes/container-enforce-probes/v2/template.yaml';
const baselineCaps = new Set([
  'AUDIT_WRITE',
  'CHOWN',
  'DAC_OVERRIDE',
  'FOWNER',
  'FSETID',
  'KILL',
  'MKNOD',
  'NET_BIND_SERVICE',
  'SETFCAP',
  'SETGID',
  'SETPCAP',
  'SETUID',
  'SYS_CHROOT',
]);

type Target = ArtifactInput['target'];
type Assignment = Target['noLatestV2'];
type Status = ArtifactFinding['status'];
export type Report = (
  ruleId: string,
  category: ArtifactFinding['category'],
  status: Status,
  field: string,
  evidence: string,
  source: string,
) => void;

function assignmentStatus(assignment: Assignment, ns: string, target: Target): Status {
  if (ns !== target.namespace || !assignment) {
    return 'unknown';
  }
  if (assignment.excludedNamespaces?.includes(ns)) {
    return 'not-applicable';
  }
  return { enforce: 'fail', warn: 'warn', off: 'not-applicable' }[assignment.mode] as Status;
}

function osCheck(
  workloadOS: string | undefined,
  available: readonly string[] | undefined,
  observed: readonly string[] | undefined,
  field: string,
  report: Report,
): void {
  if (observed && workloadOS && !observed.some((os) => os === workloadOS)) {
    report(
      'image.workload-os',
      'platform',
      'fail',
      field,
      `Image OS set [${observed}] excludes workload OS ${workloadOS}.`,
      images,
    );
  }
  const source = 'https://learn.microsoft.com/azure/aks/intro-aks-automatic';
  if (available && observed && !observed.some((os) => available.includes(os))) {
    report(
      'image.target-os',
      'platform',
      'fail',
      field,
      `Image OS set [${observed}] and target node OS set [${available}] do not overlap.`,
      source,
    );
  } else if (!available || !observed) {
    report(
      'image.target-os',
      'platform',
      'unknown',
      field,
      'Image or target node OS inventory unavailable.',
      source,
    );
  }
}

// Registry and repository components follow distribution/reference's Docker grammar.
// Ports (including bracketed IPv6) belong to the registry; tags follow the last slash.
function validRepository(name: string): boolean {
  const parts = name.split('/');
  const first = parts[0] ?? '';
  const hasRegistry = parts.length > 1 && (first === 'localhost' || /[.:A-Z]/.test(first));
  if (hasRegistry) {
    parts.shift();
    if (first.startsWith('[')) {
      const address = /^\[([a-fA-F0-9:]+)\](?::[0-9]+)?$/.exec(first)?.[1];
      if (!address || !isIPv6(address)) return false;
    } else {
      const [host, port, extra] = first.split(':');
      if (extra !== undefined || (port !== undefined && !/^\d+$/.test(port))) return false;
      if (
        !host?.split('.').every((label) => /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label))
      )
        return false;
    }
  }
  const dockerHub = !hasRegistry || first === 'docker.io' || first === 'index.docker.io';
  const prefix = dockerHub && parts.length === 1 ? 'library/' : '';
  return (
    prefix.length + parts.join('/').length <= 255 &&
    parts.every((part) => /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/.test(part))
  );
}

function validDigest(digest: string): boolean {
  // Encodings accepted by Docker's go-digest parser.
  return /^(?:sha256:[a-f0-9]{64}|sha384:[a-f0-9]{96}|sha512:[a-f0-9]{128})$/.test(digest);
}

function checkImage(
  c: Container,
  field: string,
  input: ArtifactInput,
  ns: string,
  report: Report,
): void {
  // Mirror the published v2 Rego (including its colon/word-boundary behavior).
  // The reference diagnostic below is independent of the assignment prediction.
  if (!c.image.includes(':') || /\b:latest?\b/.test(c.image)) {
    report(
      'safeguards.no-latest.v2',
      'admission',
      assignmentStatus(input.target.noLatestV2, ns, input.target),
      field,
      `Image ${c.image} matches the v2 violation predicate.`,
      latestV2,
    );
  }
  const [repositoryAndTag = '', digest, extra] = c.image.split('@');
  const colon = repositoryAndTag.lastIndexOf(':');
  const tagged = colon > repositoryAndTag.lastIndexOf('/');
  const repository = tagged ? repositoryAndTag.slice(0, colon) : repositoryAndTag;
  const tag = tagged ? repositoryAndTag.slice(colon + 1) : undefined;
  if (
    !validRepository(repository) ||
    /^[a-f0-9]{64}$/.test(c.image) ||
    /\s/.test(c.image) ||
    extra !== undefined ||
    (tag !== undefined && !/^[\w][\w.-]{0,127}$/.test(tag)) ||
    (digest !== undefined && !validDigest(digest))
  ) {
    report(
      'image.reference',
      'runtime-prerequisite',
      'fail',
      field,
      'Malformed repository, tag or digest.',
      images,
    );
  } else if (digest === undefined && (tag === undefined || tag === 'latest')) {
    report(
      'image.pin',
      'recommendation',
      'warn',
      field,
      `${c.image} uses explicit or implicit latest; select a release tag or digest.`,
      images,
    );
  }
}

function checkProbes(c: Container, base: string, ns: string, target: Target, report: Report): void {
  const rule = ns === target.namespace ? target.probesV2 : undefined;
  const excluded =
    rule?.excludedContainers?.includes(c.name) ||
    rule?.excludedImages?.some((pattern) =>
      pattern.endsWith('*') ? c.image.startsWith(pattern.slice(0, -1)) : c.image === pattern,
    );
  for (const name of rule?.required ?? (['readinessProbe', 'livenessProbe'] as const)) {
    const probe = c[name];
    if (
      !probe ||
      !['exec', 'grpc', 'tcpSocket', 'httpGet'].some(
        (handler) => probe[handler] != null && probe[handler] !== false,
      )
    ) {
      report(
        `safeguards.${name}.v2`,
        'admission',
        excluded ? 'not-applicable' : assignmentStatus(rule, ns, target),
        `${base}/${name}`,
        `No ${name} handler on regular container ${c.name}.`,
        probesV2,
      );
    }
  }
}

function checkMutation(
  rule: string,
  setting: Target['defaultRequests'],
  ns: string,
  target: Target,
  field: string,
  evidence: string,
  report: Report,
): void {
  const status =
    ns !== target.namespace || !setting
      ? 'unknown'
      : !setting.enabled || setting.excludedNamespaces?.includes(ns)
        ? 'not-applicable'
        : 'expected';
  report(rule, 'mutation', status, field, evidence, safeguards);
}

function checkIdentity(
  pod: Pod,
  path: string,
  accounts: Map<string, Resource>,
  ns: string,
  report: Report,
): void {
  const use = 'azure.workload.identity/use';
  const clientId = 'azure.workload.identity/client-id';
  const name = pod.spec.serviceAccountName ?? 'default';
  const account = accounts.get(`${ns}/${name}`);
  const optedIn = pod.metadata?.labels?.[use] === 'true';
  if (
    !optedIn &&
    pod.metadata?.annotations?.[use] !== 'true' &&
    !account?.metadata.annotations?.[clientId]
  ) {
    return;
  }
  if (!optedIn) {
    report(
      'identity.pod-label',
      'runtime-prerequisite',
      pod.metadata?.annotations?.[use] === 'true' ? 'fail' : 'warn',
      `${path}/metadata/labels/azure.workload.identity~1use`,
      'The pod lacks the string opt-in label for workload identity; an annotation does not opt in.',
      identity,
    );
  }
  if (!account?.metadata.annotations?.[clientId]) {
    report(
      'identity.service-account',
      'runtime-prerequisite',
      account ? 'fail' : 'unknown',
      `${path}/spec/serviceAccountName`,
      account
        ? `ServiceAccount ${name} lacks the client-id annotation for direct federation.`
        : `ServiceAccount ${name} is not in this bundle; its live configuration is unknown.`,
      identity,
    );
  }
  report(
    'identity.federation',
    'runtime-prerequisite',
    'unknown',
    `${path}/spec/serviceAccountName`,
    'Federated credential, application token use and resource access are not observed offline.',
    identity,
  );
}

function checkContainerSecurity(
  c: Container,
  field: string,
  spec: Pod['spec'],
  restricted: boolean,
  security: (rule: string, field: string, evidence: string) => void,
): void {
  if (c.securityContext?.privileged) {
    security(
      'privileged',
      `${field}/securityContext/privileged`,
      'Container requests privileged execution.',
    );
  }
  const sc = c.securityContext;
  const restrictedLinux = restricted && spec.os?.name !== 'windows';
  if (
    sc?.capabilities?.add?.some(
      (cap) => !baselineCaps.has(cap) || (restrictedLinux && cap !== 'NET_BIND_SERVICE'),
    )
  ) {
    security(
      'capabilities',
      `${field}/securityContext/capabilities/add`,
      'Container adds a capability outside the applicable PSS allowlist.',
    );
  }
  if (restrictedLinux) {
    if (!sc?.capabilities?.drop?.includes('ALL')) {
      security(
        'drop-all',
        `${field}/securityContext/capabilities/drop`,
        'Restricted requires dropping ALL capabilities.',
      );
    }
    if (sc?.allowPrivilegeEscalation !== false) {
      security(
        'privilege-escalation',
        `${field}/securityContext/allowPrivilegeEscalation`,
        'Restricted requires allowPrivilegeEscalation: false.',
      );
    }
    if (!(sc?.seccompProfile ?? spec.securityContext?.seccompProfile)) {
      security(
        'seccomp',
        `${field}/securityContext/seccompProfile`,
        'Restricted requires a pod or container seccomp profile.',
      );
    }
  }
  if (c.securityContext?.seccompProfile?.type === 'Unconfined') {
    security(
      'seccomp',
      `${field}/securityContext/seccompProfile/type`,
      'Explicit Unconfined container seccomp profile.',
    );
  }
  for (const [i, port] of (c.ports ?? []).entries()) {
    if (port.hostPort) {
      security('host-port', `${field}/ports/${i}/hostPort`, `Nonzero hostPort ${port.hostPort}.`);
    }
  }
  if (
    restricted &&
    (c.securityContext?.runAsNonRoot ?? spec.securityContext?.runAsNonRoot) !== true
  ) {
    security(
      'non-root',
      `${field}/securityContext/runAsNonRoot`,
      'Restricted requires runAsNonRoot on the pod or container.',
    );
  }
}

export function checkPod(
  resource: Resource,
  pod: Pod,
  path: string,
  input: ArtifactInput,
  accounts: Map<string, Resource>,
  report: Report,
): void {
  const { target } = input;
  const ns = resource.metadata.namespace ?? target.namespace;
  const spec = pod.spec;
  const base = `${path}/spec`;
  const selectorOS = spec.nodeSelector?.['kubernetes.io/os'];
  const workloadOS = spec.os?.name ?? selectorOS;
  const available = target.sku === 'Automatic' ? ['linux'] : target.nodeOperatingSystems;
  if (selectorOS && spec.os && selectorOS !== spec.os.name) {
    report(
      'workload.os-conflict',
      'platform',
      'fail',
      `${base}/nodeSelector/kubernetes.io~1os`,
      'Pod OS and node OS selector disagree.',
      images,
    );
  }
  if (workloadOS && available && !available.some((os) => os === workloadOS)) {
    report(
      'workload.target-os',
      'platform',
      'fail',
      spec.os ? `${base}/os/name` : `${base}/nodeSelector/kubernetes.io~1os`,
      `Workload OS ${workloadOS} is outside target node OS set [${available}].`,
      'https://learn.microsoft.com/azure/aks/intro-aks-automatic',
    );
  }

  const podSecurity = ns === target.namespace ? target.podSecurity : undefined;
  const securityStatus = assignmentStatus(podSecurity, ns, target);
  const restricted = podSecurity?.level === 'restricted';
  if (!podSecurity) {
    report(
      'pss.assignment',
      'coverage',
      'unknown',
      base,
      `No effective Pod Security Standards assignment and level supplied for namespace ${ns}.`,
      pss,
    );
  }
  function security(rule: string, field: string, evidence: string): void {
    report(`pss.${rule}`, 'admission', securityStatus, field, evidence, pss);
  }
  for (const key of ['hostPID', 'hostIPC', 'hostNetwork'] as const) {
    if (spec[key]) {
      security(key, `${base}/${key}`, `${key} is true.`);
    }
  }
  if (spec.securityContext?.seccompProfile?.type === 'Unconfined') {
    security(
      'seccomp',
      `${base}/securityContext/seccompProfile/type`,
      'Explicit Unconfined pod seccomp profile.',
    );
  }
  if (restricted && spec.securityContext?.runAsNonRoot === false) {
    security(
      'non-root',
      `${base}/securityContext/runAsNonRoot`,
      'Restricted disallows an explicit false pod runAsNonRoot.',
    );
  }
  // Every image in a Pod must run on the same node. Missing image evidence
  // does not invalidate a conflict already established by the known images.
  let commonImageOS: string[] = ['linux', 'windows'];
  const inventory = input.imageOperatingSystems;
  for (const group of ['containers', 'initContainers', 'ephemeralContainers'] as const) {
    for (const [index, c] of (spec[group] ?? []).entries()) {
      const field = `${base}/${group}/${index}`;
      checkImage(c, `${field}/image`, input, ns, report);
      const observed =
        inventory && Object.hasOwn(inventory, c.image) ? inventory[c.image] : undefined;
      osCheck(workloadOS, available, observed, `${field}/image`, report);
      if (observed && commonImageOS.length) {
        const remaining = observed.filter((os) => commonImageOS.includes(os));
        if (!remaining.length) {
          report(
            'workload.image-os-conflict',
            'platform',
            'fail',
            `${field}/image`,
            `Image ${c.image} supports [${observed}]; preceding images require [${commonImageOS}]. No node OS can run the whole Pod.`,
            images,
          );
        }
        commonImageOS = remaining;
      }
      checkContainerSecurity(c, field, spec, restricted, security);
      if (group === 'containers') {
        checkProbes(c, field, ns, target, report);
        for (const key of ['cpu', 'memory']) {
          if (c.resources?.requests?.[key] == null && c.resources?.limits?.[key] == null) {
            checkMutation(
              `defaults.${key}`,
              target.defaultRequests,
              ns,
              target,
              `${field}/resources`,
              `Both ${key} request and limit are absent; an applicable resource mutator can supply defaults.`,
              report,
            );
          }
        }
      }
    }
  }
  if (
    resource.kind === 'Deployment' &&
    resource.metadata.labels?.['kubernetes.azure.com/managedby'] !== 'aks' &&
    !spec.affinity?.podAntiAffinity &&
    !spec.topologySpreadConstraints?.length
  ) {
    checkMutation(
      'defaults.topology',
      target.defaultTopology,
      ns,
      target,
      base,
      'No pod anti-affinity or topology spread constraints on Deployment.',
      report,
    );
  }
  checkIdentity(pod, path, accounts, ns, report);
}
