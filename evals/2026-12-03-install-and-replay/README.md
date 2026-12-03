# First installation and a second take

These maintainer-run checks used Windows x64, Node 24.18.0, npm 11.16.0 and pnpm 12.15.0. The CLI ran from installations outside the product checkout. All app data was fictional. The public npm package tested was v0.5.8. The candidate tarballs retained version 0.5.8 during local testing.

## First installation

| Installation | Outcome |
|---|---|
| Global npm install of the public package, empty Playwright cache | The installed CLI passed `doctor` and exported the built-in README story in landscape and portrait using the system browser. |
| Local npm install of a packed checkout through the npm mirror | Installation completed with the default dependency settings. |
| Local pnpm install of the packed checkout, fresh store and empty Playwright cache | The installed CLI passed `doctor` and exported the README demo in both layouts. |
| npm with `--omit=optional --ignore-scripts` | Before the fix, the Sharp loader stopped interactive capture. With the fix, Capture saved the real Nullboard story and Preview replayed it. Rendering reported `IMAGE_DEPENDENCY_MISSING` before replay. |
| FFmpeg and ffprobe on PATH, optional binary packages omitted | Both executable checks passed after the fix. The trial put separate copies of the binaries on PATH to exercise discovery. |
| Repair in the local consumer project | `npm install --include=optional` restored three packages even with the npm omit setting still enabled. All doctor checks passed, and the built-in release story exported in both layouts. |

Starting two recordings against the same empty Playwright cache also reproduced `BROWSER_CACHE_UNWRITABLE` on one run. After the cache fix, two separate CLI processes recorded the two upstream apps concurrently against one fresh cache.

## Complex capture and replay

| Upstream and portable story | Before the capture fix | Result after the fix |
|---|---|---|
| [Nullboard](https://github.com/apankrat/nullboard/tree/db653635307d02bb7c17144ba7dc2c1d1ab5408a) · [story](nullboard.json) | Capture lost the distinction between Enter, Control+Enter and Shift+Enter. Replay stopped at step 12 with an editor still open and the original note text still visible. | The 12-step raw capture replayed a board rename, list rename, two-line English/Chinese note and a second card. Both editors closed. The 13-step authored story adds a result check. The same board and cards appeared when the saved state was reopened in a fresh browser. |
| [My Mind](https://github.com/ondras/my-mind/tree/e8d422094bbb985d1c8f9dddcc8727237780a61b) · [story](my-mind.json) | Capture omitted F2. Replay stopped at step 7 with only the root and its initial child. | The 19-step raw capture replayed creation, renaming, undo and redo. The 22-step authored story checks that the leaf comes back after redo, changes to a temporary name and returns to its previous text after undo. All three nodes ended outside edit mode. |

The capture baseline was `c13f438`. Browser automation drove keyboard input, clicks and the Capture HUD on unmodified upstream checkouts. Preview and recording were observed separately. The authored stories were each recorded twice with different variable values. The second My Mind take ended with **Release candidate → Video → 核对字幕**. The second Nullboard take ended with **Publishing desk → Approved**, the two-line review note and **Export preview**. Reopening Nullboard's saved browser state also confirmed that second take persisted.

## From capture to the next command

A separate Nullboard trial started with saved browser state containing a board and a card named **Ship preview**. Capture renamed the card to **Published build**. The story, session file and media directory all had spaces in their paths. Before the fix, pasting the suggested command into PowerShell failed with `ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL`. With the fix, running the printed command loaded the saved board, reproduced the rename and wrote both MP4s and posters to the selected directory with GIF output disabled.

## Reproduce either authored story

Serve the linked upstream checkout from its root. For example, with Nullboard cloned next to TabRetake, run

```sh
node bin/tabretake.mjs serve --dir ../nullboard --port 4173
```

From a second terminal in the TabRetake checkout, run

```sh
node bin/tabretake.mjs validate --config evals/2026-12-03-install-and-replay/nullboard.json
node bin/tabretake.mjs run --config evals/2026-12-03-install-and-replay/nullboard.json --vertical --out demo-nullboard
node bin/tabretake.mjs run --config evals/2026-12-03-install-and-replay/nullboard.json --vertical --out demo-nullboard-retake --var "next=Export preview"
```

For My Mind, serve its checkout instead and use `my-mind.json`. Both recipes start in an empty browser context. Separate output directories keep the takes available for comparison.

## Media review

FFmpeg decoded the four final raw recordings and all 16 MP4/GIF exports. Each take produced a 1920 × 1080 landscape MP4 and a 1080 × 1920 portrait MP4. The review covered opening, action and result frames, both GIF results and both posters for each take. The Windows test suite passed 113 tests and skipped one Unix signal-handling test.

In Nullboard, an 800 × 480 source viewport at 2× scale and 2.4× portrait zoom make both final cards legible. The first review found that pressing Shift+Enter moved the camera from the editor near (263, 191) to the viewport center (400, 240), cutting off the left of the card.

The 0.5.9 candidate recorded the same story from a clean package install. The Shift+Enter event landed at (262.5, 191) before the editor closed. Both card labels stayed in the portrait action shot and the saved board reopened with the expected text. A separate My Mind take restored **核对字幕** after undo. Both raw recordings and all eight MP4/GIF exports decoded successfully. The opening, action and result frames and the four posters were checked in both layouts.
