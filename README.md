# NIXI EPP client for Node.js

**nixi-epp** is an EPP client for accredited registrars of the .IN Registry: register, renew, transfer and manage `.in` domains from Node.js.

[![CI](https://github.com/allswebtech/nixi-epp-node/actions/workflows/ci.yml/badge.svg)](https://github.com/allswebtech/nixi-epp-node/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/nixi-epp.svg)](https://www.npmjs.com/package/nixi-epp)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](https://nodejs.org/)

It speaks EPP (the Extensible Provisioning Protocol, RFC 5730–5734) to the .IN Registry (NIXI, the National Internet Exchange of India), the registry for `.in` domains such as `example.in` and `example.co.in`. The registry's EPP platform is operated by Tucows Registry Services (TRS), so this is also an EPP client for the Tucows Registry platform as the .IN Registry runs it.

**Also known as:** NIXI EPP client, .IN Registry EPP client (inregistry, IN Registry), Tucows Registry EPP (tucowsregistry, TRS), `.in` domain EPP library.

> **Unofficial.** This project is not affiliated with or endorsed by NIXI, the .IN Registry, or Tucows. Their names are used only to say which registry the library works with.

A PHP library with the same API exists too: [allswebtech/nixi-epp-php](https://github.com/allswebtech/nixi-epp-php).

## Contents

- [Features](#features)
- [Requirements](#requirements)
- [Install](#install)
- [Quick start](#quick-start)
- [Step by step from zero](#step-by-step-from-zero)
- [Usage](#usage)
- [Errors](#errors)
- [Troubleshooting](#troubleshooting)
- [Security notes](#security-notes)
- [Performance](#performance)
- [OT&E live suite](#ote-live-suite)
- [FAQ](#faq)
- [Related](#related)
- [Contributing](#contributing) · [License](#license)

## Features

- **Every command a registrar needs:** domain check (with prices), info, create, renew, update, delete, transfer (request, query, approve, reject, cancel), RGP restore and restore report; contact and host check, info, create, update, delete; poll request and ack; hello.
- **Helpers for the usual jobs:** set the name servers to an exact list (missing host objects are created), transfer lock on or off, contacts by role, get or reset the auth code, create missing hosts, set a host's addresses, health check with timings.
- **Extensions the registry offers:** DNSSEC (secDNS-1.1), grace period restore (rgp-1.0), fees and premium prices (fee-0.7), internationalised names (idn-1.0). The login asks only for the extensions the registry's greeting offers.
- **Internationalised names under .in:** pass `हिंदी.in` or its A-label; results carry both forms (`name` and `uname`).
- **Safe by default:** the registry's certificate is always verified (the registry's server CAs are bundled), TLS 1.2 or later, mutual TLS with your client certificate, every answer must echo the clTRID of its command (a wrong or missing one ends the session, and nothing of that answer is reported as the command's), a broken session closed without sending anything more, XML built with escaping and read with DOCTYPE, entities and unbound namespace prefixes refused, passwords and auth codes masked in logs and errors in every XML spelling.
- **Catches mistakes before they cost a session:** expired or not-yet-valid certificate, key that does not match, chain in the wrong order, CSR given as certificate, password over 16 characters, non-ASCII postal address, invalid phone format, impossible dates, out-of-range periods, a private or documentation glue address, an in-zone host without glue.
- **Small:** zero runtime dependencies (only `node:` built-ins), ESM and CommonJS builds with TypeScript types, `sideEffects: false`, nothing runs or reads a file at import, works inside bundlers (Next.js route handlers and server actions).
- **One session, many commands:** connect once and send as many commands as you like; calls made at the same time are queued, because EPP answers one command at a time. `withSession()` batches and `health()` that run at the same time share the session, and the last one to finish closes it. For work in parallel, use one client per session (the registry allows 10 per registrar).

## Requirements

- Node.js 20 or newer.
- An accredited .IN registrar account with access to the registry console.
- A client certificate issued in the registry console for your EPP client ID, and its private key.
- The public IP address of the machine that connects, whitelisted by the registry.

## Install

```sh
npm install nixi-epp
```

## Quick start

```js
import { NixiEppClient } from 'nixi-epp';

const client = new NixiEppClient({
  environment: 'ote', // 'production' when you are ready
  clientId: 'example_in',
  password: process.env.NIXI_PASSWORD,
  certificate: '/etc/nixi-epp/client.crt', // PEM text, base64-encoded PEM, or a file path
  privateKey: '/etc/nixi-epp/client.key',
});

const result = await client.withSession((c) => c.domain.check(['example.in', 'example.co.in']));
console.log(result.domains); // [{ name: 'example.in', available: false, reason: 'In use' }, …]
```

CommonJS works the same: `const { NixiEppClient } = require('nixi-epp');`.

## Step by step from zero

### 1. Accreditation and console access

You need to be an accredited registrar of the .IN Registry. Accreditation is done with NIXI; after it, the registry gives you:

- a login to the **registry console** (the web interface), for the OT&E (test) environment and later for production;
- an **EPP client ID** (in the examples here: `example_in`) and an **EPP password**.

The EPP password must be 6 to 16 characters. EPP allows longer passwords only through the Login Security extension (RFC 8807), and the .IN Registry does not offer it.

### 2. Generate an RSA 4096 key and a CSR

The registry console signs client certificates for RSA keys of 4096 bits (SHA-256). Run this on the server that will connect, so the private key never leaves it:

```sh
mkdir -p /etc/nixi-epp && cd /etc/nixi-epp
umask 077
openssl genrsa -out client.key 4096
openssl req -new -sha256 -key client.key -out client.csr -subj "/CN=example_in"
chmod 600 client.key
```

Use your own client ID in `-subj`. The console sets the certificate's subject itself, so the subject in the CSR is only a label.

To keep the key encrypted on disk, create it with a pass phrase instead, and pass the same pass phrase as the `passphrase` option:

```sh
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:4096 -aes-256-cbc -out client.key
```

### 3. Upload the CSR in the console

In the registry console, open **EPP Certificates > New**, upload (or paste) `client.csr`, and submit. The console issues the certificate.

### 4. Download the right file

The console offers four downloads. Use them like this:

| Download | What it is | Use it as |
|---|---|---|
| Certificate (leaf) | Your client certificate | `certificate` |
| Full chain | Your certificate followed by the client CA | `certificate` (also accepted) |
| Server CA chain | CAs of the registry's EPP servers, including two that expired on 9 Nov 2026 and the "TRS Production Server Root CA 2026" | Not needed: the library bundles the valid root. If you pass it as `caFile`, only the certificates valid today are used. |
| Client CA | "TRS Production Root CA 2026", which signed your certificate | Not needed by the client |

Save the certificate next to the key, for example as `/etc/nixi-epp/client.crt`. If your file starts with something other than `-----BEGIN CERTIFICATE-----`, convert it: `openssl x509 -inform der -in client.cer -out client.crt`.

Check the pair before you connect (offline, nothing is sent):

```js
import { checkCredentials } from 'nixi-epp';

const report = checkCredentials({ certificate: '/etc/nixi-epp/client.crt', privateKey: '/etc/nixi-epp/client.key', clientId: 'example_in' });
console.log(report);
// { subject: 'C=IN, O=…, CN=example_in', notAfter: '2027-…Z', daysLeft: 364, keyType: 'RSA', keyBits: 4096,
//   chainCertificates: 0, warnings: [], problems: [] }
```

`problems` lists what will fail (expired, key does not match, chain before the certificate, a CSR instead of a certificate). `warnings` lists what still works but needs attention (fewer than 30 days left, a key smaller than RSA 4096, a common name that is not your client ID).

### 5. Get your IP address whitelisted

The registry accepts EPP connections only from whitelisted IP addresses. Find the public IP of the server that connects (`curl -4 https://ifconfig.me`) and ask the registry to whitelist it, for OT&E and for production. Without it, the connection is refused or times out, and the library reports a `connect` or `timeout` error that mentions the whitelist.

### 6. Start with OT&E

OT&E (Operational Test and Evaluation) is the registry's test environment: same commands, no real domains, no charges. Use `environment: 'ote'` with your OT&E client ID, password and certificate. The library connects to `epp.ote.nixiregistry.in:700` and verifies it against the bundled OT&E root CA. To try every command on your OT&E account in one run, use the [OT&E live suite](#ote-live-suite).

### 7. First connect and hello

```js
import { NixiEppClient } from 'nixi-epp';

const client = new NixiEppClient({
  environment: 'ote',
  clientId: 'example_in',
  password: process.env.NIXI_PASSWORD,
  certificate: '/etc/nixi-epp/client.crt',
  privateKey: '/etc/nixi-epp/client.key',
  logger: (e) => console.log(e.type, e.command ?? '', e.code ?? '', e.ms ?? ''),
});

const greeting = await client.connect();
console.log(greeting.serverId, greeting.extURIs);
console.log(await client.hello());
await client.close();
```

`connect()` checks the certificate and key, opens TLS, reads the registry's greeting and logs in. If it fails, the error's `kind` says why (see [Errors](#errors)).

### 8. Go to production

When everything works on OT&E:

1. Get the production client ID, password and certificate (repeat steps 2 to 4 in the production console).
2. Make sure the production IP whitelist holds your server's IP.
3. Change `environment` to `'production'`. The library connects to `epp.nixiregistry.in:700` and verifies it against the bundled "TRS Production Server Root CA 2026".

## Usage

### The client

```js
const client = new NixiEppClient({
  environment: 'production',     // or 'ote'
  clientId: 'example_in',
  password: process.env.NIXI_PASSWORD,
  certificate: '/etc/nixi-epp/client.crt', // PEM text, base64-encoded PEM, or a file path; leaf, leaf + chain or full chain
  privateKey: '/etc/nixi-epp/client.key',  // PEM text, base64-encoded PEM, or a file path
  passphrase: process.env.NIXI_KEY_PASSPHRASE, // only for an encrypted key
  timeouts: { connect: 10, read: 30 },     // SECONDS: connect + TLS + greeting, and each command
  logger: (event) => {},                   // masked XML and timings
  clTRIDPrefix: 'EXAMPLE',                 // start of every client transaction id
  contactIdPrefix: 'EX',                   // start of generated contact ids (generated in lower case, as the registry stores them)
  // caFile, host, port: overrides for tests or a proxy; a host override needs caFile.
  // allowDocumentationAddresses: true lets RFC 5737 / RFC 3849 addresses through as glue, for a
  // local test registry only (it needs host; the .IN Registry refuses them).
});
```

The constructor only checks the options; it reads no file and opens no connection.

| Session method | What it does |
|---|---|
| `await client.connect()` | Checks the credentials, opens TLS, reads the greeting, logs in. Returns the greeting `{ serverId, serverDate, objURIs, extURIs }`. Does nothing when already connected. |
| `await client.close()` | Logs out (when the session is in step) and closes. Never throws; safe to call twice. |
| `await client.withSession(async (c) => …)` | Opens the session when needed, runs your function, then closes it, even when your function throws. Batches that run at the same time share the session; the last one to finish closes it. A session opened with `connect()` stays open. |
| `await client.hello()` | EPP hello: returns the greeting and keeps an idle session open. |
| `await client.changePassword(newPassword)` | Changes the EPP password (login with `<newPW>`, RFC 5730). An open session is logged out first; the new session stays open and later logins use the new password. 6 to 16 characters. |
| `await client.health()` | Greeting plus `connectMs`, `loginMs`, `helloMs`, `totalMs`. Uses the open session like a `withSession()` batch; opens and closes one if none is open. |
| `client.connected`, `client.greeting`, `client.extensions` | State of the current session. |

The registry ends a session after 30 seconds without a command (measured on OT&E: 30.1 s). Keep a long-lived session open with `hello()` every 20 seconds, or use `withSession()` for each batch of work. The registry allows at most 10 sessions per registrar at the same time.

Every command result carries `code` (the EPP result code), `message`, `clTRID` (the id this library sent, which the answer must echo) and `svTRID` (the registry's id). Dates are ISO 8601 UTC strings, and `date` holds the same dates as `YYYY-MM-DD`.

### Domains

```js
// Availability, in the order asked (names the registry did not answer are left out).
const { domains } = await client.domain.check(['example.in', 'example.co.in']);

// With prices (fee-0.7): command create, renew, transfer or restore.
const priced = await client.domain.check(['premium-example.in'], { fee: { command: 'create', years: 1 } });
console.log(priced.domains[0].fee); // { currency: 'INR', command: 'create', years: 1, fees: [...], total: '2000', class: 'premium' }
// On OT&E a standard name answered 500 INR a year for create, renew and transfer, and 1500 INR for a restore (class 'standard').

// Details. Only the sponsoring registrar gets authInfo; pass { authInfo } to read a domain you are transferring in.
const info = await client.domain.info('example.in');
console.log(info.statuses, info.nameservers, info.exDate, info.date.exDate, info.sponsored);
console.log(info.contacts.tech, info.contactList); // the first tech contact; every contact of every role

// After a create that timed out, is the name ours (the first create landed)? See "Errors".
await client.domain.isOurs('example.in', { registrant: 'EX_C1', createdAfter: '2026-12-12T07:00:00Z' }); // true or false

// Register. Name servers must exist as host objects first (see client.host.ensure).
const created = await client.domain.create({
  name: 'example.in',
  years: 1,
  registrant: 'EX_C1',
  contacts: { admin: 'EX_C1', tech: 'EX_C2', billing: 'EX_C1' },
  nameservers: ['ns1.example.net', 'ns2.example.net'],
  // authInfo: generated with generateAuthCode() when omitted; returned as created.authInfo
  // dsData: [{ keyTag: 12345, alg: 13, digestType: 2, digest: '…64 hex…' }],
  // fee: { amount: '2000', currency: 'INR' }, // for a premium price, from check(…, { fee })
});

// Renew: pass the current expiry day. A repeated call with the old day is refused, so it can never renew twice.
await client.domain.renew('example.in', info.date.exDate, 1);

// Update: add / rem / chg in one command.
await client.domain.update('example.in', {
  add: { nameservers: ['ns3.example.net'], statuses: ['clientTransferProhibited'], contacts: [{ type: 'tech', id: 'EX_C3' }] },
  rem: { nameservers: ['ns1.example.net'], contacts: [{ type: 'tech', id: 'EX_C2' }], dsData: 'all' },
  chg: { registrant: 'EX_C4', authInfo: 'New-Auth-Code1' },
});

await client.domain.delete('example.in');
```

Internationalised names (IDN), under `.in` and under `.भारत`: pass the Unicode form or the A-label. The library converts it with Node's built-in `domainToASCII`, sends the A-label, and returns both forms: `name` (A-label) and `uname` (Unicode). `uname` is always computed from the A-label, because the registry echoes U-labels garbled. With `idnTable`, a create also sends the registry's idn-1.0 extension (the table and the U-label); without it, no extension is sent. What the registry takes differs by TLD, as [measured on OT&E](#does-it-support-internationalised-idn-domain-names).

```js
const idn = await client.domain.create({ name: 'परीक्षा.भारत', idnTable: 'hi', registrant: 'ex_c1', contacts: { admin: 'ex_c1', tech: 'ex_c1', billing: 'ex_c1' } });
console.log(idn.name, idn.uname); // 'xn--11b5bs3a9aj6g.xn--h2brj9c' 'परीक्षा.भारत'
(await client.domain.info('परीक्षा.भारत')).idnTable; // 'hi'
```

Transfers:

```js
await client.domain.transferRequest('example.in', { authInfo: 'Code-From-Old-Registrar1', years: 1 });
await client.domain.transferQuery('example.in');
await client.domain.transferCancel('example.in');   // gaining registrar withdraws
await client.domain.transferApprove('example.in');  // losing registrar lets it go
await client.domain.transferReject('example.in');   // losing registrar refuses
```

Restore a deleted domain (RGP, RFC 3915). The domain must be in `redemptionPeriod`; after the request it is `pendingRestore`, and the report completes the restore:

```js
await client.domain.restore('example.in');
await client.domain.restoreReport('example.in', {
  preData: 'Registrant EX_C1; name servers ns1.example.net, ns2.example.net',
  postData: 'Registrant EX_C1; name servers ns1.example.net, ns2.example.net',
  delTime: '2026-12-01T10:00:00Z',
  resTime: new Date(),
  resReason: 'The registrant asked for the restore.',
  statements: [
    'This registrar has not restored the domain name in order to assume the rights to use or sell it for itself or for any third party.',
    'The information in this report is true to the best of this registrar’s knowledge.',
  ],
});
```

Helpers (several commands in one session):

```js
await client.domain.setNameservers('example.in', ['ns1.example.net', 'ns2.example.net']); // { added, removed, hostsCreated }
await client.domain.setLock('example.in', true);                                          // { locked, changed }
await client.domain.setContacts('example.in', { registrant: 'EX_C1', admin: 'EX_C1', tech: 'EX_C2' }); // { changed: ['tech'] }; each role gets exactly these
await client.domain.setContacts('example.in', { tech: ['EX_C2', 'EX_C3'] });                         // a role can hold a list
await client.domain.getAuthCode('example.in');   // { authInfo, sponsored }
await client.domain.resetAuthCode('example.in'); // { authInfo } — a new code from generateAuthCode()
```

### Contacts

Postal fields (name, org, street, city, sp, pc) must be plain ASCII: they go out as the international postal address, which the registry refuses in any other characters. Phone numbers are `+CC.NUMBER`.

```js
const c = await client.contact.create({
  // id: generated as PREFIX_XXXXXXXXXX from contactIdPrefix when omitted
  name: 'Example Person',
  org: 'Example Org',
  street: ['1 Example Road', 'Floor 2'],
  city: 'New Delhi',
  sp: 'Delhi',
  pc: '110001',
  cc: 'IN',
  voice: '+91.9876543210',
  email: 'person@example.in',
});
console.log(c.id);

await client.contact.check(['EX_C1', 'EX_C2']);  // { contacts: [{ id, available, reason }] }
await client.contact.info('EX_C1');
await client.contact.update('EX_C1', { chg: { email: 'new@example.in', voice: '+91.9876500000' } });
await client.contact.update('EX_C1', { chg: { street: ['2 New Road'], city: 'Mumbai', cc: 'IN' } }); // an address needs street, city and cc
await client.contact.delete('EX_C1');
```

### Hosts (name servers)

A host inside `.in` or `.भारत` (an in-zone host, such as `ns1.example.in` for your `example.in`) needs at least one address, its glue: the registry refuses it without one (2308 "host … requires glue", measured on OT&E), and so does the library, before sending. A host outside them (`ns1.example.net`) takes no addresses. Addresses must be public unicast IPv4 or IPv6: the library refuses private, loopback, link-local, multicast, documentation (RFC 5737, RFC 3849), benchmarking, reserved and unspecified addresses, as the registry does (2306 "address 192.0.2.53 forbidden by rule for 192.0.2.0/24, Reserved for TEST-NET-1 RFC5737"). Addresses are compared and returned in canonical form: RFC 5952 for IPv6 (lower case, `::` for the longest run of zero groups, no leading zeros) and the dotted quad for IPv4. The registry writes IPv6 back with every group (`2001:db8:0:0:5:6:7:8` for `2001:db8::5:6:7:8`, measured on OT&E), so `host.info().addrs` and `setAddresses()` would otherwise see a change where there is none. In the lines below, `ipv4`, `ipv6` and `ipv4b` stand for your name servers' public addresses.

```js
await client.host.check(['ns1.example.in']);
await client.host.create('ns1.example.in', [ipv4, ipv6]);                    // in-zone: glue required
await client.host.create('ns1.example.net');                                  // outside .in: no addresses
await client.host.info('ns1.example.in');
await client.host.update('ns1.example.in', { add: { addrs: [ipv4b] }, rem: { addrs: [ipv4] } });
await client.host.setAddresses('ns1.example.in', [ipv4b]);                    // exact list: { added, removed }
await client.host.ensure(['ns1.example.net', 'ns2.example.net']);            // creates the missing ones: { created, existing }; one created meanwhile by another worker counts as existing
await client.host.delete('ns1.example.in');
```

### Poll messages

The registry queues messages for you (transfer requests, deletions and similar). Read the oldest, handle it, then acknowledge it:

```js
for (;;) {
  const m = await client.poll.request();
  if (m.count === 0) break;
  console.log(m.id, m.qDate, m.text, m.transfer);
  await client.poll.ack(m.id);
}
```

### Utilities

```js
import { generateAuthCode, generateContactId, checkCredentials, isNixiEppError, HOSTS, NS } from 'nixi-epp';

generateAuthCode();        // 16 characters from the OS CSPRNG, upper, lower, digit and one of !=+-
generateContactId('EX');   // 'EX_7Q2M9XK4PA'
```

### Logging

`logger` receives one event per step: `connect`, `command` (with `request` and `response` XML, `code`, `ms`), `warning`, `error` and `close`. Passwords, auth codes and everything inside `<authInfo>` are replaced by `****` before the event is built. A logger that throws does not affect the session.

```js
const client = new NixiEppClient({ ...options, logger: (e) => console.log(JSON.stringify(e)) });
```

### Next.js and bundlers

The package works in a Next.js route handler or server action (Node.js runtime, not the Edge runtime). It imports only `node:` built-ins, has no dynamic `require`, and reads no file at import: the registry's CA certificates are embedded as text. Pass the certificate and key as PEM text or base64-encoded PEM (for example from environment variables), or as file paths. A value that is neither is reported by its length only, never quoted, so a key cannot end up in a log. A complete route handler is in [`examples/nextjs-route.ts`](examples/nextjs-route.ts).

More examples: [`examples/`](examples/) (check, register, renew, transfer in, poll worker, credentials check, CommonJS).

## Errors

Every error is a `NixiEppError` with `kind`, `retryable`, `message`, and where it applies `eppCode`, `clTRID`, `svTRID`, `command` and `reasons` (the registry's own explanation). Use `isNixiEppError(err)` rather than `instanceof` when your application may load both the ESM and the CommonJS build.

| `kind` | `retryable` | What happened | What to do |
|---|---|---|---|
| `config` | no | Bad options or files: certificate, key, CA, password length, not connected | Fix the setup; the message says what. |
| `client_cert` | no | The registry refused your client certificate during TLS | Use the certificate issued for this client ID, with its key; check it has not expired or been replaced. |
| `server_cert` | no | The registry's certificate did not verify | Check `environment`; do not set `host` without the right `caFile`. |
| `connect` | yes | TCP or TLS connection failed (refused, unreachable, reset) | Check the IP whitelist and the network; retry later. |
| `timeout` | yes | No answer in time. The session is closed. The registry may still have carried out the command. | Retry on a new session; after a create, a 2302 on the retry may mean the first one landed (see below). |
| `transport` | yes | The connection broke after it was open | Retry on a new session. |
| `protocol` | yes | Desync: a wrong or missing clTRID, a bad or extra frame, an answer that is not EPP. The session is closed and nothing more was sent on it. | Retry on a new session: `connect()` opens one. |
| `auth` | no | Login refused (EPP 2200 or 2501) | Check client ID, password and certificate. Do not retry in a loop: repeated failed logins can lock the registrar account. |
| `command` | only 2400 and 2500–2502 | The registry answered with a result code of 2000 or more (`eppCode`) | Read `message` and `reasons`. 2500–2502 close the session. |
| `validation` | no | Refused by the library before anything was sent | Fix the input; the message names the field. |

`retryable` means sending the command again is safe, not that the first one failed. A create, renew or transfer whose answer was lost may have been carried out, and the retry then tells you: a renew answers 2004 (its curExpDate is no longer the expiry day), a transfer request answers that one is pending, and a create answers 2302 "object exists". A 2302 on the retry of a create is either your first create or a name someone else holds; `domain.isOurs()` tells them apart:

```js
import { isNixiEppError } from 'nixi-epp';

// Register a name once, even when an answer is lost on the way.
async function register(client, input) {
  const startedAt = new Date(Date.now() - 5 * 60_000); // a little earlier, for clock differences
  for (let attempt = 1; ; attempt++) {
    try {
      return { ours: true, created: await client.domain.create(input) };
    } catch (err) {
      if (!isNixiEppError(err)) throw err;
      if (err.eppCode === 2302) {
        // On a retry, the first create may have landed: it is ours if we sponsor it, with our registrant, created since we started.
        const ours = attempt > 1 && (await client.domain.isOurs(input.name, { registrant: input.registrant, createdAfter: startedAt }));
        return { ours, created: null }; // ours === false: someone else holds the name
      }
      if (!err.retryable || attempt === 3) throw err;
      await new Promise((r) => setTimeout(r, 2000 * attempt));
      await client.connect(); // a new session (the failed one was closed)
    }
  }
}
```

## Troubleshooting

**"the client certificate expired on …" (`config`).** Issue a new certificate in the registry console (EPP Certificates > New, with a new CSR) and configure it with its key. `checkCredentials()` warns 30 days before the end.

**"the private key does not belong to the certificate" (`config`).** The key and certificate are from different pairs, often after a renewal. Use the key that made the CSR of this certificate. Compare them with `openssl x509 -noout -pubkey -in client.crt | openssl sha256` and `openssl pkey -pubout -in client.key | openssl sha256`.

**"the certificate file lists the chain before the registrar certificate" (`config`).** Put your certificate first in the file, then the chain, or use the leaf alone.

**"certificate is a certificate signing request (CSR)" (`config`).** You configured the CSR. Upload it in the console and use the certificate it issues.

**`server_cert`: "the registry's certificate … did not verify".** The server presented a certificate the CA does not trust, or for another host name. With the default settings this means something between you and the registry is intercepting TLS, or `environment` is wrong. With `host` set, `caFile` must hold the CA of that server.

**`client_cert`: "the registry refused this client certificate".** The certificate is not one the registry issued, was replaced by a newer one, or expired. Check `checkCredentials()`; issue a new one if needed.

**`connect` or `timeout`: "is this server's IP address on the registry's whitelist?"** The registry accepts connections only from whitelisted IPs. Check the public IP of the server (`curl -4 https://ifconfig.me`) and ask the registry to whitelist it. A container or NAT may leave through another IP than you expect.

**`auth`: EPP 2200 "Authentication error".** The client ID or password is wrong, or the certificate belongs to another client ID ("clID provided does not match certificate commonName field"). Stop and fix it: repeated failed logins can lock the account.

**`command`: EPP 2502 "Session limit exceeded".** The registry allows at most 10 sessions per registrar. Close sessions you do not use (`close()`), reuse one client for many commands, and check other processes that log in with the same client ID.

**Changing the EPP password.** Call `client.changePassword('New-Pass-123')`, then store the new password where your configuration reads it. If the call fails with `timeout`, `transport` or `protocol`, the registry may or may not have changed it: the next `connect()` with the old password tells you (EPP 2200 means the new one is in force).

**"password is longer than 16 characters".** EPP allows 6 to 16 characters, and the .IN Registry does not offer the Login Security extension (RFC 8807) that longer passwords need. Set a password of 6 to 16 characters in the registry console.

**EPP 2005 "string contains non-ASCII characters".** The international postal address takes printable ASCII only. The library refuses such contact data before sending and names the field; transliterate it (for example `Café` to `Cafe`).

**EPP 2004 "Parameter value range error" on renew.** `curExpDate` must be the domain's current expiry day; the registry answers a stale one with 2004 and the reason "cannot renew example.in - incorrect expiry date: 2028-12-12 08:34:03.790153 vs 2027-12-12 00:00:00" (measured on OT&E), and a renew that would end more than 10 years away is refused too. Read the day with `domain.info()` and pass `info.date.exDate`. This refusal is what makes a repeated renew safe: it can never add a second year by mistake.

**EPP 2308 "domain creation request references a nonexistent IDN table".** The `idnTable` is not one the registry knows. Use the IDN table identifier the registry publishes for the name's script or language.

**EPP 2004 "idn table hin_deva invalid for this tld" or "idn_table required for idn".** The registry knows the table but not for this TLD, or it needs a table: on OT&E, `.in` gave the first answer with table `hi` (which the registry calls `hin_deva`) and the second without a table, while `.भारत` took table `hi`. See [the IDN FAQ](#does-it-support-internationalised-idn-domain-names). "invalid idn … for table hin_deva" means a character of the label is not in the table, for example Devanagari digits.

**EPP 2306 "address … forbidden by rule for 192.0.2.0/24".** The address is a documentation or other special-use address. The library refuses these before sending (`validation`); use the name server's public address.

**EPP 2308 "host ns1.example.in requires glue".** A host inside `.in` or `.भारत` needs at least one address. Create it with `client.host.create(name, [ipv4, ipv6])` before you use it as a name server; `setNameservers()` refuses such a missing host before it sends anything.

**EPP 2302 "#31016 - domain - host association already exists".** The name server is already on the domain. `setNameservers()` sends only what differs, so it never causes this.

**Contact ids come back in lower case.** The registry stores contact ids in lower case (a create of `EX_ABC` answers `ex_abc`). Use the id from the create result; `generateContactId()` and the ids this library generates are lower case already.

**EPP 2001 "Command syntax error".** The registry validates every command against the EPP schemas. This library's commands are tested against them; if you see 2001, please open an issue with the masked request from the logger.

## Security notes

- **Key storage.** Keep the private key on the server that connects, readable only by the user that runs your application: `chmod 600 client.key` and `chown app-user client.key`. Never put the key, the certificate or the password under a web root, in a repository, or in a Docker image layer.
- **Secrets in configuration.** Pass the password and pass phrase from environment variables or a secret manager. Certificate and key may also be PEM text from a secret manager.
- **Logs.** The logger and every error mask passwords, auth codes and anything inside `<authInfo>`, even when the registry quotes them back. Do not log the options object itself.
- **Verification is not optional.** There is no option to switch off certificate verification, and `NODE_TLS_REJECT_UNAUTHORIZED=0` does not change it.
- **Least privilege.** Allow outgoing TCP port 700 to the registry host only from the machines that need it.
- **Auth codes.** `generateAuthCode()` uses the operating system's CSPRNG. Give an auth code only to the registrant, and reset it after a transfer.

## Performance

One client keeps one session: log in once, then send as many commands as you need. Nothing is parsed or read until you use it. Measured on 12 Dec 2026 with `npm run bench` (Apple M1 Pro, macOS, Node.js 26.13), against the fake TLS registry in this repository:

| Measure | Result |
|---|---|
| Package (`npm pack`) | 105.5 kB tarball, 344 kB unpacked, 22 files, no dependencies |
| Cold `require()` / `import()` in a fresh process | 4.7 ms / 6.3 ms |
| Connect + TLS + greeting + login (local) | 15 ms |
| 1,000 `domain:check` commands on one session | median 0.083 ms, p95 0.174 ms, p99 0.249 ms per command (10,000 commands/s) |

These numbers are the library's own overhead. Against the real registry, the network round trip and the registry's rate limiting decide the speed.

## OT&E live suite

An opt-in script that runs every command against **your own OT&E account** and writes a report: a way to see how the registry answers before you go live, and the proof this library was checked against. It never runs in CI and refuses to start against production.

**What you need:** two OT&E registrar accounts (A and B, for the transfer scenarios), each with its client certificate and key, on a machine whose IP address the registry has whitelisted for OT&E, with Node.js 20 or newer. The machine needs no npm and no internet access beyond the registry.

**1. Build, where npm works:**

```sh
git clone https://github.com/allswebtech/nixi-epp-node.git && cd nixi-epp-node
npm ci && npm run build
tar czf nixi-epp-ote.tgz dist test/ote/run.mjs   # the suite loads ../../dist/index.mjs
```

**2. Run, on the whitelisted machine** (unpack it anywhere; a plain Node.js binary is enough):

```sh
tar xzf nixi-epp-ote.tgz
export NIXI_OTE_A_CLIENT_ID=example_in NIXI_OTE_A_PASSWORD='…' \
       NIXI_OTE_A_CERT=/etc/nixi-epp/ote-a.crt NIXI_OTE_A_KEY=/etc/nixi-epp/ote-a.key
export NIXI_OTE_B_CLIENT_ID=example2_in NIXI_OTE_B_PASSWORD='…' \
       NIXI_OTE_B_CERT=/etc/nixi-epp/ote-b.crt NIXI_OTE_B_KEY=/etc/nixi-epp/ote-b.key
node test/ote/run.mjs        # or, in a full checkout: npm run test:ote
```

| Variable | Default | Meaning |
|---|---|---|
| `NIXI_OTE_A_CLIENT_ID`, `_PASSWORD`, `_CERT`, `_KEY`, `_PASSPHRASE` | (required; passphrase optional) | Account A. Certificate and key: a file path, PEM text or base64-encoded PEM. |
| `NIXI_OTE_B_…` | (required) | The same five for account B. |
| `NIXI_OTE_HOST`, `NIXI_OTE_PORT` | `epp.ote.nixiregistry.in`, `700` | Another host must have an `ote` label (or be `localhost`) and needs `NIXI_OTE_CA`. |
| `NIXI_OTE_CA` | the bundled OT&E root | Server CA. One that holds the production root is refused. |
| `NIXI_OTE_PREFIX` | `OTE` | Start of every contact id and clTRID (letters and digits, at most 8). |
| `NIXI_OTE_OUT` | a new folder `<temp folder>/nixi-epp-ote-<time>-<random>` | Folder for the report, readable by you only; the path is printed at the start. It holds client ids, addresses and domain names, so keep it out of any repository (`.gitignore` here covers `ote-report-*/`). |
| `NIXI_OTE_ALLOW_DOCUMENTATION_ADDRESSES` | off | `1` lets documentation glue through, only against a local registry (`localhost`): for the offline test of this suite. |
| `NIXI_OTE_ONLY` | all | Comma list of scenario ids, e.g. `S07,S08`. What a scenario needs (contacts, a domain) is created for it. |
| `NIXI_OTE_ALLOW_PASSWORD_CHANGE` | off | `1` runs S15, which changes account A's password and back. |
| `NIXI_OTE_GLUE_IPV4`, `NIXI_OTE_GLUE_IPV6` | (unset: S05 is skipped) | Public addresses for the in-zone host of S05. The registry refuses documentation and other special-use addresses, and an in-zone host without glue. |
| `NIXI_OTE_IDN_TABLE` | `hi` | IDN table id for the S13 creates (the registry calls `hi` hin_deva). |
| `NIXI_OTE_IDLE_SECONDS` | `45` | How long S14 waits for the registry to close an idle session (the guide says 30 s; 30.1 s measured). |
| `NIXI_OTE_TRANSFER_WAIT` | `0` | Seconds S08 waits for the registry to approve a transfer when A cannot approve it. |
| `NIXI_OTE_READ_TIMEOUT` | `60` | Seconds per answer. |

**What it runs** (names like `ote-<time>-<n>.in` and one `.co.in`; never a real name):

| Id | Scenario |
|---|---|
| S01 | Greeting, login of A and B, hello, logout; the greeting is recorded. |
| S02 | Contact create, check, info, update (address, phone), delete of an unused one. |
| S03 | Domain check: one free name, one taken, one invalid (refused by the library). |
| S04 | Domain create (1 year, contacts, 2 name servers), info with and without authInfo; B reads it without, with a wrong and with the right authInfo; a `.co.in` without name servers. |
| S05 | An in-zone host with the glue addresses (`NIXI_OTE_GLUE_IPV4`, `NIXI_OTE_GLUE_IPV6`), info, the IPv4 address only, used as a name server. Skipped with a note when no glue address is set. |
| S06 | Name servers to an exact set, transfer lock on and off, a contact change, a new auth code; each proven by an info. |
| S07 | Renew 1 year with the right curExpDate, again with the old one (must be refused: this is what makes a repeated renew harmless), then 2 years. |
| S08 | Transfer from A to B: a wrong auth code, a request, query, reject, request again, approve (or the registry's own approval), B's info, A's info after it left; B cancels a request on another domain. |
| S09 | Poll A and B until empty, acknowledging each message. |
| S10 | Delete inside add grace (purged at once?), delete after a renew, RGP restore and the report when needed. |
| S11 | Fee checks for create, renew, transfer and restore, when fee-0.7 is offered. |
| S12 | A DS record added, shown by info, removed. |
| S13 | IDN, Devanagari letters only: `.in` with the table (S13.1, 2004 expected), a check and a create with the table on `.भारत` and its info (S13.2, S13.3), and both TLDs without the idn extension (S13.4, S13.5, 2004 expected). |
| S14 | A second and third session on A at the same time; an idle session closed by the registry (after how long). Never more than 4 sessions at once. |
| S16 | One login of B with a wrong password (exactly one attempt). |
| cleanup | Every domain, host and contact the run created, on both accounts. |
| S15 | Last, only with `NIXI_OTE_ALLOW_PASSWORD_CHANGE=1`: A's password changed with `<newPW>`, login with the new one, changed back, login with the original. |

**What you get:** `report.json` (every step with its id, command, what was expected, the EPP code, message, reason, milliseconds and pass, fail or recorded), `transcript.log` (every command and answer, with passwords and auth codes masked) and the summary on screen. The exit code is 0 when every checked step passed, 1 when one failed, 2 when the configuration was refused. A contact of a domain that is now `pendingDelete` cannot be deleted until the registry purges the domain: the report lists such leftovers.

If S15 fails midway, the script says which password is in force. When the temporary one is, it is in `password-recovery.txt` in the report folder (readable by you only); the file is emptied once the original password is back.

## FAQ

### How do I connect to the NIXI EPP server?

Create a `NixiEppClient` with your client ID, password, client certificate and key, then call `connect()` or use `withSession()`. The library connects over TLS to `epp.nixiregistry.in` port 700 (production) or `epp.ote.nixiregistry.in` port 700 (OT&E), verifies the registry's certificate, sends your client certificate and logs in. Your server's IP address must be whitelisted by the registry.

### Which certificate file do I use?

Use the certificate (leaf) or the full chain you downloaded from the registry console for your client ID, with the private key that made its CSR. You do not need the server CA chain or the client CA files: the library bundles the registry's server root CAs.

### Does NIXI support loginSec?

No. The .IN Registry's greeting does not offer the Login Security extension (RFC 8807), so the EPP password must be 6 to 16 characters. The library refuses a longer password with a clear message before connecting.

### Is this the Tucows Registry EPP client?

It is an independent, unofficial EPP client for the .IN Registry, whose EPP platform is run by Tucows Registry Services (TRS). It follows the registry's EPP technical guide and the EPP RFCs. It is not made, endorsed or supported by Tucows or NIXI.

### What is the .IN Registry / inregistry EPP?

It is the EPP service through which accredited registrars register and manage `.in` domains at the .IN Registry, the registry run by NIXI (National Internet Exchange of India). People also call it "inregistry" or "IN Registry EPP". Registrars connect to it over TLS on port 700 with a client certificate and a password.

### .in vs .co.in: does the library handle both?

Yes. `example.in` and names under the second-level zones such as `example.co.in`, `example.net.in`, `example.org.in`, `example.firm.in`, `example.gen.in` and `example.ind.in` are all `.in` names at the same registry. The library accepts any name ending in `.in` with two or three labels; the registry decides which zones are open.

### OT&E vs production: what is the difference?

OT&E is the registry's test environment: same EPP commands, separate credentials and certificates, no real domains and no charges. Production is the live registry. Use `environment: 'ote'` until your integration works, then switch to `'production'` with the production client ID, password and certificate.

### Why do I get "Session limit exceeded" (EPP 2502)?

The registry allows at most 10 sessions per registrar at the same time. Reuse one client for many commands, close sessions you do not need, and check other servers that log in with the same client ID.

### Does it keep the session alive?

The registry ends a session after 30 seconds without a command (30.1 s measured on OT&E). Call `hello()` every 20 seconds in a long-running worker, or open a session per batch with `withSession()`. If the registry closed the session, the next command fails with a clear `protocol` error; call `close()` and `connect()` again.

### Does it support internationalised (IDN) domain names?

Yes, for names under `.in` and under `.भारत` (A-label `xn--h2brj9c`). Pass the Unicode form (`परीक्षा.भारत`) or the A-label; the library converts and checks it, sends the idn-1.0 extension only when you give `idnTable`, and returns both forms (`name` and `uname`, the latter computed from the A-label). Other TLDs, including the other Indian IDN TLDs, are refused. What the registry takes, measured on OT&E on 12 Dec 2026:

| TLD | Create with the idn extension, table `hi` | Create without the idn extension |
|---|---|---|
| `.भारत` | 1000, and `domain.info` works. Devanagari letters only: a label with Devanagari digits is refused ("invalid idn … for table hin_deva"). | 2004 "idn_table required for idn" |
| `.in` | 2004 "idn table hin_deva invalid for this tld" | 2004 "idn_table required for idn" |

So on OT&E no `.in` IDN could be created with the table `hi`, nor without a table. The library still sends a `.in` IDN create as you give it, because another table may exist; the error message of either refusal links to this answer. The registry calls table `hi` hin_deva. It echoes U-labels garbled, so do not read the Unicode form from its answers: use `uname`.

### Can I use it from PHP or WHMCS?

Yes, through the sibling projects: [nixi-epp-php](https://github.com/allswebtech/nixi-epp-php) has the same API in PHP, and the [WHMCS registrar module](https://github.com/allswebtech/inregistry-registrars-whmcs-module) builds on it.

## Related

- [allswebtech/nixi-epp-php](https://github.com/allswebtech/nixi-epp-php): the same library for PHP 8.1+ (`composer require allsweb/nixi-epp`).
- [allswebtech/inregistry-registrars-whmcs-module](https://github.com/allswebtech/inregistry-registrars-whmcs-module): .IN Registry registrar module for WHMCS.
- RFCs: [5730](https://www.rfc-editor.org/rfc/rfc5730) (EPP), [5731](https://www.rfc-editor.org/rfc/rfc5731) (domains), [5732](https://www.rfc-editor.org/rfc/rfc5732) (hosts), [5733](https://www.rfc-editor.org/rfc/rfc5733) (contacts), [5734](https://www.rfc-editor.org/rfc/rfc5734) (TCP transport), [3915](https://www.rfc-editor.org/rfc/rfc3915) (grace period), [5910](https://www.rfc-editor.org/rfc/rfc5910) (DNSSEC), [draft-brown-epp-fees-04](https://datatracker.ietf.org/doc/html/draft-brown-epp-fees-04) (fee-0.7), [draft-ietf-eppext-idnmap-02](https://datatracker.ietf.org/doc/html/draft-ietf-eppext-idnmap-02) (idn-1.0).

## Contributing

Contributions are welcome: bug reports, fixes, new commands and better docs. Read [CONTRIBUTING.md](CONTRIBUTING.md) for the setup, the tests and how to add a command, and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md). Report security problems privately as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © AllsWeb
