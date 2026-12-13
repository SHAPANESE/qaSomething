# QASomething

**Exploratory QA for web apps that cannot lie to you.**

You give it a goal and the rule that must hold ("one submit creates exactly one
task"). An AI agent explores the app in a real browser, and a deterministic
harness turns what it found into a plain Playwright test, runs it again in clean
sessions, and decides the verdict from evidence.

> The model explores. The harness decides. The agent cannot turn "done" into a
> green check by itself.

Every result is either backed by a reproducible spec, network log and screenshot,
or it is reported as `inconclusive`. No false greens, no invented bugs.

## What do you want to do?

| I want to…                                                     | Use                                                 |
| -------------------------------------------------------------- | --------------------------------------------------- |
| Check one flow or hunt one bug                                 | [`task explore`](#quick-start)                      |
| Re-run a task spec in CI, no AI                                | `task run`                                          |
| Test a whole feature from its acceptance criteria              | [`feature test`](#test-a-whole-feature)             |
| Run the same task on several browsers / viewports              | `task matrix`                                       |
| Contract-test an API from its OpenAPI / GraphQL spec           | `api`                                               |
| Work a ticket end to end: plan → tests → run → bugs → sign-off | [Casebook workflow](#casebook-workflow-for-tickets) |
| Set up QA agents for my own project                            | [Project QA agents](#project-qa-agents)             |

## Quick start

Requirements: Node 22+, pnpm, Git, Playwright, and either Claude Code
(`--subscription`) or an Anthropic API key.
Agent exploration also needs a [local Docker image](#safety) that can start the app.

```bash
pnpm install && pnpm build

# 1. Point it at your app once
node dist/index.js init \
  --repo /path/to/app \
  --url http://localhost:3000 \
  --start-command "npm run dev"
```

Pass `--auth storage-state.json` to `init` to reuse a logged-in Playwright
session. It is copied into `.qa-agent/auth/`, which ignores itself in Git.

```jsonc
// 2. Describe one thing to check: qa-tasks/double-submit.json
{
  "version": 1,
  "id": "task-double-submit",
  "goal": "Try to create one task twice with a double submit",
  "target": { "baseUrl": "http://localhost:3000" },
  "oracle": "One user submission creates exactly one task.",
  "attempts": 3,
}
```

```bash
# 3. Let it explore
node dist/index.js task explore \
  --repo /path/to/app \
  --file qa-tasks/double-submit.json \
  --subscription
```

## What a run looks like

The agent explores with throwaway Playwright probes and records the actions it
took: `navigate`, `fill-title`, `open-help`, `double-submit`. Then the harness
takes over:

1. Rejects any action outside the task's safety policy.
2. Compiles the actions into a normal Playwright spec.
3. Runs it 3 times in clean browser sessions.
4. Sees two `POST /api/tasks` and two visible tasks.
5. Drops steps that don't matter (`open-help`) and checks the bug still reproduces.
6. Exits non-zero with the minimal spec, network evidence and screenshots.

```text
FAILED task-double-submit (confirmed_bug)
  reproduced: 3/3
  expected task delta: 1
  actual task delta: 2
  network: POST /api/tasks ×2
  minimized: removed open-help
  final spec: tests/qa-generated/task-double-submit.spec.ts
```

The final spec is plain Playwright. Commit it and it is a regression test.

## How the verdict is decided

```text
goal ─▶ agent explores ─▶ action sequence ─▶ safety gate ─▶ Playwright spec
     ─▶ repeated clean runs ─▶ evidence gate ─▶ minimized repro ─▶ verdict
```

| Verdict                 | Means                                                            | Exit code |
| ----------------------- | ---------------------------------------------------------------- | --------- |
| `verified`              | Passed every run, and the mutation proof failed (see below)      | `0`       |
| `confirmed_bug`         | Fails the explicit oracle on every run                           | `1`       |
| `probable_bug`          | Fails on every run, but the task has no explicit oracle          | `1`       |
| `blocked`               | The agent could not reach the oracle and recorded why            | `2`       |
| `insufficient_evidence` | Required evidence missing, no oracle, or no valid mutation proof | `2`       |
| `environment_issue`     | An attempt could not execute, or runs disagreed (flaky)          | `2`       |

**Mutation proof.** A passing test is only trusted if it can fail. For every
passing task the agent also writes a `*.mutation.spec.ts` that breaks the
behavior at the app boundary (normally with a Playwright route). The original
oracle must fail on every mutated run, _after reaching the assertion_. If the
mutated run crashes earlier, or stays green, the task is `inconclusive`, never
`verified`.

**Evidence.** Every attempt captures whether the oracle was reached, network
method/URL/status, console warnings and errors, unhandled page errors, final URL
and title, a full-page screenshot, and raw output.

## Test a whole feature

`feature test` turns acceptance criteria into a small, risk-based campaign:
happy path, negative, boundary, authorization, regression, visual, API-contract
or manual-review scenarios. The harness rejects a plan that skips an acceptance
criterion. With `--supervised`, a QA approves the plan before anything runs.

```bash
node dist/index.js feature test \
  --repo /path/to/app \
  --file qa-features/checkout-coupon.json \
  --subscription --supervised   # add --plan-only to review the plan first
```

Browser scenarios use the same gates as `task explore`. API scenarios go to
Schemathesis when `feature.api` gives a contract and URL. Security scenarios
exercise product permissions and validation; they are not a pentest.

Results go to `.qa-agent/feature-runs/` (`plan.json`, `result.json`,
`report.md`). Campaign states: `passed`, `failed`, `inconclusive`, `paused`,
`needs_review`. Full file format in [Reference](#feature-file).

## Casebook workflow (for tickets)

For ticket work, the Claude Code skills in `.claude/skills/` drive a full cycle
over a casebook in `.qa-agent/` (`cases.md`, `gaps.md`, `runs/`). Start with
`qa` and it walks the stages with a checkpoint after each, or call one stage
directly:

| Skill       | Does                                                    | CLI equivalent        |
| ----------- | ------------------------------------------------------- | --------------------- |
| `qa-plan`   | Ticket → risk-ranked cases + spec gaps                  | —                     |
| `qa-author` | Cases → Playwright specs, each with a mutation proof    | `run --ticket`        |
| `qa-run`    | Runs specs, records results per case, updates coverage  | `verify` (gates only) |
| `qa-triage` | Failing test → flaky, locator drift, or real regression | `triage`              |
| `qa-bug`    | Writes up a confirmed bug with evidence and RCA         | —                     |
| `qa-report` | Sign-off: covered, not covered and why, gaps, bugs      | `report`              |

The ticket's acceptance criteria are the oracle at every stage: a test is judged
against what the ticket says, not against what the app happens to do.

Live-browser skills that write no test code:

| Skill           | Does                                                                      |
| --------------- | ------------------------------------------------------------------------- |
| `qa-manual`     | Executes casebook cases by hand in the browser, with evidence per verdict |
| `qa-explore`    | One charter-bounded exploratory session with a hard action budget         |
| `qa-adjudicate` | Decides if a candidate is real, reachable and costly before it is filed   |
| `qa-explain`    | Walks a feature live and marks each element on screen to explain it       |

Project-specific notes (hosts, domain map, reference tickets) go in a
`LOCAL.md` next to a skill's `SKILL.md`. The skill reads it when present, and
Git ignores it so client details never reach this repo.

## Project QA agents

Create a planner, an explorer, and a verifier for a project:

```bash
node dist/index.js agents create --repo /path/to/app
```

Ask your coding client to use `qa-planner` to turn a ticket into task or feature
manifests, `qa-explorer` to run an approved task, or `qa-verifier` to review its
evidence. The command writes project-level [Claude Code Markdown](https://code.claude.com/docs/en/sub-agents)
and [Codex TOML](https://learn.chatgpt.com/docs/agent-configuration/subagents). It
preserves existing agent files. Use `--format claude` or `--format codex` for one client.
This checkout includes the three profiles. They reuse the existing QA skills
when present, so the casebook, live exploration, and structured tasks keep their
own workflows and share the same evidence standards.

Create one specialist with a QA brief already in the app repo:

```bash
node dist/index.js agents create --repo /path/to/app --role verifier \
  --name qa-permissions --brief docs/qa/permissions.md
```

The profile references the brief by path. The generator does not run the agents.
Exploration uses the configured QA runner and its supervision checkpoints.
For a handoff from `task explore --json`, use `repoPath` as the isolated repository
and `replayTaskFile` as the manifest. Use `verification.findingEvidence` to find
the reviewed attempt, action, assertion, or request.

## Supervised mode

Exploration can run on its own while a QA stays the decision owner:

```bash
node dist/index.js task explore --repo /path/to/app \
  --file qa-tasks/checkout.json --subscription \
  --supervised --reviewer "QA Name"
```

- Read-only inspection runs automatically. Shell commands need approval
  (`--approval-mode approve_all` reviews every one; `autonomous` reviews none).
- The QA reviews the final action sequence before Playwright runs it, and
  accepts or rejects each reproducible finding.
- At each checkpoint: approve once, approve the category for the session, deny
  (the agent revises), or pause. Resume with `task resume`, the same task and
  supervision settings, and the isolated workspace printed at startup as `--repo`.
  Use the reported resume task path as `--file`.
  The checkpoint keeps prior observations and the step budget. A pending action
  is reviewed before it runs, and a pending finding is reviewed against the evidence already saved.
- With `--json` there is no prompt: a needed approval pauses the run.

Decisions are logged in `.qa-agent/task-work/<task-id>/<run-id>/supervision.json`. Human
approval never bypasses the safety, repetition, mutation or evidence gates.

## Safety

Exploration runs in a disposable copy of tracked files with a local Docker image.
Set `QA_AGENT_SANDBOX_IMAGE` to a prebuilt image with Bash, Node, the app dependencies
and Playwright in `/opt/qa/node_modules`, and the required browsers installed.
For a working example, build the included fixture image.

```bash
docker build -f fixtures/task-app/Dockerfile.qa -t qa-agent-fixture fixtures/task-app
export QA_AGENT_SANDBOX_IMAGE=qa-agent-fixture
```

The CLI prints the workspace path. Open that workspace to review or replay generated
tests. Files you add to the live checkout are independent of the isolated copy.

- **Exploration requires Docker.** Model commands and their Playwright tests run
  without host environment variables or external network access. The app starts
  inside the same container, normally from Playwright's `webServer` configuration.
  Shell probes that start an app must use it within the same command.
  Use loopback URLs and a repo-relative `storageState` with test credentials only.
- **Risky actions are denied by default:** payments, external messages, user
  administration. Every action has a risk category, and deny beats allow. The
  action's code is screened too, so a "read" that pays or navigates to another
  host is rejected.
- **Shell commands are restricted:** local HTTP URLs only; no remote Git,
  package installs or recursive deletes. Install dependencies before a run.
- **Request budget:** `safety.maxRequests` aborts further intercepted HTTP requests
  in each browser attempt. Service workers are disabled when filtering is active.
  Docker enforces the external network boundary independently of Playwright.
- **User-authored replays** outside these workspaces still run locally. Unexpected
  source changes make the result inconclusive and are left in place for review.

## Reference

### Task file

```json
{
  "version": 1,
  "id": "create-task",
  "goal": "Create a task and verify it persists after reload",
  "target": {
    "baseUrl": "http://localhost:3000",
    "actor": "editor",
    "storageState": ".qa-agent/auth/default.json"
  },
  "oracle": "One submission creates exactly one persistent task.",
  "business": { "flow": "create", "capability": "Create a task", "tags": ["crud", "regression"] },
  "risk": { "impact": 3, "probability": 2, "areas": ["tasks"] },
  "execution": { "projects": ["Desktop Chrome", "Mobile Chrome"] },
  "attempts": 2,
  "evidence": { "required": ["ui", "network", "console", "screenshot"] },
  "safety": {
    "allow": ["read", "create_test_data", "modify_test_data", "delete_test_data"],
    "deny": ["external_message", "payment", "user_admin"],
    "maxRequests": 150
  },
  "supervision": {
    "mode": "approve_risky",
    "checkpointBeforePlan": true,
    "checkpointBeforeExecution": true,
    "checkpointBeforeFinding": true,
    "reviewer": "qa@example.test"
  }
}
```

- No `oracle` → the task can gather evidence but can never be `verified`.
- Sequences may include `cleanup` actions. They run after evidence capture,
  pass or fail; a failed cleanup fails the run so test data cannot leak silently.
- Structured oracles check URL, visible text, input values, network responses,
  absence of page errors, and visual baselines:
  `{ "kind": "visual_snapshot", "name": "checkout.png", "maxDiffPixels": 0 }`.
  Approve a baseline with `npx playwright test <spec> --update-snapshots` and
  commit the `*-snapshots/*.png`.

### Feature file

```json
{
  "version": 1,
  "id": "checkout-coupon",
  "goal": "Apply a coupon during checkout",
  "context": "Coupons may be valid, expired, or owned by another customer.",
  "acceptanceCriteria": [
    { "id": "ac-1", "text": "A valid coupon updates the order total" },
    { "id": "ac-2", "text": "An expired coupon is rejected" },
    { "id": "ac-3", "text": "A customer cannot use another customer's coupon" }
  ],
  "target": { "baseUrl": "http://localhost:3000", "actor": "customer" },
  "risk": { "impact": 5, "probability": 3, "areas": ["checkout", "pricing"] },
  "coverage": {
    "e2e": "required",
    "api": "auto",
    "visual": "auto",
    "security": "required",
    "matrix": ["chromium", "Mobile Chrome"]
  },
  "attempts": 2,
  "safety": {
    "allow": ["read", "create_test_data", "delete_test_data"],
    "deny": ["external_message", "payment", "user_admin"]
  },
  "supervision": {
    "mode": "approve_risky",
    "checkpointBeforePlan": true,
    "checkpointBeforeExecution": true,
    "checkpointBeforeFinding": true,
    "reviewer": "QA Name"
  }
}
```

A plan that ignores a `required` coverage area or uses a `skip`ped one is
rejected. `coverage.matrix` replays verified browser specs on each profile.

### Commands

```bash
# Re-run a task without AI. Needs repo-relative `spec` and `mutationSpec`;
# After `task explore`, use its isolated --repo and reported replay task path.
node dist/index.js task run --repo . --file qa-tasks/regression.json --json

# List tasks by impact × probability, so CI runs critical flows first
node dist/index.js task catalog --repo .

# Same task on every project in execution.projects; each must pass clean + mutation
node dist/index.js task matrix --repo . --file qa-tasks/checkout.json

# API contract testing with Schemathesis (positive and negative generated cases)
node dist/index.js api --repo . --spec openapi.yaml --url https://staging.example.test
```

Task mutations must record the failed assertion. Recompile older generated specs
with `task compile` before relying on a replay verdict. Preparation, request-policy
and cleanup failures are inconclusive. The API command exits with code `2` when
it could not verify the contract.

Projects can set `preflightSpec` in `qa-agent.config.json` to a repo-relative
Playwright spec that checks startup, the test session, and the entry screen.
It runs before the model on exploration and before attempts on replay. A failed
check produces an environment issue and saves `preflight.log`. Keep this spec
free of app writes so each browser run starts clean.

### Evaluate the exploratory agent

With the local fixture Docker image from Safety, run:

```bash
pnpm evals:agent --subscription
```

The pilot runs three fresh explorations against each variant of the 80-character
title boundary. A correct verdict must also flip when the generated spec is replayed
against the opposite fixture. The report records whether the assertion was reached,
whether the request budget held, the number of steps, and first, any, and all-run
success, with links to the underlying artifacts. It lives under
`.qa-agent/agent-evals/`. Omit `--subscription` to use the Anthropic API.

Finding reviews include links to the failing attempt's evidence and log, with
the last browser action, failed assertion, and related request when available.

Run `node dist/index.js --help` for everything else.

### Where files go

```text
.qa-agent/
  auth/                    # copied storage state, Git-ignored, chmod 600
  task-work/<task-id>/<run-id>/ # task.json, sequence.json, sequence.min.json,
                           # trajectory.json, supervision.json
  task-runs/<run-id>/      # task.json, attempt-N.log, result.json
  feature-runs/            # plan.json, result.json, report.md
  matrix-runs/             # per-profile matrix report
tests/qa-generated/        # final specs and their *.mutation.spec.ts
```

## Development

```bash
pnpm typecheck
pnpm lint
pnpm format:check
pnpm test
pnpm build
pnpm evals   # scores the trust gates against labeled fixture suites
```

Playwright is the execution engine, files are the durable state, and there is
no cloud dashboard: everything stays local and reviewable.
