---
name: angelbot-verify
description: Verify AngelBot changes with the canonical Python checks and replay user-reported desktop behavior through the project's isolated journeys. Use when implementing a fix, checking a user-visible outcome, or preparing a handoff.
---

# AngelBot verification

Use `python scripts/verify.py` as the canonical integration/acceptance runner.
Follow `AGENTS.md` for scope and continuation; a passing check is not a reason
to stop approved development or ask for routine confirmation.

## Start with what the user experiences

Use the [desktop feature map](../../../e2e/feature-map.md) to match the feedback
to an existing user journey. From the repository root, run the listed command
and follow its proof output. For example, “I can't carry on after a model
error” maps to `python scripts/desktop_e2e.py --model-recovery`. The isolated
app sends a follow-up and reopens the conversation. Its
`src-tauri/target/e2e/model-recovery/acceptance.md` links the screens and the
durable receipt counts for that run.

Choose the observation that could disprove the fix. For a confusing action,
drive it from the visible control and check what actually ran or changed. For a
layout complaint, inspect the affected state at the reported width and font
size. An adjacent state such as Cancel or Reopen is worth covering when it
changes the expected result. If the map has a gap, extend the nearest real
journey and add its entry so the next session can replay the feedback.

For a behavior handoff, give the user the observed result and the most useful
artifact. Some runners reuse a fixed output directory. When the evidence will
be reviewed later, copy the report and its linked artifacts into the task's
ignored `logs/runs/<task>/<run>/` directory together so the links still show that run.
Identify simulated dependencies or unobserved steps that affect what
the result proves. If a run fails, use its failed step to investigate and keep
the new result distinguishable from earlier evidence.

## Choose evidence for the changed contract

- Prepare the standalone memory plugin's test dependencies with
  `uv sync --locked --extra test --project packages/memory-bridge` before
  the first `memory` or `full` run. Both profiles run its tests offline.
- During implementation, run the smallest relevant regression using the existing
  npm/Cargo runners. Route focused commands through
  `scripts.verify.run_check(Check(...), fail_fast=True)` to reuse its isolated
  environment and temporary test-configuration directory; propagate the returned
  boolean as exit status 0/1. Command examples are `npm test -- --run <test-file>`
  and `cargo test --manifest-path src-tauri/Cargo.toml --lib <filter> -- --test-threads=1`.
  Use temporary fixtures, never the owner's configuration. Confirm the intended
  cases actually ran; a targeted pass proves only those cases, not a profile.
- Use `python scripts/verify.py frontend` or `backend` when broader layer coverage
  is needed. Use `quick` at a coherent cross-layer integration point. Do not
  automatically run quick, a layer profile and full for the same unchanged input.
- Resolve intended edits and review findings before `python scripts/verify.py full`.
  Require a full pass for code milestone acceptance and before a code handoff,
  commit or CI-readiness claim. Continue the next approved item if work remains;
  verification does not authorize deployment, merge or release.
- For documentation/instruction-only work with no executable, dependency, build
  or CI change, check diff hygiene, referenced paths and any applicable validator.
  Reuse valid code evidence without claiming a new full run or accepting unrelated
  pre-existing changes. If this exception does not fit, use the code gates above.

## Preserve evidence and safety

- Reuse results while their inputs and acceptance conditions remain valid; rerun
  affected checks after a relevant change. Stage intended files before final
  verification and keep manual logs with that run in `logs/runs/<task>/<run>/`.
- Keep full deterministic and offline: no live credentials, network or user data.
  Serialize Cargo builds. Native and live-model acceptance remain separate and
  subject to their existing authorization; waiting for them need not block
  independent approved implementation.
- Diagnose failures and fix the affected contract; do not weaken assertions,
  bypass checks, count ignored cases as passed, or loop unknown side effects.
  A command's exit status and actual assertions, not dispatch, determine its result.
