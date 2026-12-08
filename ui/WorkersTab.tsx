import { useState } from "react";
import { toast } from "sonner";
import {
  experimental_Icon as HostIcon,
  experimental_showErrorToast,
  experimental_useRpcMutation,
  useBbNavigate,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { skillCribRpc, type WorkerStatsDto } from "../src/rpc-contract.js";
import { Badge, EmptyCard } from "./primitives.js";

interface PingOutcome {
  ok: boolean;
  latencyMs: number | null;
  error: string | null;
}

export function WorkersTab({
  workers,
  primaryHostId,
  settings,
  onRefresh,
  isFetching,
}: {
  workers: readonly WorkerStatsDto[];
  primaryHostId: string | null;
  settings: {
    command: string;
    packageSpec: string;
    requestTimeoutMs: number;
    startupTimeoutMs: number;
    workerIdleTtlMs: number;
    maxWorkers: number;
    stateHome: string;
    driftCheckEnabled: boolean;
    driftCheckIntervalHours: number;
    driftCheckNotify: boolean;
    driftCheckTimeoutMs: number;
  };
  onRefresh: () => void;
  isFetching: boolean;
}) {
  const rpc = useRpc<typeof skillCribRpc>();
  const navigate = useBbNavigate();
  const restartMutation = experimental_useRpcMutation({
    contract: skillCribRpc,
    method: "workers_restart",
  });

  const [pinging, setPinging] = useState(false);
  const [pings, setPings] = useState<Record<string, PingOutcome>>({});
  const [expandedStderr, setExpandedStderr] = useState<Record<string, boolean>>({});

  async function handlePingAll() {
    setPinging(true);
    try {
      const res = await rpc.call("workers_ping", {});
      const next: Record<string, PingOutcome> = {};
      for (const item of res.results) {
        next[item.profileKey] = {
          ok: item.ok,
          latencyMs: item.latencyMs,
          error: item.error,
        };
      }
      setPings(next);
      const okCount = res.results.filter((r) => r.ok).length;
      if (res.results.length === 0) {
        toast.info("No active pooled workers to ping.");
      } else {
        toast.success(`Pinged ${res.results.length} worker(s): ${okCount} healthy.`);
      }
    } catch (error) {
      experimental_showErrorToast({
        error,
        fallbackMessage: "Failed to ping pooled workers",
      });
    } finally {
      setPinging(false);
    }
  }

  async function handleRestart(libraryId?: string) {
    try {
      const res = await restartMutation.mutate({ libraryId: libraryId ?? null });
      toast.success(
        libraryId
          ? `Restarted ${res.closedWorkers} worker(s) for ${libraryId}`
          : `Restarted ${res.closedWorkers} active worker(s)`,
      );
      setPings({});
    } catch (error) {
      experimental_showErrorToast({
        error,
        fallbackMessage: "Failed to restart workers",
      });
    }
  }

  return (
    <div className="sc-stack">
      {/* Runtime settings summary */}
      <div className="sc-card">
        <div className="sc-card-head">
          <div className="sc-stack" style={{ gap: 2 }}>
            <h3 className="sc-card-title">Runtime settings</h3>
            <span className="sc-subtle">
              Edit runner command, uvx package spec, timeouts, and pool limits in BB plugin settings.
            </span>
          </div>
          <button
            type="button"
            className="sc-btn"
            onClick={() => navigate.experimental_toSettings()}
          >
            <HostIcon name="Settings" className="w-3.5 h-3.5" />
            Open plugin settings
          </button>
        </div>

        <div className="sc-kv">
          <span className="sc-kv-label">Runner</span>
          <span className="sc-mono">
            {settings.command}
            {settings.packageSpec ? ` (${settings.packageSpec})` : ""}
          </span>
          <span className="sc-kv-label">Primary host</span>
          <span className="sc-mono">{primaryHostId ?? "(unknown)"}</span>
          <span className="sc-kv-label">Pool capacity</span>
          <span>
            {workers.length} / {settings.maxWorkers} active · idle TTL{" "}
            {settings.workerIdleTtlMs === 0
              ? "disabled"
              : `${Math.round(settings.workerIdleTtlMs / 1000)}s`}
          </span>
          <span className="sc-kv-label">Timeouts</span>
          <span>
            call {settings.requestTimeoutMs} ms · startup {settings.startupTimeoutMs} ms
          </span>
          <span className="sc-kv-label">Drift monitor</span>
          <span>
            {settings.driftCheckEnabled
              ? `enabled · every ${settings.driftCheckIntervalHours}h · push ${settings.driftCheckNotify ? "on" : "off"} · timeout ${Math.round(settings.driftCheckTimeoutMs / 1000)}s`
              : `disabled (manual checks only · timeout ${Math.round(settings.driftCheckTimeoutMs / 1000)}s)`}
          </span>
          {settings.stateHome ? (
            <>
              <span className="sc-kv-label">SKILL_CRIB_HOME</span>
              <span className="sc-mono">{settings.stateHome}</span>
            </>
          ) : null}
        </div>
      </div>

      {/* Pooled workers */}
      <div className="sc-card">
        <div className="sc-card-head">
          <div className="sc-row">
            <h3 className="sc-card-title">Pooled skill-crib workers</h3>
            <Badge>{workers.length}</Badge>
          </div>
          <div className="sc-bar-group">
            <button
              type="button"
              className="sc-btn sc-btn-sm"
              disabled={pinging || workers.length === 0}
              onClick={() => void handlePingAll()}
            >
              {pinging ? "Pinging…" : "Ping all"}
            </button>
            <button
              type="button"
              className="sc-btn sc-btn-sm sc-btn-danger"
              disabled={restartMutation.isPending || workers.length === 0}
              onClick={() => void handleRestart()}
            >
              Restart all
            </button>
            <button
              type="button"
              className="sc-btn sc-btn-sm sc-btn-ghost"
              disabled={isFetching}
              onClick={onRefresh}
              title="Refresh"
            >
              <HostIcon name="RotateCcw" className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {workers.length === 0 ? (
          <EmptyCard
            icon="Plug02"
            title="No active workers"
            description="Workers start lazily on the first tool call, @skill search, or Explorer query and stay warm until idle TTL."
          />
        ) : (
          <div className="sc-table-wrap">
            <table className="sc-table">
              <thead>
                <tr>
                  <th>Library</th>
                  <th>State</th>
                  <th>PID</th>
                  <th>Server</th>
                  <th>Calls</th>
                  <th>Queued</th>
                  <th>Ping</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {workers.map((worker) => {
                  const ping = pings[worker.profileKey];
                  const showLogs = Boolean(expandedStderr[worker.profileKey]);
                  return (
                    <tr key={worker.profileKey}>
                      <td className="sc-mono" style={{ fontWeight: 600 }}>
                        {worker.libraryId}
                      </td>
                      <td>
                        <Badge
                          tone={
                            worker.state === "ready"
                              ? "ok"
                              : worker.state === "starting"
                                ? "accent"
                                : "warn"
                          }
                        >
                          {worker.state}
                        </Badge>
                      </td>
                      <td className="sc-mono">{worker.pid ?? "—"}</td>
                      <td className="sc-mono sc-xs">
                        {worker.serverName
                          ? `${worker.serverName}@${worker.serverVersion ?? "?"}`
                          : "initializing"}
                      </td>
                      <td>{worker.requestCount}</td>
                      <td>{worker.queued}</td>
                      <td>
                        {ping ? (
                          ping.ok ? (
                            <Badge tone="ok">{ping.latencyMs ?? 0} ms</Badge>
                          ) : (
                            <Badge tone="danger">{ping.error ?? "failed"}</Badge>
                          )
                        ) : (
                          <span className="sc-xs">—</span>
                        )}
                      </td>
                      <td>
                        <div className="sc-row" style={{ justifyContent: "flex-end" }}>
                          {worker.recentStderr.length > 0 ? (
                            <button
                              type="button"
                              className="sc-btn sc-btn-sm sc-btn-ghost"
                              onClick={() =>
                                setExpandedStderr((prev) => ({
                                  ...prev,
                                  [worker.profileKey]: !showLogs,
                                }))
                              }
                            >
                              {showLogs ? "Hide stderr" : `Stderr (${worker.recentStderr.length})`}
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="sc-btn sc-btn-sm"
                            disabled={restartMutation.isPending}
                            onClick={() => void handleRestart(worker.libraryId)}
                          >
                            Restart
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>

            {workers
              .filter((w) => expandedStderr[w.profileKey] && w.recentStderr.length > 0)
              .map((w) => (
                <div key={`stderr:${w.profileKey}`} className="sc-field" style={{ marginTop: 8 }}>
                  <span className="sc-xs">Recent stderr — {w.libraryId} (pid {w.pid ?? "?"})</span>
                  <pre className="sc-pre">{w.recentStderr.join("\n")}</pre>
                </div>
              ))}
          </div>
        )}
      </div>
    </div>
  );
}
