# Security

## Supported versions

Security fixes target the `main` branch. Include the affected commit or release
tag in your report.

## Reporting a vulnerability

Please use GitHub's private vulnerability reporting:

https://github.com/gnawbit/tabretake/security/advisories/new

Do not open a public issue for a vulnerability.

## What to protect

TabRetake records real pages. Treat these as sensitive:

- `auth.json` — Playwright storage state (cookies and localStorage)
- `demo/recording.webm` and generated MP4/GIF files — may contain customer data
- `demo.json` — may contain private URLs, test accounts or internal labels
- upload fixtures, screenshots, diagnostic snapshots and review sheets
- logs — may contain cookies or tokens from failing requests

Keep private files out of Git. This repository ignores `auth.json`, `demo/`,
`plan.json` and `plan.png`. Check the ignore rules in your own project.

Review a shared story before running it. Even `preview` executes real actions.
An `upload` step gives the page access to the file you approve with
`--allow-upload`. Check the destination, use disposable data and keep credentials
and login state out of upload steps.

## Scope

The skill is for pages you own or have explicit permission to record. It is not
intended to bypass captchas, paywalls, anti-bot systems or access controls.
