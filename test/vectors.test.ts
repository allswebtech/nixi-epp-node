/**
 * Shared vectors: for given inputs, the builders produce exactly the bytes AllsWeb's TypeScript
 * and PHP EPP code produce. Plus: each vector validates against the XSDs.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

import * as build from '../src/build.js';
import { ROOT, hasXmllint, xsdFailures } from './helpers/common.js';

interface Vector {
  name: string;
  command: string;
  args: Record<string, any>;
  clTRID: string;
  xml: string;
}

const file = JSON.parse(readFileSync(path.join(ROOT, 'test', 'vectors', 'epp-commands.json'), 'utf8')) as { vectors: Vector[] };

function render(v: Vector): string {
  const a = v.args;
  const t = v.clTRID;
  switch (v.command) {
    case 'login':
      return build.login({ clID: a.clID, pw: a.pw, objURIs: a.objURIs, extURIs: a.extURIs }, t);
    case 'logout':
      return build.logout(t);
    case 'domainCheck':
      return build.domainCheck(a.names, t);
    case 'domainInfo':
      return build.domainInfo(a.name, t);
    case 'domainCreate':
      return build.domainCreate({ name: a.name, years: a.years, nameservers: a.nameservers, registrant: a.registrant, contacts: a.contacts, authInfo: a.authInfo }, t);
    case 'domainRenew':
      return build.domainRenew({ name: a.name, curExpDate: a.curExpDate, years: a.years }, t);
    case 'domainTransfer':
      return build.domainTransfer({ op: a.op, name: a.name, authInfo: a.authInfo ?? null, years: a.years ?? null }, t);
    case 'domainUpdate':
      return build.domainUpdate(
        {
          name: a.name,
          add: a.add && { nameservers: a.add.ns, contacts: a.add.contacts, statuses: a.add.statuses },
          rem: a.rem && { nameservers: a.rem.ns, contacts: a.rem.contacts, statuses: a.rem.statuses },
          chg: a.chg,
        },
        t,
      );
    case 'contactCheck':
      return build.contactCheck(a.ids, t);
    case 'contactCreate':
      return build.contactCreate(a.id, a.contact, a.authInfo, t);
    case 'contactInfo':
      return build.contactInfo(a.id, t);
    case 'contactUpdate':
      return build.contactUpdate(a.id, { chg: { postal: { name: a.contact.name, org: a.contact.org, street: a.contact.street, city: a.contact.city, sp: a.contact.sp, pc: a.contact.pc, cc: a.contact.cc }, voice: a.contact.voice, fax: a.contact.fax ?? undefined, email: a.contact.email } }, t);
    case 'hostCheck':
      return build.hostCheck(a.names, t);
    case 'hostCreate':
      return build.hostCreate(a.name, a.addrs, t);
    case 'hostInfo':
      return build.hostInfo(a.name, t);
    case 'hostUpdate':
      return build.hostUpdate(a.name, { add: { addrs: a.add }, rem: { addrs: a.rem } }, t);
    case 'hostDelete':
      return build.hostDelete(a.name, t);
    case 'poll':
      return build.poll(a.op, a.msgId, t);
    default:
      throw new Error(`no builder for ${v.command}`);
  }
}

describe('shared EPP vectors', () => {
  it('the file holds the vectors', () => assert.ok(file.vectors.length >= 25));
  for (const v of file.vectors) {
    it(v.name, () => assert.equal(render(v), v.xml));
  }
  it('every vector validates against the XSDs, except the one whose input the client refuses', (t) => {
    if (!hasXmllint()) {
      if (process.env.NIXI_REQUIRE_XMLLINT) assert.fail('xmllint is required (NIXI_REQUIRE_XMLLINT is set)');
      return t.skip('xmllint is not installed');
    }
    // "login without extensions" logs in with the password "pw": RFC 5730 allows 6 to 16
    // characters, so the XSD refuses it, and NixiEppClient refuses such a password before sending.
    const invalidInput = new Set(['login without extensions']);
    assert.deepEqual(xsdFailures(file.vectors.filter((v) => !invalidInput.has(v.name)).map((v) => v.xml)), []);
    assert.equal(xsdFailures(file.vectors.filter((v) => invalidInput.has(v.name)).map((v) => v.xml)).length > 0, true);
  });
});
