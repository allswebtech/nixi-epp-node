# Contributing to nixi-epp

Thank you for helping. Bug reports, fixes, new commands, examples and better docs are all welcome, whether you are a registrar's developer or have never seen EPP before. You do not need to sign anything (no CLA, no DCO sign-off).

## Ground rules

- Be kind; see the [Code of Conduct](CODE_OF_CONDUCT.md).
- **Never connect to a real registry from tests**, and never commit a real registrar name, client ID, domain, IP address, credential, certificate or customer data. Use `example_in`, `example.in` and `203.0.113.10`.
- Security problems go to [SECURITY.md](SECURITY.md), not to a public issue.

## Setup

You need Node.js 20 or newer, `openssl` (the tests make throwaway certificates) and, to check XML against the EPP schemas, `xmllint` (`apt install libxml2-utils`; it ships with macOS).

```sh
git clone https://github.com/allswebtech/nixi-epp-node.git
cd nixi-epp-node
npm ci
npm run typecheck
npm run build
npm test
```

`npm test` compiles `src/` and `test/` with TypeScript into `.build/` and runs every test with the built-in `node:test` runner. Run only some files with a prefix: `node scripts/test.mjs session commands`. Set `NIXI_REQUIRE_XMLLINT=1` to make a missing xmllint fail instead of skipping the schema check (CI does). `test/ote.test.ts` runs the [OT&E live suite](README.md#ote-live-suite) against the fake registry with two accounts (it needs `npm run build` first); a change to a command that the suite uses should keep that test green. The suite itself talks to the real OT&E only when you run it yourself.

## How the code is laid out

| Path | What it holds |
|---|---|
| `src/client.ts` | `NixiEppClient`: options, the session, the command queue, the clTRID check, logging |
| `src/connection.ts` | TLS connection, framing on the socket, deadlines, error classification |
| `src/domain.ts`, `contact.ts`, `host.ts`, `poll.ts` | The commands and helpers of each object |
| `src/build.ts` | XML for every command (escaped, byte-stable) |
| `src/parse.ts`, `src/xml.ts` | The response parser (namespace-aware, no DOCTYPE, no entities) |
| `src/validate.ts` | Checks before sending |
| `src/credentials.ts`, `src/ca.ts` | Certificate checks and the bundled registry CAs |
| `test/helpers/fake-registry.ts` | A fake .IN registry over mutual TLS, with scripted faults |
| `test/xsd/` | The IETF EPP schemas the generated XML is validated against |
| `test/vectors/` | Byte-exact command vectors shared with other implementations |

## Style

- TypeScript, strict, only erasable syntax (no enums, namespaces or parameter properties), so Node.js can strip the types.
- No runtime dependencies. Use `node:` built-ins only.
- Plain English in messages: say what happened and what to do. A message must never contain a password, auth code or key.
- Keep public names the same as the PHP library ([nixi-epp-php](https://github.com/allswebtech/nixi-epp-php)): the two share one API.

## How to add a command

1. **Builder:** add a function to `src/build.ts` that writes the command XML. Escape every value with `esc()`; never put user input into a tag name.
2. **Validation:** check every input in `src/validate.ts` (or reuse a check there), so a wrong value is refused before anything is sent.
3. **Method:** add the method to the right command group (`src/domain.ts`, …): validate, then `this.#r.exclusive(async () => { const res = await this.#r.send('object:command', (id) => build.x(…, id)); … })`. Return plain data plus `...meta(res)`. If it needs an extension, call `this.#r.needExtension(NS.x, 'what')` first.
4. **Types:** add the input and result interfaces to `src/types.ts`.
5. **Fake registry:** handle the command in `test/helpers/fake-registry.ts`, including its error answers.
6. **Tests:** add a test in `test/commands.test.ts`. The last test there validates every frame the client sent against the XSDs, so a new command is schema-checked automatically.
7. **Docs:** add a usage example to the README and a line to the CHANGELOG.

## Pull requests

Keep a pull request to one change, with tests. CI runs the tests on Node.js 20, 22, 24 and 26 and checks the package with publint and arethetypeswrong. A maintainer reviews every pull request; small fixes are usually merged quickly.
