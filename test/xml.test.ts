import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { NS } from '../src/namespaces.js';
import { XmlError, child, esc, parseXml, textOf } from '../src/xml.js';

describe('XML writing', () => {
  it('escapes the five special characters in text and attributes', () => {
    assert.equal(esc(`a&b<c>d"e'f`), 'a&amp;b&lt;c&gt;d&quot;e&apos;f');
  });

  it('drops characters XML 1.0 cannot carry (never sends broken XML)', () => {
    assert.equal(esc('a\u0000b\u0001c\u000bd￾e'), 'abcde');
    assert.equal(esc('ok\tline\nend'), 'ok\tline\nend');
    assert.equal(esc('lone \ud800 surrogate'), 'lone  surrogate');
    assert.equal(esc('pair 😀'), 'pair 😀');
  });

  it('user input cannot inject elements', () => {
    const name = 'x</domain:name><domain:pw>stolen';
    const xml = `<domain:name>${esc(name)}</domain:name>`;
    const el = parseXml(`<r xmlns:domain="${NS.domain}">${xml}</r>`);
    assert.equal(el.children.length, 1);
    assert.equal(el.children[0]!.text, name);
  });
});

describe('XML reading', () => {
  it('is namespace-aware: any prefix, or a default namespace, for the same element', () => {
    for (const doc of [
      `<epp xmlns="${NS.epp}"><response><resData><d:infData xmlns:d="${NS.domain}"><d:name>a.in</d:name></d:infData></resData></response></epp>`,
      `<e:epp xmlns:e="${NS.epp}"><e:response><e:resData><infData xmlns="${NS.domain}"><name>a.in</name></infData></e:resData></e:response></e:epp>`,
    ]) {
      const root = parseXml(doc);
      const inf = child(child(child(root, NS.epp, 'response'), NS.epp, 'resData'), NS.domain, 'infData');
      assert.equal(textOf(inf, NS.domain, 'name'), 'a.in');
    }
  });

  it('does not confuse a look-alike element from another namespace', () => {
    const root = parseXml(`<epp xmlns="${NS.epp}"><response xmlns="urn:evil">x</response></epp>`);
    assert.equal(child(root, NS.epp, 'response'), null);
  });

  it('refuses a DOCTYPE (no entity can be declared)', () => {
    assert.throws(() => parseXml('<?xml version="1.0"?><!DOCTYPE epp [<!ENTITY x "y">]><epp/>'), XmlError);
    assert.throws(() => parseXml('<!DOCTYPE epp SYSTEM "http://203.0.113.10/x.dtd"><epp/>'), /DOCTYPE/);
  });

  it('refuses external and undeclared entities (XXE, billion laughs)', () => {
    assert.throws(() => parseXml('<epp>&xxe;</epp>'), /entity/);
    assert.throws(() => parseXml('<epp a="&lol;"/>'), /entity/);
    assert.throws(() => parseXml('<epp>a & b</epp>'), /entity/);
  });

  it('decodes the predefined entities and character references', () => {
    assert.equal(parseXml('<a>&lt;&gt;&amp;&quot;&apos;&#65;&#x42;&#x1F600;</a>').text, `<>&"'AB\u{1F600}`);
  });

  it('refuses character references to characters XML forbids', () => {
    assert.throws(() => parseXml('<a>&#0;</a>'), XmlError);
    assert.throws(() => parseXml('<a>&#xD800;</a>'), XmlError);
  });

  it('reads CDATA, skips comments and processing instructions', () => {
    const el = parseXml('<?xml version="1.0" encoding="UTF-8"?><!-- hi --><a><!-- c --><![CDATA[<raw>&]]><?pi x?></a><!-- end -->');
    assert.equal(el.text, '<raw>&');
  });

  it('refuses a non-UTF-8 encoding declaration', () => {
    assert.throws(() => parseXml('<?xml version="1.0" encoding="ISO-8859-1"?><a/>'), /encoding/);
  });

  it('refuses malformed documents', () => {
    for (const bad of ['', 'text', '<a>', '<a></b>', '<a/><b/>', '<a x=1/>', '<a x="1" x="2"/>', '<p:a/>', '<a xmlns:p=""/>', '<a>x</a>trailing', '<a x="<"/>', '<a x="1"y="2"/>']) {
      assert.throws(() => parseXml(bad), XmlError, JSON.stringify(bad));
    }
  });

  it('limits nesting depth', () => {
    assert.throws(() => parseXml('<a>'.repeat(100) + '</a>'.repeat(100)), /deeply/);
  });

  it('keeps namespaced attributes apart from plain ones', () => {
    const el = parseXml('<a xmlns:x="urn:x" x:s="1" s="2"/>');
    assert.equal(el.attrs.s, '2');
    assert.equal(el.attrs['{urn:x}s'], '1');
  });

  it('reads a 1 MiB answer quickly', () => {
    const items = Array.from({ length: 10_000 }, (_, i) => `<d:cd><d:name avail="1">name${i}.in</d:name></d:cd>`).join('');
    const doc = `<epp xmlns="${NS.epp}"><response><resData><d:chkData xmlns:d="${NS.domain}">${items}</d:chkData></resData></response></epp>`;
    const t = performance.now();
    parseXml(doc);
    assert.ok(performance.now() - t < 1000);
  });
});
