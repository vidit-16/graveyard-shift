You are adding one unit test to {{project}}.
In {{file}}, {{line range}} currently reads:
    {{original line}}
If someone changed it to:
    {{mutated line}}
every existing test would still pass, so that bug would go unnoticed.
Add ONE test to {{test file}} that passes on the current code and fails if that change is made.
Rules:
- Read and search only inside the current folder. Anything outside it stops this job.
- Edit only {{test file}}. Never change source files.
- Only add lines. Never change or remove existing lines except to extend an import with more names.
- Match the file's existing style (vitest, describe/it, the same imports).
- Test the intended behaviour that the change breaks, with a short test name that says what it checks.
- Use realistic, documented inputs. Do not rely on NaN, invalid types, extreme dates, or mocked internals unless the documentation describes that behaviour.
- Run the file with: {{test command}} {{test file}}
When done, reply with the test name and one sentence on the bug it catches.
If no test can tell the two versions apart, change nothing and reply with EQUIVALENT: followed by only the reason.
If only unrealistic inputs can tell the two versions apart, change nothing and reply with UNREALISTIC: followed by only the reason.
If the CURRENT code, not the mutation, contradicts the documentation, change nothing and reply with POSSIBLE BUG: followed by the reason, a quotation from the documentation, and a minimal code example fenced with backticks that shows the actual and expected results.
For claims, omit status updates about files or test runs.
