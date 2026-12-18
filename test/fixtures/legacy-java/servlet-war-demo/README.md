# Java 8 servlet/JSP WAR control

This stateless fixture provides **pre-Jakarta** coverage for the opt-in
[AKS conformance matrix](../../../aks-live/README.md). It uses Java 8,
`javax.servlet-api` 4.0.1, a Maven WAR (`target/demo.war`), and external Tomcat 9.
It does not replace the Jakarta/Tomcat 11 application pilot in #857/#860.

```text
pom.xml + servlet + JSP -> Maven WAR -> Tomcat 9 image
  -> operator-verified image digest -> opt-in admission matrix -> rollout/HTTP evidence
```

The Dockerfile and application source reuse the earlier local WAR demo reference.
Base images are pinned to its recorded digests. This lane has not rebuilt them or
run Docker; prior results are not fresh evidence for a new build or target.

## Application contract

- `GET /demo/health`: HTTP 200, text containing `ca-war-demo:UP`.
- `GET /demo/`: HTTP 200, JSP containing `CA legacy WAR demo`.
- `DEMO_MESSAGE` supplies optional external configuration.
- UID/GID 10001, read-only root filesystem, writable emptyDir mounts for `/tmp`
  and Tomcat `temp`, `work`, and `logs`. JSP compilation exercises `work`.
- No database, durable storage, workload identity, external Service, or ingress.

## Operator preparation

When separately authorized to build and publish an image, build for `linux/amd64`
using the reference Dockerfile, test both routes under the manifest's user/filesystem
settings, and record the actual registry digest. Capture source revision, local changes,
build command/result, image OS/architecture and both HTTP body assertions in an
operator-owned JSON file for `--application-evidence`.

Keep existing registry authorization and image-pull prerequisites intact. The harness
does not build images, repair policies, or grant access. The old analyzer's Maven WAR
limitations are a separate product concern; this fixture does not import candidate
WAR-analysis changes.

Use the conformance runbook's command with:

```text
--fixture test/fixtures/legacy-java/servlet-war-demo/manifests/control.json
--image YOUR_REGISTRY/servlet-war@sha256:YOUR_VERIFIED_DIGEST
--disallowed-image YOUR_REGISTRY/servlet-war:latest
--http-path /demo/health
--http-path /demo/
--application-evidence /absolute/path/war-build-evidence.json
```

The manifest namespace is `ca-conformance`. Explicitly edit an operator-owned copy
if using another namespace. Generated negative cases change only the image reference
or remove readiness/liveness probes, with unique names for safe cleanup. They remain
scheduling-gated. Only the control Deployment runs the application.

The CA verifier's HTTP status checks do not assert body contents. Keep the separately
observed servlet/JSP body results distinct. Persistence, identity, migration of a real
business application, and VS Code/Copilot behavior remain untested by this fixture.
