import { spawn } from 'node:child_process';
import { get } from 'node:http';
import { createInterface } from 'node:readline';
import { DEFAULT_TIMEOUTS } from '@/config/constants';
import { extractErrorMessage } from '@/lib/errors';
import { httpEndpointSchema, type VerifyDeployParams } from './schema';

export interface HttpCheck {
  status: 'pass' | 'fail' | 'not-tested';
  message: string;
  statusCode?: number;
  port?: number;
  path?: string;
}

export async function checkPodHttp(
  contextName: string,
  namespace: string,
  deployment: string,
  endpoint: NonNullable<VerifyDeployParams['httpEndpoint']>,
): Promise<HttpCheck> {
  const parsed = httpEndpointSchema.safeParse(endpoint);
  if (!parsed.success)
    return { status: 'not-tested', message: 'Invalid application port or path.' };

  const { port, path } = parsed.data;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUTS.healthCheck);
  const { signal } = controller;
  const forward = spawn(
    'kubectl',
    [
      `--context=${contextName}`,
      `--namespace=${namespace}`,
      'port-forward',
      '--address=127.0.0.1',
      `deployment/${deployment}`,
      `:${port}`,
    ],
    { stdio: ['ignore', 'pipe', 'ignore'], signal },
  );
  const lines = createInterface({ input: forward.stdout });
  let attempted = false;
  try {
    const statusCode = await new Promise<number>((resolve, reject) => {
      forward.once('error', reject);
      forward.once('close', () => reject(new Error('kubectl port-forward closed')));
      lines.on('line', (line: string) => {
        const match = /^Forwarding from 127\.0\.0\.1:(\d+) -> (\d+)$/.exec(line);
        if (attempted || !match || Number(match[2]) !== port || signal.aborted) return;
        attempted = true;
        // Separate host and path; node:http does not follow redirects. Read headers only.
        const req = get(
          { hostname: '127.0.0.1', port: Number(match[1]), path, agent: false, signal },
          (res) => {
            res.destroy();
            if (res.statusCode === undefined) reject(new Error('Missing HTTP status'));
            else resolve(res.statusCode);
          },
        );
        req.on('error', reject);
      });
    });
    return {
      status: statusCode >= 200 && statusCode < 300 ? 'pass' : 'fail',
      statusCode,
      path,
      port,
      message: `Pod port-forward GET ${path} on port ${port} returned HTTP ${statusCode}.`,
    };
  } catch (error) {
    return {
      status: attempted ? 'fail' : 'not-tested',
      port,
      path,
      message: `Pod port-forward ${attempted ? 'GET failed' : 'unavailable; HTTP not tested'}: ${extractErrorMessage(error)}`,
    };
  } finally {
    clearTimeout(timer);
    lines.close();
    controller.abort(); // Close both the tunnel and any pending HTTP request.
  }
}
