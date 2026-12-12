# Releasing

Steps for the maintainer. Nothing here is automatic until a tag is pushed.

## One-time setup

1. **Make the repository public** (Settings > General > Danger Zone > Change visibility), once the code and docs are final.
2. **Enable private vulnerability reporting** (Settings > Code security > Private vulnerability reporting > Enable), so SECURITY.md works. CodeQL starts running by itself once the repository is public.
3. **Create the npm token:** on npmjs.com, sign in with the account that will own `nixi-epp`, then Access Tokens > Generate New Token > **Granular Access Token**, with read and write access to packages (for the first publish, "all packages"; afterwards limit it to `nixi-epp`). Copy it.
4. **Add it to GitHub:** Settings > Secrets and variables > Actions > New repository secret, name `NPM_TOKEN`, value the token. Optionally, under Settings > Environments, create the `npm` environment (the release workflow uses it) and require a reviewer.

## Each release

1. Update `CHANGELOG.md`: move the entries under a new `## [x.y.z] - YYYY-MM-DD` heading and update the links at the bottom.
2. Set the same version in `package.json` (`npm version x.y.z --no-git-tag-version`, which also updates `package-lock.json`).
3. Check locally:
   ```sh
   npm ci && npm run typecheck && npm run build && npm test && npm pack --dry-run
   npx --yes publint --strict && npx --yes @arethetypeswrong/cli --pack .
   ```
4. Commit (`Release x.y.z`), push `main`, and wait for CI to pass.
5. Tag and push the tag:
   ```sh
   git tag -a vx.y.z -m "x.y.z"
   git push origin vx.y.z
   ```
6. The **Release** workflow checks that the tag equals `package.json`, runs the tests, and runs `npm publish --provenance --access public`.
7. On GitHub, create a release from the tag with the CHANGELOG entry as notes.
8. Check <https://www.npmjs.com/package/nixi-epp>: the version, the provenance badge, and the README.

## If a release is wrong

Publish a fixed patch version. Use `npm deprecate nixi-epp@x.y.z "reason"` for a broken version; `npm unpublish` is only possible within 72 hours and breaks people who installed it.
