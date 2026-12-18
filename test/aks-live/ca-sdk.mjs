// Invoke only the supplied CA build. This adapter contains no validation rules.
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const emit = (result) => process.stdout.write(`CA_SDK_RESULT ${JSON.stringify(result)}\n`);

try {
  const sdk = await import(pathToFileURL(resolve(process.argv[2])).href);
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const request = JSON.parse(input);
  const capabilities = {
    validator: typeof sdk.validateDeploymentArtifacts === 'function',
    verifier:
      typeof sdk.verifyDeploy === 'function' &&
      Boolean(sdk.tools?.verifyDeploy?.schema?.shape?.httpEndpoint),
  };
  let result;
  if (request.operation === 'capabilities') {
    result = { ok: true, value: capabilities };
  } else if (request.operation === 'validate' && capabilities.validator) {
    result = await sdk.validateDeploymentArtifacts(request.input);
  } else if (request.operation === 'verify' && capabilities.verifier) {
    result = await sdk.verifyDeploy(request.input);
  } else {
    throw new Error('Compatible CA artifact required: validator #855 and HTTP verifier #851.');
  }
  emit(result);
} catch (error) {
  emit({ ok: false, error: String(error) });
  process.exitCode = 1;
}
