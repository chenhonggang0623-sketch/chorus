import test from 'node:test';
import assert from 'node:assert/strict';
import { findConflicts, pathsOverlap } from '../src/core/conflicts.ts';

test('identical prefixes overlap', () => {
  assert.equal(pathsOverlap('src/a/**', 'src/a/**'), true);
  assert.equal(pathsOverlap('src/a/Foo.java', 'src/a/Foo.java'), true);
});

test('a wider glob covers a narrower path', () => {
  assert.equal(pathsOverlap('src/a/**', 'src/a/b/Foo.java'), true);
  assert.equal(pathsOverlap('src/**', 'src/a/**'), true);
});

test('a trailing glob does not cover a sibling with a longer name', () => {
  assert.equal(pathsOverlap('src/a/*', 'src/ab/*'), false);
});

test('different trees do not overlap', () => {
  assert.equal(pathsOverlap('datagear-util/src/test/java/org/datagear/util/query/**', 'datagear-util/src/test/java/org/datagear/util/html/**'), false);
  assert.equal(pathsOverlap('src/main/java/**', 'src/test/java/**'), false);
});

test('findConflicts reports each overlapping pair with the paths', () => {
  const conflicts = findConflicts([
    { id: 'a', allowedPaths: ['src/main/java/user/**'] },
    { id: 'b', allowedPaths: ['src/test/java/user/**'] },
    { id: 'c', allowedPaths: ['src/main/java/user/dao/**'] },
  ]);
  assert.equal(conflicts.length, 1);
  assert.deepEqual(conflicts[0].tasks, ['a', 'c']);
});

test('findConflicts returns nothing for disjoint tasks', () => {
  const conflicts = findConflicts([
    { id: 'a', allowedPaths: ['src/a/**'] },
    { id: 'b', allowedPaths: ['src/b/**'] },
  ]);
  assert.deepEqual(conflicts, []);
});
