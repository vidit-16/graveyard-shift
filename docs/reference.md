# Reference

Settings and behaviour in detail. Start with the [README](../README.md).

## Scout

`npm run scout` writes `survivors.json` in the Scout state directory (`.graveyard` by default). The summary contains a `survivors` array and a `failedBatches` array, whose entries record the batch `id`, `files`, and `error`. A failed batch doesn't stop the scan. Running Scout again retries each failed batch once and replays completed batches.

## Run a night shift

Set the Hunt model settings below in the process environment and run `npm run night` (`npm.cmd run night` on Windows). Like Scout, Hunt and Ship, Night and its worker load `.env` from the project directory without overriding existing environment variables. Use `npm run night -- --for 20m` for a shorter shift. The runner checks its executables and at least 2 GiB of free disk space before starting. `GS_SHIP=local` (the default) writes local PR records; configure GitHub mode below to open real PRs. Night does not merge them.

| Setting | Purpose |
| --- | --- |
| `GS_NIGHT_HOURS` | Shift duration, default 6.5 hours. `--for <minutes>m` overrides it on the first start. |
| `GS_ROUND` | New survivors to start per round, default 8. Up to three carried retries have a separate budget. Ship runs after each round, not just in the morning. |
| `GS_MAX_SURVIVORS` | Optional upper limit on new survivors started in the shift. |
| `GS_WRITER_FALLBACK`, `GS_REVIEWER_FALLBACK` | Optional `profile/model` alternatives on provider failure. Night will not use the same model to write and review a proposal. |
| `GS_REPORT_MODEL` | Optional `profile/model` for the morning report’s wording. The numbers always come from code; without valid wording, Night uses a template. |
| `GS_REPORT_EFFORT` | Reporter reasoning effort, default `high`. |
| `GS_SONAR_PROJECT` | Optional public SonarQube project key for Analyst. Required for GitHub gate polling unless `sonarProject` is in the target JSON. |

Before creating a shift or scanning, Night checks each configured profile/model pair with a short health request and retries a failed check once. A readable `claude-plan` login must last at least 45 minutes past the shift deadline. If Night cannot read its expiry, sign in with `claude auth login` right before a long run. Resuming a shift only checks the expiry and warns; it does not send health requests at startup.

Restart with the same target, state directory, and delivery settings. Night keeps its journaled deadline and round sizes, refuses simultaneous starts, and does not repeat a completed shift for the same local night (noon to noon). Keep separate state directories for targets that run concurrently. Temporary phase failures back off from 10 seconds to 5 minutes. If Hunt gives up after five failures without new journaled progress, Night ships what is ready and tries another round after a growing delay capped at 30 minutes. Unfinished survivors from earlier rounds go first, starting with verified tests or checked claims waiting for review. At most three carried survivors are retried per round, and each survivor gets at most three tries per night. Retries do not spend the budget for new survivors. Hunt ends when no eligible survivors remain or the deadline arrives. No new survivor starts after the deadline; local reporting still runs when the network is down.

A Writer or Reviewer provider failure (including unknown failures, broken or empty replies and exit 75) pauses Night if there is no working fallback. After each wait, Night sends a short read-only health check to the same model. If it fails, waits grow through 5, 10, 20 and 30 minutes (or until the usage limit resets if later). If it passes, Night retries the original call once; a repeat provider error leaves the survivor unfinished with at most one later try. A permission refusal is logged and the model can carry on. If permissions still stop a call, Night retries once with the refused request named. A second stop puts the survivor back in the same night's queue once. Another stop, or running out of time, leaves it unfinished with the reason in the report. Progress and the next retry time survive a restart. A missing network is logged separately and is not a survivor timeout. The deadline cuts short waits and stops new Writer calls. One ready review can still finish; if its reviewer is paused, Night makes one immediate health check and reviews only if the check passes. Night ships completed work where possible and writes the report. Keep `<GS_STATE_DIR>/provider-errors.jsonl` private: it contains raw Tirion stdout and stderr tails. Failed or unsupported report wording falls back to the plain template.

Analyst writes `analysis.json` in the state directory. It ranks by `2 × commits touching the file in the past year + complexity + 0.5 × uncovered lines + 8 × open bugs + 6 × open hotspots`, then adds 5 for equality, conditional or logical mutations, 0 for strings, and 2 for other mutations. It adds 5 for Stryker `NoCoverage` when using SonarQube metrics. Missing SonarQube coverage is not treated as measured coverage; if SonarQube is unavailable entirely, only churn and mutation kind contribute. Hunt still rotates among files and leaves survivors with more technical failures for last. The runner pins the scanned commit for the shift and waits for Scout’s completed batches before Hunt starts.

Read `runs/night-YYYY-MM-DD.log` during the shift. The morning reports are `runs/report-YYYY-MM-DD.json`, `.md`, and `.html`; a non-default target adds its name to the filename. Open the HTML for a one-page offline summary, or regenerate it from saved facts with `npm run report-page -- <report.json>`. The report only gives an after score if it can rerun a comparable set of mutants with all shipped tests applied together. Prior open and merged PRs are excluded; if GitHub cannot confirm a previous PR’s status, its survivors are conservatively left alone and the report says why. The report counts started, finished and unfinished survivors. It lists unresolved account problems first under **Needs you**, and recovered account problems, pauses, restarts and unfinished reasons under **What went wrong**. The last proof receipt seals all three reports and the night log; use `npm run verify-ledger` in the same state directory configuration to verify the chain.

Use `npm run report-page -- <report.json> --newspaper <original.html>` to write `<report>-newspaper.html` beside the saved JSON and link to the original by its plain `.html` file name without overwriting it.

### Discord wake-up message (optional)

To get a short summary after the morning report is written, go to Discord channel → Edit Channel → Integrations → Webhooks → New Webhook → Copy Webhook URL. Add it to the crew’s `.env` as `GS_DISCORD_WEBHOOK=...`. The URL is a secret: keep it private and never commit it. Leave the setting unset to turn off messages.

The message links to the shift’s open GitHub PRs when there are any. It also includes a phone-width PNG preview and a phone-sized PDF of the full report if Chrome, Edge, Chromium or Brave is already installed. Nothing is downloaded. If the previews fail, the shift still finishes and sends the summary.

Run `npm run discord-test` to send a test using the newest report in `runs/`, or pass an HTML report with `npm run discord-test -- <report.html>`. Add `--dry-run` to skip Discord and print the folder containing the two previews. Neither form changes the journal.

### Check report parity

Run `npm run parity -- [YYYY-MM-DD]` from the crew folder. By default it checks the latest dated JSON report in `runs/`, the matching night log beside it, and the ledger in `GS_STATE_DIR` (default `.graveyard/`). It compares the closing totals and shift time with the report and ledger. Use `--offline` to skip GitHub and SonarQube checks, or `--help` for the options.

`--report`, `--log`, `--ledger`, and `--state-dir` may point inside the crew folder, including `runs/` and local state. Relative paths start at the crew folder. Paths with `..` segments and links that lead outside the allowed folder are rejected. To audit a separate copy, name its existing directory in the crew’s `.env` with `GS_PARITY_ROOTS` (separate directories with `;` on Windows or `:` on Unix), then pass the copied files by path. An external state directory can also be named with `GS_STATE_DIR` in `.env`. Name the directories directly, not via a link; shell-only environment overrides do not grant access to external folders.

## Hunt

`npm run hunt -- --limit 4` picks up to four unfinished Scout survivors (the default limit is three). On Windows use `npm.cmd` in place of `npm`. Configure Hunt in the environment or in `.env`:

| Setting | Purpose |
| --- | --- |
| `GS_WRITER_PROFILE`, `GS_WRITER_MODEL` | Required Tirion profile and model for writing tests. |
| `GS_REVIEWER_PROFILE`, `GS_REVIEWER_MODEL` | Required profile and model for a second opinion. The Reviewer model must differ from the Writer model. |
| `GS_EFFORT` | Normal reasoning effort, default `medium`. |
| `GS_BUG_EFFORT` | Reasoning effort for review of `POSSIBLE BUG:` claims only, default `high`. |
| `GS_TIRION_BIN` | Tirion executable, default `tirion`. |
| `GS_TIRION_ENV` | Optional comma-separated names to pass to Tirion, for example `ANTHROPIC_API_KEY`. Set the named variables separately. |
| `GS_STATE_DIR`, `GS_TARGET` | State directory and target name, default `.graveyard` and `date-fns`. |

Within each group with the same number of journaled infrastructure failures, Hunt takes one survivor per file in turn. Within a file it prefers equality, conditional and logical operators, and takes string literals last. Three consecutive infrastructure failures stop Hunt with exit code 75. The next run prioritizes survivors with fewer previous failures, and the summary lists unfinished survivors and their last error, if any.

The Omega crew runs Writer and Reviewer through separate Tirion profiles without inheriting the full parent environment. Hunt forwards `PATH` and an allowlist of Windows and Unix home, locale, temp and session variables. Use `GS_TIRION_ENV` to opt in to any provider-specific variables; unset variables are skipped. Hunt refuses to start if the list includes `GITHUB_TOKEN`, `GH_TOKEN`, `SONAR_TOKEN`, or a name beginning with `GS_` or `npm_`, regardless of case. Hunt writes tests in a separate clone at `<GS_STATE_DIR>/work/<target>/writer`. The Reviewer judges the patch or claim with read-only Tirion access to a disposable checkout. It copies the working-tree contents of regular files tracked at `HEAD`, excluding symlinks and paths under or named `.git`, `.tirion`, `.env*`, or `node_modules`. Untracked files, including package stores, are not copied. Targets can list sibling packages in `referencePackages` using repository-relative paths. Writers and reviewers, including gate repairs, get read-only copies under `.graveyard-reference/` for the model call only. The copies are removed before checking or shipping a patch. Use a Tirion build that supports `--hooks-config` and direct command hooks with `args`; the permission hook denies requests that would otherwise ask without changing the other access rules. A detected edit makes the call fail and the checkout is discarded. Crew handoffs are sent, claimed and acknowledged through Omega's mailbox. The journal, not the mailbox, determines which steps have finished. Restarting in the same state directory resumes at the next unfinished step and does not resend a committed handoff.

- A verified test that the Reviewer approves becomes `approved`. If rejected, it gets one revision and must pass verification and review again; otherwise it cannot be approved. The same Verifier run checks the ranges of other open survivors in the file. Any that the approved test also kills become `covered`, with a ledger entry pointing to the original survivor. They need neither a Writer call nor a separate review.
- Approved `EQUIVALENT:` and `UNREALISTIC:` claims become `equivalent` and `unrealistic`, including after the Reviewer rejects a test. A rejected claim gets one revision; if neither a test nor a revised claim is approved, it ends as `disputed` unless the review itself was `unreviewed`.
- A `POSSIBLE BUG:` claim quotes the documented or tested promise, states when it breaks, and includes a standalone fenced Vitest test asserting the promised result. The Verifier runs it on the scanned code in a disposable copy with the target's regular test command and test content rules. A passing test is `not-reproduced`. An assertion failure goes to the Reviewer, with the command, exit code, and trimmed output retained in a proof-ledger receipt. These claims never produce patches or PRs.
- If a target sets `upstreamRepo` to `owner/name`, Hunt searches GitHub for open and closed issues and PRs mentioning the function. It uses `GS_GITHUB_TOKEN` if set, without passing it to either model. Search failure is recorded as `upstream not checked`; review continues with any matching target `knownIssues` entries.
- Reproduced claims end as `bug`, `known-upstream`, `not-a-bug`, or `needs-maintainer`. The report groups bugs and maintainer decisions under **Needs you**, with the promised behaviour, triggering condition, and run receipt for each bug. Known upstream bugs and intended behaviour are listed separately. Older `possible-bug` records display as **not settled (older run)**.
- An invalid decision, a changed checkout on a completed call, or hitting the model-request cap gets one review retry. Two such failures produce `unreviewed` for tests and ordinary claims, or `needs-maintainer` for reproduced bug claims, never approval. A revised test that is rejected or fails verification ends `rejected-by-reviewer`. Two finished Writer/Verifier attempts with no reviewable result end `stubborn` without review.
- A timed-out, cancelled or cut-off call is not an attempt or verdict. Writer edits are discarded, and the next try resumes the interrupted call without repeating finished steps. During Night the survivor can be retried in the next round; after three timeouts it is reported as `unfinished: timed out`. Three consecutive timeouts on different survivors start a provider pause. Standalone Hunt leaves provider failures unfinished for the next invocation; Night retries them in place.

## Results and proof ledger

Hunt writes final verdicts and reviews to `<GS_STATE_DIR>/outcomes.jsonl` and counts all verdicts in the CLI summary. Raw Tirion output is under `attempts/`. Only approved tests write a patch, under `approved/<target>/<commit>/<identity>.patch`; `accepted/` is no longer used. The filename encodes the survivor key and Writer prompt-template hash.

Each verdict also gets an Omega proof receipt in `<GS_STATE_DIR>/proof-ledger.sqlite`. It records the target commit, models, verification checks (including checks that did not run), patch hash, review reason and token usage. `npm run verify-ledger` checks the chain, prints its entry count and latest hash, and exits 1 on a verification failure. A valid shorter chain can still be missing its tail: compare the count and hash against the last trusted anchor Hunt wrote to its run logs.

## Ship

`npm run ship` opens one test-only PR per source file in each batch. It never merges. Like Hunt and Scout, it loads `.env` from the project directory without overriding existing environment variables. It uses the same `GS_STATE_DIR`, `GS_TARGET` and state lock as Hunt. Each batch freezes the scanned commit and the latest approval per survivor. Restart with the same state directory, target configuration, destination and SonarCloud project to resume an unfinished batch, even after local noon. After a batch finishes, Ship picks up new approvals in the same night; with nothing new it exits 0. Sealed shipment receipts exclude survivors already shipped to that destination, even on later nights. Dropped patches and files that did not reach a PR can be tried again the next night.

| Setting | Purpose |
| --- | --- |
| `GS_SHIP` | `local` (default) or `github`. |
| `GS_SHIP_REPO` | GitHub fork as `owner/name`; may default to `shipRepo` in the target JSON and must match the target’s HTTPS repository. Ship checks that it is a fork and that the token belongs to its owner. |
| `GS_GITHUB_TOKEN` | Required in GitHub mode. Needs repository access to push contents and read/write PRs and labels. Ship creates the gate labels if they are missing. Ship checks the remote before writing and never force-pushes. |
| `GS_SONAR_PROJECT` | Required SonarCloud project key in GitHub mode; may default to `sonarProject` in the target JSON. Environment settings take precedence over target defaults. |
| `GS_SONAR_TOKEN` | Optional SonarCloud token for reading issues during a repair. Public gate polling never needs it. |

Ship uses a dedicated checkout in `<GS_STATE_DIR>/work/<target>/shipper` at the scanned commit. It inserts complete blocks in a fixed order, deduplicates identical insertions, and combines names added to the same import. It checks earlier passing tests and all claimed mutations, and explains dropped patches (including duplicate test titles). The first batch uses `graveyard-shift/<night>/<function>` for `src/<function>/index.ts`; later batches append `-2`, `-3`, and so on. Other layouts use a file-derived identifier. The reproducible commits are authored by `Graveyard Shift` and touch only the sibling test file. A conflicting branch stops that file, not the whole batch. Tool failures in combine or verification and temporary delivery outages leave the affected step unfinished while Ship continues with other files, up to three consecutive failures. Exit code 75 means rerun Ship to retry the unfinished batch. Remote authentication and permission refusals stop Ship immediately; fix access before resuming.

Local mode needs no accounts: it targets `<GS_STATE_DIR>/remote/<target>.git`, writes the PR as Markdown next to the bare repository and records SonarQube as **not run**. GitHub mode uses the fork's default branch as PR base and polls the public SonarCloud PR analysis list every 15 seconds for up to ten minutes per commit. A verdict requires the exact shipped SHA and agreement with the PR quality-gate endpoint. If the exact commit was analyzed but has no gate status, Ship waits up to one more minute before reporting no verdict.

A passing gate is labelled `sonarqube-passed`. On failure Ship sends the open issues to the Writer for one test-file-only revision, then runs the full Verifier and independent Reviewer before pushing a second commit to the same PR. Configure the Hunt Writer and Reviewer settings above to permit that repair. In Night, a provider failure pauses and retries the repair without spending its one allowed revision; a timeout leaves the repair unfinished. Another failure, an unapproved repair, or no verdict receives `needs-you`; no verdict does not trigger a repair. Neither shipping token is forwarded to Tirion or local checks. Only the authenticated Git operation receives a command-scoped GitHub credential. Each shipped PR receives one ledger receipt with its final shipped SHA, PR URL, survivor keys and SonarQube result.

The readable shift log is `runs/night-YYYY-MM-DD.log`. It shows acknowledged handoffs, role results and durations, one-line failure reasons, and each new survivor verdict with a short review reason followed by its ledger anchor. Ship also logs short function names, combine results, pushes and PR outcomes. The per-run JSON event logs retain journal and mailbox details. Restarts append to the same shift log across midnight; a new shift date starts at local noon.

## Recording the demo

Maintainers: run `npm run demo:record` with the real Writer and Reviewer profiles configured in `.env`. It records a real Stryker scan (installing the pinned scanner in a temporary directory if needed), model replies, and test edits for the sample survivors, including any retries. A recording must show at least two approvals and an accepted equivalent or left-alone claim. Review `demo/recordings/` before committing recordings. Until both recordings are available, `npm run demo` prints a setup message.
