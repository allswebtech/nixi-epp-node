# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Security

- The email check in contact input no longer uses a regular expression that could take polynomial time on a long run of dots (CodeQL `js/polynomial-redos`).
- PEM certificates and keys are split into blocks in linear time, however many `BEGIN` headers have no `END`.
- A certificate or key given as a file path is checked and read through one file descriptor, so the file checked is the file read, and a FIFO is refused instead of blocking.

## [1.0.0] - 2026-12-12

The first release.

### Added

- `NixiEppClient` with `connect()`, `close()`, `withSession()`, `hello()`, `health()` and `changePassword(newPassword)` (`<newPW>` at login, RFC 5730 §2.9.1.1): one verified, mutual-TLS EPP session to the .IN Registry (production or OT&E), reused for many commands. `withSession()` batches and `health()` running at the same time share the session; the last one to finish closes it, and a session opened with `connect()` stays open until `close()`.
- Every answer must echo the clTRID of its command: a wrong or missing one ends the session, and nothing of that answer is reported as the command's.
- Domain commands: `check` (with fee-0.7 prices), `info` (with `contactList`, every contact of every role), `create` (with DS records, fees and `idnTable`), `renew`, `update`, `delete`, `transferRequest`, `transferQuery`, `transferApprove`, `transferReject`, `transferCancel`, `restore` and `restoreReport` (RFC 3915).
- Domain helpers: `setNameservers`, `setLock`, `setContacts` (each role gets exactly the contacts given, one id or a list), `getAuthCode`, `resetAuthCode`, and `isOurs(name, { registrant, createdAfter })` for the retry of a create whose answer was lost.
- Internationalised names under `.in` and `.भारत` (idn-1.0): Unicode input converted with `node:url` `domainToASCII`; with `idnTable`, a create sends the extension (table and U-label); `uname` (Unicode form, computed from the A-label) in every domain result and `idnTable` in `domain.info`. Other TLDs are refused.
- Host addresses: only public unicast IPv4 and IPv6 for glue (private, loopback, link-local, multicast, documentation, benchmarking, reserved and unspecified ranges refused before sending), and a host inside `.in` or `.भारत` needs at least one, so `host.create` and `setNameservers` refuse a missing in-zone host before sending.
- Host addresses are compared and returned in canonical form (RFC 5952 for IPv6, dotted quad for IPv4), because the registry writes IPv6 back expanded.
- Generated contact ids are lower case, as the registry stores them.
- `allowDocumentationAddresses` option (needs `host`): lets RFC 5737 / RFC 3849 / RFC 9637 addresses through as glue, for tests against a local fake registry.
- Contact commands: `check`, `info`, `create` (with generated ids), `update`, `delete`.
- Host commands: `check`, `info`, `create`, `update`, `delete`, and the helpers `ensure` and `setAddresses`; a host that another worker creates between the check and the create counts as existing.
- Poll: `request` and `ack`.
- `checkCredentials()`: an offline report on the client certificate, key and server CA. Certificate, key and CA may be PEM text, base64-encoded PEM or a file path; a value that is none of these is named by its length only.
- Passwords, pass phrases and auth codes masked in logs and errors in every XML spelling (raw, named, decimal and hex references, in any mix).
- `generateAuthCode()` and `generateContactId()`.
- One error class, `NixiEppError`, with `kind` and `retryable`, and `isNixiEppError()`.
- Bundled server root CAs of the registry (production and OT&E, valid to 4 March 2031).
- ESM and CommonJS builds with TypeScript types; no runtime dependencies.
- The OT&E live suite (`npm run test:ote`, or `node test/ote/run.mjs` next to a built `dist/`): opt-in scenarios S01 to S16 against a registrar's own OT&E accounts, with a JSON report and a masked transcript. It refuses to start against production.

[Unreleased]: https://github.com/allswebtech/nixi-epp-node/compare/v1.0.0...main
[1.0.0]: https://github.com/allswebtech/nixi-epp-node/releases/tag/v1.0.0
