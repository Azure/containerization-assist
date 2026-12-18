import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import Docker from 'dockerode';
import pino from 'pino';
import { createDockerClient } from '@/infra/docker/client';

jest.unmock('@/infra/docker/client');
jest.mock('dockerode');

interface PushEvent {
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
  push.mockReset().mockResolvedValue({});
  inspect.mockReset().mockResolvedValue({
    Id: 'sha256:local-image',
    RepoDigests: ['registry.example/app@sha256:old-digest'],
  });
  jest.mocked(Docker).mockImplementation(
    () =>
      ({
        getImage,
        modem: {
          followProgress(
            _stream: unknown,
            done: (error: Error | null) => void,
            progress: (event: PushEvent) => void,
          ) {
            events.forEach(progress);
            done(completionError);
          },
        },
      }) as unknown as Docker,
  );
});

describe('registry push confirmation', () => {
  it('preserves password authentication and returns the server auxiliary digest', async () => {
    events = [{ aux: { Digest: digest, Size: 856 } }];
    const auth = { username: 'user', password: 'test-password', serveraddress: 'registry.example' };

    const result = await client().pushImage('registry.example/app', 'v1', auth);

    expect(result).toMatchObject({ ok: true, value: { digest, size: 856 } });
    expect(getImage).toHaveBeenCalledWith('registry.example/app:v1');
    expect(push).toHaveBeenCalledWith({ authconfig: auth });
  });

  it('uses the identitytoken field for credential-helper token credentials', async () => {
    events = [{ aux: { Digest: digest } }];

    const result = await client().pushImage('registry.example/app', 'v1', {
      username: '<token>',
      password: 'test-identity-token',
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
    const result = await client().pushImage('registry.example/app', 'v1');

    expect(result.ok).toBe(false);
    expect(inspect).not.toHaveBeenCalled();
  });

  it('rejects a transport failure after receiving a digest', async () => {
    events = [{ aux: { Digest: digest } }];
    completionError = new Error('connection reset');

    const result = await client().pushImage('registry.example/app', 'v1');

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('connection reset');
  });
});
