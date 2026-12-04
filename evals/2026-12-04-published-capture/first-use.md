# First export and a TodoMVC retake

A maintainer followed the English quickstart on Windows x64 with Node 24.18.0. npm installed the public package into an isolated global prefix. The sample and TodoMVC recordings each started in an empty directory with a fresh browser context. The Playwright browser cache started empty and the CLI used system Chrome for TodoMVC. The unmodified TodoMVC ES6 build at `ff43b02e59dfa604386bb382034b2cd07c2bcd8a` was already serving before the clock started.

| Milestone | Seconds from starting npm install |
|---|---:|
| npm installation complete, version 0.5.10 | 9.6 |
| Opened and played the bundled portrait MP4 | 39.0 |
| Opened and played the first TodoMVC portrait MP4 | 52.5 |
| Opened and played the renamed task in the second take | 64.4 |

The operator used the README's `demo`, `capture --run --vertical` and `run --vertical --out take-2` commands. Browser automation typed “Review first cut”, completed the task, clicked the Completed filter and saved the capture. The story had four steps. After changing the task name to “Review final cut” in the typing step and the subsequent item selector, replay ended with the renamed task checked and the Completed filter active. The first portrait MP4 retained its SHA-256 hash. Both exports were easy to find from the CLI output. The task text is small in the default portrait overview.

A separate clean retake changed just the typing value. The third step stopped with `TARGET_AMBIGUOUS` because its `within` selector still contained the previous name. Updating that selector completed the export. Both quickstarts now mention this dependency next to the retake command.

These timings include automated input and playback on one machine. App preparation and human reading time were outside the timed run.
