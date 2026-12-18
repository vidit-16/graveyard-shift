# Graveyard Shift

Your tests pass. Would they catch a bug? Graveyard Shift finds out overnight.

`npm run scout` writes `survivors.json` in the Scout state directory (`.graveyard` by default). The summary contains a `survivors` array and a `failedBatches` array, whose entries record the batch `id`, `files`, and `error`. A failed batch doesn't stop the scan. Running Scout again retries each failed batch once and replays completed batches.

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

The Omega crew runs Writer and Reviewer through separate Tirion profiles without inheriting the full parent environment. Hunt forwards `PATH` and an allowlist of Windows and Unix home, locale, temp and session variables. Use `GS_TIRION_ENV` to opt in to any provider-specific variables; unset variables are skipped. Hunt refuses to start if the list includes `GITHUB_TOKEN`, `GH_TOKEN`, `SONAR_TOKEN`, or a name beginning with `GS_` or `npm_`, regardless of case. Hunt writes tests in a separate clone at `<GS_STATE_DIR>/work/<target>/writer`. The Reviewer judges the patch or claim with read-only Tirion access to a disposable checkout. It copies the working-tree contents of regular files tracked at `HEAD`, excluding symlinks and paths under or named `.git`, `.tirion`, `.env*`, or `node_modules`. Untracked files, including package stores, are not copied. A detected edit makes the call fail and the checkout is discarded. Crew handoffs are sent, claimed and acknowledged through Omega's mailbox. The journal, not the mailbox, determines which steps have finished. Restarting in the same state directory resumes at the next unfinished step and does not resend a committed handoff.

- A verified test that the Reviewer approves becomes `approved`. If rejected, it gets one revision and must pass verification and review again; otherwise it cannot be approved.
- Approved `EQUIVALENT:`, `UNREALISTIC:` and `POSSIBLE BUG:` claims become `equivalent`, `unrealistic` and `possible-bug`, including claims made after the Reviewer rejects a test. A rejected claim gets one revision; if neither a test nor a revised claim is approved, it ends as `disputed` unless the review itself was `unreviewed`.
- Claims describe the reason, not file changes or test-run status. A `POSSIBLE BUG:` claim also quotes the docs and includes a minimal backtick-fenced code example showing the actual and expected results. A missing or empty example fails the Writer check before review. Possible bugs are reports, not patches or PRs.
- An invalid decision, a changed checkout on a completed call, or hitting Hunt's timeout or request limit gets one review retry. Two such failures produce `unreviewed`, never approval. Launch failures, provider outages and other incomplete or unreadable Tirion results leave the survivor unfinished. They count toward the infrastructure failure streak; the next run resumes the review without calling the Writer again. A revised test that is rejected or fails verification ends `rejected-by-reviewer`. Two Writer/Verifier attempts with no reviewable result end `stubborn` without review.

## Results and proof ledger

Hunt writes final verdicts and reviews to `<GS_STATE_DIR>/outcomes.jsonl` and counts all verdicts in the CLI summary. Raw Tirion output is under `attempts/`. Only approved tests write a patch, under `approved/<target>/<commit>/<identity>.patch`; `accepted/` is no longer used. The filename encodes the survivor key and Writer prompt-template hash.

Each verdict also gets an Omega proof receipt in `<GS_STATE_DIR>/proof-ledger.sqlite`. It records the target commit, models, verification checks (including checks that did not run), patch hash, review reason and token usage. `npm run verify-ledger` checks the chain, prints its entry count and latest hash, and exits 1 on a verification failure. A valid shorter chain can still be missing its tail: compare the count and hash against the last trusted anchor Hunt wrote to its run logs.

The readable shift log is `runs/night-YYYY-MM-DD.log`. It shows acknowledged handoffs, role results and durations, one-line failure reasons, and each new survivor verdict with a short review reason followed by its ledger anchor. The per-run JSON event logs retain journal and mailbox details. Restarts append to the same shift log across midnight; a new shift date starts at local noon.
