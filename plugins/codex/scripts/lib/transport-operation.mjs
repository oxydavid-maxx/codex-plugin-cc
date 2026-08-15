import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { CodexAppServerClient } from "./app-server.mjs";
import { importExternalAgentSession, interruptAppServerTurn } from "./codex.mjs";
import { listJobs, readJobFile, resolveJobFile, resolveStateDir } from "./state.mjs";

const ACTIONS = new Set([
  "model.list", "thread.start", "thread.resume", "thread.read", "turn.start", "turn.interrupt",
  "job.status", "job.result", "job.cancel", "session.transfer"
]);
const FORBIDDEN_OWNERSHIP_KEYS = new Set([
  "roster", "owner", "ceo", "heartbeat", "scheduler", "closeout", "outcome", "vault", "model_policy"
]);
const NON_MUTATING_ACTIONS = new Set(["model.list", "thread.read", "job.status", "job.result"]);
const SANDBOX_MODES = new Set(["read-only", "workspace-write"]);
const CONNECTION_MODES = new Set(["shared", "dedicated"]);

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  return value;
}

function digest(value) {
  return crypto.createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
}

function now() { return new Date().toISOString(); }
function operationFile(cwd, operationId) {
  return path.join(resolveStateDir(cwd), "operations", `${crypto.createHash("sha256").update(operationId).digest("hex")}.json`);
}
function readOperation(file) { return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null; }
function writeOperation(file, record) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  fs.renameSync(temporary, file);
}

function findForbidden(value) {
  if (!value || typeof value !== "object") return null;
  for (const [key, nested] of Object.entries(value)) {
    if (FORBIDDEN_OWNERSHIP_KEYS.has(key.toLowerCase())) return key;
    const found = findForbidden(nested);
    if (found) return found;
  }
  return null;
}

function requiredString(value, name) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`operation.${name} is required.`);
  return value.trim();
}

function validate(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("Operation input must be a JSON object.");
  const forbidden = findForbidden(payload);
  if (forbidden) throw new Error(`Operation payload may not own ${forbidden}.`);
  const operation = {
    operation_id: requiredString(payload.operation_id, "operation_id"),
    attempt_id: requiredString(payload.attempt_id, "attempt_id"),
    assignment_digest: requiredString(payload.assignment_digest, "assignment_digest"),
    action: requiredString(payload.action, "action"),
    cwd: requiredString(payload.cwd, "cwd"),
    requested_model: requiredString(payload.requested_model, "requested_model"),
    requested_effort: requiredString(payload.requested_effort, "requested_effort"),
    sandbox_mode: requiredString(payload.sandbox_mode, "sandbox_mode"),
    connection_mode: payload.connection_mode == null
      ? "shared"
      : requiredString(payload.connection_mode, "connection_mode"),
    resume_thread_id: payload.resume_thread_id === null ? null : requiredString(payload.resume_thread_id, "resume_thread_id"),
    background: payload.background
  };
  if (!ACTIONS.has(operation.action)) throw new Error(`Unsupported operation action: ${operation.action}`);
  if (!SANDBOX_MODES.has(operation.sandbox_mode)) throw new Error(`Unsupported sandbox_mode: ${operation.sandbox_mode}`);
  if (!CONNECTION_MODES.has(operation.connection_mode)) throw new Error(`Unsupported connection_mode: ${operation.connection_mode}`);
  if (typeof operation.background !== "boolean") throw new Error("operation.background must be boolean.");
  if (!fs.existsSync(operation.cwd) || !fs.statSync(operation.cwd).isDirectory()) throw new Error(`Operation cwd is unreachable: ${operation.cwd}`);
  if (["thread.resume", "thread.read", "turn.start", "turn.interrupt"].includes(operation.action) && !operation.resume_thread_id) {
    throw new Error(`${operation.action} requires exact resume_thread_id; resume-latest is not supported.`);
  }
  if (operation.action === "thread.start" && operation.resume_thread_id !== null) throw new Error("thread.start requires resume_thread_id: null.");
  return { ...payload, ...operation };
}

function receipt(operation, terminalState, startedAt, extras = {}) {
  return {
    protocol_version: 1,
    terminal_state: terminalState,
    replayed: false,
    operation_id: operation.operation_id,
    attempt_id: operation.attempt_id,
    assignment_digest: operation.assignment_digest,
    action: operation.action,
    target: { cwd: operation.cwd, reachability: "reachable", as_of: now() },
    requested: { model: operation.requested_model, effort: operation.requested_effort, sandbox_mode: operation.sandbox_mode },
    connection_mode: operation.connection_mode,
    host_accepted: { model: null, effort: null, binding_source: null },
    effective: { model: null, effort: null, binding_source: null },
    ids: { job_id: null, thread_id: operation.resume_thread_id, turn_id: null },
    provenance: { runtime: process.version, upstream_base: "db52e28f4d9ded852ab3942cea316258ae4ef346", fork_version: "1.0.6-sb.4" },
    timestamps: { started_at: startedAt, completed_at: null },
    ...extras
  };
}

function modelBinding(response, operation) {
  const model = response?.model ?? null;
  const effort = response?.reasoningEffort ?? null;
  return {
    host_accepted: { model, effort, binding_source: model || effort ? "app-server.response" : null },
    effective: { model, effort, binding_source: model || effort ? "app-server.response" : null }
  };
}

async function withClient(cwd, fn, connectionMode = "shared") {
  const client = await CodexAppServerClient.connect(
    cwd,
    connectionMode === "dedicated" ? { disableBroker: true } : {}
  );
  try { return await fn(client); } finally { await client.close(); }
}

async function preflightThread(client, threadId) {
  // A read before resume/turn mutation makes archived or unreachable targets reject before mutation.
  return client.request("thread/read", { threadId });
}

async function preflightOperation(operation) {
  if (["thread.resume", "thread.read", "turn.start", "turn.interrupt"].includes(operation.action)) {
    return withClient(
      operation.cwd,
      (client) => preflightThread(client, operation.resume_thread_id),
      operation.connection_mode
    );
  }
  if (["job.status", "job.result", "job.cancel"].includes(operation.action)) {
    const jobId = requiredString(operation.job_id, "job_id");
    const job = listJobs(operation.cwd).find((candidate) => candidate.id === jobId);
    if (!job) throw new Error(`Job not found: ${jobId}`);
    return { job_id: jobId };
  }
  if (operation.action === "session.transfer") {
    const sourcePath = requiredString(operation.source_path, "source_path");
    if (!fs.existsSync(sourcePath) || !fs.statSync(sourcePath).isFile()) {
      throw new Error(`Transfer source is unreachable: ${sourcePath}`);
    }
    return { source_path: sourcePath };
  }
  // Starting a thread or listing models still requires a reachable app-server tool.
  return withClient(
    operation.cwd,
    async () => ({ tool: "codex-app-server" }),
    operation.connection_mode
  );
}

async function executeLive(operation) {
  if (operation.action === "job.status" || operation.action === "job.result") {
    const jobId = requiredString(operation.job_id, "job_id");
    const job = listJobs(operation.cwd).find((candidate) => candidate.id === jobId);
    if (!job) throw new Error(`Job not found: ${jobId}`);
    const stored = operation.action === "job.result" && fs.existsSync(resolveJobFile(operation.cwd, jobId))
      ? readJobFile(resolveJobFile(operation.cwd, jobId)) : null;
    return { ids: { job_id: jobId }, result: { job, stored } };
  }
  if (operation.action === "job.cancel") {
    const jobId = requiredString(operation.job_id, "job_id");
    const job = listJobs(operation.cwd).find((candidate) => candidate.id === jobId);
    if (!job) throw new Error(`Job not found: ${jobId}`);
    const interrupt = await interruptAppServerTurn(operation.cwd, { threadId: job.threadId ?? null, turnId: job.turnId ?? null });
    return { ids: { job_id: jobId, thread_id: job.threadId ?? null, turn_id: job.turnId ?? null }, result: { interrupt } };
  }
  if (operation.action === "session.transfer") {
    const sourcePath = requiredString(operation.source_path, "source_path");
    const transferred = await importExternalAgentSession(operation.cwd, { sourcePath });
    return { ids: { thread_id: transferred.threadId ?? null }, result: transferred };
  }
  return withClient(operation.cwd, async (client) => {
    if (operation.action === "model.list") return { result: await client.request("model/list", {}) };
    if (operation.action === "thread.read") return { result: await preflightThread(client, operation.resume_thread_id) };
    if (operation.action === "thread.start") {
      const response = await client.request("thread/start", { cwd: operation.cwd, model: operation.requested_model, approvalPolicy: "never", sandbox: operation.sandbox_mode, config: { model_reasoning_effort: operation.requested_effort }, ephemeral: false });
      return { ids: { thread_id: response.thread.id }, binding: modelBinding(response, operation), result: response };
    }
    const target = await preflightThread(client, operation.resume_thread_id);
    if (operation.action === "thread.resume") {
      const response = await client.request("thread/resume", { threadId: operation.resume_thread_id, cwd: operation.cwd, model: operation.requested_model, approvalPolicy: "never", sandbox: operation.sandbox_mode, config: { model_reasoning_effort: operation.requested_effort } });
      return { ids: { thread_id: response.thread.id }, binding: modelBinding(response, operation), result: response, preflight: target };
    }
    if (operation.action === "turn.interrupt") {
      const turnId = requiredString(operation.turn_id, "turn_id");
      const result = await client.request("turn/interrupt", { threadId: operation.resume_thread_id, turnId });
      return { ids: { thread_id: operation.resume_thread_id, turn_id: turnId }, result, preflight: target };
    }
    const prompt = requiredString(operation.input, "input");
    if (operation.connection_mode === "dedicated") {
      await client.request("thread/resume", {
        threadId: operation.resume_thread_id,
        cwd: operation.cwd,
        model: operation.requested_model,
        approvalPolicy: "never",
        sandbox: operation.sandbox_mode,
        config: { model_reasoning_effort: operation.requested_effort }
      });
    }
    const result = await client.request("turn/start", { threadId: operation.resume_thread_id, input: [{ type: "text", text: prompt, text_elements: [] }], model: operation.requested_model, effort: operation.requested_effort, outputSchema: null });
    return { ids: { thread_id: operation.resume_thread_id, turn_id: result.turn?.id ?? null }, binding: modelBinding(result, operation), result, preflight: target };
  }, operation.connection_mode);
}

export async function runTransportOperation(input) {
  let operation;
  try {
    operation = validate(input);
  } catch (error) {
    return {
      protocol_version: 1,
      terminal_state: "REJECTED_NO_MUTATION",
      replayed: false,
      operation_id: typeof input?.operation_id === "string" ? input.operation_id : null,
      reason: error instanceof Error ? error.message : String(error),
      timestamps: { rejected_at: now() }
    };
  }
  const payloadDigest = digest(operation);
  const file = operationFile(operation.cwd, operation.operation_id);
  const previous = readOperation(file);
  if (previous) {
    if (previous.payload_digest !== payloadDigest) throw new Error(`operation_id ${operation.operation_id} was already used with a different payload.`);
    return { ...previous.receipt, replayed: true };
  }
  const startedAt = now();
  try {
    await preflightOperation(operation);
  } catch (error) {
    const rejected = receipt(operation, "REJECTED_NO_MUTATION", startedAt, {
      reason: `preflight rejected before dispatch: ${error instanceof Error ? error.message : String(error)}`,
      timestamps: { started_at: startedAt, completed_at: now() }
    });
    writeOperation(file, { payload_digest: payloadDigest, receipt: rejected });
    return rejected;
  }
  if (NON_MUTATING_ACTIONS.has(operation.action)) {
    try {
      const live = await executeLive(operation);
      const { binding = {}, ...result } = live;
      const committed = receipt(operation, "COMMITTED", startedAt, {
        ...binding,
        ...result,
        timestamps: { started_at: startedAt, completed_at: now() }
      });
      writeOperation(file, { payload_digest: payloadDigest, receipt: committed });
      return committed;
    } catch (error) {
      const rejected = receipt(operation, "REJECTED_NO_MUTATION", startedAt, {
        reason: `read-only operation rejected: ${error instanceof Error ? error.message : String(error)}`,
        timestamps: { started_at: startedAt, completed_at: now() }
      });
      writeOperation(file, { payload_digest: payloadDigest, receipt: rejected });
      return rejected;
    }
  }
  const pending = receipt(operation, "UNKNOWN_RECONCILE_REQUIRED", startedAt, { reason: "operation dispatched; reconciliation required after interrupted execution" });
  writeOperation(file, { payload_digest: payloadDigest, receipt: pending });
  try {
    const live = await executeLive(operation);
    const { binding = {}, ...result } = live;
    const committed = receipt(operation, "COMMITTED", startedAt, { ...binding, ...result, timestamps: { started_at: startedAt, completed_at: now() } });
    writeOperation(file, { payload_digest: payloadDigest, receipt: committed });
    return committed;
  } catch (error) {
    const unknown = receipt(operation, "UNKNOWN_RECONCILE_REQUIRED", startedAt, { error: error instanceof Error ? error.message : String(error), timestamps: { started_at: startedAt, completed_at: now() } });
    writeOperation(file, { payload_digest: payloadDigest, receipt: unknown });
    return unknown;
  }
}
