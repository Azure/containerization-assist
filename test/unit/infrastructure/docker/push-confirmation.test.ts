import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import Docker from 'dockerode';
import { PassThrough, Readable } from 'node:stream';
import pino from 'pino';
import { createDockerClient } from '@/infra/docker/client';

jest.unmock('@/infra/docker/client');
jest.mock('dockerode');

interface PushEvent {
  id?: string;
  status?: string;
  error?: string;
  errorDetail?: { message: string };
  aux?: { Digest: string; Size?: number };
}

const digest = `sha256:${'a'.repeat(64)}`;
const push = jest.fn<() => Promise<object>>();
const inspect = jest.fn<() => Promise<object>>();
const getImage = jest.fn(() => ({ push, inspect }));
let events: PushEvent[];
let completionError: Error | null;

function client() {
  return createDockerClient(pino({ level: 'silent' }), { socketPath: '/test/docker.sock' });
}

beforeEach(() => {
  events = [];
  completionError = null;
  push.mockReset().mockImplementation(async () =>
    Readable.from(
      (async function* () {
        // Docker writes CRLF-delimited JSON; network chunks need not align with records.
        const body = events.map((event) => JSON.stringify(event) + '\r\n').join('');
        yield Buffer.from(body.slice(0, 7));
        yield Buffer.from(body.slice(7));
        if (completionError) throw completionError;
      })(),
    ),
  );
  inspect.mockReset().mockResolvedValue({
    Id: 'sha256:local-image',
    RepoDigests: ['registry.example/app@sha256:old-digest'],
  });
  const RealDocker = jest.requireActual<typeof Docker>('dockerode');
  jest.mocked(Docker).mockImplementation(
    () =>
      ({
        getImage,
        modem: new RealDocker({ socketPath: '/test/docker.sock' }).modem,
      }) as unknown as Docker,
  );
});

describe('registry push confirmation', () => {
  it('preserves password authentication and returns the server auxiliary digest', async () => {
    events = [{ aux: { Digest: digest, Size: 856 } }];
    const auth = {
      username: '<token>',
      password: 'test-password',
      serveraddress: 'registry.example',
    };

    const result = await client().pushImage('registry.example/app', 'v1', auth);

    expect(result).toMatchObject({ ok: true, value: { digest, size: 856 } });
    expect(getImage).toHaveBeenCalledWith('registry.example/app:v1');
    expect(push).toHaveBeenCalledWith({ authconfig: auth });
  });

  it('uses the identitytoken field for credential-helper token credentials', async () => {
    events = [{ aux: { Digest: digest } }];

    const result = await client().pushImage('registry.example/app', 'v1', {
      identitytoken: 'test-identity-token',
      serveraddress: 'https://registry.example',
    });

    expect(result.ok).toBe(true);
    expect(push).toHaveBeenCalledWith({
      authconfig: {
        identitytoken: 'test-identity-token',
        serveraddress: 'https://registry.example',
      },
    });
  });

  it('accepts the final manifest digest status emitted by Docker 29', async () => {
    events = [{ status: `v1: digest: ${digest} size: 856` }];

    const result = await client().pushImage('registry.example/app', 'v1');

    expect(result).toMatchObject({ ok: true, value: { digest, size: 856 } });
    expect(inspect).not.toHaveBeenCalled();
  });

  it('rejects terminal authentication errors even if a digest was reported earlier', async () => {
    events = [
      { aux: { Digest: digest } },
      { errorDetail: { message: 'unauthorized: authentication required' } },
    ];

    const result = await client().pushImage('registry.example/app', 'v1');

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('authentication');
  });

  it('does not use a local digest as proof of publication when the stream has none', async () => {
    events = [
      { status: 'The push refers to repository [registry.example/app]' },
      { id: '36a91d2e7fb1', status: 'Layer already exists' },
      { id: 'bea81c037472', status: 'Pushed' },
    ];
    const result = await client().pushImage('registry.example/app', 'v1');

    expect(result).toMatchObject({
      ok: false,
      guidance: {
        details: {
          publication: 'unconfirmed',
          repository: 'registry.example/app',
          tag: 'v1',
        },
      },
    });
    expect(inspect).not.toHaveBeenCalled();
  });

  it('rejects a transport failure after receiving a digest', async () => {
    events = [{ aux: { Digest: digest } }];
    completionError = new Error('connection reset');

    const result = await client().pushImage('registry.example/app', 'v1');

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('connection reset');
  });

  it('rejects a premature close without an error event after receiving a digest', async () => {
    const stream = new PassThrough();
    push.mockResolvedValueOnce(stream);
    const result = client().pushImage('registry.example/app', 'v1');
    stream.write(JSON.stringify({ aux: { Digest: digest } }) + '\r\n');
    setImmediate(() => stream.destroy());

    expect(await result).toMatchObject({
      ok: false,
      error: expect.stringContaining('closed before completion'),
    });
  });
});
