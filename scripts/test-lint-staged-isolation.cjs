#!/usr/bin/env node
// Exercise the real hook's partially staged-file behavior in a disposable repo.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-lint-staged-'));
const cli = path.resolve(__dirname, '../node_modules/lint-staged/bin/lint-staged.js');
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
try {
  git('init', '-q');
  git('config', 'user.name', 'Hook test');
  git('config', 'user.email', 'hook-test@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.hooksPath', '/dev/null');
  const middle = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n');
  const initial = `old\n${middle}\noriginal tail\n`;
  fs.writeFileSync(path.join(repo, 'example.txt'), initial);
  fs.writeFileSync(path.join(repo, 'unrelated.txt'), 'original\n');
  git('add', '.');
  git('commit', '-qm', 'fixture');
  fs.writeFileSync(path.join(repo, 'example.txt'), initial.replace('old\n', 'staged\n'));
  git('add', 'example.txt');
  fs.writeFileSync(
    path.join(repo, 'example.txt'),
    fs
      .readFileSync(path.join(repo, 'example.txt'), 'utf8')
      .replace('original tail', 'UNSTAGED tail'),
  );
  fs.writeFileSync(path.join(repo, 'unrelated.txt'), 'UNSTAGED unrelated\n');
  fs.writeFileSync(
    path.join(repo, 'format.cjs'),
    "const fs=require('node:fs');for(const p of process.argv.slice(2)){fs.writeFileSync(p,fs.readFileSync(p,'utf8').replace('staged\\n','formatted\\n'));}\n",
  );
  fs.writeFileSync(
    path.join(repo, '.lintstagedrc.json'),
    JSON.stringify({ '*.txt': 'node format.cjs' }),
  );
  execFileSync(process.execPath, [cli, '--hide-unstaged'], { cwd: repo, stdio: 'pipe' });
  const staged = git('show', ':example.txt');
  assert.ok(staged.startsWith('formatted\n'));
  assert.ok(staged.endsWith('original tail\n'));
  assert.ok(fs.readFileSync(path.join(repo, 'example.txt'), 'utf8').endsWith('UNSTAGED tail\n'));
  assert.equal(git('show', ':unrelated.txt'), 'original\n');
  assert.equal(fs.readFileSync(path.join(repo, 'unrelated.txt'), 'utf8'), 'UNSTAGED unrelated\n');
  console.log('lint-staged preserves partially staged and unrelated unstaged edits');
} finally {
  fs.rmSync(repo, { recursive: true, force: true });
}
