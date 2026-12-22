# Maintainer recordings

Run `npm run demo:record` with the real Hunt settings in `.env`. It writes `scout.json` (Stryker's source and mutation results keyed by sample-relative paths, without machine-specific metadata) and `replies.json` (ordered model replies, model/profile, UTC timestamps, token usage, and Writer patches). Inspect the replies and patches before committing; replay executes the recorded test edits on the bundled sample. Re-record after changing the sample, prompts or demo's call order. No fixture replies belong in this directory.
