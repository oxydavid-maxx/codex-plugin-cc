import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "plugins", "codex", "scripts", "codex-companion.mjs");

function operation(overrides = {}) {
  return {
    operation_id: "sb-operation-001",
    attempt_id: "attempt-001",
    assignment_digest: crypto.createHash("sha256").update("assignment").digest("hex"),
    action: "thread.start",
    cwd: overrides.cwd,
    requested_model: "gpt-5.6-terra",
    requested_effort: "high",
    sandbox_mode: "read-only",
    resume_thread_id: null,
    background: false,
    ...overrides
  };
}

test("operation binds an explicit workspace-write sandbox to thread start", () => {
  const workspace = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(workspace);

  const result = invoke(workspace, buildEnv(binDir), operation({
    cwd: workspace,
    sandbox_mode: "workspace-write"
  }));

  assert.equal(result.status, 0, result.stderr);
  const receipt = JSON.parse(result.stdout);
  assert.equal(receipt.terminal_state, "COMMITTED");
  assert.equal(receipt.requested.sandbox_mode, "workspace-write");
  assert.equal(receipt.host_accepted.effort, "high");
  assert.equal(receipt.effective.effort, "high");
  const fakeState = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.equal(fakeState.lastThreadStartParams.sandbox, "workspace-write");
  assert.equal(fakeState.lastThreadStartParams.config.model_reasoning_effort, "high");
  assert.equal(fakeState.lastThreadStartParams.cwd, workspace);
  assert.equal(fakeState.lastThreadStartParams.approvalPolicy, "never");
});

test("operation rejects an unsupported sandbox mode before mutation", () => {
  const workspace = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(workspace);

  const result = invoke(workspace, buildEnv(binDir), operation({
    cwd: workspace,
    sandbox_mode: "danger-full-access"
  }));

  assert.notEqual(result.status, 0);
  assert.equal(JSON.parse(result.stdout).terminal_state, "REJECTED_NO_MUTATION");
  const statePath = path.join(binDir, "fake-codex-state.json");
  assert.equal(fs.existsSync(statePath), false);
});

test("operation binds the same explicit sandbox when resuming the exact thread", () => {
  const workspace = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(workspace);
  const env = buildEnv(binDir);
  const started = JSON.parse(invoke(workspace, env, operation({ cwd: workspace })).stdout);

  const resumed = invoke(workspace, env, operation({
    operation_id: "sb-operation-resume-001",
    action: "thread.resume",
    cwd: workspace,
    sandbox_mode: "workspace-write",
    resume_thread_id: started.ids.thread_id
  }));

  assert.equal(resumed.status, 0, `${resumed.stderr}\n${resumed.stdout}`);
  const receipt = JSON.parse(resumed.stdout);
  assert.equal(receipt.terminal_state, "COMMITTED");
  assert.equal(receipt.requested.sandbox_mode, "workspace-write");
  assert.equal(receipt.host_accepted.effort, "high");
  assert.equal(receipt.effective.effort, "high");
  const fakeState = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.equal(fakeState.lastThreadResumeParams.sandbox, "workspace-write");
  assert.equal(fakeState.lastThreadResumeParams.config.model_reasoning_effort, "high");
  assert.equal(fakeState.lastThreadResumeParams.threadId, started.ids.thread_id);
});

function invoke(workspace, env, payload) {
  return run(process.execPath, [SCRIPT, "operation", "--input", JSON.stringify(payload), "--json"], { cwd: workspace, env });
}

test("operation persists a committed thread start and replays its original receipt", () => {
  const workspace = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(workspace);
  const payload = operation({ cwd: workspace });

  const first = invoke(workspace, buildEnv(binDir), payload);
  assert.equal(first.status, 0, first.stderr);
  const receipt = JSON.parse(first.stdout);
  assert.equal(receipt.terminal_state, "COMMITTED");
  assert.equal(receipt.replayed, false);
  assert.equal(receipt.requested.model, "gpt-5.6-terra");
  assert.equal(receipt.host_accepted.model, "gpt-5.6-terra");
  assert.equal(receipt.effective.model, "gpt-5.6-terra");
  assert.equal(receipt.host_accepted.effort, "high");
  assert.equal(receipt.effective.effort, "high");
  assert.ok(receipt.ids.thread_id);

  const replay = invoke(workspace, buildEnv(binDir), payload);
  assert.equal(replay.status, 0, replay.stderr);
  const replayReceipt = JSON.parse(replay.stdout);
  assert.equal(replayReceipt.replayed, true);
  assert.equal(replayReceipt.timestamps.completed_at, receipt.timestamps.completed_at);
  assert.equal(replayReceipt.ids.thread_id, receipt.ids.thread_id);
});

test("dedicated operation bypasses the active parent broker and resumes the same worker for follow-up", () => {
  const workspace = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(workspace);
  const poisonedBroker = process.platform === "win32"
    ? "pipe:\\\\.\\pipe\\missing-skill-brain-parent-broker"
    : "unix:/tmp/missing-skill-brain-parent-broker.sock";
  const env = {
    ...buildEnv(binDir),
    CODEX_COMPANION_APP_SERVER_ENDPOINT: poisonedBroker
  };

  const started = invoke(workspace, env, operation({
    cwd: workspace,
    operation_id: "sb-dedicated-start-001",
    connection_mode: "dedicated"
  }));
  assert.equal(started.status, 0, `${started.stderr}\n${started.stdout}`);
  const startReceipt = JSON.parse(started.stdout);
  assert.equal(startReceipt.terminal_state, "COMMITTED");
  assert.equal(startReceipt.connection_mode, "dedicated");
  assert.ok(startReceipt.ids.thread_id);

  const followed = invoke(workspace, env, operation({
    cwd: workspace,
    operation_id: "sb-dedicated-followup-001",
    action: "turn.start",
    connection_mode: "dedicated",
    resume_thread_id: startReceipt.ids.thread_id,
    input: "StartAck only"
  }));
  assert.equal(followed.status, 0, `${followed.stderr}\n${followed.stdout}`);
  const followReceipt = JSON.parse(followed.stdout);
  assert.equal(followReceipt.terminal_state, "COMMITTED");
  assert.equal(followReceipt.connection_mode, "dedicated");
  assert.equal(followReceipt.ids.thread_id, startReceipt.ids.thread_id);
  assert.ok(followReceipt.ids.turn_id);
});

test("dedicated follow-up rehydrates the exact thread before target read on a new client", () => {
  const workspace = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "resume-before-read-required");
  initGitRepo(workspace);
  const env = buildEnv(binDir);
  const started = JSON.parse(invoke(workspace, env, operation({
    cwd: workspace,
    operation_id: "sb-rehydrate-start-001",
    connection_mode: "dedicated"
  })).stdout);

  const followed = invoke(workspace, env, operation({
    cwd: workspace,
    operation_id: "sb-rehydrate-followup-001",
    action: "turn.start",
    connection_mode: "dedicated",
    resume_thread_id: started.ids.thread_id,
    input: "StartAck only"
  }));

  assert.equal(followed.status, 0, `${followed.stderr}\n${followed.stdout}`);
  const receipt = JSON.parse(followed.stdout);
  assert.equal(receipt.terminal_state, "COMMITTED");
  assert.equal(receipt.ids.thread_id, started.ids.thread_id);
  assert.ok(receipt.ids.turn_id);
});

test("operation rejects a conflicting payload before a second mutation", () => {
  const workspace = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(workspace);
  const firstPayload = operation({ cwd: workspace });
  assert.equal(invoke(workspace, buildEnv(binDir), firstPayload).status, 0);

  const conflict = invoke(workspace, buildEnv(binDir), { ...firstPayload, requested_effort: "medium" });
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /operation_id.*different payload/i);
  const fakeState = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.equal(fakeState.threads.length, 1);
});

test("operation returns REJECTED_NO_MUTATION for invalid preflight without starting an app-server", () => {
  const workspace = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(workspace);
  const missing = path.join(workspace, "missing");
  const result = invoke(workspace, buildEnv(binDir), operation({ cwd: missing }));
  assert.notEqual(result.status, 0);
  assert.equal(JSON.parse(result.stdout).terminal_state, "REJECTED_NO_MUTATION");
  const statePath = path.join(binDir, "fake-codex-state.json");
  assert.equal(fs.existsSync(statePath), false);
});

test("operation returns REJECTED_NO_MUTATION for resume-latest and transport ownership fields", () => {
  const workspace = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(workspace);
  const invalidResume = invoke(workspace, buildEnv(binDir), operation({ cwd: workspace, action: "thread.resume", resume_thread_id: null }));
  assert.notEqual(invalidResume.status, 0);
  assert.equal(JSON.parse(invalidResume.stdout).terminal_state, "REJECTED_NO_MUTATION");
  const forbidden = invoke(workspace, buildEnv(binDir), operation({ cwd: workspace, roster: [] }));
  assert.notEqual(forbidden.status, 0);
  assert.equal(JSON.parse(forbidden.stdout).terminal_state, "REJECTED_NO_MUTATION");
});

test("operation rejects a missing exact thread during read-only target preflight", () => {
  const workspace = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);
  initGitRepo(workspace);
  const payload = operation({
    cwd: workspace,
    action: "thread.resume",
    resume_thread_id: "thread-missing"
  });

  const result = invoke(workspace, buildEnv(binDir), payload);
  assert.notEqual(result.status, 0);
  const receipt = JSON.parse(result.stdout);
  assert.equal(receipt.terminal_state, "REJECTED_NO_MUTATION");
  assert.match(receipt.reason, /preflight/i);
  const fakeState = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.equal(fakeState.threads.length, 0);
});

test("operation marks an error after app-server side effect as UNKNOWN_RECONCILE_REQUIRED", () => {
  const workspace = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir, "thread-start-error-after-side-effect");
  initGitRepo(workspace);
  const result = invoke(workspace, buildEnv(binDir), operation({ cwd: workspace }));
  assert.notEqual(result.status, 0);
  const receipt = JSON.parse(result.stdout);
  assert.equal(receipt.terminal_state, "UNKNOWN_RECONCILE_REQUIRED");
  const fakeState = JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
  assert.equal(fakeState.threads.length, 1);
});
