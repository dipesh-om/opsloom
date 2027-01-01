import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';
import { alreadySignedIn, retryOnLogin } from './login-retry.ts';

const page = (url: string) => ({ url: () => url });

describe('[testing] e2e sign-in retry', () => {
  test('a sign-in that works runs once', async () => {
    let n = 0;
    await retryOnLogin(page('http://x/w/core'), async () => void n++);
    assert.equal(n, 1);
  });

  test('a sign-in that ends on /login is run once more, and the second try decides', async () => {
    let n = 0;
    let retried = 0;
    await retryOnLogin(page('http://127.0.0.1:59001/login'), async () => { if (++n === 1) throw new Error('still on login'); }, () => retried++);
    assert.equal(n, 2);
    assert.equal(retried, 1);
  });

  test('only once: a second failure is the error of the second try', async () => {
    let n = 0;
    await assert.rejects(retryOnLogin(page('http://x/login?next=%2F'), async () => { throw new Error(`try ${++n}`); }), /try 2/);
    assert.equal(n, 2);
  });

  test('a failure anywhere else is not a login problem: no retry, same error', async () => {
    let n = 0;
    await assert.rejects(retryOnLogin(page('http://x/w/core/workflows'), async () => { n++; throw new Error('boom'); }), /boom/);
    assert.equal(n, 1);
  });

  test('the second try finds the page already signed in: it is left alone, not waited on for a form', () => {
    assert.equal(alreadySignedIn(page('http://127.0.0.1:59001/')), true);
    assert.equal(alreadySignedIn(page('http://127.0.0.1:59001/w/core/workflows')), true);
    assert.equal(alreadySignedIn(page('http://127.0.0.1:59001/login')), false);
    assert.equal(alreadySignedIn(page('http://127.0.0.1:59001/login?next=%2F')), false);
  });

  test('a first try that created the session but timed out on /login: the retry returns at once', async () => {
    let url = 'http://x/login';
    let n = 0;
    await retryOnLogin({ url: () => url }, async () => {
      n++;
      if (n === 1) throw new Error('slow landing');
      url = 'http://x/'; // the goto('/login') was redirected away
      if (alreadySignedIn({ url: () => url })) return;
      throw new Error('waited for a login form');
    });
    assert.equal(n, 2);
  });

  test('signInOnce checks it right after the goto (the browser step itself needs a stack)', () => {
    const src = fs.readFileSync(new URL('./auth.ts', import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    assert.match(src, /page\.goto\(`\$\{appUrl\(app\)\}\/login`\);\s*if \(alreadySignedIn\(page\)\) return;/);
  });
});
