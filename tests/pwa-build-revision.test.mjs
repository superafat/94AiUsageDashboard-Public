import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { stampPwaBuild } from '../scripts/stamp-pwa-build.mjs';
function output(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-pwa-build-'));
  t.after(() => fs.rmSync(root, { recursive: true }));
  fs.mkdirSync(path.join(root, 'assets'));
  fs.writeFileSync(path.join(root, 'assets/app.js'), 'export const version = 1;');
  fs.writeFileSync(path.join(root, 'index.html'), '<meta name="94ai-build-revision" content="development" />');
  fs.writeFileSync(path.join(root, 'sw.js'), "const BUILD_REVISION = 'development';\n");
  return root;
}
test('revision is deterministic, idempotent and shared by generated HTML and worker', t => {
  const root = output(t), revision = stampPwaBuild(root);
  assert.match(revision, /^[0-9a-f]{64}$/);
  assert.equal(stampPwaBuild(root), revision);
  assert.ok(fs.readFileSync(path.join(root, 'sw.js'), 'utf8').includes(revision));
  assert.ok(fs.readFileSync(path.join(root, 'index.html'), 'utf8').includes(revision));
});
test('asset or worker behavior changes yield a new build cache revision', t => {
  const root = output(t), first = stampPwaBuild(root);
  fs.writeFileSync(path.join(root, 'assets/app.js'), 'export const version = 2;');
  const second = stampPwaBuild(root); assert.notEqual(second, first);
  fs.appendFileSync(path.join(root, 'sw.js'), '// changed behavior\n');
  assert.notEqual(stampPwaBuild(root), second);
});
test('missing markers fail without stamping a partial generation', t => {
  const root = output(t); fs.writeFileSync(path.join(root, 'sw.js'), '// missing marker');
  assert.throws(() => stampPwaBuild(root), /markers/);
  assert.ok(fs.readFileSync(path.join(root, 'index.html'), 'utf8').includes('development'));
});
