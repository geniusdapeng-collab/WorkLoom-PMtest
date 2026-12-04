import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Pool, PoolClient } from "pg";
import type { CompletionDispatchReceipt } from "@workloom/base/model-router";
import { gatewayAppendOnClient, type EventDraft } from "@workloom/base/workdata";
import type { RuntimeRule, RuleImpact } from "@workloom/base/fence-engine";
import {
  PmError, type EmployeeExecutionResult, type PmArtifact, type PmCreateInput, type PmEmployee,
  type PmAssetBinding, type PmRun, type PmRunDetail, type PmRunStatus, type PmScope, type PmTask, type PmTaskPlan,
} from "./types.js";
import { assertNoSecrets } from "./contract.js";
import { boundedPmText, createInputFromEvent, type PmEventReceipt, type PmEventRecord,
  type PmEventSummary, type PmRequestEvent, type PmThreadEvent } from "./event-contract.js";
import type { PmOwnerCorrection } from "./planning.js";

type Row = Record<string, unknown>;
const stamp = (value: unknown) => value instanceof Date ? value.toISOString() : String(value);
const optionalStamp = (value: unknown) => value == null ? null : stamp(value);
const nullableString = (value: unknown) => value == null ? null : String(value);
const fingerprint = (input: PmCreateInput) => createHash("sha256").update(JSON.stringify({
  goal: input.goal, employee: input.employee ?? null, checks: input.checks ?? [],
})).digest("hex");

const eventFingerprint = (event: PmThreadEvent): string => createHash("sha256").update(JSON.stringify(event)).digest("hex");
const eventReceipt = (row: Row, replayed: boolean): PmEventReceipt => ({
  eventId: String(row.event_id), threadId: String(row.thread_id), runId: String(row.run_id),
  decision: row.kind === "request" ? "admitted" : "attached", replayed,
});
const EVENT_TEXT = "CASE WHEN kind='request' THEN body->'input'->>'goal' ELSE body->>'text' END";
const EVENT_SUMMARY = `event_id,thread_id,run_id,actor_id,kind,created_at,left(${EVENT_TEXT},513) AS excerpt,octet_length(${EVENT_TEXT}) AS body_bytes`;

function eventSummary(row: Row): PmEventSummary {
  return {
    eventId: String(row.event_id), threadId: String(row.thread_id), runId: String(row.run_id),
    actor: String(row.actor_id), kind: row.kind as PmThreadEvent["kind"], createdAt: stamp(row.created_at),
    excerpt: boundedPmText(String(row.excerpt), 512), bodyTruncated: Number(row.body_bytes) > 512,
  };
}
function runRow(row: Row): PmRun {
  return {
    ...(row.source_thread_id == null ? {} : { threadId: String(row.source_thread_id) }),
    id: String(row.id), goal: String(row.goal), idempotencyKey: String(row.idempotency_key), requestedEmployee: nullableString(row.requested_employee),
    checks: row.checks as PmRun["checks"], status: row.status as PmRunStatus, modelId: String(row.model_id), planVersion: Number(row.plan_version),
    createdBy: String(row.created_by), createdAt: stamp(row.created_at), updatedAt: stamp(row.updated_at),
    error: nullableString(row.error), errorCode: nullableString(row.error_code),
    usage: { promptTokens: Number(row.prompt_tokens), completionTokens: Number(row.completion_tokens) },
    planningReceipt: row.planning_receipt as PmRun["planningReceipt"], policyVersion: String(row.policy_version),
    verification: row.verification as PmRun["verification"],
    planningReceipts: row.planning_receipts as PmRun["planningReceipts"],
  };
}
function taskRow(row: Row): PmTask {
  const adapter = (row.adapter_receipt as Record<string, unknown> | null)?.adapter;
  return {
    id: String(row.id), runId: String(row.run_id), presetKey: String(row.preset_key), goal: String(row.goal),
    dependsOn: row.depends_on as string[], acceptance: row.acceptance as string[], outputRefs: row.output_refs as string[],
    status: row.status as PmTask["status"], attempt: Number(row.attempt), summary: nullableString(row.summary),
    error: nullableString(row.error), errorCode: nullableString(row.error_code), usage: row.usage as PmTask["usage"],
    modelId: nullableString(row.model_id), responseId: nullableString(row.response_id), fenceImpacts: row.fence_impacts as RuleImpact[],
    adapterReceipt: row.adapter_receipt as PmTask["adapterReceipt"],
    attemptReceipts: row.attempt_receipts as PmTask["attemptReceipts"],
    executionBackend: adapter === "deepseek-harness-headless" || adapter === "deepseek-harness-desktop"
      ? "deepseek-harness" : row.model_id ? "deepseek-completion" : null,
    startedAt: optionalStamp(row.started_at), finishedAt: optionalStamp(row.finished_at),
  };
}
function artifactRow(row: Row): PmArtifact {
  return { id: String(row.id), runId: String(row.run_id), taskId: String(row.task_id), path: String(row.path),
    sha256: String(row.sha256), sizeBytes: Number(row.size_bytes), mediaType: String(row.media_type), verifiedAt: stamp(row.verified_at) };
}

export interface PlanningReceipt {
  modelId: string; responseId?: string; promptTokens: number; completionTokens: number; source: "model" | "explicit-employee";
  assetBinding?: PmAssetBinding;
  assetBindingSource?: "verified-catalog";
  /** Server-side corrections from output ownership back to the responsible employee. */
  ownerCorrections?: PmOwnerCorrection[];
  modelRequest?: import("@workloom/base/model-router").CompletionRequestReceipt;
  followupEventIds?: string[];
}
export interface FailureMetering {
  /** Absent means unknown. Never substitute zero for an unmetered sent call. */
  usage?: { promptTokens: number; completionTokens: number };
  modelId: string;
  responseId?: string;
  receipt?: Record<string, unknown>;
}

export interface PmFailure {
  status: "failed" | "blocked" | "paused";
  code: string;
  message: string;
  impacts: RuleImpact[];
  metering?: FailureMetering;
  verificationResults?: unknown;
}

export interface PmTaskFailure extends PmFailure {
  taskId: string;
}

export interface PmTaskCompletion {
  taskId: string;
  result: EmployeeExecutionResult;
  artifacts: PmArtifact[];
  impacts: RuleImpact[];
  declaredCapability: string;
}

function physicalAttempts(rows: Row[], attempt: number): Map<string, CompletionDispatchReceipt> {
  const result = new Map<string, CompletionDispatchReceipt>();
  for (const row of rows) {
    if (row.kind !== "model-attempt" || (row.attempt !== undefined && row.attempt !== attempt)) continue;
    const receipt = row.requestReceipt as CompletionDispatchReceipt | undefined;
    if (receipt?.attemptId) result.set(receipt.attemptId, receipt);
  }
  return result;
}

function samePhysicalRequest(left: CompletionDispatchReceipt, right: CompletionDispatchReceipt): boolean {
  return left.attemptId === right.attemptId && left.model === right.model && left.requestSha256 === right.requestSha256
    && isDeepStrictEqual(left.modelRequest, right.modelRequest);
}

function hasUnsettledAccounting(rows: Row[], attempt: number, meteredAttempt: number, incoming?: FailureMetering): boolean {
  const physical = [...physicalAttempts(rows, attempt).values()];
  if (physical.some((receipt) => receipt.dispatchState === "possibly-sent" || !receipt.usageComplete)) return true;
  if (!physical.some((receipt) => receipt.dispatchState === "sent-usage-known")) return false;
  if (meteredAttempt < attempt) return !incoming?.usage
    || incoming.receipt?.usageComplete === false || incoming.receipt?.reconciliationRequired === true;
  const aggregate = [...rows].reverse().find((row) => row.kind !== "model-attempt" && (row.attempt === undefined || row.attempt === attempt));
  const receipt = aggregate?.receipt as Row | undefined;
  return aggregate?.usageComplete === false || receipt?.usageComplete === false || receipt?.reconciliationRequired === true;
}

async function hasActivePmRunLease(client: PoolClient, scope: PmScope, id: string, owner: string): Promise<boolean> {
  const result = await client.query(
    `SELECT 1 FROM pm_runs WHERE id=$1 AND tenant_id=$2 AND workspace_id=$3 AND lease_owner=$4
      AND status IN ('planning','running') AND lease_expires_at>clock_timestamp()`,
    [id, scope.tenantId, scope.workspaceId, owner]);
  return result.rowCount === 1;
}

/** Acquire the scoped row first: a time predicate evaluated before waiting cannot fence a lease. */
export async function lockActivePmRunLease(client: PoolClient, scope: PmScope, id: string, owner: string): Promise<boolean> {
  const row = await client.query(
    `SELECT id FROM pm_runs WHERE id=$1 AND tenant_id=$2 AND workspace_id=$3 AND lease_owner=$4
      AND status IN ('planning','running') FOR UPDATE`,
    [id, scope.tenantId, scope.workspaceId, owner]);
  return row.rowCount === 1 && await hasActivePmRunLease(client, scope, id, owner);
}

export function requiresPmUsageReconciliation(detail: PmRunDetail): boolean {
  if (detail.run.errorCode === "MODEL_USAGE_RECONCILIATION_REQUIRED"
    || detail.tasks.some((task) => task.errorCode === "MODEL_USAGE_RECONCILIATION_REQUIRED")) return true;
  const incompleteAggregate = (rows: Row[]) => {
    const latest = new Map<unknown, unknown>();
    for (const row of rows) if (row.kind === "lease-accounting") latest.set(row.attempt, row.usageComplete);
    return [...latest.values()].some((complete) => complete !== true);
  };
  if (incompleteAggregate(detail.run.planningReceipts) || detail.tasks.some((task) => incompleteAggregate(task.attemptReceipts))) return true;
  const attempts = new Map<string, string>(), physical = new Map<string, string>();
  const visit = (value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const row = value as Record<string, unknown>;
    if (row.kind === "model-attempt") {
      const request = row.requestReceipt as CompletionDispatchReceipt | undefined;
      if (request?.attemptId) physical.set(request.attemptId, request.dispatchState);
    }
    if (typeof row.attemptId === "string" && typeof row.dispatchState === "string") attempts.set(row.attemptId, row.dispatchState);
    if (row.requestReceipt) visit(row.requestReceipt);
    if (row.receipt) visit(row.receipt);
  };
  for (const row of detail.run.planningReceipts) visit(row);
  for (const task of detail.tasks) for (const row of task.attemptReceipts) visit(row);
  // Aggregate failures may retain an older pending snapshot. A later durable
  // physical terminal receipt is authoritative for that exact request identity.
  for (const [id, state] of physical) attempts.set(id, state);
  return [...attempts.values()].some((state) => state === "possibly-sent");
}
export interface PmStore {
  create(scope: PmScope, input: PmCreateInput, actor: string, modelId: string, policyVersion: string): Promise<{ detail: PmRunDetail; created: boolean }>;
  findEvent(scope: PmScope, event: PmThreadEvent, actor: string): Promise<PmEventReceipt | null>;
  receiveEvent(scope: PmScope, event: PmThreadEvent, actor: string, request?: { modelId: string; policyVersion: string }): Promise<PmEventReceipt>;
  listThreadEvents(scope: PmScope, threadId: string, limit: number, runId?: string): Promise<PmEventSummary[]>;
  getThreadEvent(scope: PmScope, threadId: string, eventId: string): Promise<PmEventRecord>;
  requestEventForRun(scope: PmScope, runId: string): Promise<PmRequestEvent | null>;
  followupsForRun(scope: PmScope, runId: string): Promise<PmEventSummary[]>;
  detail(scope: PmScope, id: string): Promise<PmRunDetail>;
  list(scope: PmScope, limit: number): Promise<PmRun[]>;
  employees(scope: PmScope): Promise<PmEmployee[]>;
  activeRules(scope: PmScope): Promise<RuntimeRule[]>;
  claimRun(scope: PmScope, id: string, owner: string, resume: boolean): Promise<PmRunDetail | null>;
  heartbeat(scope: PmScope, id: string, owner: string): Promise<boolean>;
  savePlan(scope: PmScope, id: string, owner: string, plan: PmTaskPlan[], receipt: PlanningReceipt): Promise<void>;
  claimTask(scope: PmScope, id: string, taskId: string, owner: string): Promise<boolean>;
  recordModelAttempt(scope: PmScope, id: string, owner: string, taskId: string | undefined,
    receipt: import("@workloom/base/model-router").CompletionDispatchReceipt): Promise<void>;
  completeTask(scope: PmScope, id: string, taskId: string, owner: string, result: EmployeeExecutionResult, artifacts: PmArtifact[], impacts: RuleImpact[], declaredCapability: string): Promise<void>;
  completeTasks(scope: PmScope, id: string, owner: string, tasks: PmTaskCompletion[]): Promise<void>;
  failRun(scope: PmScope, id: string, owner: string, status: "failed" | "blocked" | "paused", code: string, message: string, taskId?: string, impacts?: RuleImpact[], metering?: FailureMetering, verificationResults?: unknown, otherFailures?: readonly PmTaskFailure[]): Promise<boolean>;
  finishRun(scope: PmScope, id: string, owner: string, checkResults: unknown): Promise<void>;
  cancel(scope: PmScope, id: string, actor: string): Promise<PmRunDetail>;
  recoverExpired(scope: PmScope): Promise<number>;
}

export interface PgPmStoreOptions {
  leaseSeconds?: number;
  /** Tests can inject a journal fixture; production defaults to the real WorkData gateway. */
  appendEvent?: (client: PoolClient, scope: PmScope, runId: string, draft: EventDraft) => Promise<void>;
}

/** Every mutation and its lifecycle event share one scoped transaction and one COMMIT. */
export class PgPmStore implements PmStore {
  private readonly leaseSeconds: number;
  private readonly appendEvent: NonNullable<PgPmStoreOptions["appendEvent"]>;
  constructor(private readonly pool: Pool, options: PgPmStoreOptions = {}) {
    this.leaseSeconds = options.leaseSeconds ?? 90;
    if (!Number.isInteger(this.leaseSeconds) || this.leaseSeconds < 1 || this.leaseSeconds > 600) throw new PmError("INVALID_LEASE", "运行租约必须在1至600秒之间");
    this.appendEvent = options.appendEvent ?? (async (client, scope, runId, draft) => {
      await gatewayAppendOnClient(client, { ...scope, actor: { id: "system", type: "system" }, sessionId: runId }, draft);
    });
  }

  private async tx<T>(scope: PmScope, fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    let releaseError: Error | undefined;
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id',$1,true)", [scope.tenantId]);
      await client.query("SELECT set_config('app.workspace_id',$1,true)", [scope.workspaceId]);
      const result = await fn(client); await client.query("COMMIT"); return result;
    } catch (error) {
      try { await client.query("ROLLBACK"); }
      catch (rollbackError) { releaseError = rollbackError instanceof Error ? rollbackError : new Error("PM事务回滚失败"); }
      throw error;
    } finally { client.release(releaseError); }
  }

  private async journal(client: PoolClient, scope: PmScope, id: string, action: string, after: Record<string, unknown>,
    extra: Pick<EventDraft, "receipt" | "model_trace" | "rule_impact"> = { rule_impact: [] }): Promise<void> {
    assertNoSecrets(after);
    await this.appendEvent(client, scope, id, {
      who: { type: "system", id: "system" },
      context: { tenant_id: scope.tenantId, workspace_id: scope.workspaceId, time: new Date().toISOString(), channel: "pm-sandbox" },
      object: { type: "pm_sandbox_run", id },
      decision: { action, after, basis: ["PM隔离产物控制器；未执行原行业外部业务动作"] },
      ...extra,
    });
  }

  private async detailOn(client: PoolClient, scope: PmScope, id: string): Promise<PmRunDetail> {
    const run = await client.query<Row>("SELECT * FROM pm_runs WHERE id=$1 AND tenant_id=$2 AND workspace_id=$3", [id, scope.tenantId, scope.workspaceId]);
    if (!run.rows[0]) throw new PmError("RUN_NOT_FOUND", "任务不存在或无权访问", 404);
    const tasks = await client.query<Row>("SELECT * FROM pm_tasks WHERE run_id=$1 AND tenant_id=$2 AND workspace_id=$3 ORDER BY ordinal", [id, scope.tenantId, scope.workspaceId]);
    const artifacts = await client.query<Row>("SELECT * FROM pm_artifacts WHERE run_id=$1 AND tenant_id=$2 AND workspace_id=$3 ORDER BY path", [id, scope.tenantId, scope.workspaceId]);
    return { run: runRow(run.rows[0]), tasks: tasks.rows.map(taskRow), artifacts: artifacts.rows.map(artifactRow) };
  }

  private async unsettledAccountingOn(client: PoolClient, scope: PmScope, id: string,
    incoming?: ReadonlyMap<string | undefined, FailureMetering>): Promise<boolean> {
    const run = await client.query<{ planning_receipts: Row[]; planning_attempt: number; planning_metered_attempt: number }>(
      "SELECT planning_receipts,planning_attempt,planning_metered_attempt FROM pm_runs WHERE id=$1 AND tenant_id=$2 AND workspace_id=$3", [id, scope.tenantId, scope.workspaceId]);
    const tasks = await client.query<{ id: string; attempt_receipts: Row[]; attempt: number; metered_attempt: number }>(
      "SELECT id,attempt_receipts,attempt,metered_attempt FROM pm_tasks WHERE run_id=$1 AND tenant_id=$2 AND workspace_id=$3", [id, scope.tenantId, scope.workspaceId]);
    const row = run.rows[0]!;
    return hasUnsettledAccounting(row.planning_receipts, row.planning_attempt, row.planning_metered_attempt,
      incoming?.get(undefined))
      || tasks.rows.some((task) => hasUnsettledAccounting(task.attempt_receipts, task.attempt, task.metered_attempt,
        incoming?.get(task.id)));
  }

  async create(scope: PmScope, input: PmCreateInput, actor: string, modelId: string, policyVersion: string) {
    assertNoSecrets(input);
    return this.tx(scope, (client) => this.createOn(client, scope, input, actor, modelId, policyVersion));
  }

  private async createOn(client: PoolClient, scope: PmScope, input: PmCreateInput, actor: string, modelId: string, policyVersion: string, threadId?: string) {
    const id = `pm-${randomUUID()}`;
    const digest = fingerprint(input);
    const added = await client.query<{ id: string }>(
      `INSERT INTO pm_runs(id,tenant_id,workspace_id,idempotency_key,request_fingerprint,goal,requested_employee,checks,model_id,policy_version,created_by,source_thread_id)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12)
       ON CONFLICT(tenant_id,workspace_id,idempotency_key) DO NOTHING RETURNING id`,
      [id, scope.tenantId, scope.workspaceId, input.idempotencyKey, digest, input.goal, input.employee ?? null, JSON.stringify(input.checks ?? []), modelId, policyVersion, actor, threadId ?? null]);
    if (added.rows[0]) {
      await this.journal(client, scope, id, "pm.run.created", { createdBy: actor, requestedEmployee: input.employee ?? null,
        goalSha256: createHash("sha256").update(input.goal).digest("hex"), policyVersion, ...(threadId ? { threadId } : {}) });
      return { detail: await this.detailOn(client, scope, id), created: true };
    }
    const existing = await client.query<{ id: string; request_fingerprint: string }>(
      "SELECT id,request_fingerprint FROM pm_runs WHERE tenant_id=$1 AND workspace_id=$2 AND idempotency_key=$3", [scope.tenantId, scope.workspaceId, input.idempotencyKey]);
    if (!existing.rows[0] || existing.rows[0].request_fingerprint !== digest) throw new PmError("IDEMPOTENCY_CONFLICT", "同一幂等键对应了不同目标、员工或验收条件", 409);
    return { detail: await this.detailOn(client, scope, existing.rows[0].id), created: false };
  }

  private async findEventOn(client: PoolClient, scope: PmScope, event: PmThreadEvent, actor: string): Promise<PmEventReceipt | null> {
    const result = await client.query<Row>(
      "SELECT event_id,thread_id,run_id,kind,actor_id,fingerprint FROM pm_thread_events WHERE tenant_id=$1 AND workspace_id=$2 AND event_id=$3",
      [scope.tenantId, scope.workspaceId, event.eventId]);
    const row = result.rows[0];
    if (!row) return null;
    if (row.fingerprint !== eventFingerprint(event) || row.actor_id !== actor) {
      throw new PmError("PM_EVENT_CONFLICT", "同一事件标识不能对应不同内容或发送人", 409);
    }
    return eventReceipt(row, true);
  }

  findEvent(scope: PmScope, event: PmThreadEvent, actor: string): Promise<PmEventReceipt | null> {
    return this.tx(scope, (client) => this.findEventOn(client, scope, event, actor));
  }

  receiveEvent(scope: PmScope, event: PmThreadEvent, actor: string, request?: { modelId: string; policyVersion: string }): Promise<PmEventReceipt> {
    assertNoSecrets({ event, actor });
    return this.tx(scope, async (client) => {
      // Serialize replays across threads, then serialize mutations on the selected thread.
      const scopeKey = [scope.tenantId, scope.workspaceId];
      await client.query("SELECT pg_advisory_xact_lock(6041, hashtext($1))", [JSON.stringify([...scopeKey, event.eventId])]);
      const existing = await this.findEventOn(client, scope, event, actor);
      if (existing) return existing;
      if (event.kind === "followup" && !event.runId) {
        throw new PmError("PM_FOLLOWUP_RUN_REQUIRED", "新补充事件必须指定当前任务标识");
      }
      await client.query("SELECT pg_advisory_xact_lock(6042, hashtext($1))", [JSON.stringify([...scopeKey, event.threadId])]);
      // Row lock coordinates with cancellation and completion. Failed/blocked/paused runs remain resumable.
      const active = await client.query<{ id: string; status: PmRunStatus; plan_version: number }>(
        `SELECT id,status,plan_version FROM pm_runs WHERE tenant_id=$1 AND workspace_id=$2 AND source_thread_id=$3
          AND status NOT IN ('completed','cancelled') ORDER BY created_at DESC,id DESC LIMIT 1 FOR UPDATE`,
        [...scopeKey, event.threadId]);
      let runId = active.rows[0]?.id;
      if (event.kind === "request") {
        if (runId) throw new PmError("PM_THREAD_ACTIVE", "该线程已有可续接任务，请发送补充事件", 409);
        if (!request) throw new PmError("PM_EVENT_NOT_READY", "接单执行配置未就绪", 503);
        const input = createInputFromEvent(event, createHash("sha256").update(event.eventId).digest("hex"));
        const created = await this.createOn(client, scope, input, actor, request.modelId, request.policyVersion, event.threadId);
        if (!created.created) throw new PmError("PM_EVENT_CONFLICT", "事件标识和已有任务冲突", 409);
        runId = created.detail.run.id;
      }
      if (!runId) throw new PmError("PM_THREAD_NOT_ACTIVE", "该线程没有可续接任务", 409);
      if (event.kind === "followup") {
        if (event.runId !== runId) throw new PmError("PM_FOLLOWUP_RUN_MISMATCH", "补充事件指定的任务已不是当前轮次", 409);
        const run = active.rows[0]!;
        // claimTask and this check both take the run row lock. Once the last
        // worker is claimed, a new message cannot be presented as incorporated.
        if (Number(run.plan_version) > 0) {
          const consumer = await client.query(
            `SELECT 1 FROM pm_tasks WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3
              AND status=ANY($4::text[]) LIMIT 1`,
            [...scopeKey, runId, run.status === "running" ? ["pending"] : ["pending", "paused", "blocked", "failed"]],
          );
          if (!consumer.rowCount) throw new PmError("PM_FOLLOWUP_WINDOW_CLOSED", "本轮已派发最后一位员工，请在任务结束后开启下一轮", 409);
        }
        const prior = await client.query(
          "SELECT 1 FROM pm_thread_events WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND kind='followup' OFFSET 2 LIMIT 1",
          [...scopeKey, runId],
        );
        if (prior.rowCount) throw new PmError("PM_FOLLOWUP_LIMIT", "本轮最多接收三条补充，请将剩余内容用于下一轮", 409);
      }
      const digest = eventFingerprint(event);
      const added = await client.query<Row>(
        `INSERT INTO pm_thread_events(tenant_id,workspace_id,event_id,thread_id,run_id,actor_id,kind,fingerprint,body)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb) RETURNING event_id,thread_id,run_id,kind`,
        [...scopeKey, event.eventId, event.threadId, runId, actor, event.kind, digest, JSON.stringify(event)]);
      const receipt = eventReceipt(added.rows[0]!, false);
      await this.journal(client, scope, runId, `pm.event.${receipt.decision}`, {
        eventId: event.eventId, threadId: event.threadId, kind: event.kind, actor, payloadSha256: digest,
      });
      return receipt;
    });
  }

  listThreadEvents(scope: PmScope, threadId: string, limit: number, runId?: string): Promise<PmEventSummary[]> {
    return this.tx(scope, async (client) => {
      const result = await client.query<Row>(
        `SELECT ${EVENT_SUMMARY} FROM pm_thread_events WHERE tenant_id=$1 AND workspace_id=$2 AND thread_id=$3
          AND ($5::text IS NULL OR run_id=$5) ORDER BY ordinal DESC LIMIT $4`,
        [scope.tenantId, scope.workspaceId, threadId, limit, runId ?? null]);
      if (!result.rowCount) throw new PmError("PM_THREAD_NOT_FOUND", "线程不存在或无权访问", 404);
      return result.rows.map(eventSummary);
    });
  }

  getThreadEvent(scope: PmScope, threadId: string, eventId: string): Promise<PmEventRecord> {
    return this.tx(scope, async (client) => {
      const result = await client.query<Row>(
        `SELECT ${EVENT_SUMMARY},body FROM pm_thread_events WHERE tenant_id=$1 AND workspace_id=$2 AND thread_id=$3 AND event_id=$4`,
        [scope.tenantId, scope.workspaceId, threadId, eventId]);
      const row = result.rows[0];
      if (!row) throw new PmError("PM_EVENT_NOT_FOUND", "事件不存在或无权访问", 404);
      return { ...row.body as PmThreadEvent, ...eventSummary(row) } as PmEventRecord;
    });
  }

  requestEventForRun(scope: PmScope, runId: string): Promise<PmRequestEvent | null> {
    return this.tx(scope, async (client) => {
      const result = await client.query<{ body: PmRequestEvent }>(
        "SELECT body FROM pm_thread_events WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND kind='request'",
        [scope.tenantId, scope.workspaceId, runId]);
      return result.rows[0]?.body ?? null;
    });
  }

  followupsForRun(scope: PmScope, runId: string): Promise<PmEventSummary[]> {
    return this.tx(scope, async (client) => (await client.query<Row>(
      `SELECT ${EVENT_SUMMARY} FROM pm_thread_events WHERE tenant_id=$1 AND workspace_id=$2 AND run_id=$3 AND kind='followup' ORDER BY ordinal DESC LIMIT 3`,
      [scope.tenantId, scope.workspaceId, runId])).rows.map(eventSummary).reverse());
  }

  detail(scope: PmScope, id: string): Promise<PmRunDetail> { return this.tx(scope, (client) => this.detailOn(client, scope, id)); }
  list(scope: PmScope, limit: number): Promise<PmRun[]> {
    return this.tx(scope, async (client) => (await client.query<Row>(
      "SELECT * FROM pm_runs WHERE tenant_id=$1 AND workspace_id=$2 ORDER BY created_at DESC,id DESC LIMIT $3", [scope.tenantId, scope.workspaceId, limit])).rows.map(runRow));
  }
  employees(scope: PmScope): Promise<PmEmployee[]> {
    return this.tx(scope, async (client) => (await client.query<{ preset_key: string; name: string; meta: { description?: string } }>(
      "SELECT preset_key,name,meta FROM agents WHERE workspace_id=$1 AND status='ready' ORDER BY preset_key", [scope.workspaceId])).rows
      .map((row) => ({ presetKey: row.preset_key, name: row.name, description: row.meta?.description ?? "" })));
  }
  activeRules(scope: PmScope): Promise<RuntimeRule[]> {
    return this.tx(scope, async (client) => (await client.query<{
      rule_id: string; version: string; name: string; level: RuntimeRule["level"]; is_baseline: boolean;
      match_spec: { object_types: string[]; actions: string[]; when?: string };
    }>("SELECT rule_id,version,name,level,is_baseline,match_spec FROM fence_rules WHERE (workspace_id=$1 OR workspace_id='*') AND status='active'", [scope.workspaceId])).rows
      .map((row) => ({ rule_id: row.rule_id, version: row.version, name: row.name, level: row.level, is_baseline: row.is_baseline,
        objectTypes: row.match_spec.object_types, actions: row.match_spec.actions, when: row.match_spec.when ?? "" })));
  }

  async claimRun(scope: PmScope, id: string, owner: string, resume: boolean): Promise<PmRunDetail | null> {
    return this.tx(scope, async (client) => {
      await client.query("SELECT id FROM pm_runs WHERE id=$1 AND tenant_id=$2 AND workspace_id=$3 FOR UPDATE", [id, scope.tenantId, scope.workspaceId]);
      if (resume) {
        if (requiresPmUsageReconciliation(await this.detailOn(client, scope, id)) || await this.unsettledAccountingOn(client, scope, id)) {
          throw new PmError("MODEL_USAGE_RECONCILIATION_REQUIRED", "上次模型请求可能已经送出且尚未完成用量对账，禁止重复收费调用", 409);
        }
      }
      const statuses = resume ? ["paused", "failed", "blocked"] : ["created"];
      const claimed = await client.query(
        `UPDATE pm_runs SET status=CASE WHEN plan_version=0 THEN 'planning' ELSE 'running' END,
          planning_attempt=planning_attempt+CASE WHEN plan_version=0 THEN 1 ELSE 0 END,
          lease_owner=$4,lease_expires_at=clock_timestamp()+($5::integer*interval '1 second'),error=NULL,error_code=NULL,updated_at=clock_timestamp()
         WHERE id=$1 AND tenant_id=$2 AND workspace_id=$3 AND status=ANY($6::text[])
          AND (lease_owner IS NULL OR lease_expires_at<=clock_timestamp()) RETURNING id`,
        [id, scope.tenantId, scope.workspaceId, owner, this.leaseSeconds, statuses]);
      if (!claimed.rowCount) return null;
      if (resume) await client.query(
        `UPDATE pm_tasks SET status='pending',lease_owner=NULL,error=NULL,error_code=NULL
          WHERE run_id=$1 AND tenant_id=$2 AND workspace_id=$3 AND status IN ('paused','blocked','failed')`, [id, scope.tenantId, scope.workspaceId]);
      await this.journal(client, scope, id, resume ? "pm.run.resumed" : "pm.run.started", { explicitResume: resume });
      return this.detailOn(client, scope, id);
    });
  }

  heartbeat(scope: PmScope, id: string, owner: string): Promise<boolean> {
    return this.tx(scope, async (client) => {
      if (!await lockActivePmRunLease(client, scope, id, owner)) return false;
      const renewed = await client.query(
        `UPDATE pm_runs SET lease_expires_at=clock_timestamp()+($5::integer*interval '1 second'),updated_at=clock_timestamp()
         WHERE id=$1 AND tenant_id=$2 AND workspace_id=$3 AND lease_owner=$4 AND lease_expires_at>clock_timestamp()`,
        [id, scope.tenantId, scope.workspaceId, owner, this.leaseSeconds]);
      return renewed.rowCount === 1;
    });
  }

  private async lockOwned(client: PoolClient, scope: PmScope, id: string, owner: string): Promise<void> {
    if (!await lockActivePmRunLease(client, scope, id, owner)) {
      throw new PmError("RUN_LEASE_LOST", "运行已取消、暂停或租约失效，拒绝提交结果", 409);
    }
  }

  savePlan(scope: PmScope, id: string, owner: string, plan: PmTaskPlan[], receipt: PlanningReceipt): Promise<void> {
    assertNoSecrets({ plan, receipt });
    return this.tx(scope, async (client) => {
      await this.lockOwned(client, scope, id, owner);
      const current = await this.detailOn(client, scope, id);
      if (current.run.planVersion !== 0 || current.tasks.length) throw new PmError("PLAN_ALREADY_PERSISTED", "已保存计划不可静默重写", 409);
      for (const [ordinal, task] of plan.entries()) await client.query(
        `INSERT INTO pm_tasks(run_id,id,tenant_id,workspace_id,ordinal,preset_key,goal,depends_on,acceptance,output_refs)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10::jsonb)`,
        [id, task.id, scope.tenantId, scope.workspaceId, ordinal, task.presetKey, task.goal, JSON.stringify(task.dependsOn), JSON.stringify(task.acceptance), JSON.stringify(task.outputRefs)]);
      const saved = await client.query(
        `UPDATE pm_runs SET status='running',plan_version=1,planning_receipt=$4::jsonb,
          planning_metered_attempt=planning_attempt,planning_receipts=planning_receipts||jsonb_build_array($4::jsonb),
          prompt_tokens=prompt_tokens+$5,completion_tokens=completion_tokens+$6,updated_at=now()
          WHERE id=$1 AND tenant_id=$2 AND workspace_id=$3 AND lease_expires_at>clock_timestamp()`,
        [id, scope.tenantId, scope.workspaceId, JSON.stringify(receipt), receipt.promptTokens, receipt.completionTokens]);
      if (saved.rowCount !== 1) throw new PmError("RUN_LEASE_LOST", "计划保存期间租约已失效", 409);
      await this.journal(client, scope, id, "pm.sandbox.assign", { tasks: plan, planningReceipt: receipt, executionKind: "sandbox-artifact-generation" }, {
        rule_impact: [], ...(receipt.source === "model" ? { model_trace: { model_id: receipt.modelId, prompt_tokens: receipt.promptTokens, completion_tokens: receipt.completionTokens } } : {}),
      });
    });
  }

  claimTask(scope: PmScope, id: string, taskId: string, owner: string): Promise<boolean> {
    return this.tx(scope, async (client) => {
      await this.lockOwned(client, scope, id, owner);
      const detail = await this.detailOn(client, scope, id);
      const task = detail.tasks.find((item) => item.id === taskId);
      if (!task || task.status !== "pending" || !task.dependsOn.every((dependency) => detail.tasks.some((item) => item.id === dependency && item.status === "completed"))) return false;
      const claimed = await client.query(
        `UPDATE pm_tasks SET status='running',attempt=attempt+1,lease_owner=$5,started_at=now(),finished_at=NULL
         WHERE run_id=$1 AND id=$2 AND tenant_id=$3 AND workspace_id=$4 AND status='pending'`, [id, taskId, scope.tenantId, scope.workspaceId, owner]);
      if (claimed.rowCount && !await hasActivePmRunLease(client, scope, id, owner)) {
        throw new PmError("RUN_LEASE_LOST", "认领员工任务期间租约已失效", 409);
      }
      return claimed.rowCount === 1;
    });
  }

  recordModelAttempt(scope: PmScope, id: string, owner: string, taskId: string | undefined,
    receipt: import("@workloom/base/model-router").CompletionDispatchReceipt): Promise<void> {
    assertNoSecrets(receipt);
    if (Buffer.byteLength(JSON.stringify(receipt)) > 8192) throw new PmError("MODEL_RECEIPT_INVALID", "模型请求摘要超出内部回执大小限制");
    if (typeof receipt.attemptId !== "string" || !receipt.attemptId || receipt.attemptId.length > 200
      || typeof receipt.model !== "string" || !receipt.model || receipt.model.length > 150
      || !["possibly-sent", "sent-usage-known", "blocked-before-send"].includes(receipt.dispatchState)
      || receipt.usageComplete !== (receipt.dispatchState !== "possibly-sent")) {
      throw new PmError("MODEL_RECEIPT_INVALID", "模型请求回执缺少有效的身份或终态");
    }
    return this.tx(scope, async (client) => {
      const owned = await client.query<{ status: PmRunStatus; planning_attempt: number; planning_receipts: Row[] }>(
        `SELECT status,planning_attempt,planning_receipts
         FROM pm_runs WHERE id=$1 AND tenant_id=$2 AND workspace_id=$3 AND lease_owner=$4
         AND (status IN ('planning','running','cancelled') OR
           (status='blocked' AND error_code='MODEL_USAGE_RECONCILIATION_REQUIRED' AND lease_expires_at IS NULL)) FOR UPDATE`,
        [id, scope.tenantId, scope.workspaceId, owner]);
      if (!owned.rowCount) throw new PmError("RUN_LEASE_LOST", "运行归属已变化，拒绝新的模型请求或回执", 409);
      let attempt = owned.rows[0]!.planning_attempt, receipts = owned.rows[0]!.planning_receipts;
      let targetActive = owned.rows[0]!.status === "planning";
      if (taskId) {
        const task = await client.query<{ attempt: number; attempt_receipts: Row[]; status: string; lease_owner: string | null }>(
          "SELECT attempt,attempt_receipts,status,lease_owner FROM pm_tasks WHERE run_id=$1 AND id=$2 AND tenant_id=$3 AND workspace_id=$4 FOR UPDATE",
          [id, taskId, scope.tenantId, scope.workspaceId]);
        if (!task.rows[0]) throw new PmError("TASK_LEASE_LOST", "员工任务不存在，拒绝模型调用", 409);
        attempt = task.rows[0].attempt; receipts = task.rows[0].attempt_receipts;
        targetActive = task.rows[0].status === "running" && task.rows[0].lease_owner === owner;
      }
      const previous = physicalAttempts(receipts, attempt).get(receipt.attemptId);
      const requiresActiveLease = !previous || receipt.dispatchState === "possibly-sent";
      if (requiresActiveLease && (!targetActive || !await hasActivePmRunLease(client, scope, id, owner))) {
        throw new PmError("RUN_LEASE_LOST", "运行已停止，只允许保留原请求的终态计量回执", 409);
      }
      if (previous && (!samePhysicalRequest(previous, receipt)
        || (previous.dispatchState !== "possibly-sent" && !isDeepStrictEqual(previous, receipt)))) {
        throw new PmError("MODEL_RECEIPT_INVALID", "模型回执与原请求身份或已记录终态不一致", 409);
      }
      if (previous && isDeepStrictEqual(previous, receipt)) return;
      const row = JSON.stringify({ kind: "model-attempt", attempt, recordedAt: new Date().toISOString(), requestReceipt: receipt });
      if (taskId) {
        const updated = await client.query(
          `UPDATE pm_tasks SET attempt_receipts=attempt_receipts||jsonb_build_array($5::jsonb)
           WHERE run_id=$1 AND id=$2 AND tenant_id=$3 AND workspace_id=$4`, [id, taskId, scope.tenantId, scope.workspaceId, row]);
        if (!updated.rowCount) throw new PmError("TASK_LEASE_LOST", "员工任务不存在，拒绝模型调用", 409);
      } else await client.query(
        `UPDATE pm_runs SET planning_receipts=planning_receipts||jsonb_build_array($4::jsonb)
         WHERE id=$1 AND tenant_id=$2 AND workspace_id=$3`, [id, scope.tenantId, scope.workspaceId, row]);
      await this.journal(client, scope, id, "pm.model.attempt", { taskId: taskId ?? null, requestReceipt: receipt });
      if (requiresActiveLease && !await hasActivePmRunLease(client, scope, id, owner)) {
        throw new PmError("RUN_LEASE_LOST", "模型请求登记期间租约已失效，未发出请求", 409);
      }
    });
  }

  completeTask(scope: PmScope, id: string, ownerTask: string, owner: string, result: EmployeeExecutionResult, artifacts: PmArtifact[], impacts: RuleImpact[], declaredCapability: string): Promise<void> {
    return this.completeTasks(scope, id, owner, [{ taskId: ownerTask, result, artifacts, impacts, declaredCapability }]);
  }

  completeTasks(scope: PmScope, id: string, owner: string, completions: PmTaskCompletion[]): Promise<void> {
    assertNoSecrets(completions);
    return this.tx(scope, async (client) => {
      await this.lockOwned(client, scope, id, owner);
      for (const completion of completions) await this.completeTaskOn(client, scope, id, owner, completion);
    });
  }

  private async completeTaskOn(client: PoolClient, scope: PmScope, id: string, owner: string, completion: PmTaskCompletion): Promise<void> {
    const { taskId, result, artifacts, impacts, declaredCapability } = completion;
    const task = await client.query<{ preset_key: string; attempt: number; metered_attempt: number }>(
      "SELECT preset_key,attempt,metered_attempt FROM pm_tasks WHERE run_id=$1 AND id=$2 AND tenant_id=$3 AND workspace_id=$4 AND lease_owner=$5 AND status='running' FOR UPDATE", [id, taskId, scope.tenantId, scope.workspaceId, owner]);
    if (!task.rows[0] || artifacts.length === 0) throw new PmError("TASK_LEASE_LOST", "员工任务状态已变化或缺少真实产物回执", 409);
    for (const artifact of artifacts) {
      if (artifact.runId !== id || artifact.taskId !== taskId) throw new PmError("ARTIFACT_SCOPE_MISMATCH", "产物归属与员工任务不一致");
      await client.query(
        `INSERT INTO pm_artifacts(id,run_id,task_id,tenant_id,workspace_id,path,sha256,size_bytes,media_type,verified_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, [artifact.id, id, taskId, scope.tenantId, scope.workspaceId, artifact.path, artifact.sha256, artifact.sizeBytes, artifact.mediaType, artifact.verifiedAt]);
    }
    await client.query(
      `UPDATE pm_tasks SET status='completed',lease_owner=NULL,summary=$5,
        usage=jsonb_build_object('promptTokens',COALESCE((usage->>'promptTokens')::bigint,0)+($6::jsonb->>'promptTokens')::bigint,
          'completionTokens',COALESCE((usage->>'completionTokens')::bigint,0)+($6::jsonb->>'completionTokens')::bigint),
        model_id=$7,response_id=$8,metered_attempt=attempt,
        fence_impacts=$9::jsonb,adapter_receipt=$10::jsonb,attempt_receipts=attempt_receipts||jsonb_build_array($11::jsonb),finished_at=now(),error=NULL,error_code=NULL
       WHERE run_id=$1 AND id=$2 AND tenant_id=$3 AND workspace_id=$4`,
      [id, taskId, scope.tenantId, scope.workspaceId, result.summary, JSON.stringify(result.usage), result.modelId, result.responseId ?? null, JSON.stringify(impacts), JSON.stringify(result.receipt ?? null),
        JSON.stringify({ attempt: task.rows[0].attempt, usage: result.usage, modelId: result.modelId, responseId: result.responseId ?? null, final: true, receipt: result.receipt ?? null })]);
    const committed = await client.query(
      `UPDATE pm_runs SET prompt_tokens=prompt_tokens+$4,completion_tokens=completion_tokens+$5,updated_at=now()
       WHERE id=$1 AND tenant_id=$2 AND workspace_id=$3 AND lease_expires_at>clock_timestamp()`,
      [id, scope.tenantId, scope.workspaceId, result.usage.promptTokens, result.usage.completionTokens]);
    if (committed.rowCount !== 1) throw new PmError("RUN_LEASE_LOST", "核验产物提交期间租约已失效", 409);
    await this.journal(client, scope, id, "pm.sandbox.artifact.write", {
      taskId, employee: task.rows[0].preset_key, declaredCapability, executionKind: "sandbox-artifact-generation",
      artifacts, usage: result.usage, responseId: result.responseId ?? null, adapterReceipt: result.receipt ?? null,
    }, { rule_impact: impacts, receipt: { synced: true, mode: "real", snapshot_uri: `workloom-pm://runs/${id}/tasks/${taskId}`, verified_at: new Date().toISOString() },
      model_trace: { model_id: result.modelId, prompt_tokens: result.usage.promptTokens, completion_tokens: result.usage.completionTokens } });
  }

  private async settleRecovered(client: PoolClient, scope: PmScope, id: string, taskId: string | undefined,
    metering: FailureMetering | undefined, cancelled = false): Promise<boolean> {
    const target = taskId
      ? await client.query<{ attempt: number; metered_attempt: number; receipts: Row[] }>(
        "SELECT attempt,metered_attempt,attempt_receipts AS receipts FROM pm_tasks WHERE run_id=$1 AND id=$2 AND tenant_id=$3 AND workspace_id=$4 FOR UPDATE",
        [id, taskId, scope.tenantId, scope.workspaceId])
      : await client.query<{ attempt: number; metered_attempt: number; receipts: Row[] }>(
        "SELECT planning_attempt AS attempt,planning_metered_attempt AS metered_attempt,planning_receipts AS receipts FROM pm_runs WHERE id=$1 AND tenant_id=$2 AND workspace_id=$3",
        [id, scope.tenantId, scope.workspaceId]);
    if (!target.rows[0]) return false;
    const { attempt, receipts } = target.rows[0], physical = physicalAttempts(receipts, attempt);
    if (physical.size === 0) return false;
    const previous = [...receipts].reverse().find((row) => row.kind === "lease-accounting" && row.attempt === attempt);
    // Another task may have completed under the same run owner before recovery.
    // Its final usage cannot be charged again through this accounting-only path.
    if (target.rows[0].metered_attempt >= attempt && !previous) return false;
    if (metering) assertNoSecrets(metering);
    const states = [...physical.values()], canonicalModel = states[0]!.model;
    if (states.some((receipt) => receipt.model !== canonicalModel)) {
      throw new PmError("MODEL_RECEIPT_INVALID", "同一逻辑尝试的原请求模型身份不一致", 409);
    }
    if (metering && metering.modelId !== canonicalModel) metering = { ...metering, modelId: canonicalModel,
      receipt: { ...metering.receipt, reportedModelId: metering.modelId, modelIdentityMismatch: true } };
    const usage = metering?.usage;
    if (usage && (!Number.isSafeInteger(usage.promptTokens) || usage.promptTokens < 0
      || !Number.isSafeInteger(usage.completionTokens) || usage.completionTokens < 0
      || !Number.isSafeInteger(usage.promptTokens + usage.completionTokens))) {
      throw new PmError("MODEL_RECEIPT_INVALID", "迟到的用量汇总不是可信的非负整数", 409);
    }
    const supplied = metering?.receipt?.requestReceipt as CompletionDispatchReceipt | undefined;
    if (supplied && (!physical.has(supplied.attemptId) || !samePhysicalRequest(physical.get(supplied.attemptId)!, supplied))) {
      throw new PmError("MODEL_RECEIPT_INVALID", "迟到的用量汇总未绑定原模型请求", 409);
    }
    const complete = states.every((receipt) => receipt.dispatchState !== "possibly-sent" && receipt.usageComplete)
      && (!states.some((receipt) => receipt.dispatchState === "sent-usage-known") || Boolean(usage))
      && metering?.receipt?.usageComplete !== false && metering?.receipt?.reconciliationRequired !== true;
    const earlier = previous?.usage as FailureMetering["usage"];
    if (previous && isDeepStrictEqual(previous.metering, metering ?? null) && previous.usageComplete === complete) return false;
    if (earlier && (!usage || usage.promptTokens < earlier.promptTokens || usage.completionTokens < earlier.completionTokens)) {
      throw new PmError("MODEL_RECEIPT_INVALID", "迟到的累计用量不能少于已保留的原尝试用量", 409);
    }
    const previousStates = previous?.physicalStates as Record<string, string> | undefined;
    if (previous && usage && (!earlier || usage.promptTokens !== earlier.promptTokens || usage.completionTokens !== earlier.completionTokens)
      && !states.some((receipt) => receipt.dispatchState === "sent-usage-known" && previousStates?.[receipt.attemptId] !== "sent-usage-known")) {
      throw new PmError("MODEL_RECEIPT_INVALID", "没有新增的原请求已知用量终态，不得改变已记账金额", 409);
    }
    if (usage && usage.promptTokens + usage.completionTokens > 0 && states.every((receipt) => receipt.dispatchState === "blocked-before-send")) {
      throw new PmError("MODEL_RECEIPT_INVALID", "确定未送出的请求不能产生收费计量", 409);
    }
    const delta = usage ? { promptTokens: usage.promptTokens - (earlier?.promptTokens ?? 0),
      completionTokens: usage.completionTokens - (earlier?.completionTokens ?? 0) } : undefined;
    const aggregate = { kind: "lease-accounting", attempt, final: false, usageComplete: complete,
      usage: usage ?? null, appliedUsage: delta ?? null, modelId: metering?.modelId ?? null,
      receipt: metering?.receipt ?? null, metering: metering ?? null, physicalAttemptIds: [...physical.keys()],
      physicalStates: Object.fromEntries(states.map((receipt) => [receipt.attemptId, receipt.dispatchState])) };
    if (delta) await client.query(
      "UPDATE pm_runs SET prompt_tokens=prompt_tokens+$4,completion_tokens=completion_tokens+$5 WHERE id=$1 AND tenant_id=$2 AND workspace_id=$3",
      [id, scope.tenantId, scope.workspaceId, delta.promptTokens, delta.completionTokens]);
    if (taskId) await client.query(
      `UPDATE pm_tasks SET usage=CASE WHEN $5::jsonb IS NULL THEN usage ELSE jsonb_build_object(
        'promptTokens',COALESCE((usage->>'promptTokens')::bigint,0)+($5::jsonb->>'promptTokens')::bigint,
        'completionTokens',COALESCE((usage->>'completionTokens')::bigint,0)+($5::jsonb->>'completionTokens')::bigint) END,
        model_id=COALESCE($6,model_id),response_id=COALESCE($7,response_id),adapter_receipt=$8::jsonb,
        metered_attempt=attempt,attempt_receipts=attempt_receipts||jsonb_build_array($9::jsonb)
       WHERE run_id=$1 AND id=$2 AND tenant_id=$3 AND workspace_id=$4`,
      [id, taskId, scope.tenantId, scope.workspaceId, delta ? JSON.stringify(delta) : null, metering?.modelId ?? null,
        metering?.responseId ?? null, JSON.stringify(metering?.receipt ?? null), JSON.stringify(aggregate)]);
    else await client.query(
      `UPDATE pm_runs SET planning_receipt=$4::jsonb,planning_metered_attempt=planning_attempt,
        planning_receipts=planning_receipts||jsonb_build_array($4::jsonb) WHERE id=$1 AND tenant_id=$2 AND workspace_id=$3`,
      [id, scope.tenantId, scope.workspaceId, JSON.stringify(aggregate)]);
    const unresolved = !complete || await this.unsettledAccountingOn(client, scope, id);
    if (!unresolved && cancelled) {
      await client.query("UPDATE pm_runs SET lease_owner=NULL,lease_expires_at=NULL,updated_at=now() WHERE id=$1 AND tenant_id=$2 AND workspace_id=$3",
        [id, scope.tenantId, scope.workspaceId]);
    } else if (!unresolved) {
      await client.query(
        `UPDATE pm_runs SET status='paused',lease_owner=NULL,lease_expires_at=NULL,error_code='INTERRUPTED',
          error='原模型请求已完成用量对账；产物未发布，需显式恢复',updated_at=now()
         WHERE id=$1 AND tenant_id=$2 AND workspace_id=$3`, [id, scope.tenantId, scope.workspaceId]);
      await client.query(
        `UPDATE pm_tasks SET status='paused',error_code='INTERRUPTED',error='原模型请求已对账；需显式恢复',lease_owner=NULL
         WHERE run_id=$1 AND tenant_id=$2 AND workspace_id=$3 AND status='blocked' AND error_code='MODEL_USAGE_RECONCILIATION_REQUIRED'`,
        [id, scope.tenantId, scope.workspaceId]);
    }
    await this.journal(client, scope, id, "pm.run.recovered_metering", { taskId: taskId ?? null,
      accounting: aggregate, requiresUsageReconciliation: unresolved, requiresExplicitResume: !unresolved && !cancelled,
      retainedBusinessState: cancelled ? "cancelled" : unresolved ? "blocked" : "paused" }, { rule_impact: [], ...(delta && metering ? { model_trace: {
      model_id: metering.modelId, prompt_tokens: delta.promptTokens, completion_tokens: delta.completionTokens } } : {}) });
    return true;
  }

  private async retainFailureMetering(client: PoolClient, scope: PmScope, id: string, taskId: string | undefined,
    metering: FailureMetering | undefined, planning: { metered: number; attempt: number }): Promise<boolean> {
    let addMetering = metering !== undefined;
    if (taskId) {
      const task = await client.query<{ status: string; attempt: number; metered_attempt: number }>(
        "SELECT status,attempt,metered_attempt FROM pm_tasks WHERE run_id=$1 AND id=$2 AND tenant_id=$3 AND workspace_id=$4 FOR UPDATE", [id, taskId, scope.tenantId, scope.workspaceId]);
      if (!task.rows[0] || task.rows[0].status === "completed" || task.rows[0].metered_attempt >= task.rows[0].attempt) addMetering = false;
    } else if (planning.metered >= planning.attempt) addMetering = false;
    if (addMetering && metering) {
      assertNoSecrets(metering);
      if (metering.usage) await client.query(
        `UPDATE pm_runs SET prompt_tokens=prompt_tokens+$4,completion_tokens=completion_tokens+$5
         WHERE id=$1 AND tenant_id=$2 AND workspace_id=$3`, [id, scope.tenantId, scope.workspaceId, metering.usage.promptTokens, metering.usage.completionTokens]);
      if (taskId) await client.query(
        `UPDATE pm_tasks SET usage=CASE WHEN $5::jsonb IS NULL THEN usage ELSE jsonb_build_object('promptTokens',COALESCE((usage->>'promptTokens')::bigint,0)+($5::jsonb->>'promptTokens')::bigint,
          'completionTokens',COALESCE((usage->>'completionTokens')::bigint,0)+($5::jsonb->>'completionTokens')::bigint) END,
          model_id=$6,response_id=$7,adapter_receipt=$8::jsonb,metered_attempt=attempt,
          attempt_receipts=attempt_receipts||jsonb_build_array(jsonb_build_object('attempt',attempt,'usage',$5::jsonb,'modelId',$6::text,'receipt',$8::jsonb,'final',false))
         WHERE run_id=$1 AND id=$2 AND tenant_id=$3 AND workspace_id=$4`,
        [id, taskId, scope.tenantId, scope.workspaceId, metering.usage ? JSON.stringify(metering.usage) : null, metering.modelId, metering.responseId ?? null, JSON.stringify(metering.receipt ?? { final: false })]);
      else await client.query(
        `UPDATE pm_runs SET planning_receipt=$4::jsonb,planning_metered_attempt=planning_attempt,
          planning_receipts=planning_receipts||jsonb_build_array($4::jsonb) WHERE id=$1 AND tenant_id=$2 AND workspace_id=$3`,
        [id, scope.tenantId, scope.workspaceId, JSON.stringify({ ...metering, final: false })]);
    }
    return addMetering;
  }

  failRun(scope: PmScope, id: string, owner: string, status: "failed" | "blocked" | "paused", code: string, message: string,
    taskId?: string, impacts: RuleImpact[] = [], metering?: FailureMetering, verificationResults?: unknown,
    otherFailures: readonly PmTaskFailure[] = []): Promise<boolean> {
    const failures = [{ taskId, status, code, message, impacts, metering, verificationResults }, ...otherFailures];
    assertNoSecrets(failures);
    return this.tx(scope, async (client) => {
      const locked = await client.query<{ status: string; planning_attempt: number; planning_metered_attempt: number }>(
        `SELECT status,planning_attempt,planning_metered_attempt FROM pm_runs WHERE id=$1 AND tenant_id=$2 AND workspace_id=$3
          AND lease_owner=$4 AND (status IN ('planning','running','cancelled') OR
            (status='blocked' AND error_code='MODEL_USAGE_RECONCILIATION_REQUIRED' AND lease_expires_at IS NULL)) FOR UPDATE`, [id, scope.tenantId, scope.workspaceId, owner]);
      const previous = locked.rows[0];
      if (!previous) return false;
      const planning = { attempt: previous.planning_attempt, metered: previous.planning_metered_attempt };
      const cancelled = previous.status === "cancelled";
      const leaseActive = !cancelled && previous.status !== "blocked" && await hasActivePmRunLease(client, scope, id, owner);
      const incoming = new Map(failures.flatMap((failure) => failure.metering ? [[failure.taskId, failure.metering] as const] : []));
      const unresolved = failures.some((failure) => failure.code === "MODEL_USAGE_RECONCILIATION_REQUIRED")
        || await this.unsettledAccountingOn(client, scope, id, leaseActive ? incoming : undefined);
      if (previous.status === "blocked" || cancelled || !leaseActive || unresolved) {
        const detail = await this.detailOn(client, scope, id);
        const hasPhysicalAttempt = (failure: { taskId?: string }) => failure.taskId
          ? detail.tasks.find((task) => task.id === failure.taskId)?.attemptReceipts.some((row) => row.kind === "model-attempt")
          : detail.run.planningReceipts.some((row) => row.kind === "model-attempt");
        if (previous.status === "blocked" || (cancelled && failures.some(hasPhysicalAttempt)) || (!cancelled && !leaseActive)
          || (unresolved && !cancelled && (!metering || failures.some(hasPhysicalAttempt)))) {
          if (leaseActive) {
            // Preserve known fixture/adapter usage with no physical request ledger while the lease is valid.
            for (const failure of failures.filter((item) => !hasPhysicalAttempt(item))) {
              await this.retainFailureMetering(client, scope, id, failure.taskId, failure.metering, planning);
            }
          }
          if (!cancelled && previous.status !== "blocked") await this.pauseRecoveredOn(client, scope, id, unresolved);
          let retained = false;
          for (const failure of failures.filter(hasPhysicalAttempt)) {
            retained = await this.settleRecovered(client, scope, id, failure.taskId, failure.metering, cancelled) || retained;
          }
          return retained || (!cancelled && previous.status !== "blocked");
        }
        if (!cancelled && unresolved) {
          status = "blocked";
          code = "MODEL_USAGE_RECONCILIATION_REQUIRED";
        }
      }
      const meteredFailures = new Set<string | undefined>();
      for (const failure of failures) {
        if (await this.retainFailureMetering(client, scope, id, failure.taskId, failure.metering, planning)) meteredFailures.add(failure.taskId);
      }
      const addMetering = meteredFailures.has(taskId);
      if (cancelled) {
        // A late response can account for actual usage without reviving the run.
        await client.query("UPDATE pm_runs SET lease_owner=NULL,lease_expires_at=NULL,updated_at=now() WHERE id=$1 AND tenant_id=$2 AND workspace_id=$3", [id, scope.tenantId, scope.workspaceId]);
        await this.journal(client, scope, id, "pm.run.cancelled_metering", {
          taskId: taskId ?? null, knownFailureMetering: addMetering ? metering ?? null : null,
          ...(otherFailures.length ? { siblingTasks: otherFailures.map((item) => item.taskId) } : {}),
          budgetAuthority: "parent-physical-request-ledger", retainedTerminalStatus: "cancelled",
        }, { rule_impact: [], ...(addMetering && metering?.usage ? { model_trace: { model_id: metering.modelId,
          prompt_tokens: metering.usage.promptTokens, completion_tokens: metering.usage.completionTokens } } : {}) });
        return true;
      }
      const updated = await client.query(
        `UPDATE pm_runs SET status=$5,error_code=$6,error=$7,
          lease_owner=CASE WHEN $6='MODEL_USAGE_RECONCILIATION_REQUIRED' THEN lease_owner ELSE NULL END,lease_expires_at=NULL,
          verification=COALESCE($8::jsonb,verification),updated_at=now()
         WHERE id=$1 AND tenant_id=$2 AND workspace_id=$3 AND lease_owner=$4 AND status IN ('planning','running') RETURNING id`,
        [id, scope.tenantId, scope.workspaceId, owner, status, code, message.slice(0, 1000),
          verificationResults === undefined ? null : JSON.stringify({ checks: verificationResults, verifiedAt: new Date().toISOString() })]);
      if (!updated.rowCount) return false;
      for (const failure of failures) {
        if (!failure.taskId) continue;
        const primary = failure.taskId === taskId;
        await client.query(
          `UPDATE pm_tasks SET status=$5,error_code=$6,error=$7,fence_impacts=$8::jsonb,lease_owner=NULL,finished_at=now()
           WHERE run_id=$1 AND id=$2 AND tenant_id=$3 AND workspace_id=$4 AND status<>'completed'`,
          [id, failure.taskId, scope.tenantId, scope.workspaceId, primary ? status : failure.status,
            primary ? code : failure.code, failure.message.slice(0, 1000), JSON.stringify(failure.impacts)]);
      }
      await client.query(
        `UPDATE pm_tasks SET status=$4,error_code='RUN_STOPPED',error='父运行已停止，下游及未执行任务未产生回执',lease_owner=NULL
         WHERE run_id=$1 AND tenant_id=$2 AND workspace_id=$3 AND status IN ('pending','running')`, [id, scope.tenantId, scope.workspaceId, status === "paused" ? "paused" : "blocked"]);
      await this.journal(client, scope, id, `pm.run.${status}`, {
        code, message: message.slice(0, 1000), taskId: taskId ?? null,
        verificationResults: verificationResults ?? null,
        knownFailureMetering: addMetering ? metering ?? null : null, budgetAuthority: "parent-physical-request-ledger",
        ...(otherFailures.length ? { siblingFailures: otherFailures.map((item) => ({ taskId: item.taskId, code: item.code,
          knownFailureMetering: meteredFailures.has(item.taskId) ? item.metering ?? null : null })) } : {}),
      }, { rule_impact: impacts, ...(addMetering && metering?.usage ? { model_trace: { model_id: metering.modelId,
        prompt_tokens: metering.usage.promptTokens, completion_tokens: metering.usage.completionTokens } } : {}) });
      return true;
    });
  }

  finishRun(scope: PmScope, id: string, owner: string, checkResults: unknown): Promise<void> {
    assertNoSecrets(checkResults);
    if (!Array.isArray(checkResults) || checkResults.some((check) => !check || typeof check !== "object" || (check as { passed?: unknown }).passed !== true)) {
      throw new PmError("RUN_CHECK_FAILED", "最终检查缺少明确通过的回执，不能标记完成", 409);
    }
    return this.tx(scope, async (client) => {
      await this.lockOwned(client, scope, id, owner);
      const detail = await this.detailOn(client, scope, id);
      if (detail.tasks.length === 0 || detail.tasks.some((task) => task.status !== "completed")
        || detail.tasks.some((task) => !detail.artifacts.some((artifact) => artifact.taskId === task.id))) {
        throw new PmError("INCOMPLETE_DELIVERY", "仍有员工未交付已核验产物，不能标记完成", 409);
      }
      const finished = await client.query(
        `UPDATE pm_runs SET status='completed',lease_owner=NULL,lease_expires_at=NULL,error=NULL,error_code=NULL,verification=$4::jsonb,updated_at=now()
         WHERE id=$1 AND tenant_id=$2 AND workspace_id=$3 AND lease_expires_at>clock_timestamp()`,
        [id, scope.tenantId, scope.workspaceId, JSON.stringify({ checks: checkResults, verifiedAt: new Date().toISOString() })]);
      if (finished.rowCount !== 1) throw new PmError("RUN_LEASE_LOST", "完成任务时租约已失效", 409);
      await this.journal(client, scope, id, "pm.run.completed", { artifacts: detail.artifacts, checkResults }, {
        rule_impact: [], receipt: { synced: true, mode: "real", snapshot_uri: `workloom-pm://runs/${id}`, verified_at: new Date().toISOString() },
      });
    });
  }

  cancel(scope: PmScope, id: string, actor: string): Promise<PmRunDetail> {
    return this.tx(scope, async (client) => {
      // Serialize the terminal decision with finishRun/completeTask. Reading before
      // locking could observe running, wait for a successful finish, then cancel it.
      await client.query("SELECT id FROM pm_runs WHERE id=$1 AND tenant_id=$2 AND workspace_id=$3 FOR UPDATE", [id, scope.tenantId, scope.workspaceId]);
      const detail = await this.detailOn(client, scope, id);
      if (detail.run.status === "completed") throw new PmError("RUN_ALREADY_COMPLETED", "已完成任务不能取消；产物与回执继续保留", 409);
      if (detail.run.status === "cancelled") return detail;
      await client.query(
        `UPDATE pm_runs SET status='cancelled',lease_expires_at=NULL,error_code='CANCELLED',error='用户已取消',updated_at=now()
         WHERE id=$1 AND tenant_id=$2 AND workspace_id=$3`, [id, scope.tenantId, scope.workspaceId]);
      await client.query(
        `UPDATE pm_tasks SET status='cancelled',lease_owner=NULL,error_code='CANCELLED',error='用户已取消'
         WHERE run_id=$1 AND tenant_id=$2 AND workspace_id=$3 AND status NOT IN ('completed','failed')`, [id, scope.tenantId, scope.workspaceId]);
      await this.journal(client, scope, id, "pm.run.cancelled", { cancelledBy: actor, retainedArtifacts: detail.artifacts.length });
      return this.detailOn(client, scope, id);
    });
  }

  private async pauseRecoveredOn(client: PoolClient, scope: PmScope, id: string, unresolved: boolean): Promise<void> {
    // Null expiry and blocked status preserve only the previous owner's accounting authority.
    const status = unresolved ? "blocked" : "paused";
    const code = unresolved ? "MODEL_USAGE_RECONCILIATION_REQUIRED" : "INTERRUPTED";
    await client.query(
      `UPDATE pm_runs SET status=$4,lease_owner=CASE WHEN $5 THEN lease_owner ELSE NULL END,lease_expires_at=NULL,
        error_code=$6,error=$7,updated_at=now() WHERE id=$1 AND tenant_id=$2 AND workspace_id=$3`,
      [id, scope.tenantId, scope.workspaceId, status, unresolved, code, unresolved
        ? "原模型请求仍须完成终态和用量对账，已冻结重复派发"
        : "执行进程中断且租约已过期，已完成产物保留；需显式恢复并重新校验摘要"]);
    await client.query(
      `UPDATE pm_tasks SET status=$4,lease_owner=NULL,error_code=$5,error='进程中断；未取得完整产物与计量回执'
        WHERE run_id=$1 AND tenant_id=$2 AND workspace_id=$3 AND status='running'`,
      [id, scope.tenantId, scope.workspaceId, status, code]);
    await this.journal(client, scope, id, `pm.run.${status}`,
      { code, requiresExplicitResume: !unresolved, requiresUsageReconciliation: unresolved });
  }

  recoverExpired(scope: PmScope): Promise<number> {
    return this.tx(scope, async (client) => {
      const stale = await client.query<{ id: string }>(
        `SELECT id FROM pm_runs WHERE tenant_id=$1 AND workspace_id=$2 AND status IN ('planning','running')
          AND lease_expires_at<=clock_timestamp() ORDER BY lease_expires_at,id FOR UPDATE SKIP LOCKED`,
        [scope.tenantId, scope.workspaceId]);
      for (const { id } of stale.rows) {
        const unresolved = requiresPmUsageReconciliation(await this.detailOn(client, scope, id))
          || await this.unsettledAccountingOn(client, scope, id);
        await this.pauseRecoveredOn(client, scope, id, unresolved);
      }
      return stale.rowCount ?? 0;
    });
  }
}
