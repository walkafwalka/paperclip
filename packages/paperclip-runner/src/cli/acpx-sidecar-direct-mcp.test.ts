import { describe, expect, it } from "vitest";
import type { DirectHttpMcpCallRecord } from "../drivers/direct-http-mcp.js";
import { createDirectMcpNotices } from "./acpx-sidecar-direct-mcp.js";

function sidecar() {
  const state: { turnId: string | null } = { turnId: null };
  const notices: Array<{ payload: Record<string, unknown>; turnId: string }> = [];
  const diagnostics: Array<[string, string]> = [];
  const direct = createDirectMcpNotices({
    turnId: () => state.turnId,
    notice: (payload, turnId) => { notices.push({ payload, turnId }); },
    diagnostic: (code, message) => { diagnostics.push([code, message]); },
  });
  return { state, notices, diagnostics, direct };
}
const call = (change: Partial<DirectHttpMcpCallRecord> = {}): DirectHttpMcpCallRecord => ({
  server: "desktop", tool: "click", argumentsSha256: "a".repeat(64), httpStatus: 200, durationMs: 12, requestBytes: 80, ...change,
});

describe("ACPX sidecar direct HTTP MCP notices", () => {
  it("stores one notice per call with the active turn, each under its own key", () => {
    const { state, notices, diagnostics, direct } = sidecar();
    state.turnId = "turn-1";
    direct.onCallStart()(call());
    direct.onCallStart()(call({ tool: "type_text" }));
    expect(notices).toEqual([
      { turnId: "turn-1", payload: {
        type: "provider_notice", severity: "info", category: "direct_mcp_call", noticeKey: "direct-mcp-1",
        summary: "Direct desktop tool click answered HTTP 200.",
        details: [
          { name: "server", value: "desktop" }, { name: "tool", value: "click" }, { name: "argumentsSha256", value: "a".repeat(64) },
          { name: "httpStatus", value: "200" }, { name: "durationMs", value: "12" }, { name: "requestBytes", value: "80" },
        ],
      } },
      { turnId: "turn-1", payload: expect.objectContaining({ noticeKey: "direct-mcp-2", summary: "Direct desktop tool type_text answered HTTP 200." }) },
    ]);
    expect(diagnostics).toEqual([]);
  });

  it.each([
    ["a failure status", { httpStatus: 500 }, "Direct desktop tool click answered HTTP 500.", "500"],
    ["no answer", { httpStatus: null, error: "upstream_timeout" as const }, "Direct desktop tool click failed (upstream_timeout).", "none"],
    ["an answer that broke off", { error: "response_interrupted" as const }, "Direct desktop tool click failed (response_interrupted).", "200"],
  ])("warns about %s", (_label, change, summary, httpStatus) => {
    const { state, notices, direct } = sidecar();
    state.turnId = "turn-1";
    direct.onCallStart()(call(change));
    expect(notices).toHaveLength(1);
    expect(notices[0]!.payload).toMatchObject({ severity: "warning", summary });
    expect(notices[0]!.payload.details).toContainEqual({ name: "httpStatus", value: httpStatus });
    const { error } = call(change);
    if (error) expect(notices[0]!.payload.details).toContainEqual({ name: "error", value: error });
  });

  const line = (turn: string) => `server=desktop tool=click argumentsSha256=${"a".repeat(64)} httpStatus=200 durationMs=12 requestBytes=80 turn=${turn}`;

  it("writes a diagnostic line for a call made outside a turn", () => {
    const { state, notices, diagnostics, direct } = sidecar();
    const finish = direct.onCallStart();
    state.turnId = "turn-1";
    finish(call());
    expect(notices).toEqual([]);
    expect(diagnostics).toEqual([["direct_mcp_call", line("none")]]);
  });

  it.each([["the next turn", "turn-2"], ["no turn", null]])("keeps a call with the turn that made it when it ends in %s", (_label, later) => {
    const { state, notices, diagnostics, direct } = sidecar();
    state.turnId = "turn-1";
    const finish = direct.onCallStart();
    state.turnId = later;
    finish(call());
    expect(notices).toEqual([]);
    expect(diagnostics).toEqual([["direct_mcp_call", line("turn-1")]]);
  });

  it("holds a refusal from before the first turn and reports it once in that turn", () => {
    const { state, notices, diagnostics, direct } = sidecar();
    direct.onRefused({ server: "desktop", httpStatus: 401 });
    direct.reportRefusal();
    expect(notices).toEqual([]);
    expect(diagnostics).toEqual([["direct_mcp_refused", "server=desktop httpStatus=401"]]);
    state.turnId = "turn-1";
    direct.reportRefusal();
    direct.reportRefusal();
    expect(notices).toEqual([{ turnId: "turn-1", payload: {
      type: "provider_notice", severity: "warning", category: "mcp_server_startup_failed",
      summary: "desktop MCP server failed to start: the server refused the configured credential (HTTP 401)",
      details: [{ name: "server", value: "desktop" }, { name: "reason", value: "the server refused the configured credential (HTTP 401)" }],
    } }]);
  });

  it("reports a refusal during a turn at once", () => {
    const { state, notices, diagnostics, direct } = sidecar();
    state.turnId = "turn-2";
    direct.onRefused({ server: "desktop", httpStatus: 403 });
    expect(notices.map(({ turnId, payload }) => [turnId, payload.category])).toEqual([["turn-2", "mcp_server_startup_failed"]]);
    expect(diagnostics).toEqual([]);
  });
});
