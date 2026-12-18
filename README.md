# Graveyard Shift

Your tests pass. Would they catch a bug? Graveyard Shift finds out overnight.

`npm run scout` writes `survivors.json` in the Scout state directory (`.graveyard` by default). The summary contains a `survivors` array and a `failedBatches` array, whose entries record the batch `id`, `files`, and `error`. A failed batch doesn't stop the scan. Running Scout again retries each failed batch once and replays completed batches.

`npm run hunt -- --limit 3` runs the Writer and Verifier on the first three Scout survivors (also the default limit). Set `GS_WRITER_PROFILE` and `GS_WRITER_MODEL` in `.env` or the environment. `GS_TIRION_BIN` defaults to `tirion` and `GS_EFFORT` to `medium`. Hunt uses a separate clone at `<GS_STATE_DIR>/work/<target>/writer` and resumes completed attempts from the journal. Infrastructure failures stop Hunt without consuming the attempt. A second rejection marks a survivor `stubborn`; completed `EQUIVALENT:` and `UNREALISTIC:` replies with no edits are recorded as claims for a reviewer without retrying. Increase the limit to process more survivors, or edit the prompt template to hunt them again.

Hunt records raw Tirion stdout and stderr in `attempts/<identity>/<attempt>/`, accepted patches in `accepted/<identity>.patch`, and final outcomes in `outcomes.jsonl` under `GS_STATE_DIR`. The artifact identity is the percent-encoded survivor key with its short prompt-template hash appended. Outcome records retain the original key and the prompt hash separately.
