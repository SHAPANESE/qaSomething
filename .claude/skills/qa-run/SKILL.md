---
name: qa-run
description: Use to run the authored Playwright tests, map each result back to its case, record the run, and update coverage vs the plan. Triggers on "run the tests", "run the suite", "what's the coverage", "did the tests pass".
---

# qa-run — run the tests, update the casebook

Runs the specs in the repo under test and records the outcome per case in the
casebook. It does NOT diagnose failures (that's qa-triage) or write tests (qa-author).

## Replay a structured task

When the QA supplies an exploration result, use its `repoPath` and
`replayTaskFile` with `qa-agent task run --repo <repoPath> --file <replayTaskFile> --json`.
For older results, take the isolated repository path from the original CLI output.
Use the original isolated workspace so the replay has the same fixtures and
configuration. Report the resulting classification, attempt logs, and mutation
proof. A blocked or inconclusive run stays open. Add its casebook result only
if the QA has linked the task to a specific case and criterion.

## Steps

1. Read `<repo>/.qa-agent/cases.md`. Determine the specs to run (the `spec:` of each
   authored case; or all `tests/*.spec.ts` excluding `*.mutation.spec.ts`). Split by
   type: a `spec:` ending in `.yaml`/`.yml` (or `category: contract`) is an **API
   contract case**; everything else is a Playwright case.
2. Run them.
   - **Playwright cases:** prefer the engine's trust gate:
     `node <qa-agent>/dist/index.js verify --repo <repo> --all --json` — it already
     pairs each spec with its mutation and returns TRUSTED/REJECTED per spec. Otherwise
     run Playwright directly (`npx playwright test`).
   - **Contract cases:** run Schemathesis via the engine:
     `node <qa-agent>/dist/index.js api --repo <repo> --spec <contract.yaml> --json`.
     Confirm the approved test target and operation scope before starting:
     contracts can issue writes, and the browser action policy does not limit API runs.
     Map each JSON `operation` to its case: `outcome: pass|fail|inconclusive` maps
     straight into the run record. A violation is a real `fail` (behavior-regression),
     never flaky.
3. For each spec, read its first line to get the `// case: TC-...` tag → map the
   result to that case id.
4. Write a run record to `<repo>/.qa-agent/runs/<ISO-date>.json` in this shape:
   `{ "date": "<ISO8601>", "results": [ { "spec": "tests/x.spec.ts", "caseId": "TC-...", "outcome": "pass|fail|inconclusive" } ] }`
   (an ENV/setup failure — app won't start, browser missing — is `inconclusive`, NOT
   `fail`; don't blame the test for a broken environment).
5. Update each run case's `status` in `cases.md`: TRUSTED/pass → `passing`; a real
   failure → `failing`. Leave `inconclusive` as-is and say so.
6. Set this ticket's phase in `state.json` to `run`.
7. Report coverage: passing/total, and which cases are failing/uncovered.

## Rules

- App source READ-ONLY. Only write under `.qa-agent/` (and never edit a test to make
  it pass — that's qa-triage/qa-author's call).
- A REJECTED (hollow/flaky) spec is a failing/flaky case, not a pass.

## Hard-won rules (from past runs)

- **Running more than one project in a session destroys the earlier run's artifacts.**
  Playwright clears `test-results/` on each run, so a chained gate -> narrow -> dates sequence
  leaves only the last run's screenshots and traces. Pass a per-suite `--output=<dir>` whenever
  you run more than one project, before the first run, not after you notice.
- Report failure sets by test id, not just a count — `qa-triage` cannot compare runs you only
  summarised as a number.
