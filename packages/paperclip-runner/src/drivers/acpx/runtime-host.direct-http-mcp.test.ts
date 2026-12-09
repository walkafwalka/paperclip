import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { configuredEnvironmentProjection } from "../../configured-environment.js";
import { releaseMaterializedNativeRuntimeSkills } from "../runtime-context-materializer.js";
import type { VerifiedAcpxCommandLease } from "./installation-integrity.js";
import { prepareAcpxRuntimeSandbox } from "./runtime-sandbox.js";
import { AcpxRuntimeHost, type AcpxRuntimeHostDependencies, type AcpxRuntimePort, type AcpxRuntimePortOpenOptions, type OpenAcpxRuntimeHostOptions } from "./runtime-host.js";

const REAL_TOKEN = "fixture-real-token";
const MODEL = "claude-sonnet-5";
const roots: string[] = [];
const skillsHomes: string[] = [];
const cleanups: Promise<void>[] = [];
afterEach(async () => {
  await Promise.allSettled(cleanups.splice(0));
  await Promise.all(skillsHomes.splice(0).map(home => releaseMaterializedNativeRuntimeSkills(home)));
  await Promise.all(roots.splice(0).map(root => rm(root, { force: true, recursive: true })));
});

async function fixture(openRuntime: AcpxRuntimeHostDependencies["openRuntime"]) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "paperclip-acpx-direct-mcp-")));
  roots.push(root);
  await Promise.all([mkdir(join(root, "runtime")), mkdir(join(root, "workspace"))]);
  const command: VerifiedAcpxCommandLease = { spawn: () => { throw new Error("test command is not spawnable"); }, close: async () => undefined };
  const options: OpenAcpxRuntimeHostOptions = {
    runtimeDirectory: join(root, "runtime"), workingDirectory: join(root, "workspace"), normalizedSessionId: "normalized-session-1",
    agent: "claude", model: MODEL, permissionMode: "approve-all",
    semanticTools: { tools: [], handler: async () => ({}) },
    environment: configuredEnvironmentProjection({
      DESKTOP_MCP_URL: "http://127.0.0.1:9/mcp", DESKTOP_MCP_TOKEN: REAL_TOKEN, OTHER: "kept",
    }, ["DESKTOP_MCP_TOKEN"]),
  };
  const dependencies: AcpxRuntimeHostDependencies = {
    verifyInstallation: async profile => ({
      commandDigest: profile.commandDigest, agentServerPackageJsonPath: join(root, "package.json"),
      agentRuntimePackageJsonPath: null, openCommand: async () => command,
    }),
    openRuntime,
    prepareSandbox: async input => {
      const sandbox = await prepareAcpxRuntimeSandbox(input);
      skillsHomes.push(join(sandbox.agentHomeDirectory, "skills"));
      return sandbox;
    },
    retainAdmissionCleanup: cleanup => { cleanups.push(cleanup); },
    reportRetainedCleanupFailure: () => undefined,
  };
  return { options, dependencies, root };
}
function runtimePort(): AcpxRuntimePort {
  return {
    identity: async () => ({ acpxRecordId: "record-1", backendSessionId: "backend-1", agentSessionId: "agent-1" }),
    getStatus: async () => ({ models: { currentModelId: MODEL, availableModelIds: [MODEL] } }),
    startTurn: () => { throw new Error("no turn in this test"); },
    close: async () => undefined,
  };
}
type UrlServer = Extract<AcpxRuntimePortOpenOptions["mcpServers"][number], { url: string }>;
const desktop = (launch: AcpxRuntimePortOpenOptions | undefined) =>
  launch?.mcpServers.find((server): server is UrlServer => "url" in server && server.name === "desktop");
const relayStatus = (server: UrlServer) => fetch(server.url, { method: "POST" }).then(response => response.status, () => "closed");

describe("ACPX runtime host direct HTTP MCP relay", () => {
  it("attaches a relay to a Claude run, keeps the target out of the launch, and closes it with the host", async () => {
    let launch: AcpxRuntimePortOpenOptions | undefined;
    const { options, dependencies } = await fixture(async opened => { launch = opened; return runtimePort(); });
    const host = await AcpxRuntimeHost.open(options, dependencies);
    let server: UrlServer;
    try {
      expect(launch!.mcpServers.map(({ name, runnerOwned }) => [name, runnerOwned])).toEqual([["desktop", false], ["paperclip", true]]);
      server = desktop(launch)!;
      expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
      expect(launch!.launchEnvironment.OTHER).toBe("kept");
      expect(JSON.stringify([launch!.launchEnvironment, launch!.mcpServers, host.persistedEnvironment()])).not.toMatch(/DESKTOP_MCP|fixture-real-token/);
      expect(await relayStatus(server)).toBe(401);
    } finally { await host.close({ reason: "direct MCP relay verified" }); }
    expect(await relayStatus(server)).toBe("closed");
  });

  it("closes the relay when the provider fails to start", async () => {
    let launch: AcpxRuntimePortOpenOptions | undefined;
    const { options, dependencies } = await fixture(async opened => { launch = opened; throw new Error("provider did not start"); });
    await expect(AcpxRuntimeHost.open(options, dependencies)).rejects.toThrow("provider did not start");
    expect(await relayStatus(desktop(launch)!)).toBe("closed");
  });

  it.each([
    ["a read-only run", { providerPolicy: { readOnly: true }, permissionMode: "approve-reads" }],
    ["a run without a tool bridge to own it", { semanticTools: undefined }],
  ] as const)("starts no relay for %s and still removes the settings", async (_label, change) => {
    let launch: AcpxRuntimePortOpenOptions | undefined;
    const { options, dependencies } = await fixture(async opened => { launch = opened; return runtimePort(); });
    const host = await AcpxRuntimeHost.open({ ...options, ...change }, dependencies);
    try {
      expect(desktop(launch)).toBeUndefined();
      expect(JSON.stringify(launch!.launchEnvironment)).not.toMatch(/DESKTOP_MCP|fixture-real-token/);
    } finally { await host.close({ reason: "direct MCP relay verified" }); }
  });

  it("refuses a name that an assigned stdio MCP server already has", async () => {
    let launched = false;
    const { options, dependencies, root } = await fixture(async () => { launched = true; return runtimePort(); });
    const command = join(root, "stdio-server");
    await writeFile(command, "#!/bin/sh\n", { mode: 0o755 });
    const stdio = (name: string) => JSON.stringify([{ name, command, args: [], env: {}, serialResource: join(root, "serial"),
      sha256: `sha256:${createHash("sha256").update("#!/bin/sh\n").digest("hex")}` }]);
    const environment = { ...options.environment, PAPERCLIP_NATIVE_MCP_PROXY: command };
    await expect(AcpxRuntimeHost.open({ ...options, environment: { ...environment, PAPERCLIP_NATIVE_MCP_STDIO: stdio("desktop") } }, dependencies))
      .rejects.toThrow("direct HTTP MCP binding is invalid: name");
    expect(launched).toBe(false);
    let launch: AcpxRuntimePortOpenOptions | undefined;
    const other = await fixture(async opened => { launch = opened; return runtimePort(); });
    const host = await AcpxRuntimeHost.open({ ...other.options, environment: { ...environment, PAPERCLIP_NATIVE_MCP_STDIO: stdio("files") } }, other.dependencies);
    try { expect(launch!.mcpServers.map(server => server.name)).toEqual(["files", "desktop", "paperclip"]); }
    finally { await host.close({ reason: "direct MCP relay verified" }); }
  });

  it("refuses a target without a token before the provider launches", async () => {
    let launched = false;
    const { options, dependencies } = await fixture(async () => { launched = true; return runtimePort(); });
    await expect(AcpxRuntimeHost.open({ ...options, environment: { DESKTOP_MCP_URL: "http://127.0.0.1:9/mcp" } }, dependencies))
      .rejects.toThrow("direct HTTP MCP binding is invalid: token");
    expect(launched).toBe(false);
  });
});
