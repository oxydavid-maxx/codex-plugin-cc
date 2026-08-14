# Changelog

## 1.0.6-sb.1

- Add the closed, JSON-only `codex-companion operation` ExecutionTransport entrypoint for provider-neutral Skill Brain integrations.
- Persist idempotent operation receipts with explicit `COMMITTED`, `REJECTED_NO_MUTATION`, and `UNKNOWN_RECONCILE_REQUIRED` terminal states.
- Preserve existing human slash-command and background-job behavior.

## 1.0.0

- Initial version of the Codex plugin for Claude Code
