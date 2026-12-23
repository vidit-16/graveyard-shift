# Failures and recovery

This page lists what went wrong on the two real nights, then what the crew does about each kind of failure.

A "survivor" is a small change to the code that no existing test catches. Finding and closing those gaps is the crew's job, so the main question for every failure is whether a survivor could be lost or a bad test could slip through.

## What went wrong on the real nights

**The official night, 22 December 2026, 00:16 to 06:39**

- **03:33, GitHub was unavailable.** Two attempts to ship failed with HTTP 503. The crew waited 10 seconds, then 20, and the third try worked.
- **04:57 to 05:41, the Writer ran out of requests.** On two survivors, `startOfISOWeekYear 54:3` and `getISOWeekYear 40:3`, the Writer used all its allowed requests without changing a file. Each was tried again later and stopped the same way. Both are in the report as unfinished.
- **05:42, the network dropped for six seconds.** The crew waited and carried on.

**The second night, 23 December 2026, 02:35 to 08:45**

- **03:16 and 04:09, a review was too long for a Windows command line.** The Reviewer couldn't start, and the survivor was left unfinished. Long reviews are now passed in a file.
- **07:23, a model call timed out.** That survivor was left unfinished too.
- **07:25, the Writer's plan ran out of quota.** No backup model was set, so the crew waited until the shift ended, then shipped the test it had already approved. The crew now warns at the start when a role has no backup.

## What the crew does about each failure

### Models

| What fails | What the crew does | Test |
| --- | --- | --- |
| Signed out | Refuses to start. During a night, it tells you, uses a backup model if there is one, and keeps shipping finished work. | `src/night/index.test.ts`: "ships ready work before waiting to recheck a sign-in" |
| Out of quota | Waits until the plan resets or uses the backup model, checks that the model answers, then repeats the same call. | `src/night/limits.test.ts`: "honors an announced usage reset before probing" |
| Call times out | Throws away half-written edits and retries only that step. | `src/hunt/index.test.ts`: "defers a timed-out Writer (partial edits: %s) without recording an attempt" |
| Broken or empty reply | Never counts it as an answer. It retries, then leaves the survivor unfinished or unreviewed. | `src/night/limits.test.ts`: "pauses and replays the same call for %s" |
| Asks for something it may not touch | Refuses and reminds the model once. After a second stop, the survivor goes back in the queue once. | `src/hunt/index.test.ts`: "logs each distinct refusal once per call and keeps the review verdict" |

### Git, GitHub and SonarQube

| What fails | What the crew does | Test |
| --- | --- | --- |
| Clone or checkout | Works in a temporary copy first, so a half-finished clone is never used. | `src/scout/index.test.ts`: "logs and retries a failed Git %s before publishing any scan" |
| Push, or a lost reply from GitHub | Checks what GitHub already has before trying again. It never force-pushes and never opens the same PR twice. | `src/shipper/index.test.ts`: "resumes after every delivery checkpoint and reconciles both lost remote responses" |
| Token refused | Stops shipping, keeps the approved tests and tells you what to fix. Tokens never appear in the message. | `src/shipper/index.test.ts`: "stops immediately and keeps credentials out of HTTP %s errors" |
| SonarQube fails a PR | Makes one repair, checked and reviewed like any other test. If that fails too, the PR is labelled `needs-you`. | `src/shipper/index.test.ts`: "repairs exactly once, then labels the second analysis (%s)" |
| SonarQube gives no answer | Records "no verdict". It never counts as a pass. | `src/shipper/index.test.ts`: "never passes a no-verdict or stale analysis (%s)" |

### Tests and tools

| What fails | What the crew does | Test |
| --- | --- | --- |
| A new test is unreliable | Runs it 20 times, then the whole suite. One failure is enough to reject it. | `src/verifier/index.test.ts`: "stops on a failed %s check with short evidence" |
| A test or tool never finishes | Stops it and everything it started: after 10 minutes for a test run, 60 for mutation testing, 15 for other commands. A new test that never finishes is rejected. | `src/scout/timeout.test.ts`: "stops an endless loop with its child and then frees the lock" |
| Part of the scan fails | Tries the failed parts again, up to three times in all, then logs what was not covered and tests the rest. If nothing could be scanned, it keeps trying until the shift ends. | `src/night/worker.test.ts`: "logs one line for the batches that still fail, and hunts the rest" |

### Files and the computer

| What fails | What the crew does | Test |
| --- | --- | --- |
| The process is killed | Starts again from the last saved step. | `src/hunt/index.test.ts`: "replays only unfinished verification after an interruption inside Stryker" |
| Git was killed midway | Removes the leftover lock from the crew's own copy of the repo before using it. | `src/scout/git.test.ts`: "resets a checkout with leftover locks, but leaves the locks of a surrounding repository alone" |
| The main process hits an error | Waits 30 seconds and carries on from the last saved step. It stops after five failures in a row with nothing new saved. | `src/night/resume.test.ts`: "resumes after a busy journal and a failed log write, and finishes with one report" |
| A worker goes silent | Stops it after 90 minutes without progress and tries again. Waiting for a model limit or the internet doesn't count. | `src/night/services.test.ts`: "stops a phase worker and its child after 90 minutes without a journal record" |
| Disk is nearly full | Stops starting new work below 2 GiB and still writes the report. | `src/night/index.test.ts`: "stops before scanning on low disk and still writes the report" |
| Network is down | Waits, without counting it against any survivor. | `src/night/index.test.ts`: "waits out a network outage and skips a phase after five failures without progress" |
| The state file is busy | Waits and tries again. A second copy of the crew is refused. | `src/night/index.test.ts`: "retries a busy journal write while recording a phase failure without stopping the night" |

## What it can't promise

- If the disk holding the crew's own records fills up completely, work since the last saved step is lost.
- If a part of the scan keeps failing, survivors in those files aren't found that night.
- The crew never merges and doesn't read GitHub's own check results. That part is up to you.
- The tests use local stand-ins and failures caused on purpose. They don't call the live GitHub, SonarQube or model services.
