import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { OWNER_USER_ID, USERS_DIR, userIdOf, userRoots, userBuildDir, isReservedRootName } from './user-paths.mjs';

const base = { dataDir: '/data', filesDir: null, siteDir: '/site' };

test('user 1 keeps today\'s paths exactly (data root, files folder default, site dir)', () => {
  assert.equal(OWNER_USER_ID, 1);
  assert.deepEqual(userRoots(base, 1), { dataDir: '/data', filesDir: null, siteDir: '/site' });
  assert.deepEqual(userRoots({ ...base, filesDir: '/srv/files' }, 1), { dataDir: '/data', filesDir: '/srv/files', siteDir: '/site' });
  assert.equal(userBuildDir('/tmp/loop-build/personal', 1), '/tmp/loop-build/personal');
});

test('user N lives under users/<N> in the data root, the site dir and the files folder', () => {
  assert.equal(USERS_DIR, 'users');
  assert.deepEqual(userRoots(base, 2), { dataDir: path.join('/data', 'users', '2'), filesDir: path.join('/data', 'files', 'users', '2'), siteDir: path.join('/site', 'users', '2') });
  // the files folder is HC_FILES_DIR when set (a bind mount elsewhere): users/<N> sits under it, not under the data root
  assert.deepEqual(userRoots({ ...base, filesDir: '/srv/files' }, 17), { dataDir: '/data/users/17', filesDir: '/srv/files/users/17', siteDir: '/site/users/17' });
  assert.equal(userBuildDir('/tmp/loop-build/personal', 3), path.join('/tmp/loop-build', 'personal-users', '3'));
});

test('an id is a positive safe integer: nothing else ever reaches a path', () => {
  for (const bad of [0, -1, 1.5, NaN, Infinity, '2', '../2', '2/../1', null, undefined, {}, [2], 2 ** 53, 'users']) {
    assert.throws(() => userIdOf(bad), TypeError, String(bad));
    assert.throws(() => userRoots(base, /** @type {any} */ (bad)), TypeError, String(bad));
    assert.throws(() => userBuildDir('/tmp/x/personal', /** @type {any} */ (bad)), TypeError, String(bad));
  }
  assert.equal(userIdOf(7), 7);
});

test('every root of user N is a strict child of the matching root of user 1 and never user 1\'s own path', () => {
  const owner = userRoots({ ...base, filesDir: '/srv/files' }, 1);
  for (const id of [2, 3, 99]) {
    const u = userRoots({ ...base, filesDir: '/srv/files' }, id);
    for (const k of /** @type {const} */ (['dataDir', 'filesDir', 'siteDir'])) {
      assert.ok(String(u[k]).startsWith(`${owner[k]}${path.sep}${USERS_DIR}${path.sep}${id}`), `${k} ${id}`);
    }
  }
});

test('"users" is reserved at the data root, the files folder and the site dir (never user 1\'s own data)', () => {
  assert.equal(isReservedRootName('users'), true);
  for (const n of ['extract', 'profile', 'foodlog', 'files', 'cache', 'Users', 'users2', '']) assert.equal(isReservedRootName(n), false, n);
});
