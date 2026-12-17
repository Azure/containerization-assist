# Paired AKS workload compatibility eval

Run the same Pod and one-defect variants against **existing** AKS Automatic and Standard clusters. This deterministic fixture isolates Kubernetes behavior from model output. It mirrors the local container benchmark's write → replace → read contract, using Python's HTTP server rather than a generated application. It needs no model, Docker build, image push, cluster creation or policy changes.

## Offline

```sh
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s test/aks-live -v
```

These tests use fake CLI responses; they do not establish live compatibility.

## Opt in to a live run

Use Python 3, `az` (including `az aks safeguards list`), `kubectl` and `kubelogin`. Log in to the subscription containing both clusters. Supply existing dedicated workload namespaces; do not use system namespaces. The operator needs cluster and safeguards read access, AKS user credentials, read access to namespaces, events and StorageClasses, and namespace access to create/get/watch/delete Pods and PVCs, exec into Pods, and GET the Pod HTTP proxy. The nodes must be able to pull the same Linux Python image on both targets. Prefer the same immutable multi-platform digest (`--image registry/repo@sha256:...`). A matching Azure Disk CSI StorageClass with `Delete` reclaim policy must exist on each target (`--storage-class`, default `managed-csi`). The runtime check **will allocate a billable disk** and may cause node provisioning.

```sh
python3 test/aks-live/evaluate.py --live \
  --automatic "$AUTO_RG" "$AUTO_CLUSTER" "$AUTO_NS" \
  --standard "$STD_RG" "$STD_CLUSTER" "$STD_NS" --standard-profile off \
  --out automatic-vs-standard.json
```

Run again with `--standard-profile enforce` and a Standard cluster already configured with equivalent enforced safeguards. For an already excluded Automatic namespace, add `--excluded-namespace "$AUTO_EXCLUDED_NS"`. `warn` is supported on Standard; warnings are retained. The runner checks `sku.name` (`Automatic` or `Base`, independent of billing tier), provisioning state, safeguards level and namespace exclusions, and reads namespace labels through cluster-specific temporary kubeconfigs. Both targets must pass preflight before any workload is created. Other admission policies and namespace Pod Security labels can still cause discrepancies. See [Deployment Safeguards](https://learn.microsoft.com/azure/aks/deployment-safeguards) for defaults and scope.

| Check | Evidence and interpretation |
| --- | --- |
| Admission | A versioned, probed non-root Pod is the control. Only the image tag or the probes change in each negative. All three are scheduling-gated, submitted first with server dry-run and then with `create`; an admitted negative is deleted without being scheduled. Both responses must match the namespace profile. Only a Gatekeeper rejection with the documented reason for that case counts as an expected denial. Other denials, including unrecognized wording, remain errors with stderr attached. An unexpected admission is a discrepancy; admission alone does not prove compliance. |
| HTTP | An ungated control Pod must become Ready within 10 minutes. The test writes a fresh marker and retrieves its exact value over HTTP via the API server's Pod proxy. This does not test Service routing, ingress or public connectivity. |
| Persistence | The first Pod is deleted. A new Pod with a different UID mounts the same claim and must serve the original marker. This tests single-claim remount, not disaster recovery. |
| Identity (optional) | Pass `--service-account NAME` only if a federated ServiceAccount of that name already exists in **each** namespace and has a matching issuer/subject/audience. The labeled Pod uses the injected assertion to request a public-cloud ARM access token from Entra. No assertions or token values are printed. A successful exchange does not test managed service authorization, SQL connectivity or app SDK integration. Without the option, exchange is `not-tested`. |

`--out` must be a new file. Exit 0 requires all requested comparisons and runtime checks to succeed on all targets, including cleanup. The JSON includes target facts, requests, returned objects, warnings/denials, runtime Pod status (including image IDs), UIDs, events and cleanup errors. After a readiness failure, the runner collects the Pod object before deletion; if that read fails, `podStatusErrors` records why and the target error retains the readiness failure. A target with a preflight error or failed control has no runtime result. Review metadata, addresses, admission-injected fields and events before sharing evidence. No tenant-wide policy inventory or exact Azure Policy definition versions are inferred.

The runner uses unique names and deletes its Pods and PVC without deleting namespaces or changing cluster settings. If interrupted or a create request times out with an unknown outcome, inspect the names printed at startup in the specified namespaces and check disk reclamation. This corpus does not certify applications or measure agent success rates.
