/**
 * Secrets never reach a log or an error: every `<pw>` / `<newPW>` element and everything inside
 * an `<authInfo>` element (any prefix, any depth) becomes `****`, and so does every literal
 * secret value given, in its plain and its XML-escaped form.
 */
import { esc } from './xml.js';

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

export function maskText(text: string, secrets: readonly (string | null | undefined)[] = []): string {
  let out = text;
  // Longest first, so a secret that contains another is masked whole.
  const list = [...new Set(secrets.filter((s): s is string => typeof s === 'string' && s.length >= MIN_SECRET))].sort((a, b) => b.length - a.length);
  for (const s of list) {
    out = out.split(s).join(MASK);
    const escaped = esc(s);
    if (escaped !== s) out = out.split(escaped).join(MASK);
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
