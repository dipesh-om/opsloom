import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { containerName, isOurs, portForBase, runArgs, urlFor, LABEL_KEY, baseConflict } from './redis-sidecar.mjs';

describe('[platform] redis sidecar helpers', () => {
  test('container name derives from the directory; wb- is not doubled', () => {
    assert.equal(containerName('wb-v3-sq'), 'wb-v3-sq-redis');
    assert.equal(containerName('workflow-builder'), 'wb-workflow-builder-redis');
    assert.equal(containerName('My Tree!'), 'wb-my-tree-redis');
    assert.throws(() => containerName('///'));
  });
  test('port is <base>79 for bases 554-579 only', () => {
    assert.equal(portForBase(561), 56179);
    assert.equal(portForBase('578'), 57879);
    for (const bad of [553, 580, 55, 5610, 'abc']) assert.throws(() => portForBase(bad));
  });
  test('run args: loopback bind, label, AOF everysec, noeviction', () => {
    const a = runArgs({ name: 'wb-x-redis', port: 56179, base: 561 });
    assert.deepEqual(a.slice(0, 4), ['run', '-d', '--name', 'wb-x-redis']);
    assert.ok(a.includes('127.0.0.1:56179:6379'));
    assert.ok(a.includes(`${LABEL_KEY}=wb-x-redis`));
    const i = a.indexOf('redis:7');
    assert.deepEqual(a.slice(i + 1), ['redis-server', '--appendonly', 'yes', '--appendfsync', 'everysec', '--maxmemory-policy', 'noeviction']);
    assert.equal(urlFor(56179), 'redis://127.0.0.1:56179');
  });
  test('only a container carrying our label for that name is ours', () => {
    assert.equal(isOurs({ [LABEL_KEY]: 'wb-x-redis' }, 'wb-x-redis'), true);
    assert.equal(isOurs({}, 'wb-x-redis'), false);
    assert.equal(isOurs(undefined, 'wb-x-redis'), false);
    assert.equal(isOurs({ [LABEL_KEY]: 'other' }, 'wb-x-redis'), false);
  });
  test('an existing container made for another port base is refused; a missing base label is not', () => {
    const labels = { [LABEL_KEY]: 'wb-x-redis', 'wb.redis-sidecar.base': '561' };
    assert.equal(baseConflict(labels, 'wb-x-redis', 561), null);
    assert.match(baseConflict(labels, 'wb-x-redis', 562), /port base 561, not 562/);
    assert.equal(baseConflict({ [LABEL_KEY]: 'wb-x-redis' }, 'wb-x-redis', 562), null);
  });
});
