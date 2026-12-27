import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { readFile } from 'fs/promises';
import { spawn, type ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import pino from 'pino';
import { getRegistryCredentials } from '@/infra/docker/credential-helpers';

jest.mock('fs/promises', () => ({
  ...jest.requireActual<object>('fs/promises'),
  readFile: jest.fn(),
}));
jest.mock('child_process', () => ({
  ...jest.requireActual<object>('child_process'),
  spawn: jest.fn(),
}));

const logger = pino({ level: 'silent' });
const hubKey = 'https://index.docker.io/v1/';
const keys: string[] = [];
let responseAddress: string | undefined;

beforeEach(() => {
  keys.length = 0;
  responseAddress = undefined;
  jest.mocked(spawn).mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    child.stdin.on('data', (data: Buffer) => {
      const key = data.toString();
      keys.push(key);
      child.stdout.end(
        JSON.stringify({
          ServerURL: responseAddress ?? key,
          Username: '<token>',
          Secret: 'helper-token',
        }),
      );
      child.emit('close', 0);
    });
    return child as unknown as ChildProcess;
  });
});

describe('Docker credential store lookup', () => {
  it('uses the canonical Hub store key and decodes the helper token', async () => {
    jest.mocked(readFile).mockResolvedValue(JSON.stringify({ credsStore: 'test' }));
    const result = await getRegistryCredentials('registry-1.docker.io', logger);
    expect(keys).toEqual([hubKey]);
    expect(result).toEqual({
      ok: true,
      value: { identitytoken: 'helper-token', serveraddress: hubKey },
    });
  });

  it.each(['registry.example:5000', 'registry.example:443', '[::1]:5000'])(
    'selects the helper registered for %s',
    async (key) => {
      jest.mocked(readFile).mockResolvedValue(JSON.stringify({ credHelpers: { [key]: 'test' } }));
      const result = await getRegistryCredentials(`https://${key}/project`, logger);
      expect(keys).toEqual([key]);
      expect(result).toEqual({
        ok: true,
        value: { identitytoken: 'helper-token', serveraddress: key },
      });
    },
  );

  it('discards a helper response for a different port', async () => {
    responseAddress = 'registry.example:5001';
    jest.mocked(readFile).mockResolvedValue(JSON.stringify({ credsStore: 'test' }));
    expect(await getRegistryCredentials('registry.example:5000', logger)).toEqual({
      ok: true,
      value: null,
    });
  });

  it.each([hubKey, 'docker.io'])('keeps literal Basic credentials under %s', async (key) => {
    const auth = Buffer.from('<token>:basic-password').toString('base64');
    jest.mocked(readFile).mockResolvedValue(JSON.stringify({ auths: { [key]: { auth } } }));
    expect(await getRegistryCredentials('docker.io', logger)).toEqual({
      ok: true,
      value: {
        username: '<token>',
        password: 'basic-password',
        serveraddress: hubKey,
      },
    });
    expect(keys).toEqual([]);
  });
});
