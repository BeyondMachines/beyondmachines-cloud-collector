import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { COLLECTOR_VERSION } from '../common/version.mjs';

test('common/version.mjs matches package.json', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(COLLECTOR_VERSION, pkg.version);
});

test('package.json has no runtime dependencies', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.dependencies, undefined);
});

test('pinned key file parses and holds a key list', () => {
  const pinned = JSON.parse(readFileSync(new URL('../common/keys.pinned.json', import.meta.url), 'utf8'));
  assert.ok(Array.isArray(pinned.keys));
});
