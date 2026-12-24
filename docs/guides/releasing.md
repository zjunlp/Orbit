# Publishing Orbit

Orbit is available on [npm](https://www.npmjs.com/package/@zjunlp/orbit) as `@zjunlp/orbit`; the Claude Code / Codex
marketplace is `orbit` in `zjunlp/Orbit`, with plugin `orbit@orbit`. dsh and pi use the same npm package.

For each new release, choose an unpublished version in `packages/orbit/package.json`. When plugin
content changes, also update `plugin/plugin.json` and `plugin/.claude-plugin/plugin.json`, keeping
their plugin versions equal. Review, validate and merge the candidate to `zjunlp/Orbit` before
publication, because `orbit plugin install` fetches that repository.

## Validate the artifact

Use Node.js from `.node-version` and the pnpm version from the root `package.json`.
Build from a clean checkout. Copied source assets must be indexed by Git and match the
allowed file types. Source archives lack the index check, so keep local files outside them.
The smoke test checks the actual tar members before installation. When adding a new asset
format, update `packages/orbit/scripts/package-files.ts` and its packaging tests.

```bash
pnpm install --frozen-lockfile
pnpm verify
pnpm pack:release
orbit_version=$(node -p 'require("./packages/orbit/package.json").version')
pnpm smoke:package "dist/zjunlp-orbit-${orbit_version}.tgz"
```

`pack:release` builds current sources, including the Web UI, and writes the tarball to `dist/`.
Use **pnpm pack**, not `npm pack` on the source directory: pnpm applies `publishConfig.exports`,
replacing workspace TypeScript entrypoints with compiled JavaScript and declarations. Publish the
tested tarball with npm. `publishConfig.registry` pins publication to npmjs.org even when installs
use a registry mirror. CLI consumers need neither pnpm nor build scripts; the smoke check installs
with `--ignore-scripts` in a temporary directory, imports the public exports, invokes the CLI via
`npm exec --offline` (the npx execution path), starts a private daemon and requests its Web assets.
Docker/GPU prerequisites are probed for real; missing prerequisites on CI are reported without
pretending an experiment ran. The private daemon is stopped afterwards.

The tarball must include `LICENSE` for Orbit and `dist/web/THIRD_PARTY_LICENSES.md`
for bundled Web dependencies. Vite generates the latter from the installed dependency
licenses on every production build; the smoke check verifies full license texts,
including Inter and JetBrains Mono's OFL notices. Keep the repository's
[license scope](../../THIRD_PARTY_NOTICES.md) accurate when adding third-party material.

For Claude Code, validate and install the candidate in a temporary config directory:

```bash
orbit_plugin_test=$(mktemp -d)
CLAUDE_CONFIG_DIR="$orbit_plugin_test" claude plugin validate .
CLAUDE_CONFIG_DIR="$orbit_plugin_test" claude plugin validate plugin
CLAUDE_CONFIG_DIR="$orbit_plugin_test" pnpm orbit plugin install --source .
CLAUDE_CONFIG_DIR="$orbit_plugin_test" claude plugin list --json
```

This calls the real Claude CLI without changing your normal plugin settings. Both skills
(`orbit`, `orbit-bench`) must appear in the installed
plugin. Repeat the install to check an existing registration. It does not invoke a model or spend inference credits.

For the other native installers, use isolated agent homes as well (the CLIs must be on PATH;
dsh also requires a working pnpm):

```bash
orbit_plugin_test=$(mktemp -d)
mkdir -p "$orbit_plugin_test/codex"
CODEX_HOME="$orbit_plugin_test/codex" pnpm orbit plugin install codex --source .
CODEX_HOME="$orbit_plugin_test/codex" codex plugin list --json
DSH_HOME="$orbit_plugin_test/dsh" pnpm orbit plugin install dsh --profile headless --source "./dist/zjunlp-orbit-${orbit_version}.tgz"
DSH_HOME="$orbit_plugin_test/dsh" dsh --profile headless --dump-config
tar -xzf "dist/zjunlp-orbit-${orbit_version}.tgz" -C "$orbit_plugin_test"
PI_CODING_AGENT_DIR="$orbit_plugin_test/pi" pnpm orbit plugin install pi --source "$orbit_plugin_test/package"
PI_CODING_AGENT_DIR="$orbit_plugin_test/pi" pi list
```

Repeat each install and confirm a single enabled plugin/bundle/package. Verify skills through
the host, not just files: Claude `plugin details orbit@orbit`, Codex app-server `skills/list` and
`fs/readFile`, dsh's native Loader + SkillRegistry `list`/`get`, and pi's `DefaultResourceLoader`
and read tool. Both bodies must match the canonical `plugin/skills/` files. These checks need
no model call; keep them separate from the explicit command fakes in unit tests. The package
smoke also checks skill bytes, pi metadata and the dsh entry without installing the dsh runtime.
For the tested versions and profile requirements, see [the plugin guide](../../plugin/README.md).

## Publish from a terminal

An npm account needs permission to publish public packages under the `@zjunlp` organization.
Authenticate in your terminal; never put a token or OTP in Git, an issue or a task record.

```bash
npm login --registry=https://registry.npmjs.org
npm whoami --registry=https://registry.npmjs.org
npm publish "./dist/zjunlp-orbit-${orbit_version}.tgz" --access public --registry=https://registry.npmjs.org
```

For a prerelease, add `--tag next` to the publish command. An existing npm version cannot be
overwritten; publishing another version requires updating the manifest and rebuilding the artifact.
After publication, verify from a directory outside the checkout, using the same `orbit_version`:

```bash
npx -y "@zjunlp/orbit@${orbit_version}" doctor
npx -y "@zjunlp/orbit@${orbit_version}" plugin install
```

## Publish through GitHub Releases

Configure an npm trusted publisher in the package's npm settings: GitHub owner `zjunlp`, repository
`Orbit`, workflow `publish.yml`, environment `npm`. Create that GitHub environment with the desired
release approvals. The workflow uses OIDC and provenance, with no long-lived npm token.

Once the trusted publisher is configured and the candidate is merged, publish a GitHub Release tagged `v<package version>`:
`.github/workflows/publish.yml` checks the version, verifies, packs, installs/tests that tarball and
publishes the same bytes. Stable releases use npm's `latest` tag; GitHub prereleases use `next`.
Do not trigger this workflow for a version already published locally.

Plugin updates ship through the GitHub marketplace; users run
`claude plugin marketplace update orbit && claude plugin update orbit@orbit`, then restart Claude Code.
Codex, dsh and pi management commands are in [the plugin guide](../../plugin/README.md).
These are project marketplaces, not listings in an official curated marketplace.

References: [pnpm publish overrides](https://pnpm.io/package_json#publishconfig),
[npm organization packages](https://docs.npmjs.com/creating-and-publishing-an-organization-scoped-package/),
[npm trusted publishing](https://docs.npmjs.com/trusted-publishers/),
[Claude Code marketplaces](https://code.claude.com/docs/en/plugin-marketplaces).

## Python distribution (pip / uv)

The Python distribution is available on [PyPI](https://pypi.org/project/zjunlp-orbit/) as `zjunlp-orbit`;
its command is `orbit`. Publish from a terminal or use the separate `publish-pypi.yml` GitHub Actions
workflow with PyPI Trusted Publishing. The npm publication workflow remains independent.
The Python version is derived from `packages/orbit/package.json` and normalized by Python packaging
(for example, `0.3.0-rc.1` becomes `0.3.0rc1`). Use an unpublished version on each destination.

```bash
python3 -m pip install build uv twine
pnpm install --frozen-lockfile
pnpm verify
pnpm pack:python
python3 -m twine check --strict dist/python/*
pnpm smoke:python dist/python/*.whl
```

The pack step stages the project outside the checkout and deploys the locked production JavaScript
dependencies in a hoisted layout. It rejects remaining symlinks/native Node addons, keeps dependency
license files and includes Web license notices. Node itself is a Python dependency, not vendored into
the universal wheel. Keep its supported version range aligned with npm `engines.node`; packing checks
that agreement. Python 3.10+ and Linux are the supported launcher prerequisites. Platform availability
also depends on the separately maintained `nodejs-wheel-binaries` releases.

Both wheel and sdist contain the compiled payload. The smoke check rebuilds the sdist in isolation,
installs it with real pip, and installs the original wheel with real `uv tool install`. It checks CLI
arguments and exit status, daemon PID/signals, API/Web/assets and private-daemon cleanup while hiding
system Node/npm and disabling runtime package downloads. It probes Docker prerequisites but does not
claim to run a container experiment. Test environments and uv tool directories are temporary.

Before publication, install the reviewed local wheel:

```bash
uv tool install ./dist/python/zjunlp_orbit-<version>-py3-none-any.whl
# Or use pip inside a virtual environment:
python -m pip install ./dist/python/zjunlp_orbit-<version>-py3-none-any.whl
orbit doctor
```

### Publish from a terminal

After review and authorization, a maintainer with access to the PyPI project can publish those exact
artifacts with `uv publish` (authenticate interactively or through external credentials; never commit
credentials). Pass only the wheel and sdist for the chosen release, especially if `dist/python/`
contains older builds:

```bash
uv publish ./dist/python/zjunlp_orbit-<version>-py3-none-any.whl ./dist/python/zjunlp_orbit-<version>.tar.gz
```

Then verify `uvx --from zjunlp-orbit==<version> orbit --version` and a clean pip installation.
End users install with `uv tool install zjunlp-orbit` or `python -m pip install zjunlp-orbit`;
the name `orbit` on PyPI does not identify this project. To upgrade, stop the old daemon before
replacing its installed files, upgrade with the chosen installer, then run `orbit doctor`.
See the [Python guide](../../packages/python/README.md),
[uv tool commands](https://docs.astral.sh/uv/guides/tools/) and
[Node wheel project](https://github.com/njzjz/nodejs-wheel).

### Publish through GitHub Releases

Create the `pypi` environment in `zjunlp/Orbit` under **Settings → Environments**, with the desired
release protections. In PyPI, add a Trusted Publisher using these exact values:

| Field | Value |
| --- | --- |
| PyPI Project Name | `zjunlp-orbit` |
| Owner | `zjunlp` |
| Repository name | `Orbit` |
| Workflow name | `publish-pypi.yml` |
| Environment name | `pypi` |

For the first release, use **Publishing** in your PyPI account settings to add a pending publisher.
For an existing project you maintain, use that project's **Publishing** settings. The workflow name
is only the filename, without `.github/workflows/`. No PyPI API token or GitHub secret is needed.

Merge the workflow and release changes before creating a tag `v<packages/orbit/package.json version>`
and publishing its GitHub Release. Stable releases and prereleases both trigger
`.github/workflows/publish-pypi.yml`; the Python version is normalized as described above. A tag that
does not match the npm manifest fails before building. Forks do not run the release jobs.

The build job runs `pnpm verify`, the Python SDK tests, `pnpm pack:python`, strict metadata checks
and real pip/uv installation smoke checks. It saves the tested wheel and sdist as the
`python-distributions` Actions artifact. A separate job using the `pypi` environment downloads those
same files and publishes them with OIDC and attestations. Only that job has `id-token: write`; it
does not check out source code or run builds.

Publishing a GitHub Release also triggers the independent npm workflow. Use an unpublished version
on both registries when releasing to both. PyPI rejects existing distribution files; this workflow
does not skip or overwrite them. Adding the publisher does not upload a release or reserve the name,
and existing GitHub Releases are not automatically republished when the workflow is added.

References: [PyPI Trusted Publishers](https://docs.pypi.org/trusted-publishers/adding-a-publisher/),
[first publication](https://docs.pypi.org/trusted-publishers/creating-a-project-through-oidc/) and
[publishing with OIDC](https://docs.pypi.org/trusted-publishers/using-a-publisher/).
