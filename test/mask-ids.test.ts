import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ClTRIDFactory, generateAuthCode, generateContactId } from '../src/ids.js';
import { MASK, maskText, maskXml, secretsInXml } from '../src/mask.js';
import * as v from '../src/validate.js';

describe('masking', () => {
  it('masks pw, newPW and authInfo at any depth and with any prefix', () => {
    const xml =
      '<login><clID>example_in</clID><pw>S3cret!</pw><newPW>N3wSecret</newPW></login>' +
      '<domain:create><domain:authInfo><domain:pw>Auth&amp;1</domain:pw></domain:authInfo></domain:create>' +
      '<x:info><x:authInfo><x:pw roid="R1">deep</x:pw></x:authInfo></x:info>' +
      '<contact:authInfo><contact:ext><contact:pw>deeper</contact:pw></contact:ext></contact:authInfo>' +
      '<loginSec:pw>long-secret</loginSec:pw>';
    const out = maskXml(xml);
    for (const s of ['S3cret!', 'N3wSecret', 'Auth&amp;1', 'deep', 'deeper', 'long-secret']) assert.ok(!out.includes(s), s);
    assert.ok(out.includes(`<pw>${MASK}</pw>`));
    assert.ok(out.includes(`<domain:authInfo>${MASK}</domain:authInfo>`));
    assert.ok(out.includes('<clID>example_in</clID>'));
  });

  it('masks literal secrets, plain and XML-escaped', () => {
    assert.equal(maskText('a P&ss<1 b P&amp;ss&lt;1 c', ['P&ss<1']), `a ${MASK} b ${MASK} c`);
  });

  it('collects every password a command carries, unescaped', () => {
    assert.deepEqual(secretsInXml('<pw>a&amp;b</pw><domain:pw>Code-1</domain:pw><newPW>n&lt;w</newPW>'), ['a&b', 'Code-1', 'n<w']);
  });

  it('does not mask very short values (they would hide ordinary words)', () => {
    assert.equal(maskText('in the', ['in']), 'in the');
  });
});

describe('generators', () => {
  it('auth codes: 16 characters from every class, valid for the registry, never repeating', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 2000; i++) {
      const code = generateAuthCode();
      assert.equal(code.length, 16);
      assert.match(code, /[A-Z]/);
      assert.match(code, /[a-z]/);
      assert.match(code, /[0-9]/);
      assert.match(code, /[!=+-]/);
      assert.equal(v.authInfo(code), code);
      seen.add(code);
    }
    assert.equal(seen.size, 2000);
    assert.equal(generateAuthCode(32).length, 32);
    assert.throws(() => generateAuthCode(4));
  });

  it('contact ids start with the prefix and fit EPP', () => {
    for (let i = 0; i < 200; i++) {
      const id = generateContactId('ex');
      // Lower case: the registry stores contact ids in lower case.
      assert.match(id, /^ex_[a-z0-9]{10}$/);
      assert.equal(v.contactId(id), id);
    }
    assert.match(generateContactId(), /^[a-z0-9]{12}$/);
    assert.match(generateContactId('EX'), /^ex_/);
    assert.equal(generateContactId('ABCDEFGH').length, 16);
    assert.throws(() => generateContactId('bad-prefix'));
  });

  it('clTRIDs are unique, token-safe and at most 64 characters', () => {
    const f = new ClTRIDFactory('EX');
    const ids = new Set<string>();
    for (let i = 0; i < 5000; i++) {
      const id = f.next('domain:transfer:request');
      assert.ok(id.length >= 3 && id.length <= 64);
      assert.match(id, /^EX-domain-transfer-request-[a-z0-9]+$/);
      ids.add(id);
    }
    assert.equal(ids.size, 5000);
  });
});
