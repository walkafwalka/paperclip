import type { DirectHttpMcpCallRecord, DirectHttpMcpRefusal } from "../drivers/direct-http-mcp.js";

export function createDirectMcpNotices(sidecar: {
  turnId(): string | null;
  notice(payload: Record<string, unknown>, turnId: string): void;
  diagnostic(code: string, message: string): void;
}) {
  let calls = 0;
  let refusal: DirectHttpMcpRefusal | null = null;
  const reportRefusal = (): void => {
    const turnId = sidecar.turnId();
    if (refusal === null || turnId === null) return;
    const { server, httpStatus } = refusal;
    refusal = null;
    const reason = `the server refused the configured credential (HTTP ${httpStatus})`;
    sidecar.notice({
      type: "provider_notice", severity: "warning", category: "mcp_server_startup_failed",
      summary: `${server} MCP server failed to start: ${reason}`,
      details: [{ name: "server", value: server }, { name: "reason", value: reason }],
    }, turnId);
  };
  return {
    onCallStart(): (call: DirectHttpMcpCallRecord) => void {
      const turnId = sidecar.turnId();
      return (call) => {
        const ok = !call.error && call.httpStatus !== null && call.httpStatus < 400;
        const details = [
          { name: "server", value: call.server }, { name: "tool", value: call.tool },
          { name: "argumentsSha256", value: call.argumentsSha256 },
          { name: "httpStatus", value: String(call.httpStatus ?? "none") },
          { name: "durationMs", value: String(call.durationMs) }, { name: "requestBytes", value: String(call.requestBytes) },
          ...(call.error ? [{ name: "error", value: call.error }] : []),
        ];
        if (turnId === null || sidecar.turnId() !== turnId) {
          sidecar.diagnostic("direct_mcp_call", [...details, { name: "turn", value: turnId ?? "none" }].map(({ name, value }) => `${name}=${value}`).join(" "));
          return;
        }
        const outcome = call.error ? `failed (${call.error})` : `answered HTTP ${call.httpStatus}`;
        sidecar.notice({
          type: "provider_notice", severity: ok ? "info" : "warning", category: "direct_mcp_call",
          summary: `Direct ${call.server} tool ${call.tool} ${outcome}.`,
          noticeKey: `direct-mcp-${++calls}`, details,
        }, turnId);
      };
    },
    onRefused(reported: DirectHttpMcpRefusal): void {
      refusal = reported;
      if (sidecar.turnId() === null) sidecar.diagnostic("direct_mcp_refused", `server=${reported.server} httpStatus=${reported.httpStatus}`);
      reportRefusal();
    },
    reportRefusal,
  };
}
