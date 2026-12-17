import {
  type DecisionRef,
  type EventEnvelope,
  loopTerminalOutcome,
  type RunStatus,
  type RunView,
} from "@devchestra/core";
import { nodeAtPath } from "@devchestra/schema";
import { Info, LockKeyhole, TriangleAlert } from "lucide-react";
import { classifyError } from "../api/client.js";
import { useExecutionDetail } from "../api/hooks.js";
import type { AttemptView, ExecutionDetailResponse, RunSummary } from "../api/types.js";
import { DecisionResultView } from "../ui/DecisionResult.js";
import { formatCost, formatDuration, formatTime, formatTokens, shortSha } from "../ui/format.js";
import { JsonView } from "../ui/JsonView.js";
import { StatusPill, statusLabel } from "../ui/StatusPill.js";
import { InlineError } from "../ui/states.js";
import { useDelayedFlag } from "../ui/useDelayedFlag.js";
import { ApprovalPanel } from "./ApprovalPanel.js";
import { BatchItemResults } from "./BatchItemResults.js";
import { type DerivedAttempt, deriveDetail } from "./deriveDetail.js";
import type { WorkflowSnapshot } from "./RunCanvas.js";
import { isUnresolvedExecution, unresolvedSummary } from "./staleExecution.js";

/** Redacted CLI stderr saved on the node error (engine bounds it to 2 KiB). */
function errorDiagnostic(details: unknown): string | null {
  if (details !== null && typeof details === "object") {
    const stderr = (details as Record<string, unknown>).stderr;
    if (typeof stderr === "string") {
      const trimmed = stderr.trim();
      if (trimmed !== "") {
        return trimmed.length <= 2000 ? trimmed : `${trimmed.slice(0, 2000)}…[truncated]`;
      }
    }
  }
  return null;
}

export interface McpToolsSummary {
  shell: boolean | null;
  servers: { name: string; scope: string }[];
}

/** Compact Tools summary from resolved agent input (`tools: { shell, servers }`). Names and scopes only. */
export function extractMcpTools(data: unknown): McpToolsSummary | null {
  if (typeof data !== "object" || data === null) return null;
  const mcp = (data as Record<string, unknown>).tools;
  if (typeof mcp !== "object" || mcp === null) return null;
  const record = mcp as Record<string, unknown>;
  if (record.shell === undefined && !Array.isArray(record.servers)) return null;
  const shell = typeof record.shell === "boolean" ? record.shell : null;
  const servers = (Array.isArray(record.servers) ? record.servers : []).flatMap((entry) => {
    if (typeof entry !== "object" || entry === null) return [];
    const { name, scope } = entry as Record<string, unknown>;
    return typeof name === "string" && typeof scope === "string" ? [{ name, scope }] : [];
  });
  return { shell, servers };
}

export function ToolsLine({ data }: { data: unknown }) {
  const tools = extractMcpTools(data);
  if (tools === null) return null;
  return (
    <p className="faint" data-testid="detail-tools" style={{ fontSize: 12 }}>
      Tools: Shell {tools.shell === true ? "on" : tools.shell === false ? "off" : "default"}
      {tools.servers.map((server) => (
        <span key={`${server.scope}:${server.name}`} className="chip" style={{ marginLeft: 6 }}>
          {server.name} · {server.scope}
        </span>
      ))}
    </p>
  );
}

function execFor(view: RunView, path: string): RunView["executions"][string] | undefined {
  const direct = view.executions[path];
  if (direct !== undefined) return direct;
  for (const [key, exec] of Object.entries(view.executions)) {
    if (key.endsWith(`/${path}`)) return exec;
  }
  return undefined;
}

function LoopDetail({
  path,
  exec,
  view,
  snapshot,
  onSelectPath,
}: {
  path: string;
  exec: NonNullable<RunView["executions"][string]>;
  view: RunView;
  snapshot: WorkflowSnapshot | null;
  onSelectPath?: ((next: string) => void) | undefined;
}) {
  const loop = exec.loop;
  if (!loop) return null;
  const snapshotMax = (() => {
    if (!snapshot) return null;
    const controller = snapshot.graph.nodes.find((n) => n.id === path) as
      | { maxIterations?: unknown }
      | undefined;
    return typeof controller?.maxIterations === "number" ? controller.maxIterations : null;
  })();
  // The store advances iteration past the limit after a final false decision
  // (E_LOOP_LIMIT fails before the next dispatch). Clamp the presented round so
  // a failed limit reads as the completed round, never "round 3 of 2".
  const completedRounds = loop.rounds.length;
  const shownIteration =
    snapshotMax === null ? loop.iteration : Math.min(loop.iteration, snapshotMax);
  // Explicit durable outcome: an exhausted loop that routed downstream. The
  // overflow inference remains only for unwired/legacy limit failures.
  const terminalOutcome = loopTerminalOutcome(loop);
  const exhausted = terminalOutcome === "iteration_limit";
  const atLimit = !exhausted && snapshotMax !== null && loop.iteration > snapshotMax;
  const bodyIds = (() => {
    if (!snapshot) return [];
    const controller = snapshot.graph.nodes.find((n) => n.id === path);
    const body = (controller as { body?: { nodes?: { id: string }[] } } | undefined)?.body;
    if (!body || !Array.isArray(body.nodes)) return [];
    return body.nodes.map((n) => n.id);
  })();
  // Live route: while a round is executing, no decision exists yet, so history
  // has no links. Prefer actual current-round executions with statuses.
  const currentChildren = Object.entries(view.executions)
    .filter(([p]) => p.startsWith(`${path}#${loop.iteration}/`))
    .map(([p, e]) => ({ path: p, nodeId: e.nodeId, status: e.status }))
    .sort((a, b) => a.path.localeCompare(b.path));
  return (
    <div className="note loop-detail" data-testid="detail-loop">
      <div className="row wrap" style={{ gap: 6 }}>
        <span className="pill">Loop</span>
        <span className="faint mono" data-testid="detail-loop-iteration">
          iteration {shownIteration}
        </span>
        <span className="faint mono">{completedRounds} rounds</span>
        {terminalOutcome === "condition_met" ? (
          <span className="chip green" data-testid="detail-loop-outcome">
            success · condition met
          </span>
        ) : null}
        {exhausted ? (
          <span className="chip amber" data-testid="detail-loop-outcome">
            exhausted · iteration limit reached
          </span>
        ) : null}
        {atLimit ? (
          <span className="chip amber" data-testid="detail-loop-limit">
            at iteration limit
          </span>
        ) : null}
      </div>
      <h3 className="detail-heading">State</h3>
      <JsonView value={loop.state} testId="detail-loop-state" label="Loop state" />
      <h3 className="detail-heading">Parent</h3>
      <JsonView value={loop.parent} testId="detail-loop-parent" label="Parent" />
      <h3 className="detail-heading">Current round</h3>
      <div data-testid="detail-loop-current">
        <div className="row wrap" style={{ gap: 6 }}>
          <span className="mono">#{shownIteration}</span>
          {currentChildren.length === 0 ? (
            <span className="faint">No child executions yet for this round.</span>
          ) : (
            currentChildren.map((child) => (
              <button
                key={child.path}
                type="button"
                className="btn sm"
                data-testid={`detail-loop-current-${child.nodeId}`}
                title={`${child.path} · ${child.status}`}
                onClick={() => onSelectPath?.(child.path)}
              >
                {child.nodeId} · {child.status}
              </button>
            ))
          )}
        </div>
      </div>
      <h3 className="detail-heading">History</h3>
      {loop.rounds.length === 0 ? (
        <p className="faint">No rounds decided yet.</p>
      ) : (
        <div className="col" style={{ gap: 6 }}>
          {loop.rounds.map((round) => (
            <div
              key={round.iteration}
              className="note"
              data-testid={`detail-loop-round-${round.iteration}`}
            >
              <div className="row wrap" style={{ gap: 6 }}>
                <span className="mono">#{round.iteration}</span>
                <span
                  className={`chip${round.done ? " green" : round.outcome === "iteration_limit" ? " amber" : ""}`}
                >
                  {round.done
                    ? "done"
                    : round.outcome === "iteration_limit"
                      ? "exhausted"
                      : "continue"}
                </span>
                {bodyIds.length > 0 && onSelectPath ? (
                  <span className="row wrap" style={{ gap: 4 }}>
                    {bodyIds.map((id) => {
                      const child = `${path}#${round.iteration}/${id}`;
                      return (
                        <button
                          key={child}
                          type="button"
                          className="btn sm"
                          data-testid={`detail-loop-child-${round.iteration}-${id}`}
                          onClick={() => onSelectPath(child)}
                        >
                          {id}
                        </button>
                      );
                    })}
                  </span>
                ) : null}
              </div>
              <JsonView value={round.result} testId={`detail-loop-result-${round.iteration}`} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function AttemptList({ attempts }: { attempts: (AttemptView | DerivedAttempt)[] }) {
  if (attempts.length === 0) {
    return <p className="faint">No attempts recorded.</p>;
  }
  return (
    <div>
      {attempts.map((attempt) => {
        const derived = "errors" in attempt ? attempt : null;
        return (
          <div className="attempt" key={`${attempt.attempt}-${attempt.generation}`}>
            <span className="mono faint">#{attempt.attempt}</span>
            <div className="grow">
              <div className="row wrap" style={{ gap: 6 }}>
                <span>{attempt.mode === "resume" ? "Resumed session" : "Fresh session"}</span>
                {attempt.cli ? <span className="chip">{attempt.cli}</span> : null}
                {attempt.sessionId ? <span className="mono faint">{attempt.sessionId}</span> : null}
                {attempt.stopReason ? (
                  <span className="faint">
                    stopped: {attempt.stopReason}
                    {attempt.exitCode === null ? "" : ` (exit ${attempt.exitCode})`}
                  </span>
                ) : null}
              </div>
              {derived?.errors.map((error) => (
                <div
                  key={`${attempt.attempt}-${attempt.generation}-${error}`}
                  className="faint"
                  style={{ fontSize: 12 }}
                >
                  {error}
                </div>
              ))}
              <div className="faint" style={{ fontSize: 11.5 }}>
                generation {attempt.generation}
                {attempt.startedAt ? ` · ${formatTime(attempt.startedAt)}` : ""}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

function ReplayDetail({
  events,
  path,
  view,
}: {
  events: EventEnvelope[];
  path: string;
  view: RunView;
}) {
  const derived = deriveDetail(events, path, view.lastEventId);
  return (
    <>
      <div className="note accent" data-testid="replay-detail-unavailable">
        <LockKeyhole size={15} aria-hidden="true" />
        <span>
          Latest execution details, transcripts and process data are unavailable in replay. Facts
          below are derived from events up to #{view.lastEventId}.
        </span>
      </div>
      <h3 className="detail-heading">Attempts</h3>
      <AttemptList attempts={derived.attempts} />
      <h3 className="detail-heading">Input</h3>
      {derived.input === null ? (
        <p className="faint">Input content is not present in the event log for this attempt.</p>
      ) : (
        <>
          <div className="json-meta">
            hash {derived.input.inputsHash || "—"} · event #{derived.input.eventId}
          </div>
          {derived.input.inputs === null ? (
            <p className="faint">The event recorded an input hash but not the input value.</p>
          ) : (
            <>
              <ToolsLine data={derived.input.inputs} />
              <JsonView value={derived.input.inputs} testId="detail-output" />
            </>
          )}
        </>
      )}
      <h3 className="detail-heading">Output</h3>
      {derived.output === null ? (
        <p className="faint">No output event yet at this position.</p>
      ) : (
        <div className="note" data-testid="detail-output">
          <Info size={15} aria-hidden="true" />
          <span>
            Output content is unavailable in replay. Recorded output{" "}
            <span className="mono">{derived.output.outputId || "—"}</span>, hash{" "}
            <span className="mono">{derived.output.outputHash || "—"}</span>. Validated at event{" "}
            {derived.output.validatedEventId ?? "—"}, recorded at{" "}
            {derived.output.recordedEventId ?? "—"}.
          </span>
        </div>
      )}
      {derived.process ? (
        <>
          <h3 className="detail-heading">Process</h3>
          <dl className="kv">
            <dt>PID</dt>
            <dd className="mono">{derived.process.pid}</dd>
            <dt>Binary</dt>
            <dd className="mono">{derived.process.binary}</dd>
            <dt>CWD</dt>
            <dd className="mono">{derived.process.cwd}</dd>
            <dt>Started</dt>
            <dd>{formatTime(derived.process.startedAt)}</dd>
            <dt>Stopped</dt>
            <dd>{derived.process.stoppedAt ? formatTime(derived.process.stoppedAt) : "—"}</dd>
          </dl>
        </>
      ) : null}
      {derived.workspace ? (
        <>
          <h3 className="detail-heading">Workspace</h3>
          <dl className="kv">
            <dt>Mode</dt>
            <dd>{derived.workspace.mode ?? "—"}</dd>
            <dt>Directory</dt>
            <dd className="mono">{derived.workspace.dir}</dd>
            <dt>Branch</dt>
            <dd className="mono">{derived.workspace.branch ?? "—"}</dd>
            <dt>Commit</dt>
            <dd className="mono">{shortSha(derived.workspace.commitSha)}</dd>
          </dl>
        </>
      ) : null}
      <h3 className="detail-heading">Provenance</h3>
      <dl className="kv">
        <dt>As of event</dt>
        <dd className="mono">#{view.lastEventId}</dd>
        <dt>Status history</dt>
        <dd>
          {derived.statusEvents.length === 0
            ? "—"
            : derived.statusEvents
                .map((item) => `${item.from} → ${item.to} (#${item.eventId})`)
                .join(", ")}
        </dd>
      </dl>
    </>
  );
}

function DecisionSection({
  decision,
  tokensIn,
  tokensOut,
}: {
  decision: DecisionRef;
  tokensIn: number;
  tokensOut: number;
}) {
  return (
    <>
      <h3 className="detail-heading">Decision</h3>
      <DecisionResultView
        output={decision.output}
        routing={decision.routing}
        usage={{ inputTokens: tokensIn, outputTokens: tokensOut }}
        testIdPrefix="detail-decision"
      />
    </>
  );
}

/**
 * Execution status with honest stale-state presentation: when the run is
 * already terminal but the execution still reports live work, the animated
 * pill is replaced by an explicit warning. Raw attempts/input/output below
 * are always preserved untouched.
 */
export function ExecutionStatus({
  runStatus,
  execStatus,
  testId,
}: {
  runStatus: RunStatus;
  execStatus: string;
  testId?: string;
}) {
  if (isUnresolvedExecution(runStatus, execStatus)) {
    return (
      <span className="row" style={{ gap: 6 }}>
        <span className="pill amber" {...(testId === undefined ? {} : { "data-testid": testId })}>
          <TriangleAlert size={12} aria-hidden="true" />
          <span>State unresolved</span>
        </span>
        <span className="faint">reported {statusLabel(execStatus)}</span>
      </span>
    );
  }
  return <StatusPill status={execStatus} {...(testId === undefined ? {} : { testId })} />;
}

function LiveDetail({
  data,
  path,
  runStatus,
}: {
  data: ExecutionDetailResponse;
  path: string;
  runStatus: RunStatus;
}) {
  const { execution, attempts, input, output, usage, process, workspace } = data;
  const unresolved = isUnresolvedExecution(runStatus, execution.status);
  return (
    <>
      {unresolved ? (
        <div className="note amber" data-testid="detail-unresolved-note">
          <TriangleAlert size={15} aria-hidden="true" />
          <span>
            <b>State unresolved — {unresolvedSummary(runStatus, execution.status)}.</b> No terminal
            event was recorded for this execution, a historical data gap. The attempts, input,
            output and process figures below are the preserved raw evidence.
          </span>
        </div>
      ) : null}
      <dl className="kv">
        <dt>Status</dt>
        <dd>
          <ExecutionStatus
            runStatus={runStatus}
            execStatus={execution.status}
            testId="detail-exec-status"
          />
        </dd>
        <dt>Kind</dt>
        <dd>{execution.kind ?? "—"}</dd>
        <dt>Attempt</dt>
        <dd>
          {execution.attempt} · generation {execution.generation}
        </dd>
        <dt>CLI</dt>
        <dd>{execution.cli ?? "—"}</dd>
        <dt>Model</dt>
        <dd>{execution.model ?? "—"}</dd>
        <dt>Validation</dt>
        <dd>
          {execution.validationAttempts} of {execution.validationLimit}
          {execution.crashAttempts > 0 ? ` · ${execution.crashAttempts} crash retries` : ""}
        </dd>
        <dt>Started</dt>
        <dd>{formatTime(execution.startedAt)}</dd>
        <dt>Ended</dt>
        <dd>{formatTime(execution.endedAt)}</dd>
        <dt>Usage</dt>
        <dd>
          {formatTokens(usage.tokensIn)} in · {formatTokens(usage.tokensOut)} out ·{" "}
          {formatCost(usage.costUsd)} ({usage.costSource})
        </dd>
        <dt>Last event</dt>
        <dd className="mono">#{execution.lastEventId}</dd>
      </dl>
      {execution.errorMessage ? (
        <InlineError message={`${execution.errorCode ?? "Error"}: ${execution.errorMessage}`} />
      ) : null}
      <h3 className="detail-heading">Attempts</h3>
      <AttemptList attempts={attempts} />
      <h3 className="detail-heading">Input</h3>
      {input === null ? (
        <p className="faint">No resolved input is available for this execution.</p>
      ) : (
        <>
          <div className="json-meta" title={input.hash || undefined}>
            {input.bytes} bytes · hash {shortSha(input.hash)}
            {input.truncated ? " · preview truncated" : ""}
          </div>
          {input.data === null ? (
            <p className="faint">Input content was not inlined (over 64 KiB).</p>
          ) : (
            <>
              <ToolsLine data={input.data} />
              <JsonView value={input.data} testId="detail-input" label="Input" />
            </>
          )}
        </>
      )}
      <h3 className="detail-heading">Output</h3>
      {output === null ? (
        <p className="faint">No accepted output yet.</p>
      ) : (
        <>
          <div className="json-meta" title={`output ${output.id} · hash ${output.hash}`}>
            {output.bytes} bytes · hash {shortSha(output.hash)}
            {output.truncated ? " · preview truncated" : ""}
          </div>
          {output.data === null ? (
            <p className="faint">Output content was not inlined (over 64 KiB).</p>
          ) : (
            <JsonView value={output.data} testId="detail-output" label="Output" />
          )}
        </>
      )}
      {process ? (
        <>
          <h3 className="detail-heading">Process</h3>
          <dl className="kv">
            <dt>PID</dt>
            <dd className="mono">{process.pid}</dd>
            <dt>Binary</dt>
            <dd className="mono">{process.binary}</dd>
            <dt>CWD</dt>
            <dd className="mono">{process.cwd}</dd>
            <dt>Started</dt>
            <dd>{formatTime(process.startedAt)}</dd>
            <dt>Stopped</dt>
            <dd>
              {process.stoppedAt === null ? "—" : formatTime(process.stoppedAt)}
              {process.stopReason ? ` · ${process.stopReason}` : ""}
              {process.exitCode === null ? "" : ` · exit ${process.exitCode}`}
            </dd>
          </dl>
        </>
      ) : null}
      {workspace ? (
        <>
          <h3 className="detail-heading">Workspace</h3>
          <dl className="kv">
            <dt>Directory</dt>
            <dd className="mono">{workspace.dir || "—"}</dd>
            <dt>Branch</dt>
            <dd className="mono">{workspace.branch ?? "—"}</dd>
            <dt>Base</dt>
            <dd className="mono">{shortSha(workspace.baseSha)}</dd>
            <dt>Commit</dt>
            <dd className="mono">{shortSha(workspace.commitSha)}</dd>
            <dt>Changes</dt>
            <dd>
              {workspace.filesChanged === null
                ? "—"
                : `${workspace.filesChanged} files, +${workspace.insertions ?? 0} −${workspace.deletions ?? 0}`}
            </dd>
          </dl>
        </>
      ) : null}
      <h3 className="detail-heading">Provenance</h3>
      <dl className="kv">
        <dt>Path</dt>
        <dd className="mono">{path}</dd>
        <dt>Session</dt>
        <dd className="mono">{execution.sessionId ?? "—"}</dd>
        <dt>Session CWD</dt>
        <dd className="mono">{execution.sessionCwd ?? "—"}</dd>
        <dt>Input hash</dt>
        <dd className="mono">{input?.hash ?? "—"}</dd>
        <dt>Output id</dt>
        <dd className="mono">{execution.outputId ?? "—"}</dd>
      </dl>
    </>
  );
}

export function RunSummaryPanel({
  run,
  view,
  isReplay,
}: {
  run: RunSummary | null;
  view: RunView;
  isReplay: boolean;
}) {
  return (
    <>
      {isReplay ? (
        <div className="note accent" data-testid="replay-detail-unavailable">
          <LockKeyhole size={15} aria-hidden="true" />
          <span>
            Viewing the run at event #{view.lastEventId}. Latest run details and results are not
            shown here.
          </span>
        </div>
      ) : null}
      {/* Status, run number, workflow, cost, tokens and timing live in the run header. */}
      <dl className="kv">
        <dt>Created</dt>
        <dd>{formatTime(run?.createdAt)}</dd>
        {view.pausedMs > 0 || view.pauseReason !== null ? (
          <>
            <dt>Paused</dt>
            <dd>
              {formatDuration(view.pausedMs)}
              {view.pauseReason ? ` · ${view.pauseReason}` : ""}
            </dd>
          </>
        ) : null}
        <dt>Last event</dt>
        <dd className="mono">#{view.lastEventId}</dd>
      </dl>
      {run?.sourceBindingId !== null && run?.sourceBindingId !== undefined ? (
        <section aria-label="Workflow source provenance" data-testid="run-source-provenance">
          <h3 className="detail-heading">Workflow source</h3>
          <dl className="kv">
            <dt>Source</dt>
            <dd>
              {run.sourceAlias ?? "External source"}{" "}
              <span className="faint mono">{run.sourceBindingId}</span>
            </dd>
            {run.workflowSourceId !== null && run.workflowSourceId !== undefined ? (
              <>
                <dt>Source ID</dt>
                <dd className="mono">{run.workflowSourceId}</dd>
              </>
            ) : null}
            {run.workflowRelativePath !== null && run.workflowRelativePath !== undefined ? (
              <>
                <dt>Workflow file</dt>
                <dd className="mono">{run.workflowRelativePath}</dd>
              </>
            ) : null}
            {run.sourceSnapshotId !== null && run.sourceSnapshotId !== undefined ? (
              <>
                <dt>Execution revision</dt>
                <dd className="mono" title={run.sourceSnapshotId}>
                  {run.sourceSnapshotId}
                </dd>
              </>
            ) : null}
            {run.sourceBundleDigest !== null && run.sourceBundleDigest !== undefined ? (
              <>
                <dt>Bundle digest</dt>
                <dd className="mono" title={run.sourceBundleDigest}>
                  {run.sourceBundleDigest}
                </dd>
              </>
            ) : null}
          </dl>
          <p className="faint">
            Historical provenance stays attached even after the source is renamed, detached or
            removed.
          </p>
        </section>
      ) : null}
      {view.pauseDetail ? (
        <div className="note amber">
          <Info size={15} aria-hidden="true" />
          <span>{view.pauseDetail}</span>
        </div>
      ) : null}
      {view.errors.length > 0 ? (
        <>
          <h3 className="detail-heading">Errors</h3>
          <div className="col">
            {view.errors.slice(-5).map((error) => {
              const diagnostic = errorDiagnostic(error.details);
              return (
                <div key={error.eventId} className="note red">
                  <span className="mono">#{error.eventId}</span>
                  <span>
                    {error.code}: {error.message}
                  </span>
                  {diagnostic === null ? null : (
                    <pre
                      className="mono"
                      data-testid="run-error-stderr"
                      style={{
                        whiteSpace: "pre-wrap",
                        wordBreak: "break-word",
                        margin: "4px 0 0",
                        fontSize: 12,
                      }}
                    >
                      {diagnostic}
                    </pre>
                  )}
                </div>
              );
            })}
          </div>
        </>
      ) : null}
      <div className="note">
        <Info size={15} aria-hidden="true" />
        <span>Select a node to inspect attempts, input, output, workspace and provenance.</span>
      </div>
    </>
  );
}

export function DetailPanel({
  run,
  runId,
  path,
  nodeLabel,
  view,
  events,
  isReplay,
  snapshot,
  onSelectPath,
}: {
  run: RunSummary | null;
  runId: string;
  path: string | null;
  nodeLabel: string | null;
  view: RunView;
  events: EventEnvelope[];
  isReplay: boolean;
  snapshot?: WorkflowSnapshot | null;
  onSelectPath?: (next: string) => void;
}) {
  const execution = useExecutionDetail(runId, path, !isReplay && path !== null);
  const slowLoad = useDelayedFlag(execution.isPending && !isReplay && path !== null, 4_000);
  if (path === null) {
    return <RunSummaryPanel run={run} view={view} isReplay={isReplay} />;
  }
  const exec = execFor(view, path);
  const status = exec?.status ?? "pending";
  const snapshotNode = (() => {
    if (!snapshot) return null;
    try {
      const found = nodeAtPath(snapshot.graph as never, path);
      if (found) return found as unknown as { id: string; type: string };
    } catch {
      // fall through to top-level lookup
    }
    return snapshot.graph.nodes.find((n) => n.id === path) ?? null;
  })();
  const isApproval =
    exec?.kind === "approval" || snapshotNode?.type === "approval" || status === "waiting_approval";
  if (isApproval && snapshot) {
    return (
      <>
        <div className="panel-title">
          <div className="grow">
            <div className="name">{nodeLabel ?? exec?.nodeId ?? path}</div>
            <div className="faint mono" style={{ fontSize: 11.5 }}>
              {path}
            </div>
          </div>
          <ExecutionStatus runStatus={view.status} execStatus={status} testId="detail-status" />
        </div>
        <ApprovalPanel
          runId={runId}
          path={path}
          snapshot={snapshot}
          view={view}
          isReplay={isReplay}
        />
        {/* Keep provenance below decision for audit */}
        {isReplay ? (
          <ReplayDetail events={events} path={path} view={view} />
        ) : execution.data ? (
          <LiveDetail data={execution.data} path={path} runStatus={view.status} />
        ) : null}
      </>
    );
  }
  return (
    <>
      <div className="panel-title">
        <div className="grow">
          <div className="name">{nodeLabel ?? exec?.nodeId ?? path}</div>
          <div className="faint mono" style={{ fontSize: 11.5 }}>
            {path}
          </div>
        </div>
        <ExecutionStatus runStatus={view.status} execStatus={status} testId="detail-status" />
      </div>
      {exec?.decision ? (
        <DecisionSection
          decision={exec.decision}
          tokensIn={exec.tokensIn}
          tokensOut={exec.tokensOut}
        />
      ) : null}
      {exec?.workflow ? (
        <section className="col" data-testid="detail-workflow">
          <h3>Child workflow</h3>
          <span className="faint">
            {exec.workflow.workflowId} · {exec.workflow.status ?? "waiting"}
          </span>
          {exec.workflow.childRunId && run ? (
            <a
              className="mono"
              href={`/p/${encodeURIComponent(run.projectId)}/r/${encodeURIComponent(exec.workflow.childRunId)}`}
            >
              Open child run
            </a>
          ) : null}
        </section>
      ) : null}
      {exec?.foreach ? (
        <section className="col" data-testid="detail-foreach">
          <h3>For each · sequential</h3>
          <p>
            {exec.foreach.processed} of {exec.foreach.total} items processed
          </p>
          <p className="faint">
            {exec.foreach.succeeded} succeeded · {exec.foreach.failed} failed ·{" "}
            {exec.foreach.rejected} rejected
          </p>
          <progress
            aria-label="Batch progress"
            value={exec.foreach.processed}
            max={Math.max(exec.foreach.total, 1)}
          />
          {exec.foreach.resultsRef ? (
            <p className="faint mono">Results reference: {exec.foreach.resultsRef}</p>
          ) : null}
          {exec.foreach.sourceId ? (
            <BatchItemResults
              key={`${runId}:${exec.foreach.sourceId}`}
              runId={runId}
              sourceId={exec.foreach.sourceId}
              processed={exec.foreach.processed}
              isReplay={isReplay}
            />
          ) : null}
          <h4>Recent item steps</h4>
          {Object.entries(view.executions)
            .filter(([childPath]) => childPath.startsWith(`${path}[`))
            .slice(-30)
            .map(([childPath, child]) => (
              <button
                key={childPath}
                type="button"
                className="btn ghost sm"
                onClick={() => onSelectPath?.(childPath)}
                disabled={!onSelectPath}
              >
                <span className="mono">{childPath}</span> · {child.status}
              </button>
            ))}
        </section>
      ) : null}
      {exec?.loop ? (
        <LoopDetail
          path={path}
          exec={exec}
          view={view}
          snapshot={snapshot ?? null}
          onSelectPath={onSelectPath}
        />
      ) : null}
      {isReplay ? (
        <ReplayDetail events={events} path={path} view={view} />
      ) : execution.isPending && slowLoad ? (
        <div className="note" role="status" data-testid="detail-slow">
          <Info size={15} aria-hidden="true" />
          <span>Still loading this step. The request has not returned.</span>
          <span className="sp" />
          <button
            type="button"
            className="btn sm"
            data-testid="detail-retry"
            onClick={() => void execution.refetch()}
          >
            Retry
          </button>
        </div>
      ) : execution.isPending ? (
        <div className="col" aria-busy="true">
          <span className="sr-only">Loading this step</span>
          <div className="skeleton" style={{ width: "70%" }} />
          <div className="skeleton" style={{ width: "100%" }} />
          <div className="skeleton" style={{ width: "84%" }} />
        </div>
      ) : execution.error ? (
        <InlineError message={classifyError(execution.error).message} />
      ) : execution.data ? (
        <LiveDetail data={execution.data} path={path} runStatus={view.status} />
      ) : null}
    </>
  );
}
