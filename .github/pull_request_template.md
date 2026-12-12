## What this changes

<!-- One or two sentences, and the issue it closes, if any. -->

## Checklist

- [ ] `npm run typecheck`, `npm run build` and `npm test` pass (with xmllint installed, so the XML is checked against the EPP schemas).
- [ ] New behaviour has a test; a new command is also handled by the fake registry in `test/helpers/fake-registry.ts`.
- [ ] README (usage, errors or FAQ) and CHANGELOG are updated where users see a difference.
- [ ] No real registrar name, client ID, domain, IP address, credential or customer data anywhere (use `example_in`, `example.in`, `203.0.113.10`).
