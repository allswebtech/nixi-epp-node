# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

Planned as 1.0.0, the first release.

### Added

- `NixiEppClient` with `connect()`, `close()`, `withSession()`, `hello()`, `health()` and `changePassword(newPassword)` (`<newPW>` at login, RFC 5730 §2.9.1.1): one verified, mutual-TLS EPP session to the .IN Registry (production or OT&E), reused for many commands. `withSession()` batches and `health()` running at the same time share the session; the last one to finish closes it, and a session opened with `connect()` stays open until `close()`.
- Every answer must echo the clTRID of its command: a wrong or missing one ends the session, and nothing of that answer is reported as the command's.
- Domain commands: `check` (with fee-0.7 prices), `info` (with `contactList`, every contact of every role), `create` (with DS records, fees and `idnTable`), `renew`, `update`, `delete`, `transferRequest`, `transferQuery`, `transferApprove`, `transferReject`, `transferCancel`, `restore` and `restoreReport` (RFC 3915).
- Domain helpers: `setNameservers`, `setLock`, `setContacts` (each role gets exactly the contacts given, one id or a list), `getAuthCode`, `resetAuthCode`, and `isOurs(name, { registrant, createdAfter })` for the retry of a create whose answer was lost.
- Internationalised names under `.in` (idn-1.0): Unicode input converted with `node:url` `domainToASCII`, `idnTable` on create, `uname` (Unicode form) in every domain result and `idnTable` in `domain.info`. Names outside `.in`, such as `.भारत`, are refused: the registry's guide documents `.in` names only.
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

[Unreleased]: https://github.com/allswebtech/nixi-epp-node/commits/main
