import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { spawn } from 'node:child_process';
import { checkPodHttp } from '../../../src/tools/verify-deploy/http-check';

jest.mock('node:child_process', () => ({ spawn: jest.fn() }));

describe('pod HTTP verification', () => {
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
        kill: jest.fn(),
      });
      jest.mocked(spawn).mockReturnValueOnce(forward as unknown as ReturnType<typeof spawn>);
      const result = await checkPodHttp('ctx', 'prod', 'app', { port: 8080, path: '/version' });
      expect(result).toMatchObject({ statusCode, status: statusCode === 204 ? 'pass' : 'fail' });
      expect(paths).toEqual(['/version']);
      expect(spawn).toHaveBeenCalledWith(
        'kubectl',
        [
          '--context=ctx',
          '--namespace=prod',
          'port-forward',
          '--address=127.0.0.1',
          'deployment/app',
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

  it.each(['https://outside.test/', '//outside.test/', '/\\outside.test', '/v\r\nHeader: value'])(
    'rejects invalid path %j before starting a forward',
    async (path) => {
      expect(await checkPodHttp('ctx', 'prod', 'app', { port: 8080, path })).toMatchObject({
        status: 'not-tested',
      });
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  it('distinguishes inability to establish the port-forward from a failed HTTP check', async () => {
    const forward = Object.assign(new EventEmitter(), {
      stdout: Readable.from([]),
      kill: jest.fn(),
    });
    jest.mocked(spawn).mockReturnValueOnce(forward as unknown as ReturnType<typeof spawn>);
    const result = checkPodHttp('ctx', 'prod', 'app', { port: 8080, path: '/version' });
    forward.emit('close', 1);
    expect(await result).toMatchObject({ status: 'not-tested' });
    expect(jest.mocked(spawn).mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
  });
});
