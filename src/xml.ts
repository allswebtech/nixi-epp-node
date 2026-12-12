/**
 * The XML this library needs, and nothing that can be abused.
 *
 * Writing: every value goes through `esc` (text and attribute values alike).
 * Reading: `parseXml` is a small namespace-aware parser. It refuses a DOCTYPE outright, so no
 * entity can be declared, and decodes only the five predefined entities and numeric character
 * references: there is no DTD, no external entity and no network access to switch off.
 */

/** Characters XML 1.0 cannot carry at all. They are dropped rather than sent. */
// eslint-disable-next-line no-control-regex
const INVALID_XML_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };

/** Escape a value for an element body or a quoted attribute. */
export function esc(value: string | number): string {
  return String(value)
    .replace(INVALID_XML_CHARS, '')
    .replace(/[&<>"']/g, (c) => ESCAPES[c]!);
}

export interface XmlElement {
  /** Namespace URI ('' when the element has none). */
  ns: string;
  /** Local name, without prefix. */
  name: string;
  /** Unprefixed attributes by name; namespaced ones as `{uri}name`. */
  attrs: Record<string, string>;
  children: XmlElement[];
  /** Direct text content (CDATA included), not trimmed. */
  text: string;
}

export class XmlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'XmlError';
  }
}

const MAX_DEPTH = 64;
const NAME = /[A-Za-z_À-￯][\w.\-·À-￯]*(?::[A-Za-z_À-￯][\w.\-·À-￯]*)?/y;
const SPACE = /[ \t\r\n]*/y;
const ENTITY = /&(?:(lt|gt|amp|quot|apos)|#([0-9]{1,7})|#x([0-9a-fA-F]{1,6}));/y;
const PREDEFINED: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const XMLNS_URI = 'http://www.w3.org/2000/xmlns/';
const XML_URI = 'http://www.w3.org/XML/1998/namespace';

function decode(raw: string, at: number): string {
  let i = raw.indexOf('&');
  if (i < 0) return raw;
  let out = '';
  let last = 0;
  while (i >= 0) {
    ENTITY.lastIndex = i;
    const m = ENTITY.exec(raw);
    if (!m) throw new XmlError(`entity references other than the five predefined ones are refused (offset ${at + i})`);
    out += raw.slice(last, i);
    if (m[1]) out += PREDEFINED[m[1]];
    else {
      const code = m[2] ? Number.parseInt(m[2], 10) : Number.parseInt(m[3]!, 16);
      const ok = code === 0x9 || code === 0xa || code === 0xd || (code >= 0x20 && code <= 0xd7ff) || (code >= 0xe000 && code <= 0xfffd) || (code >= 0x10000 && code <= 0x10ffff);
      if (!ok) throw new XmlError(`invalid character reference (offset ${at + i})`);
      out += String.fromCodePoint(code);
    }
    last = i + m[0].length;
    i = raw.indexOf('&', last);
  }
  return out + raw.slice(last);
}

interface Scope {
  [prefix: string]: string;
}

/** Parse one XML document (UTF-8, already decoded). Throws `XmlError` on anything malformed or unsafe. */
export function parseXml(input: string): XmlElement {
  const s = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  let i = 0;
  const fail = (msg: string): never => {
    throw new XmlError(`${msg} (offset ${i})`);
  };
  const skipSpace = () => {
    SPACE.lastIndex = i;
    SPACE.exec(s);
    i = SPACE.lastIndex;
  };
  const readName = (): string => {
    NAME.lastIndex = i;
    const m = NAME.exec(s);
    if (!m) fail('invalid name');
    i = NAME.lastIndex;
    return m![0];
  };
  /** Comments, processing instructions and white space between markup; DOCTYPE is refused. */
  const skipMisc = (inProlog: boolean) => {
    for (;;) {
      skipSpace();
      if (s.startsWith('<?', i)) {
        const end = s.indexOf('?>', i + 2);
        if (end < 0) fail('unterminated processing instruction');
        const body = s.slice(i + 2, end);
        if (/^xml[\s?]/i.test(body + ' ')) {
          if (!inProlog || i !== 0) fail('XML declaration not at the start');
          const enc = /encoding\s*=\s*["']([^"']*)["']/.exec(body);
          if (enc && !/^utf-?8$/i.test(enc[1]!)) fail(`encoding ${enc[1]} is refused (EPP is UTF-8)`);
        }
        i = end + 2;
      } else if (s.startsWith('<!--', i)) {
        const end = s.indexOf('-->', i + 4);
        if (end < 0) fail('unterminated comment');
        i = end + 3;
      } else if (s.startsWith('<!', i)) {
        fail('DOCTYPE and other declarations are refused');
      } else return;
    }
  };

  const parseElement = (parentScope: Scope, depth: number): XmlElement => {
    if (depth > MAX_DEPTH) fail('elements nested too deeply');
    i++; // '<'
    const qname = readName();
    const rawAttrs: Array<[string, string]> = [];
    let scope = parentScope;
    let selfClosing = false;
    for (;;) {
      const before = i;
      skipSpace();
      if (s[i] === '>') {
        i++;
        break;
      }
      if (s[i] === '/' && s[i + 1] === '>') {
        i += 2;
        selfClosing = true;
        break;
      }
      if (i >= s.length) fail('unterminated start tag');
      if (i === before) fail('attributes must be separated by white space');
      const attrName = readName();
      skipSpace();
      if (s[i] !== '=') fail('attribute without a value');
      i++;
      skipSpace();
      const quote = s[i];
      if (quote !== '"' && quote !== "'") fail('unquoted attribute value');
      const close = s.indexOf(quote!, i + 1);
      if (close < 0) fail('unterminated attribute value');
      const raw = s.slice(i + 1, close);
      if (raw.includes('<')) fail('"<" in an attribute value');
      const value = decode(raw, i + 1).replace(/[\t\n\r]/g, ' ');
      i = close + 1;
      if (attrName === 'xmlns' || attrName.startsWith('xmlns:')) {
        if (scope === parentScope) scope = Object.create(parentScope) as Scope;
        if (attrName === 'xmlns:xmlns' || (attrName === 'xmlns:xml' && value !== XML_URI)) fail(`${attrName} cannot be declared`);
        const prefix = attrName === 'xmlns' ? '' : attrName.slice(6);
        if (prefix && !value) fail(`namespace prefix ${prefix} bound to an empty URI`);
        scope[prefix] = value;
      } else rawAttrs.push([attrName, value]);
    }
    const colon = qname.indexOf(':');
    const prefix = colon < 0 ? '' : qname.slice(0, colon);
    const ns = prefix === 'xml' ? XML_URI : scope[prefix];
    if (ns === undefined && prefix) fail(`unbound namespace prefix ${prefix}`);
    // No prototype: a lookup like attrs.constructor never finds an inherited member.
    const el: XmlElement = { ns: ns ?? '', name: colon < 0 ? qname : qname.slice(colon + 1), attrs: Object.create(null) as Record<string, string>, children: [], text: '' };
    for (const [name, value] of rawAttrs) {
      const c = name.indexOf(':');
      let key = name;
      if (c >= 0) {
        const p = name.slice(0, c);
        const uri = p === 'xml' ? XML_URI : scope[p];
        if (uri === undefined || uri === XMLNS_URI) fail(`unbound namespace prefix ${p}`);
        key = `{${uri}}${name.slice(c + 1)}`;
      }
      if (Object.hasOwn(el.attrs, key)) fail(`duplicate attribute ${name}`);
      el.attrs[key] = value;
    }
    if (selfClosing) return el;
    for (;;) {
      const lt = s.indexOf('<', i);
      if (lt < 0) fail(`unclosed element <${qname}>`);
      if (lt > i) el.text += decode(s.slice(i, lt), i);
      i = lt;
      if (s.startsWith('</', i)) {
        i += 2;
        const name = readName();
        if (name !== qname) fail(`mismatched end tag </${name}> for <${qname}>`);
        skipSpace();
        if (s[i] !== '>') fail('malformed end tag');
        i++;
        return el;
      }
      if (s.startsWith('<!--', i)) {
        const end = s.indexOf('-->', i + 4);
        if (end < 0) fail('unterminated comment');
        i = end + 3;
      } else if (s.startsWith('<![CDATA[', i)) {
        const end = s.indexOf(']]>', i + 9);
        if (end < 0) fail('unterminated CDATA section');
        el.text += s.slice(i + 9, end);
        i = end + 3;
      } else if (s.startsWith('<?', i)) {
        const end = s.indexOf('?>', i + 2);
        if (end < 0) fail('unterminated processing instruction');
        i = end + 2;
      } else if (s.startsWith('<!', i)) {
        fail('DOCTYPE and other declarations are refused');
      } else {
        el.children.push(parseElement(scope, depth + 1));
      }
    }
  };

  skipMisc(true);
  if (s[i] !== '<') fail('no root element');
  // Scopes have no prototype, so an unbound prefix such as "constructor" is never found on Object.prototype.
  const rootScope = Object.create(null) as Scope;
  rootScope.xml = XML_URI;
  const root = parseElement(rootScope, 1);
  skipMisc(false);
  if (i < s.length) fail('content after the root element');
  return root;
}

// ─── lookups by namespace and local name ─────────────────────────────────

export function child(el: XmlElement | null | undefined, ns: string, name: string): XmlElement | null {
  if (!el) return null;
  for (const c of el.children) if (c.name === name && c.ns === ns) return c;
  return null;
}

export function children(el: XmlElement | null | undefined, ns: string, name: string): XmlElement[] {
  return el ? el.children.filter((c) => c.name === name && c.ns === ns) : [];
}

/** Trimmed text of a child element, or null when it is absent or empty. */
export function textOf(el: XmlElement | null | undefined, ns: string, name: string): string | null {
  const c = child(el, ns, name);
  if (!c) return null;
  const t = c.text.trim();
  return t === '' ? null : t;
}

/** Every element below `el` (depth first, `el` excluded) with this name. */
export function descendants(el: XmlElement | null | undefined, ns: string, name: string): XmlElement[] {
  const out: XmlElement[] = [];
  const walk = (e: XmlElement) => {
    for (const c of e.children) {
      if (c.name === name && c.ns === ns) out.push(c);
      walk(c);
    }
  };
  if (el) walk(el);
  return out;
}

/** All text below an element, white space collapsed. */
export function deepText(el: XmlElement): string {
  let out = el.text;
  for (const c of el.children) out += ' ' + deepText(c);
  return out.replace(/\s+/g, ' ').trim();
}
