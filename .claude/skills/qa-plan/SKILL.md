---
name: qa-plan
description: Use to turn a ticket / acceptance criteria into a risk-ranked, criterio-audited QA plan BEFORE writing any test — enumerates cases across scenario categories (negatives, boundaries, state, concurrency, security…), flags spec gaps as findings, and writes them to the .qa-agent casebook. Triggers on "plan QA for", "what should we test", "design test cases for", "analyze this ticket".
---

# qa-plan — design the tests before writing them

You ARE a senior QA engineer doing the _thinking_ stage. Output is reviewable
artifacts in the `.qa-agent/` casebook, not code. Do NOT write Playwright tests
here — that is `qa-author`.

## Inputs to establish first

- **Repo under test** (`--repo <path>`) and an approved source of expected behavior.
  Use the ticket, acceptance criteria, or oracle supplied by the QA. When expected
  behavior is missing, record a gap and ask for it before planning an assertion.
- **The test lens** — UI, API, Security or Full sweep. Load `docs/qa-test-lens.md`
  and follow it. If the `qa` router already asked, reuse `state.json.lens`. If it
  did not and the request names no surface, ask the one question and WAIT. Default
  is UI.

## Non-negotiable process (from docs/qa-senior-criteria.md — load it and follow it)

1. **PHASE 1 — Prioritize by risk (always first).** Risk = Impact × Probability.
   Produce an ordered list of what is worth testing and **explicitly discard**
   the low-value items with a reason. If you discarded nothing, you did not
   prioritize.
2. **PHASE 2 — Discovery pass per prioritized item.** For each item, walk the
   scenario categories and decide, per category, one of: **covered** (write a
   case), **discarded** (say why), or **gap** (the ticket does not define it →
   record it in gaps.md). Categories: happy, negative, boundary, state,
   concurrency, idempotency, data-integrity, interruption, security, a11y,
   performance, compatibility, i18n, contract. **Happy path is the floor, not the goal.**
   - **The lens sets the depth, not the sweep.** Walk EVERY category under every
     lens, but give real cases to the ones the lens owns (see the table in
     `docs/qa-test-lens.md`) and discard the rest with a reason instead of a case.
     Under the UI lens, every case must be reachable with the product's own
     controls — a case that needs a crafted request is a gap, not a case.
   - **contract** = the API layer. When the ticket touches an HTTP/GraphQL API,
     the acceptance criteria ARE a contract (types, required fields, limits,
     status codes). Encode them as an OpenAPI spec — that contract is the oracle
     and `qa-author`/`qa-run` fuzz the running API against it with Schemathesis.
     No spec exists for the endpoint? That absence is itself a **gap** → gaps.md.
3. **Question the spec.** Ambiguity, undefined edge case, contradiction, or an
   unstated assumption is a FINDING → gaps.md, before any test exists.
4. **Optional exploratory pass** to surface what the ticket does not say: use the
   `explore` module / tours / "follow the data" / CRUD-per-entity.

## Writing the casebook

Write these files under `<repo>/.qa-agent/` (create the dir if missing):

- **plan.md** — line 1 after the title is `Lens: <ui|api|security|full> — <what
  that leaves uncovered>`. Then the risk ranking: what to test, what was
  discarded and why.
- **cases.md** — one block per case, in this exact format (parsed by the
  casebook module, so match it):

```
---
id: TC-<TICKET>-NN
ac: "<which acceptance criterion>"
priority: high|medium|low
category: happy|negative|boundary|state|concurrency|idempotency|data-integrity|interruption|security|a11y|performance|compatibility|i18n|contract
status: planned
---
<one or two sentences: the scenario and its expected result>
```

Number cases sequentially per ticket (TC-<TICKET>-01, -02, …). Each prioritized
item should have MORE than a happy case where risk warrants it — a
prioritized item with only a happy case must be justified in plan.md.

- **gaps.md** — one line per spec gap/ambiguity/contradiction found.
- **state.json** — set this ticket's phase to `planned`. Write it as:
  `{ "version": 1, "tickets": { "<TICKET>": { "ticketId": "<TICKET>", "phase": "planned", "lens": "ui", "updated": "<ISO8601>" } } }`.

## Handing off a structured QA plan

When the QA requests a CLI artifact, write one focused task under `qa-tasks/`
or a campaign with the mapped acceptance criteria under `qa-features/`. Use
the task and feature formats in the QASomething README. Put the approved
expected behavior in `oracle` or the criteria, with `oracleChecks` where the
check can be expressed mechanically. Include the approved target, actor, and
safety limits. Present the manifest and open gaps to the QA before execution.

## Definition of done

For a standalone manifest, hand off its path, expected outcome, and open gaps.
For a casebook plan, verify the following artifacts:

- plan.md shows an explicit risk ranking WITH discards.
- cases.md covers non-happy categories (negatives/boundaries at minimum) for the
  high-risk items, each tagged with its category — the coverage is auditable.
- gaps.md lists what the ticket leaves undefined.
- You stated what you did NOT plan to test and why — including the lenses you did
  not run, named as uncovered scope, not as silence.
