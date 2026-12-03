# Capture and replay on three open-source web apps

These maintainer-run checks exercised unmodified upstream checkouts on Windows x64 with Node 24.18.0 and Playwright Chromium. Each capture started with an empty browser context and fictional data. The baseline was TabRetake v0.5.8 at `213a610`. The fixes were verified together at `49e8fe2`.

| Upstream revision and story | What happened on v0.5.8 | Verified result after the fixes |
|---|---|---|
| [My Mind](https://github.com/ondras/my-mind/tree/e8d422094bbb985d1c8f9dddcc8727237780a61b) · [story](my-mind.json) | Double-clicking and renaming the root worked. Capture omitted the Tab that created a child. Replay stopped when it tried to type into the missing child. | The root reads **Release checklist** and its child reads **Publish notes**. Both edits have been committed. |
| [Awfice Calc](https://github.com/zserge/awfice/tree/d4ba34d7a6a60067278116a2224594d50c81d37e) · [story](awfice.json) | The sheet calculated 36, but pinning B2 for the closing shot focused the field and displayed its formula. Replay showed 36. | B1 contains 12. Leaving B2 commits `=B1*3`. Capture continues to show **36** after the focus pin, and both replay and the closing shot show **36**. |
| [cubic-bezier.com](https://github.com/LeaVerou/cubic-bezier/tree/a95f0a4674ef56eb760e0413276dc13d9a70f2fa) · [story](cubic-bezier.json) | A canvas click at (75, 210) replayed at the center. The equation changed to `cubic-bezier(.17,.67,.5,.5)` and the recorded focus target could no longer be found. | The equation reads **cubic-bezier(.25,.8,.83,.67)** and the comparison animation starts. |

## Replay a story

Check out the upstream revision linked above. Each project serves directly from its repository root. From a TabRetake checkout containing the fixes, start one app at a time. For example, with My Mind cloned next to TabRetake, run

```sh
node bin/tabretake.mjs serve --dir ../my-mind --port 4173
```

In a second terminal, validate and record its story.

```sh
node bin/tabretake.mjs validate --config evals/2026-12-03-capture/my-mind.json
node bin/tabretake.mjs run --config evals/2026-12-03-capture/my-mind.json --out demo-my-mind --vertical
```

For Awfice or cubic-bezier.com, switch the served directory, story filename and output directory. The Awfice story opens `/calc.html`. A fresh capture also exercises the fixes. Perform the interactions in the table and use **Pin focus** on the final result. When replaying a previously saved v0.5.8 story, the missing Tab or canvas position must be added manually or recaptured.

## Verification

Playwright drove actual mouse and keyboard input through Capture. Each saved action sequence was previewed in a fresh context. A read-only observer inspected the application DOM at the end of preview and recording. The three authored stories add captions and choose the closing shot. The My Mind story also waits for the child inside its parent, and the curve story waits for the exact equation and animation state.

FFmpeg decoded all three raw recordings and all twelve MP4/GIF exports. We inspected the opening, action and result frames in both MP4 layouts, the GIF result frames and the six posters. The My Mind recipe uses an 800 × 500 viewport at 2× scale to keep both labels legible. The curve app's optional third-party banner can vary between runs. [Recorded states, story hashes and media checks](results.json)
