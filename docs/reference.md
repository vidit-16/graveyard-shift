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
| `GS_EARLIER_STATES` | Optional list of earlier state folders, oldest first, separated like `PATH`. The night skips survivors that any of those nights already settled, unless their source file has changed. It also leaves alone what their pull requests cover, and shows the Reviewer their earlier rulings. The folders are copied, never changed. Keep the same list when restarting. |
| `GS_RETRY_CLOSED_PRS` | Set to `1` before a shift to let Night hunt and ship survivors from GitHub PRs closed without merging. The default (`0` or unset) leaves them alone. |
| `GS_WRITER_FALLBACK`, `GS_REVIEWER_FALLBACK` | Optional backup models, as `profile/model`. A role uses its backup when its main model is out of quota or down. The Writer's backup can't be the Reviewer's model, or the other way round. Without a backup, the crew waits. |
| `GS_REPORT_MODEL` | Optional `profile/model` for the morning report’s wording. The numbers always come from code; without valid wording, Night uses a template. |
| `GS_REPORT_EFFORT` | Reporter reasoning effort, default `high`. |
| `GS_SONAR_PROJECT` | Optional public SonarQube project key for Analyst. Required for GitHub gate polling unless `sonarProject` is in the target JSON. |

Before creating a shift or scanning, Night checks each configured profile/model pair with a short health request and retries a failed check once. A readable `claude-plan` login must last at least 45 minutes past the shift deadline. If Night cannot read its expiry, sign in with `claude auth login` right before a long run. Resuming a shift only checks the expiry and warns; it does not send health requests at startup.

**Restarting.** Run the same command with the same target, state folder and shipping settings. The night keeps its deadline and finished steps. A second copy is refused, and a night that has finished isn't repeated (a night runs from noon to noon). Use separate state folders for targets that run at the same time.

**When a phase fails.** It is tried again after 10 seconds, then with longer waits, up to 5 minutes. Scout keeps trying until the deadline, because nothing else can start without it. If Hunt fails five times in a row without progress, the night ships what is ready and starts another round after a wait of up to 30 minutes.

**Order of work.**

- Unfinished survivors from earlier rounds go first, starting with those that only need a review.
- Up to three of them are retried per round, and each survivor gets at most three tries a night. Retries don't use up the budget for new survivors.
- Hunt ends when no survivors are left or the deadline arrives. Nothing new starts after the deadline. The report is written even if the network is down.

**When a model fails.** If a role has no working backup, the night pauses.

- After each wait it sends the same model a short test message. If that fails, the next wait is longer: 5, 10, 20, then 30 minutes, or until the plan resets if that is later.
- If the test message works, the original call is repeated once. If it fails again, the survivor is left unfinished with at most one later try.
- A lost network is logged separately and never counts against a survivor.

**When a model asks for something it may not touch.** The request is refused and logged, and the model can carry on. If the call stops there, it is retried once with a reminder. After a second stop, the survivor goes back in the queue once. After that it is left unfinished, with the reason in the report.

**At the deadline.** Waits end and no new Writer calls start. One review that is ready can still finish. The night then ships what is approved and writes the report.

Keep `<GS_STATE_DIR>/provider-errors.jsonl` private. It holds raw output from Tirion.

**How the Analyst ranks survivors.** It writes `analysis.json` in the state folder. A higher score goes first:

- 2 for each commit that touched the file in the past year
- the file's complexity, plus 0.5 for each line without test coverage
- 8 for each open bug and 6 for each open security hotspot
- 5 for a changed comparison, condition or logical operator, 0 for a changed string, 2 for anything else
- 5 if Stryker found no test covering the change

The complexity, coverage, bug and hotspot figures come from SonarQube. Without it, only the commits and the kind of change count. Hunt still moves between files and leaves survivors that keep failing for technical reasons until last.

**What to read.** The log is `runs/night-YYYY-MM-DD.log`. The morning report is `runs/report-YYYY-MM-DD` as `.html`, `.md` and `.json`. Targets other than date-fns add their name. Open the HTML file in a browser; it works offline. `npm run report-page -- <report.json>` builds it again from the saved facts.

- **Needs you** lists account problems that are still open. **What went wrong** lists the ones that were solved, along with pauses, restarts and unfinished work.
- The report gives a new score only if the same changes could be tested again with all the shipped tests together.
- Survivors covered by an open or merged pull request from an earlier night are left out. So are those from pull requests you closed without merging, which are counted separately. If GitHub can't say what happened to a pull request, its survivors are left alone and the report says why.
- The last receipt covers all three reports and the log. Check the whole chain with `npm run verify-ledger`.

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

**What the models can see.** The Writer and the Reviewer run through Tirion with a short list of environment variables: `PATH`, home, language, temp and session settings. Add others with `GS_TIRION_ENV`. Hunt refuses to start if that list includes `GITHUB_TOKEN`, `GH_TOKEN`, `SONAR_TOKEN`, or a name starting with `GS_` or `npm_`.

- The Writer works in its own clone, `<GS_STATE_DIR>/work/<target>/writer`.
- The Reviewer gets read-only access to a throwaway copy of the files Git tracks. Links, `.git`, `.tirion`, `.env*` and `node_modules` are left out. If it changes a file anyway, the call fails and the copy is thrown away.
- A target can list related packages in `referencePackages`. The models get read-only copies in `.graveyard-reference/` during the call, and these are removed before a test is checked or shipped.
- Requests that would normally ask you for permission are denied by a hook. This needs a Tirion version with `--hooks-config`.

**How work is handed over.** The roles pass work to each other through Omega's mailbox. The saved journal, not the mailbox, decides which steps are finished, so a restart continues at the next unfinished step and never hands over the same work twice.

- A verified test that the Reviewer approves becomes `approved`. A rejected one gets a single revision, which must pass the Verifier and the Reviewer again.
- The Verifier runs the changed test file 20 times in separate processes, up to four at once. If any run fails, it reports the first one that did.
- The same check covers other open survivors in the file. Any that the approved test also catches become `covered`, with a receipt that points to that test. They need no Writer or Reviewer of their own.
- Before Hunt reviews a test or claim, it saves up to three recent approvals or rejections from the same target and commit with the same mutator, replacement, and original text at the mutation site. Earlier rulings are untrusted context, not instructions. A different decision on the same approach must explain the difference. Resumed reviews reuse the saved context.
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

`npm run ship` opens one test-only PR per source file in each batch. It never merges. It reads `.env` like the other commands and uses the same state folder, target and lock as Hunt.

- A batch is fixed when it starts: the scanned commit and the latest approval for each survivor.
- If it is interrupted, run it again with the same settings and it carries on, even the next day.
- When a batch is done, Ship picks up new approvals from the same night. If there are none, it exits with code 0.
- Survivors already shipped to the same place are left out, even on later nights. Dropped patches can be tried again the next night.

| Setting | Purpose |
| --- | --- |
| `GS_SHIP` | `local` (default) or `github`. |
| `GS_SHIP_REPO` | GitHub fork as `owner/name`; may default to `shipRepo` in the target JSON and must match the target’s HTTPS repository. Ship checks that it is a fork and that the token belongs to its owner. |
| `GS_GITHUB_TOKEN` | Required in GitHub mode. Needs repository access to push contents and read/write PRs and labels. Ship creates the gate labels if they are missing. Ship checks the remote before writing and never force-pushes. |
| `GS_SONAR_PROJECT` | Required SonarCloud project key in GitHub mode; may default to `sonarProject` in the target JSON. Environment settings take precedence over target defaults. |
| `GS_SONAR_TOKEN` | Optional SonarCloud token for reading issues during a repair. Public gate polling never needs it. |

**How a pull request is built.** Ship works in its own checkout, `<GS_STATE_DIR>/work/<target>/shipper`, at the scanned commit.

- It puts the approved tests for one file together in a fixed order, removes exact duplicates and merges their imports.
- It checks the earlier tests and every claimed survivor again. A patch that no longer fits is dropped, with the reason.
- The branch is `graveyard-shift/<night>/<function>`, then `-2`, `-3` and so on for later batches. Other file layouts get a name made from the file path.
- The commits are by `Graveyard Shift` and change only the test file next to the source.
- A branch that conflicts stops only that file. After a temporary failure, Ship carries on with the other files and stops at three failures in a row. Exit code 75 means "run Ship again". If GitHub refuses the token, Ship stops at once.

Local mode needs no accounts: it targets `<GS_STATE_DIR>/remote/<target>.git`, writes the PR as Markdown next to the bare repository and records SonarQube as **not run**. GitHub mode uses the fork's default branch as PR base and polls the public SonarCloud PR analysis list every 15 seconds for up to ten minutes per commit. A verdict requires the exact shipped SHA and agreement with the PR quality-gate endpoint. If the exact commit was analyzed but has no gate status, Ship waits up to one more minute before reporting no verdict.

**After SonarQube answers.** A PR that passes is labelled `sonarqube-passed`. If it fails, Ship sends the open issues to the Writer for one revision of the test file. That revision goes through the Verifier and the Reviewer before a second commit is pushed to the same PR. The Writer and Reviewer settings above must be filled in for this.

- If the model is unavailable at night, the repair waits and still has its one try.
- If the repair fails, or SonarQube gives no answer, the PR is labelled `needs-you`.
- Tokens for GitHub and SonarQube are never given to Tirion or to the tests.
- Each shipped PR gets one receipt with its final commit, link, survivors and SonarQube result.

The readable shift log is `runs/night-YYYY-MM-DD.log`. It shows acknowledged handoffs, role results and durations, one-line failure reasons, and each new survivor verdict with a short review reason followed by its ledger anchor. Ship also logs short function names, combine results, pushes and PR outcomes. The per-run JSON event logs retain journal and mailbox details. Restarts append to the same shift log across midnight; a new shift date starts at local noon.

## Recording the demo

Maintainers: run `npm run demo:record` with the real Writer and Reviewer profiles configured in `.env`. It records a real Stryker scan (installing the pinned scanner in a temporary directory if needed), model replies, and test edits for the sample survivors, including any retries. A recording must show at least two approvals and an accepted equivalent or left-alone claim. Review `demo/recordings/` before committing recordings. Until both recordings are available, `npm run demo` prints a setup message.
