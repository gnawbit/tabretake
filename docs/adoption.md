# Trial feedback and weekly review

The three published recipes are maintainer reproductions. External adoption is
not yet established. The CLI has no usage telemetry.

## First trial

Use the published npm release and a local app with disposable data. Choose a
short flow with one visible result. Record the version, environment, first
obstacle, whether the output was usable, and whether a later retake succeeded.
The [TodoMVC recipe](https://gnawbit.github.io/tabretake/todomvc/) is a starting
point; a trial on the user's own app gives stronger evidence.

Submit a [first-demo report](https://github.com/gnawbit/tabretake/issues/new?template=first-demo.yml).
Public links are optional. Never request login state or private recordings.
Keep installation success, usable output, repeat use and adoption separate.

## Measurement definitions

Maintainer metrics keep repository traffic distinct from external usage:
external adoption is recorded only from reviewed public integrations or
confirmed external reports, never inferred from traffic counts alone.

| Measure | Evidence and interpretation |
|---|---|
| Stars | Public repository count |
| Repository views and referrers | GitHub rolling 14-day window, UTC; not website analytics |
| First success | Distinct external reporters who confirm usable output; exclude maintainer tests |
| Repeat use | The same reporter confirms a successful later retake after a change |
| Adoption | A public integration or explicit confirmation that the project uses the workflow beyond a trial |

GitHub traffic can lag capture time; do not add overlapping 14-day totals or
daily unique counts. Clones include automated/maintainer activity and do not
measure adoption. Unknown usage is null, not zero. No conversion rate is
meaningful without a known denominator. See [GitHub traffic documentation](https://docs.github.com/en/rest/metrics/traffic).
