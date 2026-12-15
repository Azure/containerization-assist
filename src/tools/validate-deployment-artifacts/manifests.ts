import { isScalar, parseAllDocuments } from 'yaml';
import { z } from 'zod';

const text = z.string().min(1);
const metadata = z.object({
  name: text.optional(),
  generateName: text.optional(),
  namespace: text.optional(),
  labels: z.record(z.string()).optional(),
  annotations: z.record(z.string()).optional(),
});
const security = z.object({
  privileged: z.boolean().optional(),
  runAsNonRoot: z.boolean().optional(),
  allowPrivilegeEscalation: z.boolean().optional(),
  seccompProfile: z.object({ type: text }).optional(),
  capabilities: z
    .object({ add: z.array(text).optional(), drop: z.array(text).optional() })
    .optional(),
});
const probe = z.record(z.unknown());
const container = z.object({
  name: text,
  image: text,
  livenessProbe: probe.optional(),
  readinessProbe: probe.optional(),
  securityContext: security.optional(),
  ports: z.array(z.object({ hostPort: z.number().optional() })).optional(),
  resources: z
    .object({
      requests: z.record(z.unknown()).optional(),
      limits: z.record(z.unknown()).optional(),
    })
    .optional(),
});
const pod = z.object({
  metadata: metadata.optional(),
  spec: z.object({
    containers: z.array(container).nonempty(),
    initContainers: z.array(container).optional(),
    ephemeralContainers: z.array(container).optional(),
    os: z.object({ name: z.enum(['linux', 'windows']) }).optional(),
    nodeSelector: z.record(z.string()).optional(),
    hostNetwork: z.boolean().optional(),
    hostPID: z.boolean().optional(),
    hostIPC: z.boolean().optional(),
    securityContext: security.optional(),
    serviceAccountName: text.optional(),
    affinity: z.object({ podAntiAffinity: z.record(z.unknown()).optional() }).optional(),
    topologySpreadConstraints: z.array(z.unknown()).optional(),
  }),
});
export type Pod = z.infer<typeof pod>;
export type Container = z.infer<typeof container>;

const envelope = z.object({ apiVersion: text, kind: text, metadata, spec: z.unknown() });
export type Resource = z.infer<typeof envelope>;
export function readResources(content: string): Resource[] {
  const resources: Resource[] = [];
  for (const [i, doc] of parseAllDocuments(content, {
    prettyErrors: false,
    version: '1.1',
    merge: true,
  }).entries()) {
    if (doc.errors.length || doc.warnings.length) {
      throw new Error(
        `Invalid YAML in document ${i + 1}: ${[...doc.errors, ...doc.warnings][0]?.code}`,
      );
    }
    if (doc.contents === null || (isScalar(doc.contents) && doc.contents.source === '')) {
      continue;
    }
    const raw = doc.toJS({ maxAliasCount: 100 });
    const list = raw?.apiVersion === 'v1' && raw?.kind === 'List';
    const items = list ? raw.items : [raw];
    if (!Array.isArray(items)) {
      throw new Error(`Expected items array in List in document ${i + 1}`);
    }
    for (const [j, item] of items.entries()) {
      const parsed = envelope.safeParse(item);
      if (!parsed.success || !(parsed.data.metadata.name || parsed.data.metadata.generateName)) {
        throw new Error(`Expected a named Kubernetes resource in document ${i + 1}, item ${j + 1}`);
      }
      resources.push(parsed.data);
    }
  }
  if (!resources.length) {
    throw new Error('No Kubernetes resources in renderedYaml');
  }
  return resources;
}

const templates: Record<string, string> = {
  'v1/Pod': '',
  'v1/ReplicationController': '/spec/template',
  'apps/v1/Deployment': '/spec/template',
  'apps/v1/StatefulSet': '/spec/template',
  'apps/v1/DaemonSet': '/spec/template',
  'apps/v1/ReplicaSet': '/spec/template',
  'batch/v1/Job': '/spec/template',
  'batch/v1/CronJob': '/spec/jobTemplate/spec/template',
};
export function readPod(resource: Resource): { path: string; pod: Pod } | undefined {
  const path = templates[`${resource.apiVersion}/${resource.kind}`];
  if (path === undefined) {
    return;
  }
  let value: unknown = resource;
  for (const key of path.split('/').slice(1)) {
    value = (value as Record<string, unknown> | undefined)?.[key];
  }
  const result = pod.safeParse(value);
  if (!result.success) {
    throw new Error(
      `Invalid ${resource.kind}/${resource.metadata.name ?? resource.metadata.generateName} at ${path}/${result.error.issues[0]?.path.join('/')}`,
    );
  }
  return { path, pod: result.data };
}
