# SonarQube Cloud quality gate for PR #7

Captured on 2026-12-20 at 14:53:49 (UTC+05:30).

The gate failed (`ERROR`): the new reliability rating (`new_reliability_rating`) was 4, above the allowed maximum of 1. All other conditions passed. See the [gate response](gate-pr7-before.json) and the [issue response](issues-pr7-before.json).

| File | Line at capture | Rule | Severity | What it says |
| --- | ---: | --- | --- | --- |
| `src/verifier/index.ts` | 163 | `typescript:S2871` | CRITICAL | Provide a compare function that depends on `String.localeCompare`, to reliably sort elements alphabetically. |
| `src/verifier/index.ts` | 170 | `typescript:S2871` | CRITICAL | Provide a compare function that depends on `String.localeCompare`, to reliably sort elements alphabetically. |
| `src/reporter/notices.ts` | 103 | `typescript:S8786` | MAJOR | Simplify this regular expression to reduce its runtime, as it has super-linear performance due to backtracking. |
| `src/reporter/page.ts` | 141 | `typescript:S8786` | MAJOR | Simplify this regular expression to reduce its runtime, as it has super-linear performance due to backtracking. |
| `src/tirion.ts` | 49 | `typescript:S8786` | MAJOR | Simplify this regular expression to reduce its runtime, as it has super-linear performance due to backtracking. |
| `src/tirion.ts` | 144 | `typescript:S8786` | MAJOR | Simplify this regular expression to reduce its runtime, as it has super-linear performance due to backtracking. |
| `src/reporter/publication.ts` | 63 | `typescript:S8786` | MAJOR | Simplify this regular expression to reduce its runtime, as it has super-linear performance due to backtracking. |
| `src/reporter/render.ts` | 42 | `typescript:S8786` | MAJOR | Simplify this regular expression to reduce its runtime, as it has super-linear performance due to backtracking. |
| `src/reporter/publication.ts` | 24 | `typescript:S7773` | MINOR | Prefer `Number.NaN` over `NaN`. |

## After the fixes

The historical [capture from 2026-12-20 at 22:20:15 (UTC+05:30)](captured-after-at.txt) showed a passing [quality gate](gate-pr7-after.json) (`OK`) and [zero open issues](issues-pr7-after.json) for PR #7.

Later pushes introduced two `tssecurity:S8707` findings for unchecked file paths in `src/parity/cli.ts` and one `typescript:S5850` finding for regex grouping in `src/permission.ts`. Local commit `87d3e9f` (Constrain parity paths and clarify permission matching.) fixed all three. PR #7 then passed the gate and was merged. The files in this folder are from before that; the badge in the main README shows the gate today.
