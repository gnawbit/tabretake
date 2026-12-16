# Contributing

Thanks for helping make TabRetake better. This project is small on purpose:
a story file, a browser, a renderer.

## Development setup

```bash
git clone https://github.com/gnawbit/tabretake
cd tabretake
npm ci
node bin/tabretake.mjs setup
node bin/tabretake.mjs doctor
```

## Run the demo

```bash
node bin/tabretake.mjs demo
```

This starts the bundled app, records `examples/story.json` and writes landscape
and portrait MP4s, GIFs, posters and a timeline to `demo/`.

## Code style

- Node.js 20.10.0 minimum, with Node 22 or 24 recommended. ESM and plain JavaScript, with no build step.
- Keep the CLI dependency-light.
- Prefer small modules in `scripts/lib/`.
- Do not add a framework for a 200-line feature.
- Keep user-facing copy in English in code, with Chinese in the READMEs.

## Testing before a PR

```bash
node --check bin/tabretake.mjs
for f in scripts/*.mjs scripts/lib/*.mjs; do node --check "$f"; done
node bin/tabretake.mjs doctor
npm test
```

The tests cover password redaction, browser actions inside and outside the
viewport, and a complete demo recording on an automatically assigned port.
The demo test packs and installs the CLI into a temporary consumer project,
runs browser setup, and records from outside the source checkout. Use
`npm test` so the test can locate the active npm CLI; installation requires
access to the configured npm registry.
They check both video formats, decode the MP4s, and inspect the animated GIFs
and posters. Test outputs are created in temporary directories and removed
afterward. CI runs these checks on Ubuntu with Node 20.10.0, Windows with
Node 22, and macOS with Node 24.

If you change rendering, include a before/after GIF or MP4 in the PR.

For skill description changes, use `evals/skill-routing.json` with the skill
installed in the target agent. Record whether it loads `SKILL.md` for each
request, plus the agent version and date. The labels are intended behavior,
not measured results; metadata validation alone does not establish routing
accuracy or directory ranking.

## Pull requests

- One focused change per PR.
- Explain the user-facing problem, not just the implementation.
- Update `README.md`, `docs/README.zh-CN.md` and `SKILL.md` if you add a config
  field or command.
- Do not commit `auth.json`, customer recordings, cookies or API keys.

## Reporting bugs

Open an issue with the bug template. Redact URLs, cookies and customer data
from logs and configs.

## Publishing a release

Verify the release branch on all three platforms, then merge it into `main`.
After CI passes on `main`, check the final commit title, `package.json` and
`CHANGELOG.md` for the same version. Tag that commit as `vX.Y.Z` and publish
the GitHub Release to trigger npm publishing. Confirm the public `latest`
version and `gitHead` match the tag, then test a clean install. Registry
propagation can delay downloads after the workflow succeeds.

Pages deploys the version pinned on `main` after checking its Git tag, npm
`latest`, and archive integrity. It checks again after a successful Release run.
If npm is still propagating after that run's retries, rerun Pages once the
archive is available.

## Security

If you find a vulnerability, follow [SECURITY.md](SECURITY.md) instead of
opening a public issue.
