import type { DirectHttpMcpCallRecord, DirectHttpMcpRefusal } from "../drivers/direct-http-mcp.js";

/**
 * Run notices for a direct HTTP MCP server. Its calls do not pass the tool
 * gateway, so each one is stored with the turn that is active when the server
 * has answered; outside a turn it becomes a diagnostic line.
 */
export function createDirectMcpNotices(sidecar: {
  turnId(): string | null;
  notice(payload: Record<string, unknown>, turnId: string): void;
  diagnostic(code: string, message: string): void;
}) {
  let calls = 0;
  let refusal: DirectHttpMcpRefusal | null = null;
  /** The provider connects before the first turn, so a refusal may have to wait for one. */
  const reportRefusal = (): void => {
    const turnId = sidecar.turnId();
    if (refusal === null || turnId === null) return;
    const { server, httpStatus } = refusal;
    refusal = null;
    sidecar.notice({
      type: "provider_notice", severity: "warning", category: "direct_mcp_refused",
      summary: `Direct ${server} server answered HTTP ${httpStatus} before accepting any request; its tools are probably unavailable. Check the configured token.`,
      details: [{ name: "server", value: server }, { name: "httpStatus", value: String(httpStatus) }],
    }, turnId);
  };
  return {
    onCall(call: DirectHttpMcpCallRecord): void {
      const ok = !call.error && call.httpStatus !== null && call.httpStatus < 400;
      const details = [
        { name: "server", value: call.server }, { name: "tool", value: call.tool },
        { name: "argumentsSha256", value: call.argumentsSha256 },
        { name: "httpStatus", value: String(call.httpStatus ?? "none") },
        { name: "durationMs", value: String(call.durationMs) }, { name: "requestBytes", value: String(call.requestBytes) },
        ...(call.error ? [{ name: "error", value: call.error }] : []),
      ];
      const turnId = sidecar.turnId();
      if (turnId === null) {
        sidecar.diagnostic("direct_mcp_call", details.map(({ name, value }) => `${name}=${value}`).join(" "));
        return;
      }
      // The HTTP status is all the relay reads: a tool can still report its
      // own error inside an answer with status 200.
      const outcome = call.error ? `failed (${call.error})` : `answered HTTP ${call.httpStatus}`;
      sidecar.notice({
        type: "provider_notice", severity: ok ? "info" : "warning", category: "direct_mcp_call",
        summary: `Direct ${call.server} tool ${call.tool} ${outcome}.`,
        noticeKey: `direct-mcp-${++calls}`, details,
      }, turnId);
    },
    onRefused(reported: DirectHttpMcpRefusal): void {
      refusal = reported;
      // No turn may follow, so leave a trace now; the notice still waits for one.
      if (sidecar.turnId() === null) sidecar.diagnostic("direct_mcp_refused", `server=${reported.server} httpStatus=${reported.httpStatus}`);
      reportRefusal();
    },
    reportRefusal,
  };
}
