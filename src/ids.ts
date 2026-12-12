import { randomBytes, randomInt } from 'node:crypto';

import { invalid } from './errors.js';

const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const LOWER = 'abcdefghijklmnopqrstuvwxyz';
const DIGITS = '0123456789';
/** Symbols known to pass the .IN Registry's auth code policy. */
const SYMBOLS = '!=+-';

const pick = (set: string) => set[randomInt(set.length)]!;

/**
 * A random auth code from the operating system's CSPRNG: `length` characters (default 16,
 * 8 to 64) with at least one upper-case letter, one lower-case letter, one digit and one of `!=+-`.
 */
export function generateAuthCode(length = 16): string {
  if (!Number.isInteger(length) || length < 8 || length > 64) throw invalid('generateAuthCode length must be a whole number from 8 to 64');
  const all = UPPER + LOWER + DIGITS + SYMBOLS;
  const chars = [pick(UPPER), pick(LOWER), pick(DIGITS), pick(SYMBOLS)];
  while (chars.length < length) chars.push(pick(all));
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j]!, chars[i]!];
  }
  return chars.join('');
}

/**
 * A random contact id: `prefix_` and lower-case letters and digits, at most 16 characters
 * (EPP's limit). Without a prefix: 12 random characters.
 */
export function generateContactId(prefix = ''): string {
  const p = prefix.toLowerCase();
  if (!/^[a-z0-9]{0,8}$/.test(p)) throw invalid('the contact id prefix must be at most 8 letters and digits');
  // Lower case: the registry stores contact ids in lower case (a create of OK_V2XZ… came back as
  // ok_v2xz… on OT&E, 12 Dec 2026), so the id generated is the id stored.
  if (!p) {
    let id = '';
    for (let i = 0; i < 12; i++) id += pick(LOWER + DIGITS);
    return id;
  }
  const room = Math.min(10, 16 - p.length - 1);
  let tail = '';
  for (let i = 0; i < room; i++) tail += pick(LOWER + DIGITS);
  return `${p}_${tail}`;
}

/** Makes unique client transaction ids: `PREFIX-command-<time><seq><random>`, at most 64 characters. */
export class ClTRIDFactory {
  private seq = 0;
  private readonly prefix: string;

  constructor(prefix: string) {
    this.prefix = prefix || 'NIXI';
  }

  next(command: string): string {
    this.seq = (this.seq + 1) % 0x7fffffff;
    const op = command.replace(/[^A-Za-z0-9]+/g, '-').slice(0, 24);
    return `${this.prefix}-${op}-${Date.now().toString(36)}${this.seq.toString(36)}${randomBytes(3).toString('hex')}`.slice(0, 64);
  }
}
