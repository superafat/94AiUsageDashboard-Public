# Compute Observation Format

This document defines the schema and projection semantics for importing task-bound compute observations into the 94AiUsageDashboard environment.

## Overview

Unlike general quota observations which measure an account's overall provider API limits, **compute observations** are bound to a specific execution context: a task, an attempt, and a cryptographic integrity reference (source/input digests). Compute observations can originate from various producers, including evaluation scripts (`94AiEval`), autonomous agents, or manual developer tools.

The `compute-export` CLI acts as a pure import seam. It translates incoming JSON payloads into the standardized internal `ComputeObservationResult` and keeps resources separate, validates unit and binding consistency, and reports duplicate observations. It does not certify provider execution, billed costs or account ownership.

## Import Command

```bash
node --import tsx apps/agent/src/cli.ts compute-export \
  --user-id <expected_user_id> \
  [--task-id <expected_task_id>] \
  [--attempt-id <expected_attempt_id>] \
  [--product-context <expected_product_context>] \
  [--source-sha256 <expected_source_sha256>] \
  [--input-sha256 <expected_input_sha256>] \
  [--result-sha256 <expected_result_sha256>] \
  < compute.json
```

### Caller-Supplied Expected Bindings

The caller MUST supply `--user-id` to identify the requested local import scope. Producer user text is only checked for contradictions; matching text does not authenticate ownership, so accountBinding remains UNKNOWN. 

If any expected bindings are provided via the CLI, the parser enforces an exact match against the payload values. If the payload is missing the expected binding (or it contradicts the provided expected binding), the observation is rejected with `EXPECTED_BINDING_MISMATCH`. Missing expected bindings fail exactly the same as mismatched ones.

## Input Schemas

The importer supports natively detecting and converting the `94AiEval` producer schema (`schema_version: "1.0.0"`) or the internal provisional format (`schemaVersion: 1`). Any unsupported version throws `UNSUPPORTED_SCHEMA_VERSION`.

### Eval Producer Schema (`1.0.0`)

The parser natively handles the JSON schema produced by `94AiEval` evaluation runners:

- **Digests**: Extracted from `digests.source_digest`, `digests.input_digest`, and `digests.output_digest` (stripping any `sha256:` prefix).
- **Environment**: Extracted from `environment.backend` and `environment.device`.
- **Resources**: Maps `resource_observations[].resource_type` enum (e.g. `gpu_seconds`, `cpu_seconds`, `api_tokens`) to internal `kind`. Extracts `device_label` as `unverifiedGpuStatus`.
- **User Scope**: Eval schemas lack a native `scope.userId`. The importer explicitly separates the `importScope.userId` (the caller's requested target) from the `accountBinding` (marked as `UNKNOWN` because the producer did not cryptographically claim it).

## Resource Kinds and Units

Observed resource kinds are explicitly restricted to the following exact unit pairings. Mixing incompatible units throws `WRONG_UNIT`:

| Kind | Allowed Units |
|---|---|
| `local_cpu` | `s`, `seconds`, `ms` |
| `wall_duration` | `s`, `seconds`, `ms` |
| `accelerator_duration` | `s`, `seconds`, `ms` |
| `local_memory` | `bytes`, `kb`, `mb`, `gb` |
| `colab_compute_unit` | `cu`, `compute_units` |
| `agent_reported_tokens` | `tokens`, `api_tokens` |
| `provider_api_tokens` | `tokens`, `api_tokens` |
| `api_calls` | `calls` |
| `provider_api_cost_estimate` | `usd` |
| `api_equivalent_estimate` | `usd` |

### Value and Quality Semantics

- **measured**: An exactly observed numerical value. `value` must be a finite, non-negative number (never `null`).
- **estimated**: An estimated numerical value. `value` must be a finite, non-negative number (never `null`).
- **unknown**: Cost or measurement is explicitly unknown. `value` MUST be `null`. (Explicitly unknown quality cannot have a numeric value).

## Separate Accounting Limits and Deduplication

### Cross-Context Duplicates

A single `94AiEval` observation array may define multiple `product_contexts` (e.g. `[ "eval-runner", "agent-framework" ]`). The importer creates **a single shared run/resource record** reflecting the complete array of contexts. It does NOT count entire-run resources twice for each context.

### Conflicting Duplicates

If multiple payloads specify the identical `taskId` and `attemptId`, but contain conflicting data (e.g. different `resultSha256` digests, inputs, or source hashes), the importer will reject the new observation AND discard the pre-existing observation as a `CONFLICTING_DUPLICATE`. The system will not arbitrarily preserve the "first" observation if the data is conflicting.

### Double Count Prevention

Resources remain separate; this projection provides no totals. `provider_api_cost_estimate` and `api_equivalent_estimate` are estimates, never billed-cost proof. All double-count-free flags remain `unknown` because the importer cannot establish shared provider accounting from untrusted input. Consumers must not sum these rows into invoices or combine terminal cumulative counters with per-step counters.

A run with several product contexts stays one shared resource record. Conflicting task/attempt records remain quarantined even if a third record repeats an earlier version. Unknown digests remain explicit unknown values; caller expected digests must be valid and match. Device labels are bounded producer claims, not GPU acceptance.

## Validation Bounds

- **Digests**: Source, input, and result hashes must be 64-character lowercase hex strings.
- **Clock**: Timestamps must follow valid ISO8601 formatting and represent real calendar dates (e.g., February 30th is rejected).
- **Time Window**: `endedAt` cannot occur before `startedAt`. Future timestamps strictly fail freshness validation.
- **Duration**: `durationMs` must be a nonnegative finite number.


## Native agent observations

Native agent subscription counters use `agent_reported_tokens`, not `provider_api_tokens`. Supply one unique step as one attempt and only its native reported total; do not add cached counters to totals, combine terminal cumulative totals with steps, or assign all-model conversation totals to the newest model. `producerId` carries the model observed for that step. Unobserved time, source/input digests and cost remain unknown. A sanitized artifact digest may bind an external local receipt, but does not authenticate provider billing. The JSON stdin document is an array, including for a single record.


Task and attempt IDs must be explicit, non-placeholder identities; `unknown` is rejected for these deduplication keys. A resource must not provide both `kind` and `resource_type`, or both `value` and `quantity`: aliases are alternatives, never precedence rules.

`importScope` is a caller-selected local namespace, not producer account authentication. Re-importing a projection under another local import namespace is permitted. It does not change producer ownership or upgrade the UNKNOWN account binding. Explicit producer `scope.userId` contradictions are still rejected.
