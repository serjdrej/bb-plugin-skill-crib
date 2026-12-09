import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { experimental_trackChildProcesses } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import {
  CircuitOpenError,
  WorkerPool,
  buildWorkerProfileKey,
  type InvocationBuilder,
  type WorkerProfile,
} from "../src/pool.js";
import { buildServeArgs } from "../src/runner.js";
import { DEFAULT_RUNTIME_SETTINGS, type PluginRuntimeSettings } from "../src/schema.js";
import { WorkerError } from "../src/worker.js";

const FAKE_SCRIPT = resolve(import.meta.dirname, "fixtures", "fake-skill-crib.mjs");

const tempDirs: string[] = [];

function createFakeInvocationBuilder(extraArgs: string[] = []): InvocationBuilder {
  return (profile) => ({
    command: process.execPath,
    args: [FAKE_SCRIPT, ...buildServeArgs(profile), ...extraArgs],
    env: { ...process.env },
  });
}

function makeSilentLogger() {
  const entries: Array<{ level: string; msg: string }> = [];
  return {
    entries,
    info: (msg: string) => entries.push({ level: "info", msg }),
    warn: (msg: string) => entries.push({ level: "warn", msg }),
    error: (msg: string) => entries.push({ level: "error", msg }),
  };
}

function makeProfile(overrides: Partial<WorkerProfile> = {}): WorkerProfile {
  return {
    libraryId: "demo",
    libraryPath: "/srv/demo",
    scopes: ["core"],
    aliases: null,
    lexicons: [],
    exposeSkillRoot: false,
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("WorkerPool and SkillCribWorker", () => {
  it("coalesces concurrent calls on one warm worker in FIFO order and closes cleanly", async () => {
    const tracker = experimental_trackChildProcesses();
    const log = makeSilentLogger();
    const pool = new WorkerPool({
      settings: { ...DEFAULT_RUNTIME_SETTINGS, requestTimeoutMs: 5_000, startupTimeoutMs: 5_000 },
      log,
      buildInvocation: createFakeInvocationBuilder(),
    });

    try {
      const profile = makeProfile();
      const [r1, r2, r3] = await Promise.all([
        pool.callTool(profile, "search_skills", { query: "slow:40" }),
        pool.callTool(profile, "search_skills", { query: "second" }),
        pool.callTool(profile, "read_skill", { skill_id: "core/demo-skill" }),
      ]);

      expect(r1.isError).toBe(false);
      expect(r2.isError).toBe(false);
      expect(r3.isError).toBe(false);

      const d1 = JSON.parse(r1.content[0]!.text)._debug;
      const d2 = JSON.parse(r2.content[0]!.text)._debug;
      expect(d1.pid).toBe(d2.pid); // Same warm process reused!
      expect(d1.callCount).toBe(1);
      expect(d2.callCount).toBe(2);
      expect(d1.scopes).toEqual(["core"]);

      const pings = await pool.pingAll();
      expect(pings).toHaveLength(1);
      expect(pings[0]!.ok).toBe(true);

      await pool.dispose();
      await tracker.waitForExit();
      expect(tracker.running()).toHaveLength(0);
    } finally {
      await pool.dispose();
      tracker.dispose();
    }
  });

  it("retries once transparently on unexpected crash and opens circuit breaker on repeated crashes", async () => {
    const tracker = experimental_trackChildProcesses();
    const dir = mkdtempSync(join(tmpdir(), "sc-crash-"));
    tempDirs.push(dir);
    const markerFile = join(dir, "crash-once.flag");
    writeFileSync(markerFile, "1", "utf8");

    const log = makeSilentLogger();
    const pool = new WorkerPool({
      settings: { ...DEFAULT_RUNTIME_SETTINGS, requestTimeoutMs: 5_000, startupTimeoutMs: 5_000 },
      log,
      buildInvocation: createFakeInvocationBuilder(["--crash-once-file", markerFile]),
    });

    try {
      const profile = makeProfile();
      // First attempt crashes once (removes marker), second attempt succeeds transparently!
      const recovered = await pool.callTool(profile, "search_skills", { query: "crash-once" });
      expect(recovered.isError).toBe(false);

      // Now trigger repeated fatal crashes until circuit breaker opens (3 crashes in 10s).
      const crashProfile = makeProfile({ libraryId: "bad", libraryPath: "/srv/bad" });
      await expect(
        pool.callTool(crashProfile, "search_skills", { query: "crash-always" }),
      ).rejects.toThrow(WorkerError); // crashes twice (initial + 1 retry)
      await expect(
        pool.callTool(crashProfile, "search_skills", { query: "crash-always" }),
      ).rejects.toThrow(WorkerError); // crash #3 opens circuit
      await expect(
        pool.callTool(crashProfile, "search_skills", { query: "hello" }),
      ).rejects.toThrow(CircuitOpenError);

      await pool.dispose();
      await tracker.waitForExit();
      expect(tracker.running()).toHaveLength(0);
    } finally {
      await pool.dispose();
      tracker.dispose();
    }
  });

  it("evicts wedged workers on timeout and serves subsequent calls on a fresh worker", async () => {
    const tracker = experimental_trackChildProcesses();
    const log = makeSilentLogger();
    const pool = new WorkerPool({
      settings: { ...DEFAULT_RUNTIME_SETTINGS, requestTimeoutMs: 180, startupTimeoutMs: 5_000 },
      log,
      buildInvocation: createFakeInvocationBuilder(),
    });

    try {
      const profile = makeProfile();
      const first = await pool.callTool(profile, "search_skills", { query: "warm" });
      const pid1 = JSON.parse(first.content[0]!.text)._debug.pid;

      await expect(
        pool.callTool(profile, "search_skills", { query: "hang:forever" }),
      ).rejects.toMatchObject({ name: "WorkerError", kind: "timeout" });

      // Next call spawns a fresh healthy worker!
      const after = await pool.callTool(profile, "search_skills", { query: "healthy-again" });
      const pid2 = JSON.parse(after.content[0]!.text)._debug.pid;
      expect(pid2).not.toBe(pid1);

      await pool.dispose();
      await tracker.waitForExit();
      expect(tracker.running()).toHaveLength(0);
    } finally {
      await pool.dispose();
      tracker.dispose();
    }
  });

  it("handles queued and fast in-flight AbortSignal without killing a healthy worker", async () => {
    const tracker = experimental_trackChildProcesses();
    const log = makeSilentLogger();
    const pool = new WorkerPool({
      settings: { ...DEFAULT_RUNTIME_SETTINGS, requestTimeoutMs: 5_000, startupTimeoutMs: 5_000 },
      log,
      buildInvocation: createFakeInvocationBuilder(),
    });

    try {
      const profile = makeProfile();
      const warm = await pool.callTool(profile, "search_skills", { query: "warm" });
      const pidBefore = JSON.parse(warm.content[0]!.text)._debug.pid;

      const controller1 = new AbortController();
      const controller2 = new AbortController();

      const p1 = pool.callTool(profile, "search_skills", { query: "slow:120" }, controller1.signal);
      const p2 = pool.callTool(profile, "search_skills", { query: "queued-item" }, controller2.signal);
      const p3 = pool.callTool(profile, "search_skills", { query: "third-item" });

      // Abort the queued request immediately and abort the in-flight fast request after 20ms.
      controller2.abort();
      setTimeout(() => controller1.abort(), 20);

      await expect(p2).rejects.toMatchObject({ name: "WorkerError", kind: "aborted" });
      await expect(p1).rejects.toMatchObject({ name: "WorkerError", kind: "aborted" });

      // p3 still completes on the SAME healthy warm worker once p1 drains!
      const r3 = await p3;
      const pidAfter = JSON.parse(r3.content[0]!.text)._debug.pid;
      expect(pidAfter).toBe(pidBefore);

      await pool.dispose();
      await tracker.waitForExit();
      expect(tracker.running()).toHaveLength(0);
    } finally {
      await pool.dispose();
      tracker.dispose();
    }
  });

  it("enforces maxWorkers LRU cap, idle TTL sweep, and settings invalidation", async () => {
    const tracker = experimental_trackChildProcesses();
    const log = makeSilentLogger();
    const settings: PluginRuntimeSettings = {
      ...DEFAULT_RUNTIME_SETTINGS,
      maxWorkers: 2,
      workerIdleTtlMs: 5_000,
      requestTimeoutMs: 5_000,
      startupTimeoutMs: 5_000,
    };
    const pool = new WorkerPool({
      settings,
      log,
      buildInvocation: createFakeInvocationBuilder(),
    });

    try {
      const pA = makeProfile({ libraryId: "a", libraryPath: "/srv/a" });
      const pB = makeProfile({ libraryId: "b", libraryPath: "/srv/b" });
      const pC = makeProfile({ libraryId: "c", libraryPath: "/srv/c" });

      await pool.callTool(pA, "search_skills", { query: "q1" });
      await pool.callTool(pB, "search_skills", { query: "q2" });
      expect(pool.listStats()).toHaveLength(2);

      // Spawning C evicts oldest idle worker (A).
      await pool.callTool(pC, "search_skills", { query: "q3" });
      expect(pool.listStats().map((s) => s.libraryId).sort()).toEqual(["b", "c"]);

      // Sweeping with future clock evicts all idle workers past TTL.
      const evicted = pool.sweepIdleWorkers(Date.now() + 10_000);
      expect(evicted).toBe(2);
      expect(pool.listStats()).toHaveLength(0);

      // Verify profile key separates exposeSkillRoot and runner settings.
      const keyNoRoot = buildWorkerProfileKey(pA, settings);
      const keyWithRoot = buildWorkerProfileKey({ ...pA, exposeSkillRoot: true }, settings);
      expect(keyNoRoot).not.toBe(keyWithRoot);

      await pool.dispose();
      await tracker.waitForExit();
      expect(tracker.running()).toHaveLength(0);
    } finally {
      await pool.dispose();
      tracker.dispose();
    }
  });

  it("fails fast without hanging close() when binary does not exist (ENOENT)", async () => {
    const log = makeSilentLogger();
    const pool = new WorkerPool({
      settings: {
        ...DEFAULT_RUNTIME_SETTINGS,
        command: "/definitely/missing/skill-crib-binary-xyz",
        requestTimeoutMs: 2_000,
        startupTimeoutMs: 2_000,
      },
      log,
    });

    const start = Date.now();
    await expect(
      pool.callTool(makeProfile(), "search_skills", { query: "test" }),
    ).rejects.toThrow(WorkerError);
    await pool.dispose();
    expect(Date.now() - start).toBeLessThan(1_500);
  });

  it("aborts promptly during cold startup handshake and retries queued requests after an in-flight timeout", async () => {
    const tracker = experimental_trackChildProcesses();
    const log = makeSilentLogger();
    const coldPool = new WorkerPool({
      settings: { ...DEFAULT_RUNTIME_SETTINGS, requestTimeoutMs: 5_000, startupTimeoutMs: 5_000 },
      log,
      buildInvocation: createFakeInvocationBuilder(["--delay-init=2500"]),
    });

    const timeoutPool = new WorkerPool({
      settings: { ...DEFAULT_RUNTIME_SETTINGS, requestTimeoutMs: 180, startupTimeoutMs: 5_000 },
      log,
      buildInvocation: createFakeInvocationBuilder(),
    });

    try {
      // 1) Abort during cold startup does not wait for the 2500ms init delay.
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 30);
      const t0 = Date.now();
      await expect(
        coldPool.callTool(makeProfile(), "search_skills", { query: "cold" }, controller.signal),
      ).rejects.toMatchObject({ name: "WorkerError", kind: "aborted", beforeWrite: true });
      expect(Date.now() - t0).toBeLessThan(800);

      // 2) Queued request behind an in-flight timeout retries transparently on a fresh worker!
      const p1 = timeoutPool.callTool(makeProfile(), "search_skills", { query: "hang:1" });
      const p2 = timeoutPool.callTool(makeProfile(), "search_skills", { query: "queued-survivor" });
      await expect(p1).rejects.toMatchObject({ name: "WorkerError", kind: "timeout" });
      const res2 = await p2;
      expect(res2.isError).toBe(false);
      expect(JSON.parse(res2.content[0]!.text).skills[0].description).toContain("queued-survivor");

      await coldPool.dispose();
      await timeoutPool.dispose();
      await tracker.waitForExit();
      expect(tracker.running()).toHaveLength(0);
    } finally {
      await coldPool.dispose();
      await timeoutPool.dispose();
      tracker.dispose();
    }
  });

  it("handles corrupt stdout, flushes trailing stderr without newline on startup crash, and trims burst above maxWorkers", async () => {
    const tracker = experimental_trackChildProcesses();
    const log = makeSilentLogger();
    const pool = new WorkerPool({
      settings: {
        ...DEFAULT_RUNTIME_SETTINGS,
        maxWorkers: 2,
        requestTimeoutMs: 3_000,
        startupTimeoutMs: 3_000,
      },
      log,
      buildInvocation: createFakeInvocationBuilder(),
    });
    const crashStartupPool = new WorkerPool({
      settings: { ...DEFAULT_RUNTIME_SETTINGS, requestTimeoutMs: 2_000, startupTimeoutMs: 2_000 },
      log,
      buildInvocation: createFakeInvocationBuilder(["--crash-startup"]),
    });

    try {
      // 1) Corrupt stdout rejects with protocol error and recovers on next call
      await expect(
        pool.callTool(makeProfile(), "search_skills", { query: "corrupt-stdout" }),
      ).rejects.toMatchObject({ name: "WorkerError", kind: "protocol" });
      const recovered = await pool.callTool(makeProfile(), "search_skills", { query: "ok" });
      expect(recovered.isError).toBe(false);

      // 2) Concurrent burst of 4 profiles with maxWorkers=2 trims back down to <=2 when idle
      const profiles = ["p1", "p2", "p3", "p4"].map((id) =>
        makeProfile({ libraryId: id, libraryPath: `/srv/${id}` }),
      );
      await Promise.all(
        profiles.map((p) => pool.callTool(p, "search_skills", { query: "slow:50" })),
      );
      expect(pool.listStats().length).toBeLessThanOrEqual(2);

      // 3) Startup crash without trailing newline still captures stderr in CircuitOpenError
      await expect(
        crashStartupPool.callTool(makeProfile({ libraryId: "broken" }), "search_skills", {
          query: "x",
        }),
      ).rejects.toThrow(WorkerError);
      await expect(
        crashStartupPool.callTool(makeProfile({ libraryId: "broken" }), "search_skills", {
          query: "x",
        }),
      ).rejects.toThrow(WorkerError);
      await expect(
        crashStartupPool.callTool(makeProfile({ libraryId: "broken" }), "search_skills", {
          query: "x",
        }),
      ).rejects.toThrow(/simulated startup crash without newline/);

      await pool.dispose();
      await crashStartupPool.dispose();
      await tracker.waitForExit();
      expect(tracker.running()).toHaveLength(0);
    } finally {
      await pool.dispose();
      await crashStartupPool.dispose();
      tracker.dispose();
    }
  });

  it("transparently retries an in-flight callTool once when invalidateLibrary closes its worker", async () => {
    const tracker = experimental_trackChildProcesses();
    const log = makeSilentLogger();
    const pool = new WorkerPool({
      settings: { ...DEFAULT_RUNTIME_SETTINGS, requestTimeoutMs: 4_000, startupTimeoutMs: 4_000 },
      log,
      buildInvocation: createFakeInvocationBuilder(),
    });

    try {
      const profile = makeProfile({ libraryId: "reindexed", libraryPath: "/srv/reindexed" });
      const warmup = await pool.callTool(profile, "search_skills", { query: "warmup" });
      const pid1 = JSON.parse(warmup.content[0]!.text)._debug.pid as number;

      // Start an in-flight call, then immediately invalidate the library (simulating ops_index / restart)
      const slowCall = pool.callTool(profile, "search_skills", { query: "slow:120" });
      const closed = await pool.invalidateLibrary("reindexed");
      expect(closed).toBe(1);

      const res = await slowCall;
      expect(res.isError).toBe(false);
      const pid2 = JSON.parse(res.content[0]!.text)._debug.pid as number;
      expect(pid2).not.toBe(pid1);

      await pool.dispose();
      await tracker.waitForExit();
      expect(tracker.running()).toHaveLength(0);
    } finally {
      await pool.dispose();
      tracker.dispose();
    }
  });
});
