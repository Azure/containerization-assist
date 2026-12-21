# Catalyst pilot: eShopOnWeb and Spring Framework PetClinic

Both pinned applications served their seeded data from local Linux/amd64 containers. Neither checkout needed source edits or a framework retarget. This is the application lane of [#857](https://github.com/Azure/containerization-assist/issues/857); the manifests are optional handoff artifacts, not results from an AKS deployment.

| Source | Local request | Observed result |
| --- | --- | --- |
| [eShopOnWeb](https://github.com/dotnet-architecture/eShopOnWeb/tree/3bf14540255c28a6929bc3bad8b65ffc83d832d0) | `GET /` | HTTP 200; catalog rows included `.NET Bot Black Sweatshirt` and `Prism White T-Shirt`. |
| [Spring Framework PetClinic](https://github.com/spring-petclinic/spring-framework-petclinic/tree/72f5a82ffe255d0068316ac836f0f14f6322ae53) | `GET /owners?lastName=Davis` | HTTP 200; `Betty Davis` linked to `/owners/2`, `Harold Davis` to `/owners/4`. |
| Same PetClinic container | `GET /owners/2` | HTTP 200; `Betty Davis`, `638 Cardinal Ave.`, pet `Basil`. |

## Reproduce locally

From the Containerization Assist repository root, use Bash, Git, curl and a local Linux/amd64 Docker Engine with BuildKit. First builds need access to the registries and dependency/archive URLs in the Dockerfiles and pinned projects. The pilot host ran Ubuntu 24.04 x86_64, Docker Engine 29.1.3 and Buildx 0.30.1. No host JDK, Maven or .NET SDK was installed. On that host the default Docker socket denied the login user, and local `sudo -n docker version` succeeded under existing sudo permissions. Run the Docker steps and check script with your authorized Docker access.

```bash
pilot="$PWD/docs/examples/pilot-857"
sources=$(mktemp -d)
git clone --no-checkout https://github.com/dotnet-architecture/eShopOnWeb "$sources/eshop"
git -C "$sources/eshop" checkout --detach 3bf14540255c28a6929bc3bad8b65ffc83d832d0
git clone --no-checkout https://github.com/spring-petclinic/spring-framework-petclinic "$sources/petclinic"
git -C "$sources/petclinic" checkout --detach 72f5a82ffe255d0068316ac836f0f14f6322ae53
```

### eShopOnWeb

```bash
docker build --check --platform linux/amd64 -f "$pilot/eshop/Dockerfile" "$sources/eshop"
docker build --platform linux/amd64 -t pilot857/eshop:3bf1454 -f "$pilot/eshop/Dockerfile" "$sources/eshop"
bash "$pilot/check.sh" eshop
docker image inspect pilot857/eshop:3bf1454 --format '{{.Id}}'
```

- **As-is target:** `src/Web/Web.csproj` targets `netcoreapp2.0`, specifies runtime `2.0.0` and references `Microsoft.AspNetCore.All` `2.0.0`. `Program.cs` uses Kestrel on port 5106. `Startup.cs` selects EF Core in-memory Catalog and Identity stores and seeds them. The LocalDB connection strings in appsettings are inactive.
- **Build and runtime:** the suggested `mcr.microsoft.com/dotnet/sdk:2.0` tag was unavailable. An initial archived SDK attempt stopped at `libunwind.so.8: cannot open shared object file`. The working recipe uses SDK 2.1.818 to publish `Web.dll` for **netcoreapp2.0**, includes ASP.NET packages in the publish output, and adds a checksum-pinned Debian `libunwind8` to the Stretch runtime dependencies. The Microsoft runtime archive's SHA-512 is from the [.NET 2.0 release metadata](https://dotnetcli.blob.core.windows.net/dotnet/release-metadata/2.0/releases.json). `/dotnet/dotnet --info` reported **2.0.9**, a patch in the same runtime line. Publish emitted `NETSDK1059` for obsolete CLI tool references. No project files were changed.
- **Local image ID:** `sha256:60a70c20317297f890203346753f25cef2b6d5090f2d2d7f4bfc4384fbf33195`.
- **Support decision:** ASP.NET Core 2.0 and this archived OS/toolchain are unsupported. This image reproduces the pin for a loopback experiment. Even in Production, [`Startup.cs`](https://github.com/dotnet-architecture/eShopOnWeb/blob/3bf14540255c28a6929bc3bad8b65ffc83d832d0/src/Web/Startup.cs#L157-L170) creates a demo account with a fixed, publicly known password. A supported deployment would require removing that seeded credential, an approved migration to a supported .NET release, updated packages and new behavior checks. No such migration was performed. This fixture does not exercise Windows-only .NET Framework or IIS.

### Spring Framework PetClinic

```bash
docker build --check --platform linux/amd64 -f "$pilot/petclinic/Dockerfile" "$sources/petclinic"
docker build --platform linux/amd64 -t pilot857/petclinic:72f5a82 -f "$pilot/petclinic/Dockerfile" "$sources/petclinic"
bash "$pilot/check.sh" petclinic
docker image inspect pilot857/petclinic:72f5a82 --format '{{.Id}}'
```

- **As-is target:** `pom.xml` specifies Java 17, Spring Framework 7.1.0, `war` packaging, provided Jakarta Servlet API 6.1 and the default H2 profile. The sample's own container configuration uses Tomcat 11/JRE 21 with the application at the root context.
- **Build and runtime:** Maven Wrapper 3.3.4 invoked Maven 3.10.2 to package `target/petclinic.war` with JDK 17; the image copies its exploded directory into `webapps/ROOT`. Maven tests were skipped during packaging; the HTTP checks above ran against the image. `catalina.sh version` reported Tomcat **11.0.30**, Eclipse Adoptium JVM **21.0.13.1+2-LTS**, amd64. The runtime log reported `jdbc:h2:mem:petclinic`, database version 2.5.252. No Spring Boot launcher or servlet namespace migration was needed.
- **Local image ID:** `sha256:5d208fb8c1f4bbeb65e6d71d6d1d8a1b48e9da4130fcd34e1f023474bfa8fa4a`.

The checks use an ephemeral loopback port, verify HTML content, and remove their container on exit. Neither application establishes persistence across restarts. Image IDs identify this run; the tags are local and were not pushed. The external Dockerfiles copy only the needed source inputs, and all restore/publish/package outputs stay inside the build. `git status --porcelain` was empty in both pinned checkouts after the builds.

## Containerization Assist baseline and manifest handoff

[CA main `3e47e7db8892458ba88a1f0464533098c6f53bb4`](https://github.com/Azure/containerization-assist/commit/3e47e7db8892458ba88a1f0464533098c6f53bb4) (1.6.0) passed `npm ci --no-audit` and `npm run build`, including ESM and CJS. Its SDK `analyzeRepo` reported six .NET modules and one Java project respectively. `generateDockerfile` and `generateK8sManifests` returned plans for each app, with `environment: development`, `targetPlatform: linux/amd64`, the Web module or PetClinic root, and manifest ports 5106/8080. The Dockerfiles and manifests here implement those plans using the verified source entry points and dependencies. A generic JDK image alone cannot host this WAR.

[`eshop/kubernetes.yaml`](eshop/kubernetes.yaml) and [`petclinic/kubernetes.yaml`](petclinic/kubernetes.yaml) contain concrete single-replica Deployments and internal ClusterIP Services. Both Dockerfiles passed `docker build --check`; all four Kubernetes objects validated against the [strict Kubernetes v1.32.0 JSON schemas](https://github.com/yannh/kubernetes-json-schema/tree/d1c4696e4196b30341bd6831f1eaead0585ce936/v1.32.0-standalone-strict). The manifests were not applied or tested for cluster admission.

For a local cluster, load each image under the exact tag in its Deployment on every eligible node. Both Deployments set `imagePullPolicy: Never`: if the tag is missing, the Pod cannot start and Kubernetes will not pull a substitute. For an authorized remote deployment, first resolve the eShop support and demo-account constraints above if using that app. Publish the approved image to a registry the cluster can access, set `image` to its fully qualified digest reference, and change `imagePullPolicy` to `IfNotPresent` so nodes can pull it.

**Coverage gaps:** use a true .NET Framework/IIS Windows Standard fixture for Windows behavior, and a pre-Jakarta `javax.servlet` WAR for legacy servlet compatibility. Neither source build demonstrates source-less IIS capture or a complete migration replacement. Skill packaging and identity guidance are tracked separately in [#846](https://github.com/Azure/containerization-assist/issues/846) and [#849](https://github.com/Azure/containerization-assist/issues/849).
