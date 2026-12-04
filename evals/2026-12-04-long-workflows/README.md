# Capture, replay and retake on three open-source apps

Three maintainer trials on Windows x64 compared the outcome of a live interaction with a fresh CLI preview and recording. All three original previews failed on the pre-fix checkout `2cb6872`. After the fixes in `b4995b4`, all 72 captured steps replayed, including 27 ordered application-state checks. Each app also completed a changed-data retake and a presentation take.

| App and pinned upstream | Workflow | Changed-data trial |
|---|---|---|
| [Flexbox Froggy](https://github.com/thomaspark/flexboxfroggy/tree/9a6feab850a56cbe9ad90f3afcc95e88335bbec8) | Solve six levels, submit an incorrect answer on level 3 and correct it, revisit level 2 to check the saved answer, enable colorblind mode, switch difficulty and finish level 6. | Keep Beginner difficulty and reverse the declaration order for the final solution. All six levels still register as solved. |
| [SVG Path Editor](https://github.com/Yqnn/svg-path-editor/tree/bd59938facd2eea2f69e6326101c6c4eebe1c59a) | Draw a closed outline, scale and translate it, rotate about a specified origin, round coordinates, convert to relative commands, reverse, undo and redo, convert to absolute commands and toggle fill. | Change horizontal scale from 1.5 to 2 and rotation from 45° to 30°. The final outline changes from `M -2.9 10.2 L 3.1 10.5 L 7.3 6.3 L 3.1 2.1 Z` to `M 0.5 11.7 L 7.7 11.2 L 10.7 6 L 3.7 2 Z`. |
| [BeepBox](https://github.com/johnnesky/beepbox/tree/355e510099d230d066d95074c16d748d59fe054c/website/3_0) | Set scale, key, rhythm, instrument and tempo. Place four notes, undo the fourth and restore it, copy the pattern, insert a bar, paste, transpose and change the final instrument. | Switch from 126 BPM in G to 144 BPM in A. Both takes end with 17 bars. BeepBox's own decoder confirmed note counts of four, three and four during undo/redo in the original take. |

## Failures and fixes

- **Froggy** reached the correct game state but timed out on the closing shot of a moving frog. Focus now scrolls the target into view and measures its geometry without waiting for the animation to stop. Capture also collapses the browser's forwarded click when a user clicks a field label.
- **SVG Path Editor** stopped at the first scale field. Its floating label covered the center of the input. Replay now clicks an exposed point on the field with normal hit testing. Capture also recognizes unique toolbar commands among repeated layout containers and visible icon glyphs hidden from the accessibility tree.
- **BeepBox** stopped at the first note. Capture now preserves the local click position for a direct hit on an SVG drawing surface. Consecutive native menu commands retain their order, including a repeated transpose, and popup-closing clicks are removed. The music check compares serialized song data, including the note pattern, after each milestone. Browser recordings export silent video.

## Reproduce a take

Use the TabRetake checkout containing the fixes. Clone the three upstreams under a common directory, using the folder names `froggy`, `svg-path-editor` and `beepbox`. Check out the exact commits linked above. For SVG Path Editor, clone its `gh-pages` branch, which contains the upstream production build. BeepBox uses the bundled offline editor in `website/3_0`. The song fragment supplies the same starting instrument bank on each run.

Serve the common directory with `node bin/tabretake.mjs serve --dir <common-directory> --port 4173`. From a second terminal in the TabRetake checkout, choose a story below and run `node bin/tabretake.mjs run --config <story-file> --vertical --out <new-output-directory>`. The pinned viewport is 1100 × 760.

| Project | Fresh capture | Edited retake | Presentation take |
|---|---|---|---|
| Flexbox Froggy | [22 steps](froggy-captured.json) | [22 steps](froggy-retake.json) | [Focus the pond](froggy-story.json) |
| SVG Path Editor | [29 steps](svg-captured.json) | [29 steps](svg-retake.json) | [Fit the filled outline](svg-story.json) |
| BeepBox | [21 steps](music-captured.json) | [21 steps](music-retake.json) | [Frame the note grid](music-story.json) |

Playwright supplied browser input to Capture. A read-only observer sampled app state during replay and checked the ordered milestones and final state against live input. For each changed-data trial, a separate live interaction supplied the expected states, then the first saved story was edited and rerun in a fresh context. Upstream checkouts were clean. Third-party requests were blocked for the audit.

FFmpeg fully decoded all nine final recordings and their 36 MP4/GIF exports. Visual review covered opening, action and result frames, GIF result frames and 18 posters. The raw SVG closing shot emphasized the text editor and cropped the shape. The presentation take restores fill, uses the upstream zoom-to-fit control and ends on the entire outline. The BeepBox presentation frames the notes instead of the tempo field. Fine controls remain small in portrait. [Checkpoints, failure codes, dimensions, durations and media hashes](results.json)
