import test from 'node:test';
import assert from 'node:assert/strict';
import { globToRegExp, isAllowedPath, outOfScopePaths } from '../src/core/scope.ts';

test('a double star matches any depth below the prefix', () => {
  const re = globToRegExp('src/**');
  assert.equal(re.test('src/a.ts'), true);
  assert.equal(re.test('src/a/b.ts'), true);
  assert.equal(re.test('lib/a.ts'), false);
});

test('a single star matches one level only', () => {
  const re = globToRegExp('src/*');
  assert.equal(re.test('src/a.ts'), true);
  assert.equal(re.test('src/a/b.ts'), false);
});

test('a leading double star matches at the root and below', () => {
  const re = globToRegExp('**/*.ts');
  assert.equal(re.test('a.ts'), true);
  assert.equal(re.test('src/a.ts'), true);
  assert.equal(re.test('src/a/b.ts'), true);
});

test('an entry without wildcards is treated as a directory', () => {
  assert.equal(isAllowedPath('src/api', ['src/api']), true);
  assert.equal(isAllowedPath('src/api/x.ts', ['src/api']), true);
  assert.equal(isAllowedPath('src/apix/x.ts', ['src/api']), false);
});

test('out-of-scope changes are the ones no entry covers', () => {
  assert.deepEqual(outOfScopePaths(['src/a.ts', 'README.md'], ['src/**']), ['README.md']);
  assert.deepEqual(outOfScopePaths(['src/a.ts'], ['src/**']), []);
});

test('windows separators and a leading ./ are normalized', () => {
  assert.equal(isAllowedPath('./src\\a.ts', ['src/**']), true);
});
