import { isScalar, parseAllDocuments } from 'yaml';
import { z } from 'zod';

const text = z.string().min(1);
const stringMap = z.record(z.string(), z.string());
const object = z.record(z.string(), z.unknown());

// Kubernetes decodes null optional fields as unset. Apply this at field boundaries
// only, so required fields, map entries and array elements retain their own schemas.
function optionalField<T extends z.ZodType>(schema: T): z.ZodType<z.output<T> | undefined> {
  return z.preprocess((value) => (value === null ? undefined : value), schema.optional());
}
// Kubernetes also treats the empty string as unset for these identity fields.
const optionalName = z
  .string()
  .nullish()
  .transform((value) => value || undefined);
const metadata = z.object({
  name: optionalName,
  generateName: optionalName,
  namespace: optionalName,
  labels: optionalField(stringMap),
  annotations: optionalField(stringMap),
});
const security = z.object({
  privileged: optionalField(z.boolean()),
  runAsNonRoot: optionalField(z.boolean()),
  allowPrivilegeEscalation: optionalField(z.boolean()),
  seccompProfile: optionalField(z.object({ type: text })),
  capabilities: optionalField(
    z.object({ add: optionalField(z.array(text)), drop: optionalField(z.array(text)) }),
  ),
});
const container = z.object({
  name: text,
  image: text,
  livenessProbe: optionalField(object),
  readinessProbe: optionalField(object),
  securityContext: optionalField(security),
  ports: optionalField(z.array(z.object({ hostPort: optionalField(z.number()) }))),
  resources: optionalField(
    z.object({ requests: optionalField(object), limits: optionalField(object) }),
  ),
});
const pod = z.object({
  metadata: optionalField(metadata),
  spec: z.object({
    containers: z.array(container).nonempty(),
    initContainers: optionalField(z.array(container)),
    ephemeralContainers: optionalField(z.array(container)),
    os: optionalField(z.object({ name: z.enum(['linux', 'windows']) })),
    nodeSelector: optionalField(stringMap),
    hostNetwork: optionalField(z.boolean()),
    hostPID: optionalField(z.boolean()),
    hostIPC: optionalField(z.boolean()),
    securityContext: optionalField(security),
    serviceAccountName: optionalName,
    affinity: optionalField(z.object({ podAntiAffinity: optionalField(object) })),
    topologySpreadConstraints: optionalField(z.array(object)),
  }),
});
export type Pod = z.infer<typeof pod>;
export type Container = z.infer<typeof container>;

const envelope = z.object({ apiVersion: text, kind: text, metadata, spec: z.unknown().optional() });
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
