# TabRetake

**Turn one web app walkthrough into a README GIF and a 9:16 video.** Replay the steps when your UI changes.

[简体中文](docs/README.zh-CN.md) · [Quickstart](#quickstart) · [GitHub Marketplace](https://github.com/marketplace/actions/tabretake-web-demo) · [Agent Skill](#agent-skill) · [Guide](docs/guide.md)

<img src="docs/examples/orbit/orbit.gif" alt="In Rybbit, the globe turns from Africa toward the Americas. The interval changes from one hour to 30 minutes, then visitor locations and session counts update as the timeline plays." width="100%">

**Orbit** · [Rybbit](https://demo.rybbit.com/81/globe) · [16:9 MP4](docs/examples/orbit/orbit-16x9.mp4) · [9:16 MP4](docs/examples/orbit/orbit-9x16.mp4) · [Story files](docs/guide.md#orbit)

## Quickstart

<a name="install"></a><a name="try-the-bundled-demo"></a>

With Node.js 22 or 24 and Chrome or Edge, try the bundled demo in an empty directory. [Setup options](docs/guide.md#guide-install) · <a name="browser-setup"></a>[Browser setup](docs/guide.md#guide-browser-setup)

```bash
npm install --global --include=optional @gnawbit/tabretake@0.8.1
tabretake demo --preset daylight
```

Open `demo/demo.gif` and `demo/demo-9x16.mp4`. To record your own app, use an agent or the CLI directly.

If npm cannot find this version, [check the registry](docs/guide.md#guide-registry). If the demo fails, run `tabretake doctor` to check the browser, media tools and fonts.

### Agent Skill

> Use TabRetake to show how to create a task and move it to Doing at `http://localhost:3000`. Export a README GIF and a portrait video. Save the steps so we can rerun them after the redesign.

After installing the CLI, run this in your project for **Claude Code, Codex or Cursor**. The installer needs Node.js 22.20 or later in the 22.x series, or Node.js 24.

```bash
npx skills@1.9.0 add "https://github.com/gnawbit/tabretake.git#v0.8.1" --skill tabretake
```

[Claude Code plugin and client selection](docs/guide.md#agent-setup) · [SKILL.md](SKILL.md)

### Record your own app

Start your app and replace the URL below. Run this in a fresh directory with disposable demo data. `--run` repeats your actions as soon as you save.

```bash
tabretake capture --url http://localhost:3000 --out demo.json --run --readme --vertical
```

Walk through the task and click **Save & Finish**. TabRetake saves the steps in `demo.json` and exports to `demo/`. If the draft contains manual placeholders (such as file uploads, native date/time pickers or unresolved iframes) or unresolved/positional list selectors, replay stops with `CAPTURE_INCOMPLETE` so you can finish `demo.json` first. Check the GIF for private content, then [adapt the embed code](docs/guide.md#publish-a-readme-gif) to your README’s location.

For a login-protected app, use `tabretake plan --url http://localhost:3000 --login --save-state auth.json`. Keep the session file private and outside your export directory.

Tried this on your own app? [Tell us what worked or where you got stuck](https://github.com/gnawbit/tabretake/issues/new?template=first-demo.yml).

## Retake after a UI change

In 2048, **New Game** moved from below the instructions to the right. The same [story](docs/examples/2048/story.json) finds the button in both versions and checks that the board resets to two tiles and a score of zero.

<img src="docs/examples/2048/comparison.gif" alt="Two versions of 2048 side by side. The same steps click New Game in different positions and verify the reset." width="100%">

[Before](docs/examples/2048/before.mp4) · [After](docs/examples/2048/after.mp4) · [Read the tutorial](https://gnawbit.github.io/tabretake/retake-readme-gif/) · [Reproduce both takes](docs/examples/2048/README.md)

If an old story targets a regenerated UUID, re-capture the flow or replace the selector with a stable name or label. For your own retake, restart the app at the same URL, reset the data and update any steps that refer to renamed controls. Steps with `strictTarget: true` require one visible exact match and stop with `TARGET_AMBIGUOUS` on duplicates. New captures assign stable data-free step IDs and bind verified new input values to subsequent row steps; targeting steps with an `id` default to `strictTarget: true`, named or `changed: true` `waitFor` steps verify unique visible results (and map to `--readme` review frames), and `--cursor touch|none` controls the recorded pointer style. Keep the original export by writing to a new directory.

```bash
tabretake run --config demo.json --readme --vertical --out take-2
```

Only changing the theme or zoom? [Render the saved recording](docs/guide.md#what-to-rerun-after-a-change) without running the app again.

## Example stories

<a name="-real-world-showcase-proven-on-production-open-source-apps"></a>We recorded these open-source apps. Each example includes the story and setup instructions.

| [Vikunja](https://gnawbit.github.io/tabretake/vikunja/) | [Memos](https://gnawbit.github.io/tabretake/memos/) | [Daybreak](https://gnawbit.github.io/tabretake/daybreak/) |
|:---:|:---:|:---:|
| <a href="https://gnawbit.github.io/tabretake/vikunja/"><img src="docs/poster.png" alt="Vikunja Kanban" width="100%"></a> | <a href="https://gnawbit.github.io/tabretake/memos/"><img src="docs/examples/memos.png" alt="Memos Note-Taking" width="100%"></a> | <a href="https://gnawbit.github.io/tabretake/daybreak/"><img src="docs/examples/daybreak.png" alt="Daybreak portrait video showing a sunrise icon on an orange gradient" width="100%"></a> |
| Move a task to Doing | Write, save and find a memo | Style a sunrise icon in Ray.so |
| [Story](site/vikunja/story.json) · [Recipe](https://gnawbit.github.io/tabretake/vikunja/) | [Story](site/memos/story.json) · [Recipe](https://gnawbit.github.io/tabretake/memos/) | [9:16 MP4](https://gnawbit.github.io/tabretake/daybreak/daybreak.mp4) · [Story](site/daybreak/story.json) · [Recipe](https://gnawbit.github.io/tabretake/daybreak/) |

More examples · TodoMVC ([Story](site/todomvc/story.json) · [Recipe](https://gnawbit.github.io/tabretake/todomvc/))

## GitHub Actions

Use [TabRetake on GitHub Marketplace](https://github.com/marketplace/actions/tabretake-web-demo) to regenerate a README GIF on demand. This workflow fetches a sample site and its [story](examples/story.json), so you can try it in a repository without a web app.

Save this as `.github/workflows/tabretake.yml` on the default branch. Open **Actions → Record a README GIF → Run workflow**. When the run finishes, download **readme-preview** from its artifacts. The workflow uploads only `demo.gif` and keeps it for one day.

```yaml
name: Record a README GIF
on: workflow_dispatch

permissions:
  contents: read

jobs:
  demo:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          repository: gnawbit/tabretake
          ref: 7f14c2c40f9bebb3343ed45394d882458736ab13
          sparse-checkout: |
            examples/site
            examples/story.json
          sparse-checkout-cone-mode: false
          persist-credentials: false
      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version: "24"
          package-manager-cache: false
      - name: Serve the example at the URL in the story
        run: |
          python3 -m http.server 4173 --bind 127.0.0.1 --directory examples/site > "$RUNNER_TEMP/site.log" 2>&1 &
          curl -fsS --retry 10 --retry-connrefused --retry-delay 1 http://127.0.0.1:4173/ -o /dev/null
      - uses: gnawbit/tabretake-action@2da6ae80d01e3afca08027a189ef979ddf08ca03 # v1.0.0
        id: demo
        with:
          story: examples/story.json
      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        with:
          name: readme-preview
          path: ${{ steps.demo.outputs.gif }}
          if-no-files-found: error
          retention-days: 1
```

For your own app, remove `repository`, `ref` and both sparse checkout settings. Replace the server and readiness commands with yours. Set the required `story` to a trusted JSON file relative to the workspace and make sure its URL matches the running app.

Use synthetic data and review the GIF before sharing. Keep `steps.demo.outputs.directory` private because it contains raw recordings and timelines. The action defaults to `readme: "true"` and `vertical: "false"`. Set `vertical: "true"` to also render a 9:16 MP4 and GIF.

## Features and guides

TabRetake records and renders locally on Windows, macOS and Linux. Export silent MP4s, GIFs and PNG posters in 16:9 and 9:16.

| Goal | Guide |
|---|---|
| Fit a GIF into your README | [Size limits, review frames and embed code](docs/guide.md#publish-a-readme-gif) |
| Show a mobile flow | <a name="fullscreen-portrait-video"></a>[Fullscreen portrait video, captions and end cards](docs/guide.md#guide-portrait) |
| Direct attention to a result | [Focus, zoom and `captionDuration`](docs/guide.md#preview-and-focus) · <a name="theme-presets--vertical-branding"></a>[Themes and frames](docs/guide.md#guide-themes) |
| Keep cuts aligned after a retake | [Step IDs, result times and FFmpeg example](docs/guide.md#retake-timing) |
| Reuse a workflow | [Variables and dynamic rows](docs/guide.md#reuse-a-story-with-fresh-data) · [Login](docs/guide.md#login-and-protected-pages) · [File uploads](docs/guide.md#file-uploads) |
| Edit an existing MP4 or WebM | <a name="use-an-existing-screen-recording"></a>[Mark moments to zoom in or add captions](docs/guide.md#guide-existing-recording) |

<a name="commands"></a>[CLI reference](docs/guide.md#guide-commands) · <a name="how-it-works"></a>[How it works](docs/guide.md#guide-how-it-works) · [FAQ](docs/guide.md#faq) · <a name="roadmap"></a>[Roadmap](docs/guide.md#guide-roadmap)

[Contribute](CONTRIBUTING.md) · [npm](https://www.npmjs.com/package/@gnawbit/tabretake) · [CI](https://github.com/gnawbit/tabretake/actions/workflows/ci.yml) · [Project page](https://gnawbit.github.io/tabretake/) · [MIT](LICENSE)

Featured in [Ruan Yifeng’s Technology Weekly, issue 421](https://www.ruanyifeng.com/blog/2026/11/weekly-issue-421.html).

[Awesome Agent Skills](https://github.com/Sagargupta16/awesome-skills) · [Claude Code Marketplace](https://www.claudemarketplace.net/skills/tabretake)
