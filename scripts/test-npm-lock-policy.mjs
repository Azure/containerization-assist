import assert from 'node:assert/strict';
import test from 'node:test';
import { checkLock } from './check-npm-lock-policy.mjs';

const lock = (entries) => ({ lockfileVersion: 3, packages: { '': {}, ...entries } });
const now = Date.parse('2026-07-08T00:00:00.000Z');
const first = { version: '1.0.0' };
const next = { version: '1.1.0' };
const changed = lock({ 'node_modules/pkg': next });
const offline = () => assert.fail('Unexpected registry request');
const response = (time) => ({ ok: true, json: async () => ({ time }) });

test('only new or changed registry releases need a lookup', async () => {
  await checkLock(
    lock({ 'node_modules/removed': first, 'node_modules/pkg': first }),
    lock({
      'node_modules/pkg': { ...first, dev: true },
      'packages/local': first,
      'node_modules/local': { link: true, resolved: 'packages/local' },
      'node_modules/git': { ...first, resolved: 'git+https://example.invalid/repo.git#commit' },
      'node_modules/file': { ...first, resolved: 'file:local.tgz' },
    }),
    { request: offline },
  );
});

test('rejects adding a mirror URL to an existing version without requesting or logging it', async () => {
  const head = lock({
    'node_modules/pkg': { ...next, resolved: 'https://secret@example.invalid/pkg.tgz' },
  });
  await assert.rejects(checkLock(changed, head, { request: offline }), {
    message: 'Remove resolved from the lockfile entry for pkg',
  });
});

test('scoped, nested and aliased installs share public metadata; exactly seven days passes', async () => {
  const calls = [];
  const head = lock({
    'node_modules/parent/node_modules/@scope/pkg': first,
    'node_modules/alias': { ...next, name: '@scope/pkg' },
  });
  await checkLock(lock({}), head, {
    now,
    request: async (url, options) => {
      calls.push(url);
      assert.equal(options.redirect, 'error');
      assert.equal(options.credentials, 'omit');
      assert.equal(options.headers, undefined);
      return response({ '1.0.0': '2026-07-01T00:00:00.000Z', '1.1.0': '2025-01-01T00:00:00.000Z' });
    },
  });
  assert.deepEqual(calls, ['https://registry.npmjs.org/%40scope%2Fpkg']);
});

test('a precomputed upgrade one millisecond short of seven days fails', async () => {
  const base = lock({ 'node_modules/pkg': first });
  const head = lock({ 'node_modules/pkg': { ...next, time: '2000-01-01' } });
  await assert.rejects(
    checkLock(base, head, {
      now,
      request: () => response({ '1.1.0': '2026-07-01T00:00:00.001Z' }),
    }),
    /pkg@1.1.0 is too new/,
  );
});

test('fails closed on absent or invalid release metadata and HTTP errors', async () => {
  for (const time of [undefined, {}, { '1.1.0': 'invalid' }]) {
    await assert.rejects(
      checkLock(lock({}), changed, { request: () => response(time) }),
      /Missing publication time/,
    );
  }
  await assert.rejects(
    checkLock(lock({}), changed, { request: () => ({ ok: false, status: 429 }) }),
    /HTTP 429/,
  );
});

test('unsupported lock formats and untrusted package identities fail before lookup', async () => {
  await assert.rejects(
    checkLock(lock({}), { lockfileVersion: 1 }, { request: offline }),
    /Expected a v3/,
  );
  for (const name of ['..', '//example.invalid', 'https://example.invalid', '@scope/../pkg']) {
    await assert.rejects(
      checkLock(lock({}), lock({ 'node_modules/alias': { ...first, name } }), { request: offline }),
      /Cannot identify/,
    );
  }
});
