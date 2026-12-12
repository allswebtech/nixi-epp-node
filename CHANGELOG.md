# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

Planned as 1.0.0, the first release.

### Added

- Internationalised names under `.in`: Unicode input converted with `node:url` `domainToASCII`, the idn-1.0 extension on create (`idnTable`), `uname` (Unicode form) in every domain result and `idnTable` in `domain.info`. Names outside `.in`, such as `.भारत`, are refused: the registry's guide documents `.in` names only.

- `client.changePassword(newPassword)`: changes the EPP password with `<newPW>` at login (RFC 5730 §2.9.1.1), masked in logs and errors like the password.

### Changed

- An answer without a clTRID now ends the session like a wrong one: the library always sends a clTRID, and every answer in the registry's guide echoes it.

### Added

- `NixiEppClient` with `connect()`, `close()`, `withSession()`, `hello()` and `health()`: one verified, mutual-TLS EPP session to the .IN Registry (production or OT&E), reused for many commands.
- Domain commands: `check` (with fee-0.7 prices), `info`, `create` (with DS records and fees), `renew`, `update`, `delete`, `transferRequest`, `transferQuery`, `transferApprove`, `transferReject`, `transferCancel`, `restore` and `restoreReport` (RFC 3915).
- Domain helpers: `setNameservers`, `setLock`, `setContacts`, `getAuthCode`, `resetAuthCode`.
- Contact commands: `check`, `info`, `create` (with generated ids), `update`, `delete`.
- Host commands: `check`, `info`, `create`, `update`, `delete`, and the helpers `ensure` and `setAddresses`.
- Poll: `request` and `ack`.
- `checkCredentials()`: an offline report on the client certificate, key and server CA.
- `generateAuthCode()` and `generateContactId()`.
- One error class, `NixiEppError`, with `kind` and `retryable`, and `isNixiEppError()`.
- Bundled server root CAs of the registry (production and OT&E, valid to 4 March 2031).
- ESM and CommonJS builds with TypeScript types; no runtime dependencies.

[Unreleased]: https://github.com/allswebtech/nixi-epp-node/commits/main
