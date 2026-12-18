import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough, Readable } from 'node:stream';
import { spawn } from 'node:child_process';
import { checkPodHttp } from '../../../src/tools/verify-deploy/http-check';

jest.mock('node:child_process', () => ({ spawn: jest.fn() }));

describe('pod HTTP verification', () => {
  const context = { name: 'ctx', server: 'https://test.example' };
  it.each([204, 302, 503])('records HTTP %i without following redirects', async (statusCode) => {
    const paths: string[] = [];
    const server = createServer((req, res) => {
      paths.push(req.url!);
      res.writeHead(statusCode, { location: '/elsewhere' }).end();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const { port } = server.address() as AddressInfo;
      const forward = Object.assign(new EventEmitter(), {
        stdout: Readable.from([`Forwarding from 127.0.0.1:${port} -> 8080\n`]),
        stderr: Readable.from([]),
        kill: jest.fn(),
      });
      jest.mocked(spawn).mockReturnValueOnce(forward as unknown as ReturnType<typeof spawn>);
      const check = checkPodHttp(context, 'prod', 'app', { port: 8080, path: '/version' });
      jest
        .mocked(spawn)
        .mock.calls[0]?.[2]?.signal?.addEventListener('abort', () =>
          forward.emit('close', null, 'SIGTERM'),
        );
      const result = await check;
      expect(result).toMatchObject({ statusCode, status: statusCode === 204 ? 'pass' : 'fail' });
      expect(paths).toEqual(['/version']);
      expect(spawn).toHaveBeenCalledWith(
        'kubectl',
        [
          '--context=ctx',
          '--server=https://test.example',
          '--namespace=prod',
          'port-forward',
          '--address=127.0.0.1',
          'pod/app',
          ':8080',
        ],
        expect.any(Object),
      );
      expect(jest.mocked(spawn).mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
    } finally {
      server.close();
      await once(server, 'close');
    }
  });

  it('cancels a pending forward and waits for the child to exit', async () => {
    const actual = jest.requireActual<typeof import('node:child_process')>('node:child_process');
    jest
      .mocked(spawn)
      .mockImplementationOnce((_command, _args, options) =>
        actual.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options),
      );
    const controller = new AbortController();
    const check = checkPodHttp(
      context,
      'prod',
      'app',
      { port: 8080, path: '/' },
      controller.signal,
    );
    const child = jest.mocked(spawn).mock.results[0]!.value;
    await once(child, 'spawn');
    controller.abort(new Error('verification cancelled'));
    await expect(check).rejects.toThrow('verification cancelled');
    expect(child.signalCode).toBe('SIGTERM');
  });

  it.each(['https://outside.test/', '//outside.test/', '/\\outside.test', '/v\r\nHeader: value'])(
    'rejects invalid path %j before starting a forward',
    async (path) => {
      expect(await checkPodHttp(context, 'prod', 'app', { port: 8080, path })).toMatchObject({
        status: 'not-tested',
      });
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      chunks: ['error: ', 'Forbidden: cannot create pods/portforward\n'],
      code: 1,
      signal: null,
      diagnostic: 'code 1: error: Forbidden: cannot create pods/portforward',
    },
    { chunks: [' \n'], code: 17, signal: null, diagnostic: 'code 17' },
    { chunks: [], code: null, signal: 'SIGTERM', diagnostic: 'signal SIGTERM' },
    {
      chunks: ['x'.repeat(2047), 'xyz', 'discarded'],
      code: 1,
      signal: null,
      diagnostic: `code 1: ${'x'.repeat(2048)} [stderr truncated]`,
    },
  ])(
    'reports a bounded diagnostic for kubectl exit $code/$signal',
    async ({ chunks, code, signal, diagnostic }) => {
      const forward = Object.assign(new EventEmitter(), {
        stdout: Readable.from([]),
        stderr: new PassThrough(),
        kill: jest.fn(),
      });
      jest.mocked(spawn).mockReturnValueOnce(forward as unknown as ReturnType<typeof spawn>);
      const result = checkPodHttp(context, 'prod', 'app', { port: 8080, path: '/version' });
      for (const chunk of chunks) forward.stderr.write(chunk);
      forward.stderr.end();
      forward.emit('close', code, signal);
      expect(await result).toMatchObject({
        status: 'not-tested',
        message: `Pod port-forward unavailable; HTTP not tested: kubectl port-forward exited with ${diagnostic}`,
      });
      expect(jest.mocked(spawn).mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
    },
  );
});
