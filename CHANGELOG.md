# Change Log

## [1.6.0]

- Add `validate-github-workflow` tool and SHA-pin generated GitHub Actions (#740)
- Add agent evaluation framework and pipeline improvements (#714, #718, #728, #729, #730, #731, #732, #733, #739, #742)
- Upgrade AI SDK to v7 and refresh runtime, development, and security dependencies (#793, #802)
- Pin repository GitHub Actions to full commit SHAs and group Dependabot updates with a 7-day cooldown (#769, #780, #796)
- Add Windows coverage to the test pipeline (#709)
- Make partner releases safe to retry: skip uploads when the published artifact is identical and reject conflicting uploads (#810)
- Use a registry-neutral npm lockfile and dependency versions available through the build proxy (#810, #825)
- Automatically close inactive issues and pull requests after a warning (#805)
- Write package lifecycle logs to stderr to preserve machine-readable npm output (#722)
- Stabilize scan-image integration tests against vulnerability database changes (#723)
- Refresh dependencies and GitHub Actions, including security updates for `brace-expansion`, `fast-uri`, and `js-yaml` (#704, #707, #726, #735, #748, #764, #767, #779, #804, #808, #809, #812, #817, #818, #820, #821, #822, #824)

## [1.5.1-dev.1]

- test partner release pipeline

## [1.5.0]

- Add GitHub Actions workflow generation tool (#687)
- refactor prepare-cluster to return advisory ClusterPlan instead of executing (#695)
- dependency updates (#682, #708, #711, #712)

## [1.4.1]

- add chat skills for VS Code (via GitHub Copilot) (#685)
- add Helm chart structure and templating knowledge pack (#646)
- add database detection + AKS workload identity support (#630)
- add AKS-loop pre-deployment checks (#664)
- add static redirect pages for VS Code MCP install links (#668, #669)
- treat scanType "all" as vulnerability scan (#665)
- add attribution labels and annotations to generated K8s manifests (#659)
- dependency updates (#656, #657, #658, #662, #663, #666, #667, #672, #673, #674, #676, #677, #679, #680, #681, #683)

## [1.4.0]

- convert MCP prompts (kind-loop, aks-loop, create-containerization-policy) to workflow tools for collapsed output in chat (#631)
- add context support to scan-image tool (#628)
- restructure policy discovery to 4-tier model with XDG and git-root support (#631)
- add GitHub Pages documentation site (#624)
- add GitHub Action ref validation with CI and husky pre-commit (#629)
- dependency updates (#634, #648, #635, #641, #632, #645, #639, #642, #643, #644, #640, #623)

## [1.3.2]

- add MCP prompts for local Kind and AKS loop
- add install badges in README for VSCode and VSCode Insiders Marketplace

## [1.3.1]

- fix: sync mcpName casing to match MCP Registry namespace (Azure, not azure) (#608)

## [1.3.0]

- add vulnerability remediation recommendations to scan-image tool output (#587)
- convert build-image to context providing tool (#571)
- broaden socket auto-detection for Rancher, OrbStack, Podman, and DOCKER_HOST (#602)
- mcp registry publish support (#605)
- dependency updates (#591, #592, #593, #596, #598, #599, #601)

## [1.2.0]

- export tool constants separately from implementation (#581)
- add embedded knowledge pack exports (#579)
- dependency updates: @modelcontextprotocol/sdk, @isaacs/brace-expansion, and GitHub Actions workflows (#580, #578, #575, #576, #582, #584, #585, #586)


## [1.2.0-dev.1]

- export tool constants separately from implementation (#581)
- add embedded knowledge pack exports (#579)
- dependency updates: @modelcontextprotocol/sdk, @isaacs/brace-expansion, and GitHub Actions workflows (#580, #578, #575, #576, #582, #584, #585, #586)

## [1.1.0]

- add new `osv` parser for scan-image tool that has no CLI dependencies
- bug fix for windows docker named pipe socket connection
- update description of `analyze-repo` tool
- add policy integration test for `fix-dockerfile` tool
- show progress notifications during docker build operations
- dependency updates
- remove "additionalProperties" field from generated vscode package.json
- fix scan-image tool schema to use 'grype'/'snyk' values
- bump @modelcontextprotocol/sdk from 1.24.1 to 1.25.2 to address high severity [CVE-2026-0621](https://github.com/advisories/GHSA-8r9q-7v3j-jr4g)
- VSCode integration
- Separate mcp sdk from base tools

## [1.1.0-dev.4]

- add new `osv` parser for scan-image tool that has no CLI dependencies
- bug fix for windows docker named pipe socket connection

## [1.1.0-dev.3]

- update description of `analyze-repo` tool
- add policy integration test for `fix-dockerfile` tool
- show progress notifications during docker build operations
- dependency updates

## [1.1.0-dev.2]

- remove "additionalProperties" field from generated vscode package.json
- fix scan-image tool schema to use 'grype'/'snyk' values
- bump @modelcontextprotocol/sdk from 1.24.1 to 1.25.2 

## [1.1.0-dev.1]

- VSCode integration
- Separate mcp sdk from base tools

## [1.0.2]

- Upgraded modelcontextprotocol/sdk to v1.24.1 to address high CVE [GHSA-w48q-cv73-mx4w](https://github.com/advisories/GHSA-w48q-cv73-mx4w)

## [1.0.1]

- Enhanced output format options
- Improved policy management features
- Added support for cross-platform Docker builds
- Fixed bugs related to local registry validation
- Fixed bugs loading built-in knowledge packs

## [1.0.1-dev.6]

- Dev Release with bug fixes, local registry validation, cross-platform docker build support, and .dockerignore file parsing

## [1.0.1-dev.5]

- Dev Release improved telemetry

## [1.0.1-dev.4]

- Dev Release with updated tool output formatting

## [1.0.1-dev.3]

- Dev Release with updated tool contracts

## [1.0.1-dev.2]

- Dev Release with doc and dep updates

## [1.0.1-dev.1]

- Dev Release with updated output formatting and policy updates

## [1.0.0]

- Initial release
