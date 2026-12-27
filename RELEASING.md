# Releasing jubarteai

**Merging a new version to `main` publishes it.** Nobody pushes a tag. Every push to `main` runs `.github/workflows/release.yml`:

1. **Is there a new version?** compares the version in `package.json` with npm (`scripts/release-plan.mjs`). Already on npm: the run ends there, green, and nothing is published. That is what most merges do. Not on npm and newer than npm's `latest`: the release goes on. Not on npm and not newer, no `CHANGELOG.md` section, a tag `vX.Y.Z` on another commit, or no clear answer from npm: the run fails with nothing published.
2. The whole CI matrix.
3. **Build the tarball**, which has no publishing rights: `npm ci`, the build, then `npm pack`, and the tarball is uploaded as an artifact.
4. **Publish to npm**, which installs and builds nothing: it checks that the tarball is the planned version and that the commit is on `main`, then runs `npm publish <tarball> --tag <latest|next> --provenance --access public --ignore-scripts`.
5. **Tag and GitHub Release**: the tag `vX.Y.Z` on the merged commit, and the release with the changelog's notes.

A version with a `-` in it (for example `0.2.0-rc.1`) is published under the `next` dist-tag and never becomes `latest`.

A version stays due until it is on npm: if a release run fails, the next merge to `main` tries again, whatever that merge changes.

There is no npm token anywhere. Publishing uses npm trusted publishing (OIDC): npm trusts one GitHub repository and one workflow file name. Keep the workflow named `release.yml`, and keep the repository `jubarteai/jubarteai-cli` public (provenance is not generated from a private repo).

## One-time owner setup (before the first release)

These steps need the owner's npm account. Do them in order.

1. **Account.** An npm user account with two-factor authentication enabled (`npm profile get` shows `two-factor auth`). Log in on the machine you will publish from with `npm login`.

2. **Claim the name.** Check it is free:

   ```bash
   npm view jubarteai
   ```

   Expected: `npm error code E404`. If it prints a package, stop: the name was taken, and the plan's name decision (grill D21) needs the owner again.

3. **Create the `@jubarteai` organization.** On npmjs.com: profile menu, **Add an Organization**, name `jubarteai`, the free "Unlimited public packages" plan. Then in the organization's settings turn on **Require two-factor authentication** for members. This keeps the `@jubarteai/*` scope for later; the CLI itself is the unscoped `jubarteai`.

4. **Publish the `0.0.0` placeholder. This step is required.** npm can configure a trusted publisher only for a package that already exists, so the package must be created by hand first. From an empty directory outside any checkout:

   ```bash
   mkdir jubarteai-placeholder && cd jubarteai-placeholder
   npm init -y
   npm pkg delete main scripts keywords author
   npm pkg set name=jubarteai version=0.0.0 license=MIT \
     description="Placeholder that reserves the name. The real package is published by GitHub Actions." \
     repository.type=git repository.url=git+https://github.com/jubarteai/jubarteai-cli.git
   npm publish --access public
   ```

   npm asks for a one-time code from the owner's authenticator. This publish has no provenance; that is expected. Verify:

   ```bash
   npm view jubarteai version
   ```

   Expected: `0.0.0`. The `repository` field must match the real GitHub repository (case-sensitive), or provenance fails on the first real publish.

Do not configure the trusted publisher yet.

## Before every release: re-check the Node floor

The floor is the security-patched Node release of each LTS line (grill D33). On 2026-11-10 it was `22.23.4` / `24.22.1` / `26.12.1`; after the 2026-11-10/11 Node security releases it was `22.23.5` / `24.22.3` / `26.13.1` (0.1.1 to 1.2.0); since the 2026-12-07 ones it is `22.24.0` / `24.24.0` / `26.15.0` (1.3.0). `docs/plans/jubarteai-cli-proofs/p4-node-npm.md` in the app repo has the background.

Before merging a new version:

1. Read `https://nodejs.org/en/blog/vulnerability` and `https://nodejs.org/dist/index.json`. Take the newest entry with `"security": true` for each of lines 22, 24 and 26.
2. If any is newer than the current floor, change the floor everywhere in one commit:
   - spec section 2 (`docs/plans/jubarteai-cli-spec.md` in the app repo),
   - `engines.node` in `package.json` (`^22.X || ^24.Y || >=26.Z`),
   - `NODE_FLOORS` and `ENGINES_RANGE` in `src/node-floor.ts`,
   - the `FLOORS` table and the header comment in `bin/jubarteai.js`,
   - the `node:` matrix in `.github/workflows/ci.yml` (the first three entries),
   - the app repo: `CLI_MIN_NODE` in `src/lib/cli/constants.ts`, `SKILLS_CLI_MIN_NODE` in `src/lib/mcp/ide-configs.ts`, and their tests,
   - the Node requirement line in `README.md` ("Requires Node ...").
3. Verify the CLI side agrees with itself:

   ```bash
   npx vitest run src/node-floor.test.ts
   ```

   Expected: all tests pass. They compare `NODE_FLOORS`, the `bin` table, `engines.node` and the CI matrix.

## Configure the trusted publisher (once)

Done: 1.2.0 was published through it. This is for setting it up again. An unused configuration expires 2 days after it is created, so do it on the day of a release.

1. On npmjs.com open the `jubarteai` package, **Settings**, **Trusted Publisher**, choose **GitHub Actions**, and enter:
   - Organization or user: `jubarteai`
   - Repository: `jubarteai-cli`
   - Workflow filename: `release.yml`
   - Environment name: leave empty (the workflow uses no GitHub environment)
   - Allowed action: `npm publish`

   Or, with npm 11.15.0 or newer:

   ```bash
   npm trust github jubarteai --file release.yml --repo jubarteai/jubarteai-cli --allow-publish
   ```

2. Verify:

   ```bash
   npm trust list jubarteai
   ```

   Expected: one entry naming `jubarteai/jubarteai-cli` and `release.yml`. npm does not validate the configuration when you save it: a wrong file name or repository only fails at publish time (`E404` or an OIDC error in the publish job). A configuration cannot be edited; delete it (`npm trust revoke --id <id>`) and create it again.

## Release procedure

1. In the pull request, set the version in `package.json` and `package-lock.json` (`npm version <X.Y.Z> --no-git-tag-version`) and add the `## X.Y.Z` section to `CHANGELOG.md` (`test/changelog.test.ts` fails without it).
2. Wait for CI to be green. **Merging publishes**, so whoever merges is approving the release.
3. Merge with a **merge commit or a rebase merge, never a squash**: the app repository pins CLI commits by SHA (the `jubarteai-cli` submodule), and a squash would leave the pinned commits unreachable from `main`.
4. Watch the **Release** run in GitHub Actions. If a job fails for a passing reason (a runner that never came, npm not answering), use **Re-run failed jobs** on that run.
5. Verify the release:

   ```bash
   npm view jubarteai version
   npm view jubarteai@X.Y.Z dist.attestations.provenance
   npx --yes jubarteai@X.Y.Z --version
   ```

   Expected: `X.Y.Z`; a provenance object (npm also shows a "Built and signed on GitHub Actions" badge on the package page); and `X.Y.Z` printed by the CLI.
   For a prerelease, `npm view jubarteai dist-tags` must show `next: X.Y.Z-...` and `latest` unchanged, and the install command is `npx --yes jubarteai@next --version`.
6. **First release only:** on npmjs.com, package **Settings**, **Publishing access**, choose **Require two-factor authentication and disallow tokens**. It only affects token authentication, so the trusted publisher keeps working.
7. Check the tag and the release with `gh release view vX.Y.Z`. If only that job failed, the package is already on npm: use **Re-run failed jobs**, since a new run would find the version published and stop.
8. Anything outside this repository that tells people to run the CLI through npm (the skills README, install pages, the app's install and update scripts) waits until step 5 passes on production.

## The 1.0.0 release

1.0.0 lands as the stacked pull requests of the plan (worktrees, terminal UI, one approval, uninstall, CLI surface, release), each merged **without a squash**. Before the release, the owner runs the tarball from the release commit in a real terminal, in a scratch repository and in one of its linked worktrees:

```bash
npm pack
npx ./jubarteai-1.0.0.tgz init        # then update, then uninstall
```

and checks the banner, the checklist (Space, `d`, Enter), the closing tally, `NO_COLOR=1`, a narrow window, and that `uninstall` leaves the repository as it was. The Node floor was re-checked on 2026-11-12 against `https://nodejs.org/dist/index.json`: `22.23.5` / `24.22.3` / `26.13.1` are still the newest security releases, so the floor files are unchanged.

## Windows in CI

Windows gates a pull request and a release like Linux and macOS (one job, `windows-latest` / Node 24.x). The suite runs there whole: the init sandbox and the integration harness start the CLI on a `node.exe` hard-linked into the sandbox whose `node_modules/npm/bin` holds the npx/npm stubs (the CLI runs npx and npm as `node <npx-cli.js | npm-cli.js next to node>`, never through a PATH shim), with `.cmd` shims for `claude` and `codex`; the pseudo-terminal tests run on ConPTY. `test/setup-env.ts` mirrors `HOME` into `USERPROFILE` and points `TEMP` at the long name of the runner's 8.3 temp path. The few cases that are POSIX by nature skip on Windows and say why: file mode bits, `sh` syntax in a hook line, the absolute `"node" "script"` hook form (Windows registers the bare `jubarteai`), and a re-raised SIGINT.

When a test fails, the **Failure digest** step lists every failed test as notice annotations on the job (Actions keeps only 10 error annotations per step), which can be read without access to the job log. To widen Windows coverage, add a floor (`22.24.0`) to the matrix's `include` list.

## Rollback

Never `npm unpublish`: it breaks everyone who already installed or pinned the version, and npm will not let the same version number be reused.

1. Mark the bad version:

   ```bash
   npm deprecate jubarteai@X.Y.Z "<reason, and the fixed version once known>"
   ```

   The deprecation message is shown on every install of that version. This needs the owner's 2FA; it is not done from the workflow.
2. Fix forward: land the fix on `main` and release a patch version (`X.Y.Z+1`) with the release procedure above. npm moves `latest` to it.
3. If the previous version is the good one and a fix will take time, point `latest` back at it: `npm dist-tag add jubarteai@<good-version> latest`.
4. If the publish job fails before anything was published, nothing has to be undone: no tag exists yet. Re-run the failed jobs, or land the fix on `main` and that merge releases the same version. If the version is already on npm, do not reuse it, release the next patch.
