/**
 * Secrets never reach a log or an error: every `<pw>` / `<newPW>` element and everything inside
 * an `<authInfo>` element (any prefix, any depth) becomes `****`, and so does every literal
 * secret value given, in every spelling XML allows: each character raw or as a decimal or hex
 * character reference (any leading zeros), and & < > " ' also by name, in any mix. A registry
 * that escapes only "&" in an echoed value is masked as well as one that escapes all five.
 */
export const MASK = '****';

const SECRET_ELEMENTS = /<((?:[A-Za-z_][\w.-]*:)?(?:pw|newPW|authInfo))(\s[^>]*)?>[\s\S]*?<\/\1\s*>/g;
/** The shortest value masked by its text (shorter ones would mask ordinary words). */
const MIN_SECRET = 4;

export function maskXml(xml: string, secrets: readonly (string | null | undefined)[] = []): string {
  return maskText(
    xml.replace(SECRET_ELEMENTS, (_m, tag: string, attrs: string | undefined) => `<${tag}${attrs ?? ''}>${MASK}</${tag}>`),
    secrets,
  );
}

const NAMED: Record<string, string> = { '&': 'amp', '<': 'lt', '>': 'gt', '"': 'quot', "'": 'apos' };
const PATTERNS = new Map<string, RegExp>();

/** A pattern for `secret` in any XML spelling (see the top of this file). */
function anySpelling(secret: string): RegExp {
  let re = PATTERNS.get(secret);
  if (re) return re;
  let src = '';
  for (const ch of secret) {
    const cp = ch.codePointAt(0)!;
    const hex = cp.toString(16).replace(/[a-f]/g, (d) => `[${d}${d.toUpperCase()}]`);
    const alts = [ch.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&'), `&#0*${cp};`, `&#[xX]0*${hex};`];
    if (NAMED[ch]) alts.push(`&${NAMED[ch]};`);
    src += `(?:${alts.join('|')})`;
  }
  re = new RegExp(src, 'g');
  if (PATTERNS.size >= 256) PATTERNS.clear();
  PATTERNS.set(secret, re);
  return re;
}

export function maskText(text: string, secrets: readonly (string | null | undefined)[] = []): string {
  let out = text;
  // Longest first, so a secret that contains another is masked whole.
  const list = [...new Set(secrets.filter((s): s is string => typeof s === 'string' && s.length >= MIN_SECRET))].sort((a, b) => b.length - a.length);
  for (const s of list) {
    // Every spelling other than the plain one holds a "&".
    out = out.includes('&') ? out.replace(anySpelling(s), MASK) : out.split(s).join(MASK);
  }
  return out;
}

const PASSWORD_VALUES = /<((?:[A-Za-z_][\w.-]*:)?(?:pw|newPW))(?:\s[^>]*)?>([\s\S]*?)<\/\1\s*>/g;
const UNESCAPE: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'" };

/** Every password and auth code a command we built carries (for masking what the registry echoes). */
export function secretsInXml(xml: string): string[] {
  const out: string[] = [];
  for (const m of xml.matchAll(PASSWORD_VALUES)) {
    const v = m[2]!.replace(/&(?:amp|lt|gt|quot|apos);/g, (e) => UNESCAPE[e]!);
    if (v) out.push(v);
  }
  return out;
}
