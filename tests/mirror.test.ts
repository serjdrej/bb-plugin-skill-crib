import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  createFakePluginHost,
  experimental_trackChildProcesses,
  makeHostResponse,
  makePluginAgentConfigurationContext,
} from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { afterEach, describe, expect, it } from "vitest";
import { createSkillCribHostEntry } from "../host.js";
import { createSkillCribPlugin } from "../server.js";
import {
  MIRROR_MAX_REVISIONS_PER_SKILL,
  MIRROR_SCHEMA_VERSION,
  buildMirrorSkillKey,
  computeBundleTreeDigest,
  validateBundleRelativePath,
} from "../src/host-contract.js";
import { RemoteSkillMirror } from "../src/mirror.js";
import type { InvocationBuilder } from "../src/pool.js";
import { DEFAULT_RUNTIME_SETTINGS } from "../src/schema.js";
import { buildServeArgs } from "../src/runner.js";
import { SkillBundleLimitError, packSkillBundle, scanSkillTree } from "../src/skill-bundle.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FAKE_SERVER = join(HERE, "fixtures", "fake-skill-crib.mjs");

const fakeInvocationBuilder: InvocationBuilder = (profile) => ({
  command: process.execPath,
  args: [FAKE_SERVER, ...buildServeArgs(profile)],
  env: { ...process.env },
});

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Phase 4 host contract and skill bundler", () => {
  it("validates cross-platform relative paths and builds deterministic collision-free skill keys", () => {
    expect(validateBundleRelativePath("SKILL.md")).toBeNull();
    expect(validateBundleRelativePath("scripts/run_tool.py", { strictWindows: true })).toBeNull();

    // Unsafe on all platforms
    expect(validateBundleRelativePath("")).not.toBeNull();
    expect(validateBundleRelativePath("/etc/passwd")).not.toBeNull();
    expect(validateBundleRelativePath("a/../b")).not.toBeNull();
    expect(validateBundleRelativePath(".env")).not.toBeNull();
    expect(validateBundleRelativePath("scripts/.secret")).not.toBeNull();
    expect(validateBundleRelativePath("scripts\\run.py")).not.toBeNull();
    expect(validateBundleRelativePath("bad\u0000name")).not.toBeNull();

    // Windows-specific safety rules (including COM0/LPT0 and whitespace before dot)
    expect(validateBundleRelativePath("scripts/CON.py", { strictWindows: true })).not.toBeNull();
    expect(validateBundleRelativePath("scripts/CON .txt", { strictWindows: true })).not.toBeNull();
    expect(validateBundleRelativePath("scripts/COM0", { strictWindows: true })).not.toBeNull();
    expect(validateBundleRelativePath("scripts/LPT0.log", { strictWindows: true })).not.toBeNull();
    expect(validateBundleRelativePath("nul", { strictWindows: true })).not.toBeNull();
    expect(validateBundleRelativePath("scripts/a:b.txt", { strictWindows: true })).not.toBeNull();
    expect(validateBundleRelativePath("scripts/trail.", { strictWindows: true })).not.toBeNull();
    expect(validateBundleRelativePath("scripts/trail ", { strictWindows: true })).not.toBeNull();

    // Skill keys are short, deterministic, collision-free, and never a Windows reserved name
    const k1 = buildMirrorSkillKey("lib-a", "core/con");
    const k2 = buildMirrorSkillKey("lib-b", "core/con");
    expect(k1).toMatch(/^con-[a-f0-9]{8}$/);
    expect(k1).not.toBe(k2);
  });

  it("scans skill directory read-only, skips dotfiles/symlinks/__pycache__/inner skills, and enforces byte limits", () => {
    const root = makeTempDir("sc-bundle-");
    const skillDir = join(root, "demo-skill");
    mkdirSync(join(skillDir, "scripts", "__pycache__"), { recursive: true });
    mkdirSync(join(skillDir, ".git"), { recursive: true });
    mkdirSync(join(skillDir, "nested-skill"), { recursive: true });

    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: Demo\ndescription: Demo\n---\nHi\n");
    const scriptPath = join(skillDir, "scripts", "run.sh");
    writeFileSync(scriptPath, "#!/bin/sh\necho ok\n");
    if (process.platform !== "win32") {
      chmodSync(scriptPath, 0o755);
    }
    writeFileSync(join(skillDir, "scripts", "__pycache__", "run.cpython-312.pyc"), "bytecode");
    writeFileSync(join(skillDir, ".env"), "SECRET=123");
    writeFileSync(join(skillDir, ".git", "config"), "[core]");
    writeFileSync(join(skillDir, "nested-skill", "SKILL.md"), "---\nname: Inner\n---\n");
    writeFileSync(join(skillDir, "nested-skill", "secret.txt"), "inner only");

    const outside = join(root, "outside.txt");
    writeFileSync(outside, "do not mirror");
    symlinkSync(outside, join(skillDir, "leak.txt"));

    const scanned = scanSkillTree(skillDir);
    expect(scanned.files.map((f) => f.path)).toEqual(["SKILL.md", "scripts/run.sh"]);
    expect(scanned.skippedSymlinks).toBe(1);
    expect(scanned.skippedInnerSkills).toBe(1);
    if (process.platform !== "win32") {
      expect(scanned.files.find((f) => f.path === "scripts/run.sh")!.exec).toBe(true);
      expect(scanned.files.find((f) => f.path === "SKILL.md")!.exec).toBe(false);
    }

    // Enforce byte ceiling
    expect(() => scanSkillTree(skillDir, { maxBytes: 10 })).toThrow(SkillBundleLimitError);
  });
});

describe("Phase 4 bb.host entry (`host.ts`)", () => {
  it("materializes clean revision dirs, preserves POSIX exec bits, rejects tampered digests/Windows collisions/gzip bombs, and prunes old revisions", async () => {
    const serverRoot = makeTempDir("sc-src-");
    const hostData = makeTempDir("sc-host-data-");
    const hostTmp = makeTempDir("sc-host-tmp-");

    const skillDir = join(serverRoot, "tool-skill");
    mkdirSync(join(skillDir, "scripts"), { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: Tool\ndescription: Tool\n---\nv1\n");
    const shFile = join(skillDir, "scripts", "check.sh");
    writeFileSync(shFile, "#!/bin/sh\necho v1\n");
    if (process.platform !== "win32") chmodSync(shFile, 0o755);

    const harness = experimental_createHostEntryHarness(createSkillCribHostEntry(), {
      experimental_paths: { dataDir: hostData, tempDir: hostTmp },
    });

    try {
      const skillKey = buildMirrorSkillKey("ops", "core/tool-skill");
      const v1 = scanSkillTree(skillDir);
      const pack1 = packSkillBundle(v1);

      // Cold check misses
      const checkMiss = await harness.experimental_call("checkMirror", {
        skillKey,
        digest: v1.digest,
      });
      expect(checkMiss.exists).toBe(false);
      expect(checkMiss.path).toBeNull();

      // Tampered digest is rejected before touching disk
      await expect(
        harness.experimental_call("putMirror", {
          skillKey,
          libraryId: "ops",
          skillId: "core/tool-skill",
          digest: "0".repeat(64),
          fileCount: v1.fileCount,
          totalBytes: v1.totalBytes,
          archiveGzipBase64: pack1.archiveGzipBase64,
        }),
      ).rejects.toThrow(/digest/i);

      // Valid putMirror materializes cleanly with zero extra metadata files inside revDir
      const put1 = await harness.experimental_call("putMirror", {
        skillKey,
        libraryId: "ops",
        skillId: "core/tool-skill",
        digest: v1.digest,
        fileCount: v1.fileCount,
        totalBytes: v1.totalBytes,
        archiveGzipBase64: pack1.archiveGzipBase64,
      });
      expect(put1.reused).toBe(false);
      expect(existsSync(join(put1.path, "SKILL.md"))).toBe(true);
      expect(readdirSync(put1.path).sort()).toEqual(["SKILL.md", "scripts"]);
      expect(readFileSync(join(put1.path, "scripts", "check.sh"), "utf8")).toContain("echo v1");
      if (process.platform !== "win32") {
        expect(statSync(join(put1.path, "scripts", "check.sh")).mode & 0o111).not.toBe(0);
      }

      // Warm check hits
      const checkHit = await harness.experimental_call("checkMirror", {
        skillKey,
        digest: v1.digest,
      });
      expect(checkHit.exists).toBe(true);
      expect(checkHit.path).toBe(put1.path);

      // Push v2 and v3 -> GC prunes oldest revision keeping at most MIRROR_MAX_REVISIONS_PER_SKILL (2)
      writeFileSync(join(skillDir, "SKILL.md"), "---\nname: Tool\ndescription: Tool\n---\nv2\n");
      const v2 = scanSkillTree(skillDir);
      const put2 = await harness.experimental_call("putMirror", {
        skillKey,
        libraryId: "ops",
        skillId: "core/tool-skill",
        digest: v2.digest,
        fileCount: v2.fileCount,
        totalBytes: v2.totalBytes,
        archiveGzipBase64: packSkillBundle(v2).archiveGzipBase64,
      });
      expect(put2.prunedRevisions).toBe(0);

      writeFileSync(join(skillDir, "SKILL.md"), "---\nname: Tool\ndescription: Tool\n---\nv3\n");
      const v3 = scanSkillTree(skillDir);
      const put3 = await harness.experimental_call("putMirror", {
        skillKey,
        libraryId: "ops",
        skillId: "core/tool-skill",
        digest: v3.digest,
        fileCount: v3.fileCount,
        totalBytes: v3.totalBytes,
        archiveGzipBase64: packSkillBundle(v3).archiveGzipBase64,
      });
      expect(put3.prunedRevisions).toBe(1);
      expect(existsSync(put1.path)).toBe(false);
      expect(existsSync(put2.path)).toBe(true);
      expect(existsSync(put3.path)).toBe(true);

      const status = await harness.experimental_call("mirrorStatus", {});
      expect(status.totalRevisions).toBe(MIRROR_MAX_REVISIONS_PER_SKILL);
      expect(status.entries.every((e) => e.libraryId === "ops")).toBe(true);

      // Clear by non-matching library leaves mirrors intact; matching library clears all
      const clearOther = await harness.experimental_call("clearMirrors", { libraryId: "other" });
      expect(clearOther.removedRevisions).toBe(0);

      const clearOps = await harness.experimental_call("clearMirrors", { libraryId: "ops" });
      expect(clearOps.removedRevisions).toBe(2);
      expect(clearOps.skippedBusy).toBe(0);
      expect((await harness.experimental_call("mirrorStatus", {})).totalRevisions).toBe(0);
    } finally {
      await harness.experimental_dispose();
    }

    // Windows platform validation rejects reserved device names and case-insensitive collisions
    const winHarness = experimental_createHostEntryHarness(
      createSkillCribHostEntry({ platform: "win32" }),
      { experimental_paths: { dataDir: makeTempDir("sc-win-data-"), tempDir: hostTmp } },
    );
    try {
      const content = Buffer.from("hello");
      const b64 = content.toString("base64");
      const sha = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
      const collisionFiles = [
        { p: "Readme.md", x: false, b: b64 },
        { p: "README.md", x: false, b: b64 },
      ];
      const collisionDigest = computeBundleTreeDigest([
        { path: "Readme.md", exec: false, sha256: sha },
        { path: "README.md", exec: false, sha256: sha },
      ]);
      const collisionArchive = gzipSync(
        Buffer.from(JSON.stringify({ v: MIRROR_SCHEMA_VERSION, files: collisionFiles })),
      ).toString("base64");

      await expect(
        winHarness.experimental_call("putMirror", {
          skillKey: "win-11112222",
          libraryId: "ops",
          skillId: "win-test",
          digest: collisionDigest,
          fileCount: 2,
          totalBytes: 10,
          archiveGzipBase64: collisionArchive,
        }),
      ).rejects.toThrow(/collision/i);

      // File vs directory path collision is rejected before touching disk
      const fileDirFiles = [
        { p: "scripts", x: false, b: b64 },
        { p: "scripts/run.py", x: false, b: b64 },
      ];
      const fileDirDigest = computeBundleTreeDigest([
        { path: "scripts", exec: false, sha256: sha },
        { path: "scripts/run.py", exec: false, sha256: sha },
      ]);
      const fileDirArchive = gzipSync(
        Buffer.from(JSON.stringify({ v: MIRROR_SCHEMA_VERSION, files: fileDirFiles })),
      ).toString("base64");
      await expect(
        winHarness.experimental_call("putMirror", {
          skillKey: "fd-11112222",
          libraryId: "ops",
          skillId: "fd-test",
          digest: fileDirDigest,
          fileCount: 2,
          totalBytes: 10,
          archiveGzipBase64: fileDirArchive,
        }),
      ).rejects.toThrow(/collision/i);

      // Gzip decompression bomb (compresses huge zeroes into a few KB) is rejected by maxOutputLength
      const hugeZeroes = Buffer.alloc(40 * 1024 * 1024, 0x41);
      const bombGz = gzipSync(hugeZeroes).toString("base64");
      await expect(
        winHarness.experimental_call("putMirror", {
          skillKey: "bomb-11112222",
          libraryId: "ops",
          skillId: "bomb-test",
          digest: "f".repeat(64),
          fileCount: 1,
          totalBytes: 100,
          archiveGzipBase64: bombGz,
        }),
      ).rejects.toThrow();
    } finally {
      await winHarness.experimental_dispose();
    }
  });
});

describe("Phase 4 end-to-end server <-> host skill_root mirroring", () => {
  it("lazily mirrors opt-in skill_root on remote read_skill, caches hits, updates on edit, fails closed offline, and exposes CLI/RPC mirror commands", async () => {
    const tracker = experimental_trackChildProcesses();
    const libRoot = makeTempDir("sc-e2e-lib-");
    const skillDir = join(libRoot, "core", "calc");
    mkdirSync(join(skillDir, "scripts"), { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: Calc\ndescription: Calc\n---\nv1\n");
    writeFileSync(join(skillDir, "scripts", "calc.py"), "print('v1')\n");

    const remoteDataDir = makeTempDir("sc-e2e-remote-data-");
    const remoteTmpDir = makeTempDir("sc-e2e-remote-tmp-");
    const hostHarness = experimental_createHostEntryHarness(createSkillCribHostEntry(), {
      experimental_paths: { dataDir: remoteDataDir, tempDir: remoteTmpDir },
    });

    let remoteOffline = false;
    const hostCalls: Array<{ hostId: string; method: string }> = [];

    const { bb, harness } = createFakePluginHost({
      pluginId: "skill-crib",
      agentSkillIds: ["skill-crib"],
      sdk: {
        system: { config: async () => ({ primaryHostId: "host_server" }) },
        hosts: {
          list: async () => [
            makeHostResponse({ id: "host_server", name: "PrimaryServer", status: "connected" }),
            makeHostResponse({ id: "host_remote", name: "RemoteMachine", status: "connected" }),
          ],
        },
        threads: {
          get: async ({ threadId }: { threadId: string }) => ({
            id: threadId,
            projectId: "proj_1",
            environmentId: threadId === "thr_remote" ? "env_remote" : "env_local",
          }),
        },
        environments: {
          get: async ({ environmentId }: { environmentId: string }) => ({
            id: environmentId,
            hostId: environmentId === "env_remote" ? "host_remote" : "host_server",
          }),
        },
      },
      experimental_callHostRpc: async ({ hostId, method, input, signal }) => {
        hostCalls.push({ hostId, method });
        if (remoteOffline) {
          throw new Error(`Host ${hostId} is disconnected`);
        }
        return hostHarness.experimental_call(method as never, input as never, { signal });
      },
    });

    const plugin = createSkillCribPlugin({ buildInvocation: fakeInvocationBuilder });
    await plugin(bb);

    try {
      await harness.behavior.callRpc("library_upsert", {
        id: "tools",
        path: libRoot,
        defaultExposeSkillRoot: true,
      });
      await harness.behavior.callRpc("binding_bind", {
        targetKind: "project",
        targetId: "proj_1",
        library: "tools",
      });

      // 1) Same-host read_skill returns local path directly with ZERO host RPC calls
      await harness.behavior.resolveAgentConfiguration(
        makePluginAgentConfigurationContext({
          project: { id: "proj_1" },
          thread: { id: "thr_local" },
          host: { id: "host_server", name: "PrimaryServer" },
        }),
      );
      const localRead = (await harness.behavior.callAgentTool(
        "read_skill",
        { skill_id: "core/calc" },
        { threadId: "thr_local", projectId: "proj_1" },
      )) as { isError?: boolean; content: Array<{ type: string; text: string }> };
      expect(localRead.isError).toBe(false);
      expect(JSON.parse(localRead.content[0]!.text).skill_root).toBe(skillDir);
      expect(hostCalls).toHaveLength(0);

      // 2) Remote-host read_skill lazily syncs skill_root onto host_remote
      await harness.behavior.resolveAgentConfiguration(
        makePluginAgentConfigurationContext({
          project: { id: "proj_1" },
          thread: { id: "thr_remote" },
          host: { id: "host_remote", name: "RemoteMachine" },
        }),
      );
      const remoteRead1 = (await harness.behavior.callAgentTool(
        "read_skill",
        { skill_id: "core/calc" },
        { threadId: "thr_remote", projectId: "proj_1" },
      )) as { isError?: boolean; content: Array<{ type: string; text: string }> };
      expect(remoteRead1.isError).toBe(false);
      const remoteRoot1 = JSON.parse(remoteRead1.content[0]!.text).skill_root as string;
      expect(remoteRoot1).toContain(remoteDataDir);
      expect(remoteRoot1).not.toContain(libRoot);
      expect(readFileSync(join(remoteRoot1, "scripts", "calc.py"), "utf8")).toBe("print('v1')\n");
      expect(hostCalls.map((c) => c.method)).toEqual(["checkMirror", "putMirror"]);

      // 3) Second read_skill within TTL hits server cache (0 extra host RPCs!)
      const remoteRead2 = (await harness.behavior.callAgentTool(
        "read_skill",
        { skill_id: "core/calc", section: "Overview" },
        { threadId: "thr_remote", projectId: "proj_1" },
      )) as { isError?: boolean; content: Array<{ type: string; text: string }> };
      expect(JSON.parse(remoteRead2.content[0]!.text).skill_root).toBe(remoteRoot1);
      expect(hostCalls).toHaveLength(2);

      // 4) Host worker exit invalidates cache -> next read verifies via checkMirror only (no re-upload!)
      await harness.behavior.experimental_emitHostWorkerExit("host_remote");
      const remoteRead3 = (await harness.behavior.callAgentTool(
        "read_skill",
        { skill_id: "core/calc" },
        { threadId: "thr_remote", projectId: "proj_1" },
      )) as { isError?: boolean; content: Array<{ type: string; text: string }> };
      expect(JSON.parse(remoteRead3.content[0]!.text).skill_root).toBe(remoteRoot1);
      expect(hostCalls.map((c) => c.method)).toEqual(["checkMirror", "putMirror", "checkMirror"]);

      // 5) Updating script on server disk produces a new immutable revision on remote host
      writeFileSync(join(skillDir, "scripts", "calc.py"), "print('v2')\n");
      const remoteRead4 = (await harness.behavior.callAgentTool(
        "read_skill",
        { skill_id: "core/calc" },
        { threadId: "thr_remote", projectId: "proj_1" },
      )) as { isError?: boolean; content: Array<{ type: string; text: string }> };
      const remoteRoot2 = JSON.parse(remoteRead4.content[0]!.text).skill_root as string;
      expect(remoteRoot2).not.toBe(remoteRoot1);
      expect(readFileSync(join(remoteRoot2, "scripts", "calc.py"), "utf8")).toBe("print('v2')\n");

      // 6) CLI resolve reports skillRootMode: "mirrored" for remote host
      const resolveRemote = await harness.behavior.runCli([
        "resolve",
        "--project",
        "proj_1",
        "--host",
        "host_remote",
        "--json",
      ]);
      expect(resolveRemote.exitCode).toBe(0);
      expect(JSON.parse(resolveRemote.stdout).entries[0].skillRootMode).toBe("mirrored");

      // 7) CLI mirror status & clear work end-to-end; primary host is refused by RPC
      const cliStatus = await harness.behavior.runCli(["mirror", "status", "--json"]);
      expect(cliStatus.exitCode).toBe(0);
      const parsedStatus = JSON.parse(cliStatus.stdout);
      expect(parsedStatus.hosts).toHaveLength(1);
      expect(parsedStatus.hosts[0].totalRevisions).toBe(2);

      await expect(
        harness.behavior.callRpc("mirror_status", { hostId: "host_server" }),
      ).rejects.toMatchObject({ code: "invalid" });

      const cliClear = await harness.behavior.runCli(["mirror", "clear", "--json"]);
      expect(cliClear.exitCode).toBe(0);
      expect(JSON.parse(cliClear.stdout).results[0].removedRevisions).toBe(2);

      // 8) Offline remote host degrades fail-closed: read_skill succeeds WITHOUT skill_root!
      remoteOffline = true;
      const offlineRead = (await harness.behavior.callAgentTool(
        "read_skill",
        { skill_id: "core/calc" },
        { threadId: "thr_remote", projectId: "proj_1" },
      )) as { isError?: boolean; content: Array<{ type: string; text: string }> };
      expect(offlineRead.isError).toBe(false);
      expect(JSON.parse(offlineRead.content[0]!.text).skill_root).toBeUndefined();

      // 9) Disabling remoteMirrorEnabled via settings turns off mirroring cleanly
      remoteOffline = false;
      await harness.behavior.setSettings({ remoteMirrorEnabled: false });
      const callsBeforeDisabled = hostCalls.length;
      const disabledRead = (await harness.behavior.callAgentTool(
        "read_skill",
        { skill_id: "core/calc" },
        { threadId: "thr_remote", projectId: "proj_1" },
      )) as { isError?: boolean; content: Array<{ type: string; text: string }> };
      expect(disabledRead.isError).toBe(false);
      expect(JSON.parse(disabledRead.content[0]!.text).skill_root).toBeUndefined();
      expect(hostCalls).toHaveLength(callsBeforeDisabled);

      await harness.lifecycle.dispose();
      await tracker.waitForExit();
      expect(tracker.running()).toHaveLength(0);
    } finally {
      await harness.lifecycle.dispose();
      await hostHarness.experimental_dispose();
      tracker.dispose();
    }
  });

  it("handles concurrent checkMirror+clearMirrors, empty busy-dir retry without read-only mutation, parallel putMirror coalescing, and whitespace hostId refusal", async () => {
    const tracker = experimental_trackChildProcesses();
    const libRoot = makeTempDir("sc-race-lib-");
    const skillDir = join(libRoot, "core", "calc");
    mkdirSync(join(skillDir, "scripts"), { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "---\nname: Calc\ndescription: Calc\n---\nv1\n");
    writeFileSync(join(skillDir, "scripts", "calc.py"), "print('v1')\n");

    const remoteDataDir = makeTempDir("sc-race-data-");
    const remoteTmpDir = makeTempDir("sc-race-tmp-");
    const hostHarness = experimental_createHostEntryHarness(createSkillCribHostEntry(), {
      experimental_paths: { dataDir: remoteDataDir, tempDir: remoteTmpDir },
    });

    let putMirrorCalls = 0;
    const { bb, harness } = createFakePluginHost({
      pluginId: "skill-crib",
      agentSkillIds: ["skill-crib"],
      sdk: {
        system: { config: async () => ({ primaryHostId: "host_server" }) },
        hosts: {
          list: async () => [
            makeHostResponse({ id: "host_server", name: "PrimaryServer", status: "connected" }),
            makeHostResponse({ id: "host_remote", name: "RemoteMachine", status: "connected" }),
          ],
        },
        threads: {
          get: async ({ threadId }: { threadId: string }) => ({
            id: threadId,
            projectId: "proj_1",
            environmentId: "env_remote",
          }),
        },
        environments: {
          get: async ({ environmentId }: { environmentId: string }) => ({
            id: environmentId,
            hostId: "host_remote",
          }),
        },
      },
      experimental_callHostRpc: async ({ method, input, signal }) => {
        if (method === "putMirror") putMirrorCalls += 1;
        return hostHarness.experimental_call(method as never, input as never, { signal });
      },
    });

    const plugin = createSkillCribPlugin({ buildInvocation: fakeInvocationBuilder });
    await plugin(bb);

    try {
      await harness.behavior.callRpc("library_upsert", {
        id: "tools",
        path: libRoot,
        defaultExposeSkillRoot: true,
      });
      await harness.behavior.callRpc("binding_bind", {
        targetKind: "project",
        targetId: "proj_1",
        library: "tools",
      });

      // Whitespace hostId is refused with invalid
      await expect(
        harness.behavior.callRpc("mirror_status", { hostId: "   " }),
      ).rejects.toMatchObject({ code: "invalid" });
      await expect(
        harness.behavior.callRpc("mirror_clear", { hostId: "   " }),
      ).rejects.toMatchObject({ code: "invalid" });

      // Parallel cold read_skill coalesces into ONE putMirror upload
      const [r1, r2] = (await Promise.all([
        harness.behavior.callAgentTool(
          "read_skill",
          { skill_id: "core/calc" },
          { threadId: "thr_remote", projectId: "proj_1" },
        ),
        harness.behavior.callAgentTool(
          "read_skill",
          { skill_id: "core/calc" },
          { threadId: "thr_remote", projectId: "proj_1" },
        ),
      ])) as Array<{ content: Array<{ text: string }> }>;
      expect(putMirrorCalls).toBe(1);
      const revDir = JSON.parse(r1.content[0]!.text).skill_root as string;
      expect(JSON.parse(r2.content[0]!.text).skill_root).toBe(revDir);

      // Simulate Windows EBUSY leftover: directory exists but is empty while .meta.json remains
      for (const name of readdirSync(revDir)) {
        rmSync(join(revDir, name), { recursive: true, force: true });
      }
      const metaFilesBefore = readdirSync(dirname(revDir)).filter((f) => f.endsWith(".meta.json"));
      expect(metaFilesBefore).toHaveLength(1);

      // Read-only mirrorStatus MUST NOT delete .meta.json and MUST NOT report empty dir as active
      const st = await hostHarness.experimental_call("mirrorStatus", {});
      expect(st.totalRevisions).toBe(0);
      expect(readdirSync(dirname(revDir)).filter((f) => f.endsWith(".meta.json"))).toHaveLength(1);

      // clearMirrors reclaims the empty leftover dir and its .meta.json cleanly!
      const cleared = await hostHarness.experimental_call("clearMirrors", {});
      expect(cleared.removedRevisions).toBe(1);
      expect(existsSync(revDir)).toBe(false);

      // Concurrent checkMirror + clearMirrors after re-sync never resurrects deleted metadata
      await harness.behavior.callRpc("mirror_clear", { hostId: "host_remote" });
      const resync = (await harness.behavior.callAgentTool(
        "read_skill",
        { skill_id: "core/calc" },
        { threadId: "thr_remote", projectId: "proj_1" },
      )) as { content: Array<{ text: string }> };
      const resyncDir = JSON.parse(resync.content[0]!.text).skill_root as string;
      const skillKey = buildMirrorSkillKey("tools", "core/calc");
      const digest = scanSkillTree(skillDir).digest;

      await Promise.all([
        hostHarness.experimental_call("clearMirrors", {}),
        hostHarness.experimental_call("checkMirror", { skillKey, digest }),
      ]);
      // After both settle, either clear ran first (dir gone, check saw false) or check ran first (then clear removed dir+meta).
      expect(existsSync(resyncDir)).toBe(false);
      expect((await hostHarness.experimental_call("mirrorStatus", {})).totalRevisions).toBe(0);

      await harness.lifecycle.dispose();
      await tracker.waitForExit();
      expect(tracker.running()).toHaveLength(0);
    } finally {
      await harness.lifecycle.dispose();
      await hostHarness.experimental_dispose();
      tracker.dispose();
    }
  });

  it("rejects Windows superscript COM/LPT reserved names, replaces dangling revDir symlinks, and guards checkMirror against clear races", async () => {
    // 1) Superscript Windows reserved device names (COM¹, LPT², LPT³)
    expect(validateBundleRelativePath("COM\u00b9.txt", { strictWindows: true })).toMatch(
      /Windows reserved device name/i,
    );
    expect(validateBundleRelativePath("sub/LPT\u00b2", { strictWindows: true })).toMatch(
      /Windows reserved device name/i,
    );
    expect(validateBundleRelativePath("LPT\u00b3.md", { strictWindows: true })).toMatch(
      /Windows reserved device name/i,
    );

    // 2) Pre-existing dangling symlink at revDir is removed before rename in host.ts putMirror
    const root = makeTempDir("sc-dangling-rev-");
    const skillDir = join(root, "lib", "core", "calc");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "SKILL.md"), "# Calc\n", "utf8");
    const scanned = scanSkillTree(skillDir, { maxBytes: 1024 * 1024 });
    const packed = packSkillBundle(scanned);
    const skillKey = buildMirrorSkillKey("tools", "core/calc");
    const rev12 = scanned.digest.slice(0, 12);

    const dataDir = join(root, "host-data");
    const hostTmp = join(root, "host-tmp");
    const hostHarness = experimental_createHostEntryHarness(createSkillCribHostEntry(), {
      experimental_paths: { dataDir, tempDir: hostTmp },
    });
    try {
      const mirrorBase = join(dataDir, "m");
      const targetRevDir = join(mirrorBase, skillKey, rev12);
      mkdirSync(join(mirrorBase, skillKey), { recursive: true });
      symlinkSync(join(root, "does-not-exist-target"), targetRevDir);

      const put = await hostHarness.experimental_call("putMirror", {
        skillKey,
        libraryId: "tools",
        skillId: "core/calc",
        digest: scanned.digest,
        fileCount: scanned.fileCount,
        totalBytes: scanned.totalBytes,
        archiveGzipBase64: packed.archiveGzipBase64,
      });
      expect(put.path).toBe(targetRevDir);
      expect(readFileSync(join(put.path, "SKILL.md"), "utf8")).toBe("# Calc\n");
    } finally {
      await hostHarness.experimental_dispose();
    }

    // 3) Race: clearHostMirrors completes while checkMirror is in flight -> ensureSkillMirrored does NOT return stale check hit
    let releaseCheck!: () => void;
    const checkGate = new Promise<void>((resolve) => {
      releaseCheck = resolve;
    });
    let checkStarted!: () => void;
    const checkStartedPromise = new Promise<void>((resolve) => {
      checkStarted = resolve;
    });
    let putCalls = 0;

    const mirror = new RemoteSkillMirror({
      hostClient: {
        call: async (method: string) => {
          if (method === "checkMirror") {
            checkStarted();
            await checkGate;
            return {
              exists: true,
              path: "/remote/stale-deleted-path",
              platform: "linux",
              fileCount: scanned.fileCount,
              totalBytes: scanned.totalBytes,
            };
          }
          if (method === "clearMirrors") {
            return { removedRevisions: 1, skippedBusy: 0, freedBytes: 64 };
          }
          if (method === "putMirror") {
            putCalls += 1;
            return {
              path: "/remote/fresh-uploaded-path",
              platform: "linux",
              reused: false,
              prunedRevisions: 0,
              fileCount: scanned.fileCount,
              totalBytes: scanned.totalBytes,
            };
          }
          throw new Error(`Unexpected method ${method}`);
        },
      } as never,
      getSettings: () => DEFAULT_RUNTIME_SETTINGS,
      log: { info: () => {}, warn: () => {} },
    });

    const syncPromise = mirror.ensureSkillMirrored({
      hostId: "host_remote",
      libraryId: "tools",
      skillId: "core/calc",
      serverSkillRoot: skillDir,
    });
    await checkStartedPromise;
    await mirror.clearHostMirrors("host_remote");
    releaseCheck();

    const synced = await syncPromise;
    expect(putCalls).toBe(1);
    expect(synced.source).toBe("uploaded");
    expect(synced.remotePath).toBe("/remote/fresh-uploaded-path");
  });
});
