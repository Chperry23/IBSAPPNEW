/**
 * Run every backend *.test.js file, each in its own Node process (several
 * tests open a temporary database through DB_PATH). Exits non-zero on failure.
 *
 *   npm test
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');

function findTests(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) findTests(full, out);
    else if (entry.name.endsWith('.test.js')) out.push(full);
  }
  return out;
}

const tests = findTests(path.join(root, 'backend')).sort();
const failed = [];
const started = Date.now();
for (const file of tests) {
  const rel = path.relative(root, file);
  const t = Date.now();
  const result = spawnSync(process.execPath, [file], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, NODE_NO_WARNINGS: '1' },
    timeout: 120000,
  });
  const ok = result.status === 0;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${rel}  (${Date.now() - t} ms)`);
  if (!ok) {
    failed.push(rel);
    process.stdout.write(result.stdout || '');
    process.stderr.write(result.stderr || '');
  }
}
console.log(`\n${tests.length - failed.length}/${tests.length} test files passed in ${Math.round((Date.now() - started) / 1000)} s`);
if (failed.length) {
  console.log(`Failed: ${failed.join(', ')}`);
  process.exit(1);
}
