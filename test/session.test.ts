/**
 * The session rules: clTRID on every command and checked on every answer; any desync, deadline,
 * bad frame or 2500–2502 ends the session with nothing more sent (no logout); in step, a failure
 * still ends with a logout. Masking in logs and errors. No global state.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';

import { NixiEppClient } from '../src/client.js';
import { isNixiEppError, type ErrorKind } from '../src/errors.js';
import { makePki, type Pki } from './helpers/certs.js';
import { clientFor, optionsFor, until } from './helpers/common.js';
import { FakeRegistry, PASSWORD } from './helpers/fake-registry.js';

let pki: Pki;
let fake: FakeRegistry;
before(async () => {
  pki = makePki();
  fake = await FakeRegistry.start({ pki });
});
after(async () => {
  await fake.close();
  pki.cleanup();
});
beforeEach(() => {
  fake.seedDomain('example.in');
});

const failsWith = (kind: ErrorKind, retryable: boolean, pattern?: RegExp) => (err: unknown) => {
  assert.ok(isNixiEppError(err), String(err));
  assert.equal(err.kind, kind, err.message);
  assert.equal(err.retryable, retryable, err.message);
  if (pattern) assert.match(err.message, pattern);
  return true;
};

/** Connect, script the next answer, run one command, and report what the registry received after it. */
async function faulty(step: Parameters<FakeRegistry['next']>[0], read = 5) {
  const { client, events } = clientFor(fake, pki, { timeouts: { connect: 5, read } });
  await client.connect();
  const before = fake.commands.length;
  fake.next(step);
  const result = await client.domain.info('example.in').then(
    () => null,
    (e: unknown) => e,
  );
  return { client, events, err: result, sentAfter: () => fake.commands.slice(before) };
}

/** After a fault: the session is dead, no logout was sent, and close() sends nothing either. */
async function assertDeadWithoutLogout(client: NixiEppClient, sentAfter: () => string[]) {
  assert.equal(client.connected, false);
  await assert.rejects(client.domain.check(['example.in']), failsWith('protocol', true, /session ended/));
  const logouts = fake.logouts;
  await client.close();
  await client.close();
  assert.equal(fake.logouts, logouts);
  assert.deepEqual(sentAfter(), ['domain:info']);
}

describe('clTRID', () => {
  it('every command carries a unique clTRID with the prefix', async () => {
    const { client } = clientFor(fake, pki, { clTRIDPrefix: 'EXA' });
    const from = fake.received.length;
    await client.withSession(async (c) => {
      await c.domain.check(['a.in']);
      await c.domain.check(['b.in']);
    });
    const ids = fake.received.slice(from).map((x) => /<clTRID>([^<]+)<\/clTRID>/.exec(x)?.[1]);
    assert.equal(ids.length, 4);
    assert.ok(ids.every((id) => id && id.startsWith('EXA-')));
    assert.equal(new Set(ids).size, 4);
  });

  it('a wrong clTRID in the answer ends the session: protocol, retryable, nothing more sent', async () => {
    const { client, err, sentAfter } = await faulty('wrongClTRID');
    assert.ok(failsWith('protocol', true, /carries clTRID "SOMEONE-ELSE-1".*out of step/)(err));
    await assertDeadWithoutLogout(client, sentAfter);
  });

  it('an answer without clTRID ends the session: protocol, retryable, nothing more sent', async () => {
    // We always send a clTRID, and every answer in the registry's guide echoes it.
    const { client, err, sentAfter } = await faulty('noClTRID');
    assert.ok(failsWith('protocol', true, /answer to domain:info carries no clTRID.*out of step/)(err));
    await assertDeadWithoutLogout(client, sentAfter);
  });

  it('a login answer without clTRID fails the connect and nothing more is sent', async () => {
    const { client } = clientFor(fake, pki);
    const before = fake.commands.length;
    fake.next('noClTRID');
    await assert.rejects(client.connect(), failsWith('protocol', true, /answer to login carries no clTRID/));
    assert.deepEqual(fake.commands.slice(before), ['login']);
    assert.equal(client.connected, false);
  });

  it('the greeting has no clTRID and needs none (hello still works)', async () => {
    const { client } = clientFor(fake, pki);
    await client.connect();
    assert.equal((await client.hello()).serverId, 'nixi EPP Server - test');
    await client.close();
  });

  it('the result carries the clTRID that was sent and the svTRID that came back', async () => {
    const { client } = clientFor(fake, pki);
    const info = await client.withSession((c) => c.domain.info('example.in'));
    assert.match(info.clTRID, /^NIXI-domain-info-/);
    assert.match(info.svTRID, /^SV-/);
    assert.equal(info.code, 1000);
    assert.equal(info.message, 'Command completed successfully');
  });
});

describe('frames and deadlines', () => {
  it('no answer within the read deadline: timeout, retryable, session closed, no logout', async () => {
    const t = Date.now();
    const { client, err, sentAfter } = await faulty('silent', 0.3);
    assert.ok(failsWith('timeout', true, /did not answer within 0.3 s/)(err));
    assert.ok(Date.now() - t < 3000);
    await assertDeadWithoutLogout(client, sentAfter);
  });

  it('the deadline covers the whole frame: a trickling answer times out', async () => {
    const { client, err, sentAfter } = await faulty({ trickleMs: 20 }, 0.5);
    assert.ok(failsWith('timeout', true)(err));
    await assertDeadWithoutLogout(client, sentAfter);
  });

  it('a slow but complete answer within the deadline is fine', async () => {
    const { client, err } = await faulty({ delayMs: 150 }, 2);
    assert.equal(err, null);
    assert.ok(client.connected);
    await client.close();
  });

  it('a frame over 4 MiB is refused from its header', async () => {
    const { client, err, sentAfter } = await faulty('oversize');
    assert.ok(failsWith('protocol', true, /over the 4194304-byte limit/)(err));
    await assertDeadWithoutLogout(client, sentAfter);
  });

  it('a frame length that does not count its header is refused', async () => {
    const { client, err, sentAfter } = await faulty('tinyFrame');
    assert.ok(failsWith('protocol', true, /invalid frame length 3/)(err));
    await assertDeadWithoutLogout(client, sentAfter);
  });

  it('an answer that is not XML ends the session', async () => {
    const { client, err, sentAfter } = await faulty('garbage');
    assert.ok(failsWith('protocol', true, /not an EPP response/)(err));
    await assertDeadWithoutLogout(client, sentAfter);
  });

  it('a DOCTYPE in an answer is refused (no entity is ever expanded)', async () => {
    const { client, err, sentAfter } = await faulty('doctype');
    assert.ok(failsWith('protocol', true, /DOCTYPE/)(err));
    assert.ok(!(err as Error).message.includes('root:'));
    await assertDeadWithoutLogout(client, sentAfter);
  });

  it('a second, unasked-for frame ends the session', async () => {
    const { client } = clientFor(fake, pki);
    await client.connect();
    fake.next('extraFrame');
    await client.domain.info('example.in');
    await until(() => !client.connected);
    await assert.rejects(client.domain.info('example.in'), failsWith('protocol', true, /frame no command asked for/));
    await client.close();
  });

  it('a greeting where a response belongs ends the session', async () => {
    const { client, err } = await faulty('greetingAsAnswer');
    assert.ok(failsWith('protocol', true, /expected an EPP <response>/)(err));
    await client.close();
  });

  it('the registry closing the socket mid-command is a retryable transport error', async () => {
    const { client, err, sentAfter } = await faulty('close');
    assert.ok(failsWith('transport', true)(err));
    await assertDeadWithoutLogout(client, sentAfter);
  });

  it('an idle session the registry closed gives a clear error on the next command', async () => {
    const { client, events } = clientFor(fake, pki);
    await client.connect();
    fake.dropSessions();
    await until(() => !client.connected);
    assert.ok(events.some((e) => e.type === 'close' && /30 s/.test(e.message ?? '')));
    await assert.rejects(client.domain.info('example.in'), failsWith('protocol', true, /session ended.*connect\(\) again/));
    // Reconnecting works.
    await client.close();
    await client.connect();
    assert.equal((await client.domain.info('example.in')).name, 'example.in');
    await client.close();
  });

  it('hello keeps a session alive and returns the greeting', async () => {
    const { client } = clientFor(fake, pki);
    await client.connect();
    const g = await client.hello();
    assert.equal(g.serverId, 'nixi EPP Server - test');
    await client.close();
  });
});

describe('result codes', () => {
  it('2502 (session limit): command error, retryable, the session is closed, no logout', async () => {
    const { client, err, sentAfter } = await faulty({ code: 2502 });
    assert.ok(failsWith('command', true, /EPP 2502.*at most 10 sessions/)(err));
    assert.equal((err as { eppCode?: number }).eppCode, 2502);
    await assertDeadWithoutLogout(client, sentAfter);
  });

  for (const code of [2500, 2501]) {
    it(`${code}: retryable, session closed, no logout`, async () => {
      const { client, err, sentAfter } = await faulty({ code });
      assert.ok(failsWith('command', true, new RegExp(`EPP ${code}`))(err));
      await assertDeadWithoutLogout(client, sentAfter);
    });
  }

  it('2400 is retryable and the session stays in step', async () => {
    const { client, err } = await faulty({ code: 2400 });
    assert.ok(failsWith('command', true, /EPP 2400/)(err));
    assert.ok(client.connected);
    const logouts = fake.logouts;
    await client.close();
    assert.equal(fake.logouts, logouts + 1);
  });

  for (const code of [2001, 2004, 2201, 2302, 2303, 2304, 2306, 2308]) {
    it(`${code} is not retryable`, async () => {
      const { client, err } = await faulty({ code });
      assert.ok(failsWith('command', false, new RegExp(`EPP ${code}`))(err));
      assert.equal((err as { eppCode?: number }).eppCode, code);
      assert.ok(client.connected);
      await client.close();
    });
  }

  it('the registry reason is part of the error', async () => {
    const { client, err } = await faulty({ code: 2308, reason: 'registration of domain example.in is restricted by policy "Reserved"' });
    assert.match((err as Error).message, /restricted by policy "Reserved".*EPP 2308/);
    assert.deepEqual((err as { reasons: string[] }).reasons, ['registration of domain example.in is restricted by policy "Reserved"']);
    await client.close();
  });

  it('a 2400 at login is retryable, a 2502 at login is retryable', async () => {
    for (const code of [2400, 2502]) {
      const { client } = clientFor(fake, pki);
      fake.next({ code });
      await assert.rejects(client.connect(), failsWith('command', true));
    }
  });
});

describe('login', () => {
  it('a wrong password is an auth error: not retryable, warns about lock-outs', async () => {
    const { client } = clientFor(fake, pki, { password: 'Wrong-Pass1' });
    await assert.rejects(client.connect(), failsWith('auth', false, /login refused.*EPP 2200.*can lock the registrar account/));
    assert.equal(client.connected, false);
  });

  it('2501 at login is auth, not retryable', async () => {
    const { client } = clientFor(fake, pki);
    fake.next({ code: 2501 });
    await assert.rejects(client.connect(), failsWith('auth', false, /EPP 2501/));
  });

  it('a password longer than 16 characters is refused before anything is sent', () => {
    const before = fake.received.length;
    assert.throws(() => new NixiEppClient(optionsFor(fake, pki, { password: 'A-very-long-password-1' })), failsWith('config', false, /longer than 16.*RFC 8807.*does not offer/));
    assert.equal(fake.received.length, before);
  });

  it('asks only for extensions the greeting offered', async () => {
    const plain = await FakeRegistry.start({ pki, extURIs: ['urn:ietf:params:xml:ns:secDNS-1.1'] });
    try {
      const { client } = clientFor(plain, pki);
      await client.connect();
      assert.deepEqual(client.extensions, ['urn:ietf:params:xml:ns:secDNS-1.1']);
      const login = plain.received.find((x) => x.includes('<login>'))!;
      assert.ok(!login.includes('rgp-1.0') && !login.includes('fee-0.7') && !login.includes('loginSec'));
      // A command that needs a missing extension is refused locally.
      await assert.rejects(client.domain.restore('example.in'), failsWith('validation', false, /rgp-1.0/));
      await assert.rejects(client.domain.check(['a.in'], { fee: { command: 'create' } }), failsWith('validation', false, /fee-0.7/));
      await client.close();
    } finally {
      await plain.close();
    }
  });
});

describe('logout rules', () => {
  it('withSession logs out after a callback failure while in step', async () => {
    const { client } = clientFor(fake, pki);
    const logouts = fake.logouts;
    await assert.rejects(
      client.withSession(async (c) => {
        await c.domain.info('nope.in');
      }),
      failsWith('command', false, /EPP 2303/),
    );
    assert.equal(fake.logouts, logouts + 1);
    assert.equal(client.connected, false);
  });

  it('withSession logs out after a non-EPP exception too', async () => {
    const { client } = clientFor(fake, pki);
    const logouts = fake.logouts;
    await assert.rejects(
      client.withSession(async () => {
        throw new Error('application bug');
      }),
      /application bug/,
    );
    assert.equal(fake.logouts, logouts + 1);
  });

  it('withSession does not log out an out-of-step session', async () => {
    const { client } = clientFor(fake, pki);
    const logouts = fake.logouts;
    await assert.rejects(
      client.withSession(async (c) => {
        fake.next('wrongClTRID');
        await c.domain.info('example.in');
      }),
      failsWith('protocol', true),
    );
    assert.equal(fake.logouts, logouts);
  });

  it('close() is idempotent and safe before connect()', async () => {
    const { client } = clientFor(fake, pki);
    await client.close();
    await client.connect();
    await client.close();
    await client.close();
  });

  it('a command before connect() is a config error', async () => {
    const { client } = clientFor(fake, pki);
    await assert.rejects(client.domain.info('example.in'), failsWith('config', false, /not connected/));
  });
});

describe('reuse and concurrency', () => {
  it('one login serves many commands', async () => {
    const { client } = clientFor(fake, pki);
    const logins = fake.logins;
    await client.withSession(async (c) => {
      for (let i = 0; i < 25; i++) await c.domain.check([`free${i}.in`]);
    });
    assert.equal(fake.logins, logins + 1);
  });

  it('calls made at the same time are sent one by one, each answer to its caller', async () => {
    const { client } = clientFor(fake, pki);
    await client.connect();
    for (let i = 0; i < 10; i++) fake.seedDomain(`c${i}.in`);
    const infos = await Promise.all(Array.from({ length: 10 }, (_, i) => client.domain.info(`c${i}.in`)));
    assert.deepEqual(
      infos.map((x) => x.name),
      Array.from({ length: 10 }, (_, i) => `c${i}.in`),
    );
    await client.close();
  });

  it('many clients in one process do not share state', async () => {
    const a = clientFor(fake, pki, { clTRIDPrefix: 'AAA' });
    const b = clientFor(fake, pki, { clTRIDPrefix: 'BBB' });
    await Promise.all([a.client.connect(), b.client.connect()]);
    const [ia, ib] = await Promise.all([a.client.domain.info('example.in'), b.client.domain.info('example.in')]);
    assert.match(ia.clTRID, /^AAA-/);
    assert.match(ib.clTRID, /^BBB-/);
    fake.next('wrongClTRID');
    await assert.rejects(a.client.domain.info('example.in'));
    assert.equal(a.client.connected, false);
    assert.equal(b.client.connected, true);
    await Promise.all([a.client.close(), b.client.close()]);
  });

  it('health() opens a session when none is open and reports timings', async () => {
    const { client } = clientFor(fake, pki);
    const h = await client.health();
    assert.equal(h.greeting.serverId, 'nixi EPP Server - test');
    assert.equal(h.loginCode, 1000);
    for (const k of ['connectMs', 'loginMs', 'helloMs', 'totalMs'] as const) assert.ok(Number.isInteger(h[k]) && h[k] >= 0, k);
    assert.equal(client.connected, false);
    await client.connect();
    assert.equal((await client.health()).loginCode, null);
    assert.ok(client.connected);
    await client.close();
  });
});

describe('secrets never leak', () => {
  it('the logger sees masked XML: no password, no auth code', async () => {
    const { client, events } = clientFor(fake, pki);
    fake.seedContact('EX_C1');
    await client.withSession(async (c) => {
      await c.domain.create({ name: 'secret-test.in', registrant: 'EX_C1', contacts: {}, authInfo: 'Very$ecret-Code1' });
      await c.domain.info('secret-test.in');
    });
    const all = JSON.stringify(events);
    assert.ok(!all.includes(PASSWORD), 'password in log');
    assert.ok(!all.includes('Very$ecret-Code1'), 'auth code in log');
    assert.ok(all.includes('****'));
    assert.ok(events.some((e) => e.type === 'command' && e.command === 'login' && /<pw>\*\*\*\*<\/pw>/.test(e.request!)));
  });

  it('an error never quotes the auth code, even when the registry echoes it', async () => {
    const { client } = clientFor(fake, pki);
    await client.connect();
    const code = 'Echo&Me<Secret1';
    fake.next({ code: 2202, reason: `invalid authorization information: ${code}`, value: `<domain:pw xmlns:domain="urn:ietf:params:xml:ns:domain-1.0">${code.replaceAll('&', '&amp;').replaceAll('<', '&lt;')}</domain:pw>` });
    const err = await client.domain.transferRequest('example.in', { authInfo: code }).catch((e: unknown) => e as Error);
    assert.ok(isNixiEppError(err));
    assert.ok(!err.message.includes(code) && !err.message.includes('Echo&amp;Me'), err.message);
    assert.ok(!JSON.stringify(err.reasons).includes(code));
    assert.match(err.message, /\*\*\*\*/);
    await client.close();
  });

  it('an error never quotes the password', async () => {
    const { client } = clientFor(fake, pki);
    fake.next({ code: 2200, msg: `bad password ${PASSWORD}` });
    const err = await client.connect().catch((e: unknown) => e as Error);
    assert.ok(isNixiEppError(err));
    assert.ok(!err.message.includes(PASSWORD), err.message);
  });

  it('a throwing logger does not break the session', async () => {
    const { client } = clientFor(fake, pki, {
      logger: () => {
        throw new Error('logger down');
      },
    });
    assert.equal((await client.withSession((c) => c.domain.info('example.in'))).name, 'example.in');
  });
});

describe('password change (<newPW> at login, RFC 5730 §2.9.1.1)', () => {
  let reg: FakeRegistry;
  before(async () => {
    reg = await FakeRegistry.start({ pki });
  });
  after(() => reg.close());

  it('changes the password; the session stays open and later logins use the new one', async () => {
    const { client, events } = clientFor(reg, pki);
    const res = await client.changePassword('N3w-Pass-0001');
    assert.equal(res.code, 1000);
    assert.match(res.clTRID, /^NIXI-login-/);
    assert.equal(reg.password, 'N3w-Pass-0001');
    assert.ok(client.connected);
    const login = reg.received.filter((x) => x.includes('<login>')).at(-1)!;
    assert.match(login, /<pw>Ex4mple-Pass!<\/pw><newPW>N3w-Pass-0001<\/newPW><options>/);
    await client.close();
    await client.connect();
    assert.ok(client.connected);
    await client.close();
    const all = JSON.stringify(events);
    assert.ok(!all.includes('N3w-Pass-0001') && !all.includes(PASSWORD), 'a password reached the log');
    assert.ok(events.some((e) => e.command === 'login' && /<newPW>\*\*\*\*<\/newPW>/.test(e.request ?? '')));
    // The old password no longer works.
    await assert.rejects(clientFor(reg, pki).client.connect(), failsWith('auth', false));
    reg.password = PASSWORD;
  });

  it('on an open session: logs out first, then logs in with the new password', async () => {
    const { client } = clientFor(reg, pki);
    await client.connect();
    const before = reg.commands.length;
    await client.changePassword('N3w-Pass-0002');
    assert.deepEqual(reg.commands.slice(before), ['logout', 'login']);
    assert.equal(reg.password, 'N3w-Pass-0002');
    await client.close();
    reg.password = PASSWORD;
  });

  it('refuses a new password over 16 characters (no loginSec), too short, or equal to the current one, before sending', async () => {
    const { client } = clientFor(reg, pki);
    const before = reg.received.length;
    await assert.rejects(client.changePassword('a-very-long-new-password'), failsWith('validation', false, /newPassword is longer than 16 characters.*RFC 8807/));
    await assert.rejects(client.changePassword('short'), failsWith('validation', false, /6 to 16/));
    await assert.rejects(client.changePassword(PASSWORD), failsWith('validation', false, /differ from the current password/));
    assert.equal(reg.received.length, before);
  });

  it('a refused change keeps the old password', async () => {
    const { client } = clientFor(reg, pki);
    reg.next({ code: 2200 });
    await assert.rejects(client.changePassword('N3w-Pass-0003'), failsWith('auth', false));
    assert.equal(reg.password, PASSWORD);
    await client.connect();
    assert.ok(client.connected);
    await client.close();
  });

  it('a lost answer says the outcome is unknown, and never quotes either password', async () => {
    const { client } = clientFor(reg, pki, { timeouts: { connect: 5, read: 0.3 } });
    reg.next('silent');
    const err = await client.changePassword('N3w-Pass-0004').catch((e: unknown) => e as Error);
    assert.ok(failsWith('timeout', true, /may or may not have changed the password/)(err));
    assert.ok(!err.message.includes('N3w-Pass-0004') && !err.message.includes(PASSWORD));
    reg.password = PASSWORD;
  });
});
