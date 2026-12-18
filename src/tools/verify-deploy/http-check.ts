import { spawn } from 'node:child_process';
import { get } from 'node:http';
import { createInterface } from 'node:readline';
import { DEFAULT_TIMEOUTS } from '@/config/constants';
import { extractErrorMessage } from '@/lib/errors';
import type { KubernetesClient } from '@/infra/kubernetes/client';
import { httpEndpointSchema, type VerifyDeployParams } from './schema';

const MAX_STDERR_BYTES = 2048;

export interface HttpCheck {
  status: 'pass' | 'fail' | 'not-tested';
  message: string;
  statusCode?: number;
  port?: number;
  path?: string;
  podName?: string;
  podUid?: string;
  replicaSetUid?: string;
}

export async function checkPodHttp(
  context: KubernetesClient['portForwardContext'],
  namespace: string,
  podName: string,
  endpoint: NonNullable<VerifyDeployParams['httpEndpoint']>,
  callerSignal?: AbortSignal,
): Promise<HttpCheck> {
  callerSignal?.throwIfAborted();
  const parsed = httpEndpointSchema.safeParse(endpoint);
  if (!parsed.success)
    return { status: 'not-tested', message: 'Invalid application port or path.' };

  const { port, path } = parsed.data;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUTS.healthCheck);
  const signal = callerSignal
    ? AbortSignal.any([controller.signal, callerSignal])
    : controller.signal;
  const forward = spawn(
    'kubectl',
    [
      `--context=${context.name}`,
      `--server=${context.server}`,
      `--namespace=${namespace}`,
      'port-forward',
      '--address=127.0.0.1',
      `pod/${podName}`,
      `:${port}`,
    ],
    { stdio: ['ignore', 'pipe', 'pipe'], signal },
  );
  const closed = new Promise<void>((resolve) => forward.once('close', () => resolve()));
  // Drain all stderr so kubectl cannot block on a full pipe; retain only a bounded prefix.
  const stderr = Buffer.alloc(MAX_STDERR_BYTES);
  let retained = 0;
  let truncated = false;
  forward.stderr.on('data', (chunk: Buffer) => {
    const copied = chunk.copy(stderr, retained);
    retained += copied;
    if (copied < chunk.length) truncated = true;
  });
  const lines = createInterface({ input: forward.stdout });
  let attempted = false;
  try {
    const statusCode = await new Promise<number>((resolve, reject) => {
      forward.once('error', reject);
      forward.once('close', (code, exitSignal) => {
        const reason = exitSignal ? `signal ${exitSignal}` : `code ${code}`;
        const detail = stderr.toString('utf8', 0, retained).trim();
        let message = `kubectl port-forward exited with ${reason}`;
        if (detail) message += `: ${detail}`;
        if (truncated) message += ' [stderr truncated]';
        reject(new Error(message));
      });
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
    callerSignal?.throwIfAborted();
    return {
      status: attempted ? 'fail' : 'not-tested',
      port,
      path,
      message: `Pod port-forward ${attempted ? 'GET failed' : 'unavailable; HTTP not tested'}: ${extractErrorMessage(error)}`,
    };
  } finally {
    clearTimeout(timer);
    lines.close();
    forward.stdout.destroy();
    forward.stderr.destroy();
    controller.abort(); // Close both the tunnel and any pending HTTP request.
    const forceKill = setTimeout(() => forward.kill('SIGKILL'), 500);
    try {
      await closed;
    } finally {
      clearTimeout(forceKill);
    }
  }
}
