# Published package capture and replay

On Windows x64 with Node 24.18.0, a clean npm installation of `@gnawbit/tabretake@0.5.10` replayed all three [previously published stories](../2026-12-03-capture/README.md). Two of three fresh captures replayed successfully. The original fixes for Tab, canvas click coordinates and pinning focus shipped in v0.5.9.

| Application | Fresh capture with npm 0.5.10 | Saved story with npm 0.5.10 |
|---|---|---|
| My Mind | Captured Tab and committed the child “Publish notes” under “Release checklist”. | Both nodes appeared in the closing shot. |
| Awfice Calc | B2 showed 36 before and after pinning. Capture wrote `within: null` for the spreadsheet fields. Preview stopped at step 1 on `#A1` with `TARGET_AMBIGUOUS`. | B1 showed 12 and B2 showed 36. |
| cubic-bezier.com | Captured the canvas click at (75, 210). Replay displayed `cubic-bezier(.25,.8,.83,.67)` and started the comparison animation. | The final equation and active comparison matched the capture. |

A locally packed candidate with the spreadsheet fix recognized cell IDs matching their column and row headers. A fresh Awfice capture, preview and export all ended with B2 showing 36. Existing captures containing `within: null` need a corrected locator or a fresh capture. The archived Awfice story uses explicit cell selectors and works with the published release.

The checks used clean upstream checkouts at the revisions in the [results](results.json). Browser automation supplied real keyboard and pointer input to the installed capture implementation. An observer read the live and pinned state and the final DOM during CLI replay. Each rendered timeline contained the original story configuration.

FFmpeg fully decoded six raw recordings and 24 landscape and portrait MP4/GIF exports. Visual review covered opening, action and result frames, GIF result frames and 12 posters. The saved My Mind story makes both labels larger than the default capture. The curve site's third-party banner varied between recordings. All recordings used fictional data.
