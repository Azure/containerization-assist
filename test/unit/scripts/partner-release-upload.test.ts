import { afterEach, describe, expect, it } from '@jest/globals';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';

const pipeline: {
  extends: {
    parameters: {
      stages: Array<{
        jobs: Array<{
          steps: Array<{
            task?: string;
            displayName?: string;
            inputs?: { inlineScript?: string; assets?: string; tagSource?: string; tag?: string };
          }>;
        }>;
      }>;
    };
  };
} = parse(readFileSync('.azure-pipelines/partner-release.yml', 'utf8'));
const steps = pipeline.extends.parameters.stages
  .flatMap((stage) => stage.jobs)
  .flatMap((job) => job.steps);
const uploadScript = steps.find(
  (step) => step.displayName === 'Upload tarball to partner drop storage',
)?.inputs?.inlineScript;
if (!uploadScript) {
  throw new Error('Missing partner drop upload script');
}

const mockAzureCli = `
az() {
  local command="$3"
  printf '%s\\n' "$command" >> "$AZ_CALL_LOG"
  case "$command" in
    exists)
      if [ "$BLOB_STATE" = lookup-failure ]; then
        echo "Storage lookup failed" >&2
        return 42
      elif [ "$BLOB_STATE" = unexpected-result ]; then
        printf 'unknown'
      elif [ "$BLOB_STATE" = missing ] || [ "$BLOB_STATE" = upload-failure ]; then
        printf 'false'
      else
        printf 'true'
      fi
      ;;
    download)
      if [ "$BLOB_STATE" = download-failure ]; then
        echo "Storage download failed" >&2
        return 42
      fi
      shift 3
      while [ "$#" -gt 0 ]; do
        if [ "$1" = --file ]; then
          cp "$EXISTING_BLOB" "$2"
          return
        fi
        shift
      done
      echo "Missing download destination" >&2
      return 2
      ;;
    upload)
      if [ "$BLOB_STATE" = upload-failure ]; then
        echo "Storage upload failed" >&2
        return 42
      fi
      ;;
    *)
      echo "Unexpected Azure CLI command" >&2
      return 2
      ;;
  esac
}
`;

describe('partner release upload', () => {
  const directories: string[] = [];

  it('creates the versioned GitHub release with the downloaded tarball attached', () => {
    expect(steps.find((step) => step.task === 'GitHubRelease@1')?.inputs).toEqual(
      expect.objectContaining({
        tagSource: 'userSpecifiedTag',
        tag: '$(PackageVersion)',
        assets: '$(Pipeline.Workspace)/partner-drop/$(TarballName)',
      }),
    );
  });

  afterEach(() => {
    for (const directory of directories.splice(0)) {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    { state: 'missing', status: 0, calls: ['exists', 'upload'] },
    { state: 'identical', status: 0, calls: ['exists', 'download'] },
    { state: 'different', status: 1, calls: ['exists', 'download'] },
    { state: 'lookup-failure', status: 42, calls: ['exists'] },
    { state: 'download-failure', status: 42, calls: ['exists', 'download'] },
    { state: 'upload-failure', status: 42, calls: ['exists', 'upload'] },
    { state: 'unexpected-result', status: 1, calls: ['exists'] },
  ])('handles $state without overwriting an existing drop', ({ state, status, calls }) => {
    const directory = mkdtempSync(join(tmpdir(), 'ca-partner-upload-'));
    directories.push(directory);
    const tarball = join(directory, 'artifact.tgz');
    const existingBlob = join(directory, 'existing.tgz');
    const callLog = join(directory, 'calls');
    writeFileSync(tarball, 'pipeline artifact');
    writeFileSync(existingBlob, state === 'different' ? 'different artifact' : 'pipeline artifact');
    const script = uploadScript
      .replaceAll('$(StorageAccountName)', 'storage')
      .replaceAll('$(PartnerDropFolder)', 'containerization-assist')
      .replaceAll('$(Language)', 'js')
      .replaceAll('$(PackageVersion)', '1.0.0')
      .replaceAll('$(Pipeline.Workspace)/partner-drop/$(TarballName)', tarball)
      .replaceAll('$(TarballName)', 'artifact.tgz');
    const result = spawnSync('bash', ['-c', `${mockAzureCli}\n${script}`], {
      encoding: 'utf8',
      env: {
        ...process.env,
        BLOB_STATE: state,
        EXISTING_BLOB: existingBlob,
        AZ_CALL_LOG: callLog,
      },
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(status);
    expect(readFileSync(callLog, 'utf8').trim().split('\n')).toEqual(calls);
    if (state === 'identical') {
      expect(result.stdout).toContain('continuing without upload');
    } else if (state === 'different') {
      expect(result.stdout).toContain('refusing to overwrite');
    } else if (state.endsWith('-failure')) {
      expect(result.stderr).toContain('failed');
    }
  });
});
