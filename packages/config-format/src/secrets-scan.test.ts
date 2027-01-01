import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, it } from 'node:test';
import { ALNUM, DIGITS, HEX, LOWER_ALNUM, UPPER, LOWER, UPPER_ALNUM, prng, randomMixed, randomString } from './__fixtures__/gen.ts';
import { loadFixture } from './__fixtures__/load.ts';
import { entropy, scanSecrets } from './secrets-scan.ts';

const CONNECTOR = 'connectors/crm/connector.yaml';
const OP = 'connectors/crm/operations/search_lead.yaml';
const JS = 'functions/odo_check/index.js';
const rng = prng(20261016);
/** 40 random characters of all three classes: fictional, built at run time */
const RANDOM40 = randomMixed(rng, 40);
const BEARER = ['Bearer', ['abc', '123', 'def', '456'].join('')].join(' ');
/** `a` + `b` written as one string only at run time, so no source line holds a credential-shaped literal */
const cat = (...parts: string[]): string => parts.join('');
const pw = (): string => cat('p', 'w', randomString(rng, ALNUM, 10));

function withConnector(extra: string) {
  const files = loadFixture();
  files.set(CONNECTOR, files.get(CONNECTOR)!.replace(/defaultHeaders:\n {2}Accept: application\/json\n/, extra));
  return files;
}
/** the fixture with one more line in connector.yaml */
function withNote(line: string) {
  const files = loadFixture();
  files.set(CONNECTOR, `${files.get(CONNECTOR)!}${line}\n`);
  return files;
}
function withJs(code: string) {
  const files = loadFixture();
  files.set(JS, code);
  return files;
}
function withCsv(text: string) {
  const files = loadFixture();
  files.delete('tables/fee_schemes/rows.yaml');
  files.set('tables/fee_schemes/rows.csv', text);
  return files;
}
function withOp(from: string, to: string) {
  const files = loadFixture();
  files.set(OP, files.get(OP)!.replace(from, to));
  return files;
}
const paths = (files: Map<string, string>): string[] => scanSecrets(files).map((i) => i.path);

describe('[platform] scanSecrets', () => {
  it('secrets: the fixture package has no secret-like value', () => {
    assert.deepEqual(scanSecrets(loadFixture()), []);
  });

  it('secrets: headers.Authorization "Bearer abc…" is secret_literal; "${LSQ_TOKEN}" and {secret: LSQ_KEY} are not', () => {
    const bad = scanSecrets(withConnector(`defaultHeaders:\n  Authorization: ${BEARER}\n`));
    assert.deepEqual(bad.map((i) => [i.code, i.path]), [['secret_literal', `${CONNECTOR}#defaultHeaders.Authorization`]]);
    assert.deepEqual(scanSecrets(withConnector('defaultHeaders:\n  Authorization: ${LSQ_TOKEN}\n')), []);
    assert.deepEqual(scanSecrets(withConnector('defaultHeaders:\n  Authorization: Bearer ${LSQ_TOKEN}\n')), []);
    assert.deepEqual(scanSecrets(withConnector('defaultHeaders:\n  Authorization:\n    secret: LSQ_KEY\n')), []);
    assert.deepEqual(scanSecrets(withConnector('defaultHeaders:\n  X-Api-Key:\n    secret: LSQ_KEY\n')), []);
  });

  it('secrets: a credential header is flagged by its name or by its value', () => {
    assert.equal(scanSecrets(withConnector('defaultHeaders:\n  X-Api-Key: abc123\n')).length, 1, 'by name');
    assert.equal(scanSecrets(withConnector('defaultHeaders:\n  X-Custom: Basic dXNlcjpwYXNz\n')).length, 1, 'by value');
    assert.deepEqual(scanSecrets(withConnector('defaultHeaders:\n  Accept: application/json\n  Content-Type: application/json\n  X-Trace: on\n')), []);
  });

  it('secrets: a 40-char random string in connector.yaml is secret_literal', () => {
    assert.deepEqual(scanSecrets(withNote(`note: ${RANDOM40}`)).map((i) => [i.code, i.path]), [['secret_literal', `${CONNECTOR}#note`]]);
    assert.ok(entropy(RANDOM40) >= 4);
  });

  it('secrets: a sentence is not high entropy, a short random string is not either', () => {
    assert.deepEqual(scanSecrets(withNote(`note: Odometer out must be at least odometer in\nshort: ${randomMixed(rng, 15)}`)), []);
  });

  it('secrets: known prefixes are secret_literal', () => {
    const values = [cat('sk_', 'live_', randomString(rng, ALNUM, 12)), cat('rk_', 'test_', randomString(rng, ALNUM, 12)), cat('AKIA', randomString(rng, UPPER_ALNUM, 16)), cat('ghp_', randomString(rng, ALNUM, 36)), cat('xox', 'b-', randomString(rng, ALNUM, 12)), cat('-----', 'BEGIN PRIVATE KEY', '-----')];
    for (const v of values) assert.equal(scanSecrets(withNote(`note: ${JSON.stringify(v)}`)).length, 1, v.slice(0, 4));
    assert.deepEqual(scanSecrets(withNote(`note: ${cat('sk_', 'ok')}`)), [], 'a prefix alone is not a key');
  });

  it('secrets: a literal in an auth, token, password or apiKey field is secret_literal', () => {
    for (const field of ['token', 'password', 'apiKey', 'auth']) {
      const files = loadFixture();
      files.set('inflows/crm_leads/connection.yaml', `${files.get('inflows/crm_leads/connection.yaml')!.replace('config: {}\n', `config:\n  ${field}: plain\n`)}`);
      assert.deepEqual(paths(files), [`inflows/crm_leads/connection.yaml#config.${field}`], field);
    }
    const files = loadFixture();
    files.set('inflows/crm_leads/connection.yaml', files.get('inflows/crm_leads/connection.yaml')!.replace('config: {}\n', 'config:\n  auth:\n    type: custom_scheme\n    in: header\n    name: X-Custom\n    token: ${CRM_TOKEN}\n'));
    assert.deepEqual(scanSecrets(files), [], 'a kind and a placeholder are fine');
  });

  it('secrets: a url with credentials is secret_literal, a plain url is not', () => {
    for (const [url, flagged] of [
      [cat('http://u:', pw(), '@h.test'), true],
      [cat('http://h.test/?api_', 'key=', 'abc1'), true],
      ['http://h.test/?page=2&limit=5', false],
      ['https://crm.example.test/v1?token=${CRM_TOKEN}', false],
      ['https://${CRM_USER}:${CRM_PASS}@crm.example.test', false],
      ['https://crm.example.test/v1', false],
    ] as const) {
      const files = loadFixture();
      files.set(CONNECTOR, files.get(CONNECTOR)!.replace('baseUrl: ${CRM_BASE_URL}', `baseUrl: ${JSON.stringify(url)}`));
      assert.equal(scanSecrets(files).length, flagged ? 1 : 0, url.replace(/:[^:@/]*@/, ':...@'));
    }
  });

  it('secrets: a long string literal in index.js is secret_literal with its line, a short one is not', () => {
    assert.deepEqual(scanSecrets(withJs(`const label = 'ok';\nconst key = "${RANDOM40}";\n`)).map((i) => [i.code, i.path]), [['secret_literal', `${JS}#line 2`]]);
  });

  it('secrets: rows.csv cells are scanned', () => {
    assert.deepEqual(paths(withCsv(`scheme,note\nslab_x,${RANDOM40}\n`)), ['tables/fee_schemes/rows.csv#line 2']);
  });

  it('secrets: the message and the path never contain the matched value', () => {
    const bearer = ['Bearer', randomString(rng, ALNUM, 12)].join(' ');
    const files = withConnector(`defaultHeaders:\n  Authorization: ${bearer}\n  X-Other: ${RANDOM40}\n`);
    files.set(JS, `const key = "${RANDOM40}";\n`);
    files.set('tables/fee_schemes/rows.csv', `scheme,note\nslab_x,${RANDOM40}\n`);
    files.delete('tables/fee_schemes/rows.yaml');
    const SK = cat('sk_', 'live_', randomString(rng, ALNUM, 12));
    const GH = cat('ghp_', randomString(rng, ALNUM, 36));
    files.set('workspace/settings.yaml', `${files.get('workspace/settings.yaml')!}note: ${SK}\nnote2: ${GH}\n`);
    const issues = scanSecrets(files);
    assert.equal(issues.length, 6);
    for (const i of issues) {
      for (const secret of [RANDOM40, bearer.slice(7), SK, GH]) {
        assert.ok(!i.message.includes(secret), i.message);
        assert.ok(!i.path.includes(secret), i.path);
      }
    }
  });

  it('secrets: a file that does not parse is skipped, not a crash', () => {
    const files = loadFixture();
    files.set(CONNECTOR, 'key: [unclosed\n');
    assert.deepEqual(scanSecrets(files), []);
  });

  it('secrets: an oauth2 client id is a secret link, never text: a link is clean, a literal of any shape is flagged', () => {
    const withClientId = (yaml: string) => {
      const files = loadFixture();
      files.set(CONNECTOR, files.get(CONNECTOR)!.replace('authConfig: {}\n', `authConfig:\n  tokenUrl: \${AUTH_URL}\n${yaml}`));
      return files;
    };
    assert.deepEqual(scanSecrets(withClientId('  clientId:\n    secret: PAY_CLIENT_ID\n')), []);
    for (const literal of ['abc123', 'client-id-1', 'MyClientId']) {
      assert.deepEqual(paths(withClientId(`  clientId: ${literal}\n`)), [`${CONNECTOR}#authConfig.clientId`], literal);
    }
  });

  it('secrets: connector authConfig and an inflow connection config are credential fields: any literal is flagged', () => {
    const withAuth = (yaml: string) => {
      const files = loadFixture();
      files.set(CONNECTOR, files.get(CONNECTOR)!.replace('authConfig: {}\n', `authConfig:\n${yaml}`));
      return files;
    };
    assert.deepEqual(paths(withAuth('  clientId: abc123\n')), [`${CONNECTOR}#authConfig.clientId`]);
    assert.deepEqual(scanSecrets(withAuth('  type: apiKey\n  in: header\n  headerName: X-Api-Key\n  keyName: api_key\n  name: x\n')), [], 'structural keys and names');
    assert.deepEqual(scanSecrets(withAuth('  clientId: ${CRM_CLIENT}\n  other: "{{inputs.x}}"\n  tokenUrl: ${CRM_TOKEN_URL}\n  pw:\n    secret: CRM_PW\n')), [], 'placeholders and secret refs');
    const flow = loadFixture();
    flow.set('inflows/crm_leads/connection.yaml', flow.get('inflows/crm_leads/connection.yaml')!.replace('config: {}\n', 'config:\n  user: bob\n'));
    assert.deepEqual(paths(flow), ['inflows/crm_leads/connection.yaml#config.user']);
  });

  it('secrets: a leaf named like a credential is flagged by suffix, in camelCase and snake_case, and clearly-name keys are not', () => {
    for (const k of ['api_key', 'apiKey', 'privateKey', 'private_key', 'serviceAccountKey', 'client_secret', 'clientSecret', 'credentials', 'bearer', 'access_token', 'db_password']) {
      assert.deepEqual(paths(withNote(`extra:\n  ${k}: plain1`)), [`${CONNECTOR}#extra.${k}`], k);
    }
    assert.deepEqual(scanSecrets(withNote('extra:\n  headerName: X-Api-Key\n  keyName: apikey\n  name: token\n  in: query\n  type: apiKey\n  monkey: banana')), []);
  });

  it('secrets: an operation query and body are scanned by leaf name (and by value), headers too', () => {
    assert.deepEqual(paths(withOp('query:\n  q: "{{inputs.term}}"\n', 'query:\n  q: "{{inputs.term}}"\n  api_key: abc1\n')), [`${OP}#query.api_key`]);
    assert.deepEqual(paths(withOp('body: null\n', 'body:\n  user:\n    appKey: abc1\n')), [`${OP}#body.user.appKey`]);
    assert.deepEqual(paths(withOp('body: null\n', `body:\n  note: ${BEARER}\n`)), [`${OP}#body.note`]);
    assert.deepEqual(paths(withOp('headers: {}\n', 'headers:\n  X-Api-Key: abc1\n')), [`${OP}#headers.X-Api-Key`]);
    assert.deepEqual(scanSecrets(withOp('body: null\n', 'body:\n  key: lead\n  keyName: k\n  name: Asha\n  api_key: "{{inputs.k}}"\n')), [], 'a bare key, names and templates are fine');
  });

  it('secrets: a credential in a query string of an operation path or of any url-like string is flagged', () => {
    const k = cat('api_', 'key');
    for (const [path, flagged] of [[`/leads?${k}=abc1`, true], [cat('/leads?page=2&tok', 'en=abc1'), true], [`/leads?${k}={{inputs.k}}`, false], ['/leads?page=2', false]] as const) {
      assert.deepEqual(paths(withOp('path: /leads\n', `path: ${JSON.stringify(path)}\n`)), flagged ? [`${OP}#path`] : [], path.replace(/=.*/, '=...'));
    }
    assert.deepEqual(paths(withOp('path: /leads\n', `path: leads?${k}=abc1\n`)), [`${OP}#path`], 'a relative path');
    assert.deepEqual(paths(withNote(cat('note: https://h.test/?tok', 'en=abc1'))), [`${CONNECTOR}#note`]);
  });

  it('secrets: urls, operation paths with templates, JSONPath, identifiers and a url in index.js are not high entropy', () => {
    const files = withNote(
      [
        'u1: https://crm.example.test/api/v1/leads/search/by-registration-number',
        'u2: /leads/{{inputs.registration_number_x}}/history/{{inputs.other_long_name}}',
        'u3: $.leads[0].customer.registration_number',
        'u4: registration_number_validator_hub_pickup',
        'u5: pickupHandoverVehicleInspectionReportSummary',
        'u6: JumpingQuickBrownZephyrsVexDwarfFoxMyth',
        'u7: bcdfghjklmnpqrstvwxyz_aeiou_quick_brown',
      ].join('\n'),
    );
    assert.deepEqual(scanSecrets(files), []);
    files.set(JS, 'const url = "https://crm.example.test/api/v1/leads/search/by-registration-number?page=2";\n');
    assert.deepEqual(scanSecrets(files), []);
  });

  it('secrets: a description that quotes `name=Value` examples is prose, not a secret (PQ-G25)', () => {
    const files = loadFixture();
    for (const d of [
      'Maps hub_code=BLR_NORTH_01 to a region',
      'Maps status=PENDING_APPROVAL_FROM_MANAGER to the review queue',
      'See Customer.registrationNumber=DL01AB1234 for a sample',
      'Sets BookingStatus=PendingManagerApprovalRequired on approval',
    ]) {
      files.set('functions/odo_check/function.yaml', `key: odo_check\nname: Odo check\ndescription: ${JSON.stringify(d)}\n`);
      assert.deepEqual(scanSecrets(files), [], d);
    }
    // short values, credential names and padded base64 are still caught: the whole token is judged unless both sides are names or constants
    for (const v of [
      cat('DB_PASSWORD', '=', 'Xk9#mP2$vL7qR4'),
      cat('MYSQL_PWD', '=', 's3cr3tP4ssw0rd!x'),
      cat('key', '=', '5G6cCccmsdomlr', 'yZj8g='),
      cat('creds', '=', 'user:GYemkiY', 'WXbXOr7IN7Vr'),
      cat('ipgS75KjSIHkcX2uPWY', '='),
      cat('u0HAuFLJ3Y', '=', 'X91fV0WuqK', '=', 'H7HlVpUWHq'),
    ]) {
      files.set('functions/odo_check/function.yaml', `key: odo_check\nname: Odo check\ndescription: ${JSON.stringify(`Note ${v} here`)}\n`);
      assert.deepEqual(paths(files), ['functions/odo_check/function.yaml#description'], 'a short or padded value');
    }
    // a random value after the `=` is still caught
    for (const v of [RANDOM40, randomString(rng, LOWER_ALNUM, 40)]) {
      files.set('functions/odo_check/function.yaml', `key: odo_check\nname: Odo check\ndescription: ${JSON.stringify(`Maps hub_code=${v} to a region`)}\n`);
      assert.deepEqual(paths(files), ['functions/odo_check/function.yaml#description'], 'a random value after =');
    }
  });

  it('secrets: mixed random strings are still high entropy, with digits or with mixed case, even inside a url', () => {
    for (const v of [randomString(rng, LOWER_ALNUM, 40), randomString(rng, UPPER + LOWER, 32), RANDOM40]) {
      assert.deepEqual(paths(withNote(`note: ${v}`)), [`${CONNECTOR}#note`], 'a random string');
    }
    assert.equal(scanSecrets(withNote(`note: https://u:${RANDOM40}@h.test/x`)).length, 1, 'userinfo password');
  });

  it('secrets: {{...}} counts as a placeholder wherever ${NAME} does', () => {
    assert.deepEqual(scanSecrets(withConnector('defaultHeaders:\n  Authorization: Bearer {{inputs.token}}\n  X-Api-Key: "{{inputs.key}}"\n')), []);
    assert.equal(scanSecrets(withConnector(`defaultHeaders:\n  Authorization: Bearer {{inputs.token}} ${BEARER.slice(7)}\n`)).length, 1, 'a literal next to a template');
    assert.deepEqual(scanSecrets(withNote(cat('note: https://h.test/?tok', 'en={{inputs.t}}&api_key=${CRM_KEY}'))), []);
  });

  it('secrets: a regex literal with a quote does not hide a later secret, template expressions are scanned', () => {
    const line2 = [`${JS}#line 2`];
    assert.deepEqual(paths(withJs(`const re = /"/g;\nconst key = "${RANDOM40}";\n`)), line2);
    assert.deepEqual(paths(withJs(`const re = /[/"]/;\nconst key = "${RANDOM40}";\n`)), line2, 'a slash inside a character class');
    assert.deepEqual(paths(withJs(`const re = /['"\`]/;\nconst key = "${RANDOM40}";\n`)), line2);
    assert.deepEqual(paths(withJs(`const x = a / b;\nconst key = "${RANDOM40}";\n`)), line2);
    assert.deepEqual(paths(withJs(`const t = \`ok \${f("a")}\`;\nconst k = \`x \${"${RANDOM40}"} y\`;\n`)), line2);
  });

  // ---- review 311 ----

  it('secrets: a hex string of 32 or more characters is secret_literal (1000 random keys of 32, 40 and 64 hex characters, mixed case)', () => {
    const missed: string[] = [];
    for (let i = 0; i < 1000; i++) {
      const n = [32, 40, 64][i % 3]!;
      let v = randomString(rng, HEX, n);
      if (i % 2 === 1) v = v.toUpperCase();
      if (scanSecrets(withNote(`note: ${v}`)).length !== 1) missed.push(`${n}`);
    }
    assert.deepEqual(missed, []);
    const key = randomString(rng, HEX, 40);
    assert.deepEqual(paths(withJs(`const k = "${key}";\n`)), [`${JS}#line 1`], 'index.js');
    assert.deepEqual(paths(withCsv(`scheme,note\nslab_x,${key}\n`)), ['tables/fee_schemes/rows.csv#line 2'], 'csv');
    assert.deepEqual(paths(withNote(`about: key is ${key} for the crm`)), [`${CONNECTOR}#about`], 'in prose');
  });

  it('secrets: a hex string is fine under a hash, digest, checksum, etag, sha or commit field, and below 32 characters', () => {
    const h = randomString(rng, HEX, 64);
    for (const k of ['hash', 'contentHash', 'content_hash', 'digest', 'checksum', 'etag', 'sha', 'sha256', 'commit', 'gitCommit']) {
      assert.deepEqual(scanSecrets(withNote(`extra:\n  ${k}: ${h}`)), [], k);
    }
    assert.deepEqual(scanSecrets(withNote(`note: ${randomString(rng, HEX, 31)}`)), [], '31 hex characters');
    assert.deepEqual(paths(withNote(`extra:\n  other: ${h}`)), [`${CONNECTOR}#extra.other`], 'another field name');
  });

  it('secrets: a random 20 to 24 character base64 token is flagged, nearly always (1000 seeded tokens)', () => {
    let flagged = 0;
    for (let i = 0; i < 1000; i++) {
      const v = randomString(rng, `${ALNUM}+/`, 20 + (i % 5));
      if (scanSecrets(withNote(`note: ${v}`)).length === 1) flagged++;
    }
    assert.ok(flagged >= 980, `${flagged} of 1000`);
  });

  it('secrets: a JWT and a PEM body are flagged', () => {
    const b64url = (s: string): string => Buffer.from(s).toString('base64url');
    const jwt = [b64url('{"alg":"HS256","typ":"JWT"}'), b64url(`{"sub":"${randomString(rng, ALNUM, 8)}","iat":1}`), randomString(rng, `${ALNUM}-_`, 43)].join('.');
    assert.deepEqual(paths(withNote(`about: session ${jwt}`)), [`${CONNECTOR}#about`], 'jwt');
    const body = Buffer.from(randomString(rng, ALNUM, 96)).toString('base64').replace(/(.{64})/g, '$1\n');
    assert.deepEqual(paths(withNote(`pem: |\n  ${body.split('\n').join('\n  ')}`)), [`${CONNECTOR}#pem`], 'pem body without a header line');
    assert.deepEqual(paths(withNote(`pem: |\n  ${cat('-----', 'BEGIN RSA PRIVATE KEY', '-----')}\n  ${body.split('\n').join('\n  ')}\n  ${cat('-----', 'END RSA PRIVATE KEY', '-----')}`)), [`${CONNECTOR}#pem`], 'pem with header lines');
  });

  it('secrets: a url with credentials is found in any string: prose, a csv cell, a js string and a js comment', () => {
    const bad = cat('https://admin:', pw(), '@db.example.test/x');
    assert.deepEqual(paths(withNote(`about: use ${bad} for the dump`)), [`${CONNECTOR}#about`], 'prose in yaml');
    assert.deepEqual(paths(withCsv(`scheme,note\nslab_x,${bad}\n`)), ['tables/fee_schemes/rows.csv#line 2'], 'csv cell');
    assert.deepEqual(paths(withCsv(`scheme,note\nslab_x,see ${bad} now\n`)), ['tables/fee_schemes/rows.csv#line 2'], 'csv cell in prose');
    assert.deepEqual(paths(withJs(`const a = 1;\nconst u = "${bad}";\n`)), [`${JS}#line 2`], 'js string');
    assert.deepEqual(paths(withJs(`const a = 1;\n// fetch ${bad}\n`)), [`${JS}#line 2`], 'js comment');
    assert.deepEqual(paths(withNote(cat('about: see https://crm.example.test/x?sig', 'nature=abc123 for it'))), [`${CONNECTOR}#about`], 'a credential query parameter in prose');
    assert.deepEqual(scanSecrets(withNote('about: see https://crm.example.test/x?page=2&limit=5 and https://${CRM_USER}:${CRM_PASS}@crm.example.test')), [], 'plain urls and placeholders');
  });

  it('secrets: a connection string with a literal Password, Pwd, AccountKey, SharedAccessKey or Secret is flagged', () => {
    for (const name of ['Password', 'Pwd', 'AccountKey', 'SharedAccessKey', 'Secret', 'password']) {
      const cs = `Server=db.example.test;Database=crm;User Id=app;${name}=${cat('hunt', 'er2')};`;
      assert.deepEqual(paths(withNote(`note: ${JSON.stringify(cs)}`)), [`${CONNECTOR}#note`], name);
    }
    const cs = `Server=db.example.test;Database=crm;Password=${pw()}`;
    assert.deepEqual(paths(withJs(`const c = "${cs}";\n`)), [`${JS}#line 1`], 'js');
    assert.deepEqual(paths(withCsv(`scheme,note\nslab_x,"${cs}"\n`)), ['tables/fee_schemes/rows.csv#line 2'], 'csv');
    assert.deepEqual(scanSecrets(withNote('note: "Server=db.example.test;Database=crm;Password=${DB_PASSWORD};"')), [], 'a placeholder');
    assert.deepEqual(scanSecrets(withNote('note: "Server=db.example.test;Database=crm;User Id=app;Password=;"')), [], 'an empty value');
    assert.deepEqual(scanSecrets(withNote('note: "Server=db.example.test;Database=crm;Trusted_Connection=yes"')), [], 'no credential');
  });

  it('secrets: a token in the user part of a url is flagged, and a uuid is not high entropy', () => {
    assert.deepEqual(paths(withNote(`endpoint: https://${randomMixed(rng, 30)}@h.test/x`)), [`${CONNECTOR}#endpoint`]);
    assert.deepEqual(scanSecrets(withNote('endpoint: https://${CRM_USER}@h.test/x')), []);
    const uuid = [8, 4, 4, 4, 12].reduce<{ at: number; parts: string[] }>((acc, n) => ({ at: acc.at + n, parts: [...acc.parts, (HEX + HEX).slice(acc.at, acc.at + n)] }), { at: 0, parts: [] }).parts.join('-');
    assert.ok(entropy(uuid) >= 4, `${entropy(uuid)}`);
    assert.deepEqual(scanSecrets(withNote(`id: ${uuid}`)), []);
  });

  it('secrets: a csv cell and a js literal over the size cap are reported, not scanned', () => {
    const big = 'x'.repeat(100_000);
    assert.deepEqual(scanSecrets(withCsv(`scheme,note\nslab_x,${big}\n`)).map((i) => [i.code, i.path]), [['secret_scan_input_too_large', 'tables/fee_schemes/rows.csv#line 2']]);
    assert.deepEqual(scanSecrets(withJs(`const s = "${big}";\n`)).map((i) => [i.code, i.path]), [['secret_scan_input_too_large', `${JS}#line 1`]]);
  });

  it('secrets: a 100k-character url field and a 100k "?key" string are reported in under 2 seconds, without a regex hang', () => {
    for (const v of [`https://crm.example.test/${'a'.repeat(100_000)}`, '?key'.repeat(25_000)]) {
      const start = Date.now();
      const issues = scanSecrets(withNote(`endpoint: ${v}`));
      assert.ok(Date.now() - start < 2000, `took ${Date.now() - start} ms`);
      assert.deepEqual(issues.map((i) => [i.code, i.severity, i.path]), [['secret_scan_input_too_large', 'error', `${CONNECTOR}#endpoint`]]);
    }
  });

  it('secrets: strings just under the size cap scan in linear time (a long ?key string, a long run of ")" and a long word)', () => {
    for (const v of ['?key'.repeat(15_000), `${')'.repeat(60_000)}a`, `${'a'.repeat(60_000)}!`, `${'a_'.repeat(30_000)}!`, `${'aB'.repeat(30_000)}!`, `${'&k=1'.repeat(15_000)}`]) {
      const start = Date.now();
      scanSecrets(withNote(`note: ${JSON.stringify(v)}`));
      scanSecrets(withJs(`const s = ${JSON.stringify(v)};\n`));
      assert.ok(Date.now() - start < 2000, `took ${Date.now() - start} ms for ${v.slice(0, 4)}`);
    }
  });

  it('secrets: {{...}} is a placeholder only for a path (ident, .ident, [n]); a random token in braces is not', () => {
    const tok = randomMixed(rng, 40);
    assert.deepEqual(paths(withConnector(`defaultHeaders:\n  Authorization: Bearer {{${tok}}}\n`)), [`${CONNECTOR}#defaultHeaders.Authorization`]);
    assert.deepEqual(paths(withNote(`note: "{{${tok}}}"`)), [`${CONNECTOR}#note`]);
    assert.deepEqual(paths(withConnector(`defaultHeaders:\n  Authorization: Bearer {{inputs token}}\n`)), [`${CONNECTOR}#defaultHeaders.Authorization`], 'not a path');
    assert.deepEqual(scanSecrets(withConnector('defaultHeaders:\n  Authorization: Bearer {{inputs.items[0].auth-token}}\n  X-Api-Key: "{{ row.api_key }}"\n')), []);
  });

  it('secrets: JavaScript comments are scanned', () => {
    assert.deepEqual(paths(withJs(`const a = 1;\n// ${RANDOM40}\nconst b = 2;\n`)), [`${JS}#line 2`], 'line comment');
    assert.deepEqual(paths(withJs(`const a = 1;\n/* note\n  ${RANDOM40} */\nconst b = 2;\n`)), [`${JS}#line 2`], 'block comment');
    assert.deepEqual(scanSecrets(withJs('// the odometer out must be at least the odometer in, see the late fee rule\n/* and a second note */\n')), []);
  });

  it('secrets: in a header list [{name, value}] the sibling name says whether the value is a credential', () => {
    const yaml = (name: string, value: string) => `defaultHeaders:\n  - name: ${name}\n    value: ${value}\n`;
    for (const name of ['X-Api-Key', 'Authorization', 'Cookie', 'X-Auth-Token', 'x-client-secret', 'X-Session-Key']) {
      assert.deepEqual(paths(withConnector(yaml(name, 'short1'))), [`${CONNECTOR}#defaultHeaders.0.value`], name);
    }
    assert.deepEqual(scanSecrets(withConnector(yaml('X-Trace', 'on') + '  - name: Accept\n    value: application/json\n')), []);
    assert.deepEqual(scanSecrets(withConnector(yaml('X-Api-Key', '${CRM_KEY}'))), []);
    assert.deepEqual(scanSecrets(withConnector('defaultHeaders:\n  - name: X-Api-Key\n    value:\n      secret: CRM_KEY\n')), []);
    assert.deepEqual(paths(withOp('headers: {}\n', yaml('X-Api-Key', 'short1').replace('defaultHeaders', 'headers'))), [`${OP}#headers.0.value`], 'operation headers');
  });

  it('secrets: a rows.csv column named password, secret, token or apiKey with any literal value is flagged', () => {
    const value = pw();
    for (const col of ['password', 'secret', 'token', 'apiKey', 'api_key', 'client_secret']) {
      assert.deepEqual(paths(withCsv(`scheme,${col}\nslab_x,${value}\n`)), ['tables/fee_schemes/rows.csv#line 2'], col);
    }
    assert.deepEqual(paths(withCsv(`scheme,password\nslab_a,\${PW}\nslab_b,\nslab_c,${value}\n`)), ['tables/fee_schemes/rows.csv#line 4'], 'placeholder and empty are fine');
    assert.deepEqual(scanSecrets(withCsv(`scheme,note,name\nslab_x,${value},token\n`)), [], 'other columns');
  });

  it('secrets: a secret used as a mapping key is flagged, and the finding prints <key> instead of the key', () => {
    const files = withNote(`extra:\n  ${RANDOM40}:\n    child: x`);
    assert.deepEqual(scanSecrets(files).map((i) => [i.code, i.path]), [['secret_literal', `${CONNECTOR}#extra.<key>`]]);
    const nested = withNote(`extra:\n  ${RANDOM40}:\n    password: plain1`);
    assert.deepEqual(paths(nested).sort(), [`${CONNECTOR}#extra.<key>`, `${CONNECTOR}#extra.<key>.password`].sort());
    const hexKey = randomString(rng, HEX, 40);
    assert.deepEqual(paths(withNote(`extra:\n  ${hexKey}: x`)), [`${CONNECTOR}#extra.<key>`], 'hex key');
    for (const i of scanSecrets(nested)) assert.ok(!i.path.includes(RANDOM40) && !i.message.includes(RANDOM40));
    assert.deepEqual(scanSecrets(withNote('extra:\n  registration_number: x\n  X-Api-Key: ${CRM_KEY}')), [], 'ordinary keys');
  });

  it('secrets: a template nested 5000 deep does not crash the scan, it fails closed with an issue', () => {
    const code = `const x = ${'`${'.repeat(5000)}1${'}`'.repeat(5000)};\n`;
    const issues = scanSecrets(withJs(code));
    assert.deepEqual(issues.map((i) => [i.code, i.severity, i.path]), [['secret_scan_input_too_large', 'error', JS]]);
    assert.deepEqual(scanSecrets(withJs('const x = `a ${`b ${1} c`} d`;\n')), [], 'shallow nesting is fine');
  });

  it('secrets: the new rules never put the matched value in a message or a path', () => {
    const hex = randomString(rng, HEX, 40);
    const bad = cat('https://admin:', pw(), '@db.example.test/x');
    const pwd = pw();
    const cs = `Server=db;Password=${pwd}`;
    const tok = randomMixed(rng, 40);
    const files = withNote(`about: ${bad}\nhex: ${hex}\nconn: ${JSON.stringify(cs)}\nextra:\n  ${RANDOM40}: x\ntemplated: "Bearer {{${tok}}}"`);
    files.set(CONNECTOR, files.get(CONNECTOR)!.replace('defaultHeaders:\n  Accept: application/json\n', `defaultHeaders:\n  - name: X-Api-Key\n    value: ${pwd}\n`));
    files.set(JS, `// ${RANDOM40}\nconst u = "${bad}";\n`);
    files.delete('tables/fee_schemes/rows.yaml');
    files.set('tables/fee_schemes/rows.csv', `scheme,password\nslab_x,${pwd}\nslab_y,${hex}\n`);
    const issues = scanSecrets(files);
    assert.ok(issues.length >= 9, `${issues.length}`);
    for (const i of issues) {
      for (const secret of [hex, pwd, tok, RANDOM40, 'admin:', '@db.example']) {
        assert.ok(!i.message.includes(secret), i.message);
        assert.ok(!i.path.includes(secret), i.path);
      }
    }
  });

  it('secrets: the sources and fixtures of this package carry nothing secret-like', () => {
    const root = join(import.meta.dirname, '..');
    const files = new Map<string, string>();
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        if (name === 'node_modules' || name === 'dist') continue;
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|yaml|csv|js)$/.test(name)) files.set(`${relative(root, p).split(sep).join('/')}${name.endsWith('.ts') ? '.js' : ''}`, readFileSync(p, 'utf8'));
      }
    };
    walk(root);
    assert.ok(files.size > 50);
    assert.deepEqual(scanSecrets(files).map((i) => i.path), []);
  });

  // ---- review 311, round 2 ----

  it('secrets: an unquoted number in YAML is scanned by its source text: 0x hex and long digit runs are flagged, small numbers and booleans are not', () => {
    const hex40 = randomString(rng, HEX, 40);
    const hex32 = randomString(rng, HEX, 32).toUpperCase();
    const digits = randomString(rng, DIGITS, 40);
    for (const [name, value] of [['0x', `0x${hex40}`], ['0X', `0X${hex32}`], ['digits', `1${digits}`]] as const) {
      assert.deepEqual(paths(withNote(`about: ${value}`)), [`${CONNECTOR}#about`], `${name} plain`);
      assert.deepEqual(paths(withNote(`extra:\n  - ${value}`)), [`${CONNECTOR}#extra.0`], `${name} in a list`);
      assert.deepEqual(paths(withNote(`extra:\n  a:\n    b: ${value}`)), [`${CONNECTOR}#extra.a.b`], `${name} nested`);
      for (const f of scanSecrets(withNote(`about: ${value}`))) assert.ok(!f.message.includes(value) && !f.path.includes(value), `${name} no echo`);
    }
    for (const v of ['n: 12345', 'v: 0x1F', 'pass: true', 'x: 1.5e3', 'y: 3']) {
      assert.deepEqual(scanSecrets(withNote(`extra:\n  ${v}`)), [], v);
    }
  });

  it('secrets: a 0x or 0X prefix does not hide a hex key of 32 or more characters', () => {
    for (const p of ['0x', '0X']) {
      assert.deepEqual(paths(withNote(`about: "${p}${randomString(rng, HEX, 40)}"`)), [`${CONNECTOR}#about`], p);
      assert.deepEqual(paths(withNote(`about: "${p}${randomString(rng, HEX, 32).toUpperCase()}"`)), [`${CONNECTOR}#about`], `${p} upper`);
    }
    const key = randomString(rng, HEX, 40);
    assert.deepEqual(paths(withJs(`const k = "0x${key}";\n`)), [`${JS}#line 1`], 'index.js');
    assert.deepEqual(scanSecrets(withNote(`about: "0x${randomString(rng, HEX, 31)}"`)), [], '31 hex characters after 0x');
    assert.deepEqual(scanSecrets(withNote(`extra:\n  commit: "0x${key}"`)), [], 'a hash field');
  });

  it('secrets: a url password is found anywhere in a token, not only at its start', () => {
    const p = cat('hunt', 'er2');
    assert.deepEqual(paths(withNote(cat('about: DB=pg://u:', p, '@db/a'))), [`${CONNECTOR}#about`], 'name=url');
    assert.deepEqual(paths(withNote(cat('about: http://h/a/pg://u:', p, '@db/a'))), [`${CONNECTOR}#about`], 'a second scheme after a plain url');
    assert.deepEqual(paths(withNote(cat('about: "[x](mysql://root:', p, '@h)"'))), [`${CONNECTOR}#about`], 'markdown link');
    assert.deepEqual(paths(withJs(cat('const c = "dsn=', 'pg://u:', p, '@db/a";\n'))), [`${JS}#line 1`], 'js');
    assert.deepEqual(scanSecrets(withNote('about: "DB=pg://${DB_USER}:${DB_PASS}@db/a [x](https://example.test/a)"')), [], 'placeholders and a plain link');
  });

  it('secrets: in a credential field {{path}} is a placeholder only for a known template root', () => {
    const flow = (value: string) => {
      const files = loadFixture();
      files.set('inflows/crm_leads/connection.yaml', files.get('inflows/crm_leads/connection.yaml')!.replace('config: {}\n', `config:\n  password: ${JSON.stringify(value)}\n`));
      return files;
    };
    assert.deepEqual(paths(flow('{{hunter2}}')), ['inflows/crm_leads/connection.yaml#config.password']);
    const hdr = cat('X-Api-', 'Key');
    const weak = cat('hunt', 'er2');
    assert.deepEqual(paths(withConnector(`defaultHeaders:\n  ${hdr}: "{{${weak}}}"\n`)), [`${CONNECTOR}#defaultHeaders.${hdr}`]);
    assert.deepEqual(paths(withConnector('defaultHeaders:\n  Authorization: Bearer {{secrets.token}}\n')), [`${CONNECTOR}#defaultHeaders.Authorization`], 'secrets is not a template root');
    for (const root of ['inputs', 'input', 'row', 'run', 'actor', 'payload', 'effects', 'calls', 'transforms', 'now']) {
      assert.deepEqual(scanSecrets(flow(`{{${root}.token}}`)), [], root);
    }
    assert.deepEqual(scanSecrets(withNote('note: "{{hunter2}}"')), [], 'outside a credential field a short template is fine');
  });

  it('secrets: a {{a.b}} whose parts together look like a random key is not a placeholder', () => {
    const key = `k${randomMixed(rng, 14)}.w${randomMixed(rng, 14)}`;
    assert.deepEqual(paths(withNote(`note: "{{${key}}}"`)), [`${CONNECTOR}#note`]);
    assert.deepEqual(paths(withConnector(`defaultHeaders:\n  X-Other: "Bearer {{inputs.${key}}}"\n`)), [`${CONNECTOR}#defaultHeaders.X-Other`]);
    assert.deepEqual(scanSecrets(withNote('note: "{{inputs.registration_number}} {{row.vehicle_insurance_policy_expiry_date}}"')), []);
    assert.deepEqual(scanSecrets(withConnector('defaultHeaders:\n  Authorization: Bearer {{inputs.registration_number}}\n  X-Api-Key: "{{row.vehicle_insurance_policy_expiry_date}}"\n')), []);
  });

  it('secrets: a credential word anywhere in a column or leaf name counts (pwd, pass, secret_value, access_token_enc), a lookalike does not', () => {
    for (const col of ['pwd', 'pass', 'passwd', 'secret_value', 'access_token_enc', 'dbPassword', 'accessTokenEnc', 'user_pwd', 'APIKey', 'private_key', 'clientsecret', 'dbpassword']) {
      assert.deepEqual(paths(withCsv(`scheme,${col}\nslab_x,plain1\n`)), ['tables/fee_schemes/rows.csv#line 2'], col);
      assert.deepEqual(paths(withNote(`extra:\n  ${col}: plain1`)), [`${CONNECTOR}#extra.${col}`], `leaf ${col}`);
    }
    for (const col of ['passenger', 'bypass', 'compass', 'keyboard', 'monkey', 'tokenizer_name', 'passport', 'password_name', 'tokenizer']) {
      assert.deepEqual(scanSecrets(withCsv(`scheme,${col}\nslab_x,plain1\n`)), [], col);
      assert.deepEqual(scanSecrets(withNote(`extra:\n  ${col}: plain1`)), [], `leaf ${col}`);
    }
  });

  it('secrets: in a header list the header name is `name`, `header`, or `key` next to a `value`', () => {
    for (const k of ['name', 'header', 'key']) {
      assert.deepEqual(paths(withConnector(`defaultHeaders:\n  - ${k}: X-Api-Key\n    value: short1\n`)), [`${CONNECTOR}#defaultHeaders.0.value`], k);
      assert.deepEqual(scanSecrets(withConnector(`defaultHeaders:\n  - ${k}: X-Trace\n    value: on\n`)), [], `${k} not a credential`);
    }
    assert.deepEqual(scanSecrets(withNote('extra:\n  key: lead\n  label: x')), [], 'a key without a value is just a key');
    for (const k of ['name', 'header', 'key']) {
      assert.deepEqual(scanSecrets(withConnector(`authConfig:\n  headers:\n    - ${k}: X-Trace\n      value: \${TRACE_ID}\n`)), [], `${k} in an auth field is the name, not a credential`);
    }
  });

  it('secrets: a key, a url password or a prefix is found next to = : " \' , { } ( ) and stays linear on 100k characters', () => {
    const hex = '0a1b'.repeat(10);
    const sk = cat('sk_', 'live_', 'a1b2c3d4');
    for (const sep of ['=', ':', '"', ',', '{', '(', ')']) {
      assert.deepEqual(paths(withNote(`about: ${JSON.stringify(`x${sep}${hex}${sep}y`)}`)), [`${CONNECTOR}#about`], `hex after ${sep}`);
      assert.deepEqual(paths(withNote(`about: ${JSON.stringify(`x${sep}${sk}`)}`)), [`${CONNECTOR}#about`], `prefix after ${sep}`);
    }
    const noisy = `a=b:c,d(e)f{g}h"i'j `.repeat(5000);
    for (const v of [noisy, '://'.repeat(20_000), 'a://'.repeat(15_000), `${'x://u:'.repeat(10_000)}`, '0x'.repeat(30_000)]) {
      const start = Date.now();
      scanSecrets(withNote(`about: ${JSON.stringify(v)}`));
      scanSecrets(withJs(`const s = ${JSON.stringify(v)};\n`));
      assert.ok(Date.now() - start < 2000, `took ${Date.now() - start} ms for ${v.slice(0, 6)}`);
    }
  });

  it('secrets: after `if (ok) /"/.test(s);` a regex is still a regex and the next literal is scanned', () => {
    const line2 = [`${JS}#line 2`];
    assert.deepEqual(paths(withJs(`if (ok) /"/.test(s);\nconst k = "${RANDOM40}";\n`)), line2);
    assert.deepEqual(paths(withJs(`while (x) /'/.test(s);\nconst k = "${RANDOM40}";\n`)), line2);
    assert.deepEqual(paths(withJs(`const n = (a + b) / 2;\nconst k = "${RANDOM40}";\n`)), line2, 'a division after a parenthesis');
    assert.deepEqual(paths(withJs(`for (const a of b) /"/.test(a);\nconst k = "${RANDOM40}";\n`)), line2);
  });
});
