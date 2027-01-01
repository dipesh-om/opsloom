import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { BrandingSchema, contrastBetween, contrastOnWhite, THEME_FONTS, isBrandColor, isSafeLink } from './branding.ts';

describe('[security] workspace branding', () => {
  test('contrast against white follows WCAG (black 21, white 1)', () => {
    assert.ok(Math.abs(contrastOnWhite('#000000') - 21) < 0.01);
    assert.ok(Math.abs(contrastOnWhite('#ffffff') - 1) < 0.01);
  });
  test('a low-contrast brand colour is rejected, a dark one passes, a non-hex one is refused', () => {
    assert.equal(isBrandColor('#ffee00'), false);
    assert.equal(isBrandColor('#cccccc'), false);
    assert.equal(isBrandColor('#1d4ed8'), true);
    assert.equal(isBrandColor('blue'), false);
    assert.equal(BrandingSchema.safeParse({ primaryColor: '#ffee00' }).success, false);
    assert.equal(BrandingSchema.safeParse({ primaryColor: '#1d4ed8' }).success, true);
  });
  test('links: https or a /path only; javascript:, data:, http:, //host and credentials are refused', () => {
    for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'http://a.example/x', '//evil.example', '/\\evil.example', 'https://u:p@a.example/']) {
      assert.equal(isSafeLink(bad), false, bad);
    }
    assert.equal(isSafeLink('https://crm.example.com/app'), true);
    assert.equal(isSafeLink('/portal'), true);
    assert.equal(isSafeLink('/portal', { httpsOnly: true }), false);
  });
  test('contrast boundary: #767676 passes, #777777 fails; control characters in names are refused', () => {
    assert.equal(isBrandColor('#767676'), true);
    assert.equal(isBrandColor('#777777'), false);
    assert.equal(BrandingSchema.safeParse({ displayName: 'Acme\u202eCare' }).success, false);
    assert.equal(BrandingSchema.safeParse({ displayName: 'Acme\nCare' }).success, false);
    assert.equal(BrandingSchema.safeParse({ portalTiles: [{ key: 'a', label: 'x\u0007', url: '/x' }] }).success, false);
  });
  test('tiles: unique keys, at most 8, the logo must be https, unknown fields refused', () => {
    const tile = (key: string) => ({ key, label: key, url: '/x' });
    assert.equal(BrandingSchema.safeParse({ portalTiles: [tile('a'), tile('a')] }).success, false);
    assert.equal(BrandingSchema.safeParse({ portalTiles: Array.from({ length: 9 }, (_, i) => tile(`t${i}`)) }).success, false);
    assert.equal(BrandingSchema.safeParse({ logoUrl: '/logo.png' }).success, false);
    assert.equal(BrandingSchema.safeParse({ logoUrl: 'https://cdn.example.com/l.png', extra: 1 }).success, false);
    assert.equal(BrandingSchema.safeParse({ host: 'login.acme.example', portalTiles: [tile('ops')] }).success, true);
    assert.equal(BrandingSchema.parse({ host: 'Login.Acme.Example.' }).host, 'login.acme.example');
    assert.equal(BrandingSchema.safeParse({ host: 'xn--80ak6aa92e.xn--p1ai' }).success, true);
    for (const bad of ['10.0.0.1', 'localhost', 'a b.example', 'x.example/path', 'https://x.example']) assert.equal(BrandingSchema.safeParse({ host: bad }).success, false, bad);
  });
});

describe('[types] workspace theme (UX-T1)', () => {
  const ok = (v: unknown) => BrandingSchema.safeParse(v).success;
  test('the Acme look passes', () => {
    assert.equal(ok({ primaryColor: '#4318ff', textColor: '#4b465c', pageBackground: '#f4f7fe', font: 'dm_sans', gradient: { from: '#868cff', to: '#4318ff' } }), true);
  });
  test('contrastBetween is symmetric and matches the white form', () => {
    assert.ok(Math.abs(contrastBetween('#000000', '#ffffff') - 21) < 0.01);
    assert.ok(Math.abs(contrastBetween('#ffffff', '#4318ff') - contrastOnWhite('#4318ff')) < 0.01);
  });
  test('text must read on white and on the page background', () => {
    assert.equal(ok({ textColor: '#999999' }), false);
    assert.equal(ok({ textColor: '#4b465c', pageBackground: '#4b465c' }), false);
    assert.equal(ok({ textColor: '#777777', pageBackground: '#dddddd' }), false);
  });
  test('the page background must keep default text and muted text readable', () => {
    assert.equal(ok({ pageBackground: '#333333' }), false);
    assert.equal(ok({ pageBackground: '#9c98c4' }), false);
    assert.equal(ok({ pageBackground: '#f4f7fe' }), true);
  });
  test('font is an allow-list, gradient is two hex colours, and nothing else is accepted', () => {
    assert.deepEqual([...THEME_FONTS], ['geist', 'dm_sans', 'inter']);
    assert.equal(ok({ font: 'comic_sans' }), false);
    assert.equal(ok({ gradient: { from: '#868cff' } }), false);
    assert.equal(ok({ gradient: { from: '#868cff', to: 'red' } }), false);
    assert.equal(ok({ gradient: { from: '#868cff', to: '#4318ff', x: 1 } }), false);
    assert.equal(ok({ textColor: 'url(javascript:alert(1))' }), false);
  });
});
