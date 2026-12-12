/** Real TLS against the fake registry: verification of both sides, SNI, versions, connect failures. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import tls from 'node:tls';
import { after, before, describe, it } from 'node:test';

import { NixiEppClient } from '../src/client.js';
import { isNixiEppError, type ErrorKind } from '../src/errors.js';
import { makePki, type Pki } from './helpers/certs.js';
import { clientFor, optionsFor } from './helpers/common.js';
import { FakeRegistry } from './helpers/fake-registry.js';

/** `openssl s_server` requiring a client certificate from the test client CA; null when it cannot start. */
async function opensslServer(p: Pki): Promise<{ port: number; stop(): void } | null> {
  const probe = net.createServer();
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  const port = (probe.address() as net.AddressInfo).port;
  await new Promise<void>((r) => probe.close(() => r()));
  const child = spawn('openssl', ['s_server', '-accept', `127.0.0.1:${port}`, '-cert', p.server.certFile, '-key', p.server.keyFile, '-CAfile', p.clientCa.certFile, '-Verify', '1', '-verify_return_error', '-quiet'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const ready = await new Promise<boolean>((resolve) => {
    const deadline = setTimeout(() => resolve(false), 3000);
    const poll = () => {
      const s = net.connect(port, '127.0.0.1', () => {
        s.destroy();
        clearTimeout(deadline);
        resolve(true);
      });
      s.on('error', () => setTimeout(poll, 50));
    };
    child.on('error', () => resolve(false));
    poll();
  });
  if (!ready) {
    child.kill();
    return null;
  }
  return { port, stop: () => child.kill() };
}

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

const failsWith = (kind: ErrorKind, retryable: boolean, pattern?: RegExp) => (err: unknown) => {
  assert.ok(isNixiEppError(err), String(err));
  assert.equal(err.kind, kind, err.message);
  assert.equal(err.retryable, retryable);
  if (pattern) assert.match(err.message, pattern);
  return true;
};

describe('TLS', () => {
  it('connects with mutual TLS, reads the greeting and logs in', async () => {
    const { client, events } = clientFor(fake, pki);
    const greeting = await client.connect();
    assert.equal(greeting.serverId, 'nixi EPP Server - test');
    assert.ok(greeting.objURIs.includes('urn:ietf:params:xml:ns:domain-1.0'));
    assert.match(greeting.serverDate, /^\d{4}-\d{2}-\d{2}T/);
    assert.ok(client.connected);
    // Only the extensions this library uses, and only those offered.
    assert.deepEqual([...client.extensions].sort(), ['urn:ietf:params:xml:ns:fee-0.7', 'urn:ietf:params:xml:ns:idn-1.0', 'urn:ietf:params:xml:ns:rgp-1.0', 'urn:ietf:params:xml:ns:secDNS-1.1']);
    const connect = events.find((e) => e.type === 'connect');
    assert.match(connect!.message!, /TLSv1\.[23]/);
    await client.close();
    assert.equal(client.connected, false);
  });

  it('sends SNI with the host name', async () => {
    let seen: string | undefined;
    const pkiServer = await FakeRegistry.start({ pki, tls: { SNICallback: (name, cb) => ((seen = name), cb(null, tls.createSecureContext({ key: pki.server.key, cert: pki.server.cert, ca: pki.clientCa.cert }))) } });
    try {
      const { client } = clientFor(pkiServer, pki);
      await client.connect();
      await client.close();
      assert.equal(seen, 'localhost');
    } finally {
      await pkiServer.close();
    }
  });

  it('works with a server limited to TLS 1.2', async () => {
    const f12 = await FakeRegistry.start({ pki, tls: { maxVersion: 'TLSv1.2' } });
    try {
      const { client, events } = clientFor(f12, pki);
      await client.connect();
      await client.close();
      assert.match(events.find((e) => e.type === 'connect')!.message!, /TLSv1\.2/);
    } finally {
      await f12.close();
    }
  });

  it('refuses a server older than TLS 1.2', async () => {
    const f11 = await FakeRegistry.start({ pki, tls: { minVersion: 'TLSv1', maxVersion: 'TLSv1.1', ciphers: 'DEFAULT@SECLEVEL=0' } });
    try {
      const { client } = clientFor(f11, pki);
      await assert.rejects(client.connect(), (err: unknown) => isNixiEppError(err) && ['connect', 'transport'].includes(err.kind));
      assert.equal(f11.logins, 0);
    } finally {
      await f11.close();
    }
  });

  it('refuses a server certificate from another CA (server_cert, not retryable)', async () => {
    const { client } = clientFor(fake, pki, { caFile: pki.rogueCa.cert });
    await assert.rejects(client.connect(), failsWith('server_cert', false, /did not verify/));
  });

  it('refuses a server certificate for another host name', async () => {
    const wrong = await FakeRegistry.start({ pki, serverCert: pki.wrongHost });
    try {
      const { client } = clientFor(wrong, pki);
      await assert.rejects(client.connect(), failsWith('server_cert', false));
      assert.equal(wrong.logins, 0);
    } finally {
      await wrong.close();
    }
  });

  it('NODE_TLS_REJECT_UNAUTHORIZED=0 does not switch verification off', async () => {
    const before = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    try {
      const { client } = clientFor(fake, pki, { caFile: pki.rogueCa.cert });
      await assert.rejects(client.connect(), failsWith('server_cert', false));
    } finally {
      if (before === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = before;
    }
  });

  it('the bundled registry CA does not trust a test server (no silent fallback)', async () => {
    // Pointing at the fake by IP with the PRODUCTION CA as caFile: must fail verification.
    const { PRODUCTION_CA } = await import('../src/ca.js');
    const { client } = clientFor(fake, pki, { caFile: PRODUCTION_CA });
    await assert.rejects(client.connect(), failsWith('server_cert', false));
  });

  it('a client certificate the registry refuses with a TLS alert is client_cert (not retryable)', async (t) => {
    // The registry's TLS is OpenSSL, which answers a bad client certificate with an alert (under
    // TLS 1.3 it arrives on the first read). openssl s_server does the same.
    const srv = await opensslServer(pki);
    if (!srv) return t.skip('openssl s_server is not available');
    try {
      const client = new NixiEppClient({ ...optionsFor(fake, pki), host: 'localhost', port: srv.port, certificate: pki.rogue.cert, privateKey: pki.rogue.key });
      await assert.rejects(client.connect(), failsWith('client_cert', false, /refused this client certificate/));
    } finally {
      srv.stop();
    }
  });

  it('a client certificate the fake drops without an alert never logs in', async () => {
    const logins = fake.logins;
    const { client } = clientFor(fake, pki, { certificate: pki.rogue.cert, privateKey: pki.rogue.key });
    await assert.rejects(client.connect(), (err: unknown) => isNixiEppError(err) && ['client_cert', 'connect'].includes(err.kind));
    assert.equal(fake.logins, logins);
  });

  it('a certificate for another client ID is an auth failure (2200 at login)', async () => {
    const otherCn = pki.issue({ cn: 'another_in' });
    const { client } = clientFor(fake, pki, { certificate: otherCn.cert, privateKey: otherCn.key });
    await assert.rejects(client.connect(), failsWith('auth', false, /does not match certificate commonName/));
  });

  it('connection refused is a retryable connect error that hints at the IP whitelist', async () => {
    const srv = net.createServer();
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as net.AddressInfo).port;
    await new Promise<void>((r) => srv.close(() => r()));
    const client = new NixiEppClient({ ...optionsFor(fake, pki), host: '127.0.0.1', port });
    await assert.rejects(client.connect(), failsWith('connect', true, /ECONNREFUSED.*whitelist/));
  });

  it('a server that accepts TCP and never answers is a timeout within the connect deadline', async () => {
    const hole = await FakeRegistry.start({ pki, blackhole: true });
    try {
      const client = new NixiEppClient({ ...optionsFor(hole, pki), host: '127.0.0.1', timeouts: { connect: 0.3, read: 5 } });
      const t = Date.now();
      await assert.rejects(client.connect(), failsWith('timeout', true, /no greeting/));
      assert.ok(Date.now() - t < 2000);
    } finally {
      await hole.close();
    }
  });

  it('a server that closes before the greeting is a connect error', async () => {
    const srv = net.createServer((s) => s.destroy());
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const client = new NixiEppClient({ ...optionsFor(fake, pki), host: '127.0.0.1', port: (srv.address() as net.AddressInfo).port });
      await assert.rejects(client.connect(), failsWith('connect', true));
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it('an encrypted key works with its passphrase', async () => {
    const { client } = clientFor(fake, pki, { privateKey: pki.encrypt(pki.client, 'pass-phrase-1'), passphrase: 'pass-phrase-1' });
    await client.connect();
    await client.close();
  });

  it('a full chain (leaf + CA) is accepted', async () => {
    const { client } = clientFor(fake, pki, { certificate: pki.client.cert + pki.clientCa.cert });
    await client.connect();
    await client.close();
  });
});
