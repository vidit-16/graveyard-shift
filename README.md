# Graveyard Shift

**Your tests pass. Would they catch a bug? Graveyard Shift finds out overnight.**

A test can run a line of code without noticing when that line is wrong. Graveyard Shift makes small breaking changes to your code, finds the ones your tests miss, and spends the night writing tests that catch them. You wake up to a one-page report and separate pull requests that only add tests.

[![Front page of the morning report from the official night: 35 mutants buried, 19 pull requests, 196 never reached](docs/images/morning-report.png)](site/official/report-2026-12-21-newspaper.html)

*The front page from the official night.*

**[Visit the site](https://graveyard-shift-vert.vercel.app/)** · [Read the full report](https://graveyard-shift-vert.vercel.app/official/report-2026-12-21-newspaper.html) · [Try it in 3 minutes](#try-it-in-3-minutes)

**Before you trust it with a repo:**

- **It worked on a real library.** The official night ran on a fork of [date-fns](https://github.com/vidit-16/date-fns).
- **One model writes, a different one tries to reject.** Plain code checks every test first: it must pass on your code and fail on the broken version.
- **SonarQube checks every PR separately.** That night, 19 of 19 passed.
- **Every bug finding has a saved failing run.** You get the test, the command and the output, not just a claim.
- **It never edits your source and never merges.** You decide what goes in.

## Meet the crew

Seven roles work through the night, one after the other. Three of them use a model: the Writer, the Reviewer, and the Reporter for its wording. The rest is plain code. A "survivor" is a change that your tests missed.

```text
Scout ──► Analyst ──► Writer ──► Verifier ──► Reviewer ──► Shipper ──► Reporter
finds      ranks       writes     proves it    a different   one PR per   morning
survivors  them        one test   by running   model judges  file         report
```

| Role | Job |
|---|---|
| **Scout** | Runs Stryker and collects every change the tests missed. |
| **Analyst** | Ranks them using SonarQube data and how often each file changes. |
| **Writer** | Writes one test, or argues that no fair test is possible, or claims the current code has a bug. |
| **Verifier** | Plain code, no model. The test must pass on the real code and fail on the broken code. |
| **Reviewer** | A different model from the Writer's. It reads the evidence and can reject it. |
| **Shipper** | Combines the approved tests for each file, checks them again, opens a PR and waits for SonarQube. |
| **Reporter** | Writes the report. The numbers always come from code, never from a model. |

The Writer and the Reviewer can't be the same model, and nothing ships without passing both the Verifier and the Reviewer. The crew never merges its own PRs.

## The official night

The crew ran from 00:16:10 to 06:39:15 on 22 December 2026, with nobody touching it.

| | |
|---|---|
| Time unattended | 6 h 23 min |
| Missed changes judged | 78 |
| New tests, one PR each | 19 ([see the PRs](https://github.com/vidit-16/date-fns/pulls?q=is%3Apr+head%3Agraveyard-shift%2F2026-12-21)) |
| Missed changes those tests now catch | 35 |
| Mutation score, on the 19 files with new tests | 88.77% → 94.15% (577 → 612 of 650) |
| Tests or claims the Reviewer rejected along the way | 19 |

**My review the next day:** I merged 16 of the 19 PRs and closed 3, which hold 7 of the 35 catches. [#36](https://github.com/vidit-16/date-fns/pull/36) and [#37](https://github.com/vidit-16/date-fns/pull/37) repeat tests I had already turned down, and [#43](https://github.com/vidit-16/date-fns/pull/43) relies on shifting the clock by 6 hours, which isn't how that option is meant to be used.

Read the [log](runs/night-2026-12-21.log) and the [morning report](runs/report-2026-12-21.md), exactly as the crew wrote them. Files are named after the evening the shift belongs to. The same results are also laid out as a [newspaper page](site/official/report-2026-12-21-newspaper.html), made the next day from the saved data.

**A real rejection from the log:** `eachDayOfInterval`

- **01:24:** the Reviewer rejected a test. It only worked with a contrived input that no real caller would use.
- **01:25:** the Writer tried again and came back with a possible bug: when the clocks go back over midnight, the function can return one day too many. It included a failing run.
- **01:27:** the Reviewer accepted it as a possible bug. date-fns maintainers haven't confirmed it.

**What went wrong that night**

- **Not everything was reached.** The scan found 276 missed changes. 196 were never started.
- **Two were left unfinished**, in `startOfISOWeekYear` and `getISOWeekYear`. The Writer used all its model requests searching for a date that would tell the two versions apart. It gets more requests now; that night it had 12.
- **The upstream check failed all night.** Before calling something a bug, the crew looks for existing reports on GitHub. GitHub rejected the search, so the report says "upstream not checked". Checked by hand the next day, some findings were already known. The search is fixed now.
- **The Reviewer was inconsistent.** At 05:20 it approved a test for `isThisMonth` that shifts the clock by 6 hours. It had rejected the same trick in `isThisISOWeek` at 05:10, and rejected it again in `isThisYear` at 05:45 and `isToday` at 05:51.
- **GitHub returned HTTP 503 twice** at 03:33 and 03:34. The crew waited, retried, and opened the PRs.
- **The network dropped for 6 seconds** at 05:42. The crew waited for it to come back.

**Changed since that night.** These were tested afterwards and were not part of the official run:

- The Verifier runs its 20 repeat checks up to four at a time. All 20 must still pass.
- The Reviewer sees its own earlier rulings on the same kind of change.
- Changes from PRs you closed without merging are left alone.
- Changes an earlier night settled without a PR are skipped until their source file changes.

**Possible bugs.** The crew recorded 9 findings in date-fns itself. All 9 reproduce. Three were already known upstream ([#4349](https://github.com/date-fns/date-fns/pull/4349), [#4452](https://github.com/date-fns/date-fns/issues/4452), [#4636](https://github.com/date-fns/date-fns/pull/4636)). The other six come from five causes, and a search found no report of them. Maintainers haven't confirmed any of those six.

## The next night

A second shift ran from 02:35:08 to 08:45:23 on 23 December 2026. Its numbers are separate and are not added to the official night's.

- **It remembered.** 42 missed changes that the official night had already settled were skipped, because their source files hadn't changed.
- **What it did.** It judged 55 missed changes and opened [17 more PRs](https://github.com/vidit-16/date-fns/pulls?q=is%3Apr+head%3Agraveyard-shift%2F2026-12-22). All 17 passed SonarQube, and their tests catch 23 missed changes.
- **What went wrong.** The Writer's model plan ran out at 07:25, so the crew waited until the shift ended, then shipped the test it had already approved. Three changes were left unfinished, one of them because its review was too long for a Windows command line. Long reviews are now passed in a file. 136 changes were never reached.

Read its [report](runs/report-2026-12-22.md). The log isn't published because it contains a local folder path.

## Pull the plug

The crew saves every finished step, so a crash doesn't cost you the night. To show it, the crew was killed on purpose in a separate drill on 22 December. This is not the official run, and nothing was published.

- **13:06:25:** one missed change was judged, and the Writer had just started on the next.
- **Seconds later:** the crew's process was killed, with no warning and no clean-up.
- **13:07:14:** the same command was run again. The log says `32 finished steps kept, none redone`.
- **13:12:26:** the test it had been working on was approved.

Read the [drill's log](docs/restart-drill-2026-12-22.log).

## Try it in 3 minutes

You need Git and Node.js 22.18 or newer. No keys, accounts or `.env`.

```sh
git clone https://github.com/vidit-16/graveyard-shift.git
cd graveyard-shift
npm ci
npm run demo
```

The demo runs a small bundled library through the crew. It stops partway, restarts, and keeps its finished steps.

- **Real:** the test checks, the journal, the restart, the proof ledger and the report.
- **Recorded:** the scan results and the model replies, taken from a real run. The demo labels them as recorded.
- **Not done:** no pull request is opened.

It prints the name of a folder in your temp directory. The report is in `project/runs/`.

## How the crew works

### What Omega does here

The crew runs on [Omega](https://www.npmjs.com/package/@future-agi/omega-core) (`@future-agi/omega-core`). Take it away and there is no overnight run:

- **Journal.** Every finished step is saved. If the process dies, the next start keeps those steps and carries on.
- **Mailbox.** Work passes between roles as messages that are sent, claimed and acknowledged.
- **Command runner.** Every call to Tirion goes through Omega's runner, with a time limit and only the environment settings that role needs.
- **Proof ledger.** Every verdict gets a receipt chained to the one before it, so a later edit is detectable. The official night has 259 receipts.
- **Promotion decisions.** Omega's ledger marks a PR `promote` only after its SonarQube gate passes. The official night has 19 PRs and 19 of these decisions. This is where the two tools meet: Tirion writes the test, SonarQube judges the PR, and Omega records the decision.

### What SonarQube does here

- It ranks the night's work, and its quality gate checks every PR the crew opens.
- If a gate fails, the Writer gets one try at a repair, which goes through the Verifier and Reviewer again.
- This repository passes the same "Sonar way" gate on `main`. SonarQube found problems in our own code that we then fixed, including unsorted comparisons (S2871) and slow regular expressions (S8786). [One before-and-after record](docs/sonarqube/README.md) is in the repo.

## Run the real crew

You need [Tirion](https://www.tirioncode.com/docs/quickstart/) on your `PATH`, signed in to at least one [model provider](https://www.tirioncode.com/docs/providers/).

1. Copy the settings file: `cp .env.example .env`
2. Set the two models. They must be different.

   ```sh
   GS_WRITER_PROFILE=chatgpt
   GS_WRITER_MODEL=gpt-6.2-sol
   GS_REVIEWER_PROFILE=claude-plan
   GS_REVIEWER_MODEL=claude-opus-5-6
   ```

3. Start a short shift: `npm run night -- --for 30m`

By default nothing is published: PRs are written as local files. To open real ones on your own fork, see [Ship](docs/reference.md#ship). To use another repository, add a file to `targets/`. It supports TypeScript projects tested with Vitest.

The official night used `gpt-6.2-sol` to write and `claude-opus-5-5` to review, both at medium effort.

If the process stops, run the same command again. It keeps the original deadline and every finished step.

[All settings and behaviour](docs/reference.md) · [How failures are handled](docs/failures.md) · [Security](docs/security.md) · [Testing](docs/testing.md)

## Check our numbers

- `npm run verify-ledger` checks the chain of receipts.
- `npm run parity` compares the report with the log, the ledger, GitHub and SonarQube. The official night passes every check.

Both need the state folder of the run you want to check.

## Tools used

**To build it**

- **Tirion**: the main tool. It wrote the project's code.
- **Claude Code**: planning, research, reviewing, debugging, drafting documentation, and the project website, including its artwork and sound.
- **SonarQube Cloud**: code quality on every PR and on `main`.
- **GitHub and GitHub Actions**: hosting, pull requests, and tests on Windows, macOS and Linux.

**Inside the crew**

- **Omega** (`@future-agi/omega-core`): journal, mailbox and proof ledger.
- **Tirion**: runs every Writer and Reviewer call.
- **OpenAI GPT-6.2 Sol** (Writer) and **Anthropic Claude Opus** (Reviewer and report wording).
- **Stryker Mutator**: makes the small breaking changes.
- **Vitest**: runs the tests, both ours and date-fns's.
- **SonarQube Cloud**: ranking and PR gates.
- **GitHub API**: opening PRs and searching upstream.
- **Discord**: an optional wake-up message.

**Language and checks:** Node.js, TypeScript, ESLint, npm, and pnpm for date-fns.

## Credits

[date-fns](https://github.com/date-fns/date-fns) is the library we test, and it already has a strong test suite. Mutation testing is an old idea, and Stryker does the hard part of it here. What we added is the crew that works through the survivors overnight.

Licensed under [Apache 2.0](LICENSE).
