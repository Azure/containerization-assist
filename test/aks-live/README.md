# Opt-in AKS conformance lane

This standalone harness addresses the evidence matrix in [#845](https://github.com/Azure/containerization-assist/issues/845)
and [#858](https://github.com/Azure/containerization-assist/issues/858). It compares CA's offline
findings with server dry-run and actual admission on **operator-supplied clusters**.
It then asks CA to verify the control Deployment's rollout and HTTP endpoint and
records the running image IDs. It is not part of `npm test`, the agent-eval pipeline,
or the default cluster-agnostic containerization workflow.

**Current evidence: offline mocks only. Live admission, rollout, HTTP, persistence,
workload identity, and VS Code/Copilot execution have not been verified by this lane.**

```text
Operator target facts + explicit namespace + known-good Linux control
  -> supplied CA validator -> exact request files
  -> [--live only] server dry-run -> actual gated Pod admission -> owned cleanup
  -> control Deployment -> supplied CA rollout/HTTP verifier
  -> current revision + owned Pods + image IDs -> owned cleanup -> report/table
```

## Dependencies and scope

- Python 3.9+, Node matching the supplied CA package, and `kubectl` for live runs.
- An explicitly supplied CA SDK entrypoint (`dist/src/sdk/index.js`), not whichever
  package happens to resolve from this checkout. Record its revision and, when available,
  original package tarball. The entrypoint hash is not a hash of the whole package.
- **Main at `94a99c3` includes `verifyDeploy` but lacks `validateDeploymentArtifacts`.**
  The rollout and HTTP verifier landed in [#851](https://github.com/Azure/containerization-assist/pull/851)
  (`397455e3`). Supply an SDK containing that verifier and the rendered-manifest validator
  from the still-open [#855](https://github.com/Azure/containerization-assist/pull/855),
  or compatible successors. Building this checkout alone does not provide both exports.
  No package is downloaded or candidate PR merged automatically.
- The tiny `ca-sdk.mjs` adapter invokes those public SDK exports. It contains no
  admission rules. SDK policy-engine coverage is limited to what that supplied SDK
  actually supports; this harness does not claim organization-policy enforcement.
  An MCP consumer can reuse the saved JSON manifests and target inputs with the
  corresponding tools, but this harness's transport is SDK, not a VS Code/MCP test.
- An existing namespace, explicit kubeconfig/context, a pullable Linux control image,
  and caller permissions for the specific operations below. Registry/ABAC, packaged
  skills, and generic namespace-safe apply belong to [#859](https://github.com/Azure/containerization-assist/pull/859).
  The harness does not configure them.

The closed, **unmerged** [#854](https://github.com/Azure/containerization-assist/pull/854)
at `c479eac10520d1716902f12c2f1c7e38fe2bac07` was assessed as a reference.
Its scheduling-gated negative cases, precise Gatekeeper denial matching, and independent
evidence/cleanup patterns are reused here. Its undocumented closure is not an acceptance
signal. Its Azure inventory/provisioning assumptions, mandatory Standard/storage lane,
identity exchange, and agent-eval changes are not prerequisites for this harness.
The older agent-eval's scores and cluster selection are separate and do not establish
this matrix's conformance. This change does not claim to finish every historical
agent-eval correction mentioned in #845.

## Offline checks, no credentials required

```sh
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s test/aks-live -v
node --check test/aks-live/ca-sdk.mjs
```

The tests use mocked target/tool responses, plus a temporary mock SDK module to test
the real Node adapter. When kubectl is installed, one test reads only a local dummy
kubeconfig to check context selection. No Azure, Docker, or Kubernetes API operations run.

Run without `--live` to render requests and invoke only the supplied offline validator:

```sh
python3 test/aks-live/evaluate.py \
  --target /absolute/path/automatic.json \
  --image 'your-registry/control@sha256:YOUR_VERIFIED_DIGEST' \
  --disallowed-image 'your-registry/control:latest' \
  --http-path / \
  --ca-sdk /absolute/path/compatible-ca/dist/src/sdk/index.js \
  --ca-revision YOUR_CA_REVISION \
  --ca-artifact /absolute/path/compatible-ca.tgz \
  --out /absolute/path/new-offline-evidence
```

Replace the example digest. Without a CA build, omit the three `--ca-*` options:
request files and the table are still written, predictions are `UNKNOWN`, live checks
are `NOT_TESTED`, and exit code 2 reports the missing prerequisite. Do not treat that
as a validation pass. A live run refuses to start if either required CA capability
is missing or any offline tool call fails.

## Prepare target facts

Copy `target.example.json` to an operator-owned file. Set the exact kubeconfig path,
context, existing namespace, and a short target name (`automatic` or `standard`).
The target name is a label, **not evidence of SKU**. Relative kubeconfig paths resolve
against the profile file's directory. The harness pins the selected context in a
private temporary kubeconfig for both kubectl and the SDK. It does not change the
operator's current context or kubeconfig.

Unknown facts remain `{"status":"UNKNOWN"}`. An observed fact requires provenance:

```json
{
  "status": "OBSERVED",
  "value": { "mode": "enforce", "excludedNamespaces": ["an-excluded-namespace"] },
  "source": "operator-captured effective no-latest v2 assignment, constraint and parameters",
  "observedAt": "2026-12-18T12:00:00Z"
}
```

That is the shape for `facts.noLatestV2`, **not a default Automatic assignment**.
The profile is explicitly recorded as `OPERATOR_SUPPLIED`. Supply recent source
evidence captured for the same cluster and namespace; retain the raw evidence alongside
the report. Do not infer assignments or readiness from SKU alone.

| Fact | Observed `value` accepted by the CA interface |
| --- | --- |
| `sku` | `"Automatic"` or `"Standard"` (ARM's `Base` maps to Standard; preserve raw ARM evidence) |
| `nodeOperatingSystems` | Complete observed OS set, e.g. `["linux"]`; no first-node inference |
| `noLatestV2` | `mode`: `enforce`, `warn`, or `off`; actual `excludedNamespaces` |
| `probesV2` | Mode/exclusions plus actual `required` probe names and any `excludedContainers`/`excludedImages` |
| `podSecurity` | Mode/exclusions and effective `level`: `baseline` or `restricted` |
| `defaultRequests`, `defaultTopology` | Actual `enabled` boolean and exclusions |

Record raw assignment IDs, versions, enforcement modes, parameters, user/system namespace
exclusions, provisioning/controller health, and evidence source/time in `effectiveAssignments`.
Keep it `UNKNOWN` if unavailable. Only pass known supported rule versions to the validator;
unsupported versions remain unknown. `imageOperatingSystems` maps **exact** rendered image
references to observed OS sets. Keep it empty without inspected image evidence.

During a live run the harness records namespace labels, ResourceQuotas, LimitRanges,
and namespace-scoped caller access where readable. Denied reads become `UNKNOWN`, not
an empty inventory or a requirement for cluster-admin access. No nodes, namespaces,
policy assignments, role assignments, registries, or clusters are created or changed.

## Choose and inspect the control

`manifests/control.json` is a small non-root Python HTTP server with both probes,
resource requests/limits, Linux selection, and a read-only filesystem. Supply an
operator-tested image containing Python. The harness does not build, pull, tag, or
push it. The negative image must reference the **same repository** with the explicit
lowercase `:latest` tag and no digest. Ordinary version tags, differently cased tags,
and implicit tags are rejected before any tool or cluster operation. This ensures
the case exercises the supported no-latest v2 rule. Admission expectations still
follow the supplied effective policy: warn, off, or namespace-excluded assignments
can correctly admit the `:latest` variant.

For older Java coverage, use the [Java 8 javax.servlet/JSP WAR](../fixtures/legacy-java/servlet-war-demo/README.md)
and its `manifests/control.json`. This is additional pre-Jakarta/Tomcat 9 coverage,
not the Jakarta/Tomcat 11 application pilot in #857/#860.

The fixture's namespace must exactly match the target. Edit your fixture copy explicitly
and pass `--fixture /absolute/path/control.json` if the namespace differs from
`ca-conformance`. The harness refuses mismatches; it never rewrites namespaces or creates
a namespace. Optional Standard comparison uses a second `--target` with the same explicit
namespace name on that cluster, or a separate run with its own explicitly edited fixture.
Each target has independent evidence and cleanup, so a failed Standard connection does
not erase the Automatic run.

Record application revision, source changes, build result, local HTTP results, and image
provenance in an operator-owned JSON file passed via `--application-evidence`. They are
recorded as operator-supplied facts, not freshly verified build results. Unprovided evidence
is `UNKNOWN`. This is how a previously verified Linux image becomes a known-good control;
the fixture definition alone is not evidence that your registry image works.

## Explicit live execution

Only after the operator authorizes workload creation/deletion, repeat the offline command
with **`--live` and a new output directory**. Add `--target /absolute/path/standard.json`
for optional differential comparison. There are no embedded subscription or cluster defaults.

The flag authorizes these operations on those targets only:

1. Namespace-scoped access/metadata reads and server dry-run requests.
2. Creation of three unique, scheduling-gated Pods: control, disallowed tag, missing probes.
   Their exact requests are validated before submission. A Pod dry-run with an unknown
   outcome, or a successful dry-run without the requested gate in its response, skips the
   real create. A policy denial still gets an independent actual admission check. The gate
   prevents scheduling only while it is present: dry-run and actual mutation can differ.
   If the actual create returns an ungated Pod, the run fails and attempts UID-checked
   cleanup; it cannot guarantee the Pod did not start.
3. Creation of one uniquely named control Deployment without the scheduling gate, followed
   by CA rollout and HTTP checks via a loopback-only Pod port-forward. This can consume
   billable cluster capacity. The Deployment also has separate dry-run/admission evidence.
4. Cleanup of successfully created resources, restricted to the returned UID with Kubernetes
   `DeleteOptions.preconditions.uid`. No apply/update, namespace cleanup, broad selectors,
   force deletion, or safeguard changes are used. A name collision is an error, never an update.

Needed workload permissions are create/delete and get/list/watch on Pods and Deployments
(cleanup waits can require all three read verbs), list on ReplicaSets, and create on the
`pods/portforward` subresource for HTTP. Namespace/quotas/LimitRanges,
events and authorization introspection are optional observations; denied observations
remain unknown. Missing workload permissions are reported by the actual operation and
are never credited as policy rejection. Scope permissions to the selected namespace.

Successful creates are cleaned up in `finally`, including failed runtime verification.
Delete acknowledgement and deletion completion are recorded separately. A timed-out
create, lost response (including a nonzero kubectl exit), or malformed success has unknown
ownership: the harness records the exact request
name for manual inspection and does not risk deleting another caller's object. Likewise,
SIGKILL or machine loss requires operator inspection of the saved run names. Review
`cleanup` entries rather than assuming a failed run left no resources.

When no authorized, available target exists, **live checks remain NOT_TESTED**. If the
target has no eligible user nodes, Pending admission controllers or empty expected constraints,
resolve those environment blockers through the responsible operator before a meaningful run.
Do not change safeguards, exclusions, or scheduling onto reserved system capacity to make
this matrix pass. The harness does not activate permissions.

## Read the evidence

Every output directory contains `report.json`, `results.md`, and four single-resource JSON
manifests per target. JSON is valid Kubernetes YAML input. The saved request is the minimal
controlled reproducer for a discrepancy; preserve it with the matching raw admission error
and target facts. The harness does not silently repair a failed case.

| Stage | What the report establishes |
| --- | --- |
| CA prediction | Raw supplied-tool findings. Negative rows compare their specific rule IDs; control rows summarize admission findings. Runtime prerequisites do not count as policy denial. |
| Server dry-run | Returned object, stdout/stderr, decision and request-to-response changes. Does not prove actual creation or scheduling. |
| Actual admission | Independent create response/errors/mutations when attempted. All reported Gatekeeper constraint reasons are retained; mixed expected and unrelated reasons require review regardless of order. Unrelated policy, quota, caller access and transport errors remain separate. |
| Runtime | Supplied CA verifier's rollout/HTTP result, Deployment UID/revision, current owned ReplicaSets/Pods and actual image IDs. Missing evidence cannot pass. |
| HTTP | Actual 2xx status via a Pod port-forward for each supplied path. No ingress, Service routing, body assertion or application transaction is implied. |
| Persistence / workload identity | Always `NOT_TESTED` in this lane. EmptyDir and `automountServiceAccountToken: false` do not exercise either. |

`NO_KNOWN_DENIAL` means the checked rules predict no denial, not that every live policy
is covered. `UNKNOWN` is never a successful comparison. Other-policy denials require review
even if some offline rule also failed. Request-to-response differences include Kubernetes
defaulting as well as webhooks; a difference alone does not identify which mutator caused it.
Raw returned objects retain metadata even where routine server metadata is omitted from the diff.

The runtime verifier must report readiness, the same revision, and HTTP 2xx. The harness also
requires current Pods owned through the created Deployment's current-revision ReplicaSet,
the intended image reference and a recorded SHA-256 image ID. A multi-platform manifest digest
can differ from the selected platform's running image digest; both references are retained.
The merged verifier port-forwards to a named Pod and rechecks its ownership and rollout
after the request. For every endpoint, the harness matches the reported path, port, Deployment
UID/revision, Pod name/UID and ReplicaSet UID against the request and current snapshot.
Missing or mismatched identity cannot pass. Read `verification[].value.httpCheck` for each
endpoint; `httpPodUid` summarizes a single matching Pod only when all endpoints agree.
Image IDs are observed from container status separately, not measured by the HTTP request.
Do not equate admission success with image pull, scheduling, startup, or application success.

Exit codes: `0` means offline tool calls completed, or the live checked comparisons/runtime/
cleanup completed; `1` means live discrepancies, missing runtime evidence or cleanup failures;
`2` means input/tool prerequisites are missing. None is a blanket migration-readiness guarantee.
Unknown SKU/assignment evidence still prevents a verified claim about that target's profile.
