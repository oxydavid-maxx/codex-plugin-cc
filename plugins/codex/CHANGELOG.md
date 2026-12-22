# Changelog

## 1.0.6-sb.6

- Keep one copy of the SessionStart exports in the Claude env file. Appending on every resume and compact grew the file past the Windows command limit, and the Bash tool then refused every command in long sessions.

## 1.0.6-sb.5

- Rehydrate an exact resumed thread before every target read so a fresh dedicated app-server client cannot reject a committed worker as unloaded before starting its follow-up turn.

## 1.0.6-sb.4

- Add an explicit dedicated app-server connection mode for reentrant worker recruitment so an active parent broker cannot block its own child dispatch.
- Rehydrate the exact worker thread before a dedicated follow-up turn, preserving same-worker StartAck and implementation custody across short-lived transport processes.

## 1.0.6-sb.3

- Bind the requested reasoning effort into app-server thread start and resume configuration so worker custody cannot silently inherit a different effort.

## 1.0.6-sb.2

- Require every typed transport operation to declare `read-only` or cwd-scoped `workspace-write` sandbox authority.
- Forward the exact sandbox binding to both `thread.start` and `thread.resume` while keeping approval policy `never`.

## 1.0.6-sb.1

- Add the closed, JSON-only `codex-companion operation` ExecutionTransport entrypoint for provider-neutral Skill Brain integrations.
- Persist idempotent operation receipts with explicit `COMMITTED`, `REJECTED_NO_MUTATION`, and `UNKNOWN_RECONCILE_REQUIRED` terminal states.
- Preserve existing human slash-command and background-job behavior.

## 1.0.0

- Initial version of the Codex plugin for Claude Code
