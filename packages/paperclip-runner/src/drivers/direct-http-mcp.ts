// Attach one external HTTP MCP server (a desktop sandbox) straight to a Claude
// run so image results arrive as native image blocks, without handing the
// provider the server's real credential.
//
// The Runner keeps the real bearer token and starts a loopback relay. The
// provider is given only the relay's address and a random secret that lives
// as long as this run. A request is forwarded with the headers MCP needs and
// the real Authorization header; its body is not changed.
//
// The relay sets no deadline of its own: the caller's disconnect and close()
// end a request, and Node's fetch gives up after five minutes without
// response headers or without a further response chunk.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { CONFIGURED_ENVIRONMENT_KEYS, SECRET_ENVIRONMENT_KEYS } from "../configured-environment.js";

export const DIRECT_HTTP_MCP_URL_ENV = "DESKTOP_MCP_URL";
export const DIRECT_HTTP_MCP_TOKEN_ENV = "DESKTOP_MCP_TOKEN";
export const DIRECT_HTTP_MCP_NAME_ENV = "DESKTOP_MCP_NAME";
const DIRECT_HTTP_MCP_ENV_NAMES = [DIRECT_HTTP_MCP_URL_ENV, DIRECT_HTTP_MCP_TOKEN_ENV, DIRECT_HTTP_MCP_NAME_ENV];
const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
const FORWARDED_METHODS = ["POST", "GET", "DELETE"];
const FORWARDED_REQUEST_HEADERS = ["content-type", "accept", "mcp-session-id", "mcp-protocol-version", "last-event-id"];
const FORWARDED_RESPONSE_HEADERS = ["content-type", "mcp-session-id", "cache-control"];

/** The target refused the Runner's own credential, so the provider has no tools from it. */
export interface DirectHttpMcpRefusal { server: string; httpStatus: number }
export interface DirectHttpMcpTarget { name: string; url: string; bearerToken: string }
export interface DirectHttpMcpBinding { name: string; url: string; bearerToken: string; runnerOwned: false }
export interface DirectHttpMcpRelay { binding: DirectHttpMcpBinding; close(): Promise<void> }
/** One line per relayed `tools/call`, for the run's own log. Never carries arguments or results. */
export interface DirectHttpMcpCallRecord {
  server: string; tool: string; argumentsSha256: string;
  /** The target's answer; null when it never answered. */
  httpStatus: number | null;
  durationMs: number; requestBytes: number;
  error?: "aborted" | "upstream_timeout" | "upstream_unreachable" | "response_interrupted";
}

/**
 * Read the target from the Runner's environment. Returns null when no URL is
 * configured. A URL with a missing or unusable token, name or address throws,
 * so a misconfigured run fails at admission instead of starting without the
 * tools it was given. The message names the setting, never its value.
 */
export function directHttpMcpTarget(environment: NodeJS.ProcessEnv): DirectHttpMcpTarget | null {
  const rawUrl = environment[DIRECT_HTTP_MCP_URL_ENV]?.trim();
  if (!rawUrl) return null;
  const invalid = (reason: string) => new Error(`direct HTTP MCP binding is invalid: ${reason}`);
  const bearerToken = environment[DIRECT_HTTP_MCP_TOKEN_ENV]?.trim();
  // Visible ASCII only: anything else cannot be sent as a header value.
  if (!bearerToken || !/^[\x21-\x7e]{1,4096}$/.test(bearerToken)) throw invalid("token");
  const name = environment[DIRECT_HTTP_MCP_NAME_ENV]?.trim() || "desktop";
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name) || name === "paperclip" || name.startsWith("paperclip_runner_")) throw invalid("name");
  let url: URL;
  try { url = new URL(rawUrl); } catch { throw invalid("url"); }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) throw invalid("url");
  return { name, url: url.toString(), bearerToken };
}

/** The same environment without the target's settings, for everything the provider can read. */
export function withoutDirectHttpMcpEnvironment<T extends NodeJS.ProcessEnv | undefined>(environment: T): T {
  if (!environment || !DIRECT_HTTP_MCP_ENV_NAMES.some((name) => Object.hasOwn(environment, name))) return environment;
  const copy = { ...environment };
  for (const name of DIRECT_HTTP_MCP_ENV_NAMES) delete copy[name];
  // The controller lists the names it configured; a listed name must keep a
  // value, so drop ours from those lists too.
  for (const marker of [CONFIGURED_ENVIRONMENT_KEYS, SECRET_ENVIRONMENT_KEYS]) {
    const raw = copy[marker];
    if (raw === undefined) continue;
    try {
      const names: unknown = JSON.parse(raw);
      if (Array.isArray(names)) copy[marker] = JSON.stringify(names.filter((name) => !DIRECT_HTTP_MCP_ENV_NAMES.includes(name as string)));
    } catch { /* Left as it is: the existing check refuses a malformed list. */ }
  }
  return copy as T;
}

export async function startDirectHttpMcpRelay(
  target: DirectHttpMcpTarget,
  onCall?: (record: DirectHttpMcpCallRecord) => void,
  /** Called at most once: the target answered 401 or 403 before it accepted any request. */
  onRefused?: (refusal: DirectHttpMcpRefusal) => void,
): Promise<DirectHttpMcpRelay> {
  const secret = randomBytes(32).toString("hex");
  const expected = Buffer.from(`Bearer ${secret}`);
  const inFlight = new Set<AbortController>();
  let closing: Promise<void> | null = null;
  // Cleared for good by the first accepted request or the first report.
  let refusalPossible = true;
  const server: Server = createServer((request, response) => {
    void relay(request, response).catch(() => {
      if (response.headersSent) response.destroy();
      else response.writeHead(502, { "content-type": "application/json" }).end('{"error":"relay_failed"}');
    });
  });

  async function relay(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const given = Buffer.from(String(request.headers.authorization ?? ""));
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      response.writeHead(401, { "content-type": "application/json" }).end('{"error":"unauthorized"}');
      return;
    }
    if (new URL(request.url ?? "/", "http://relay").pathname !== "/mcp") {
      response.writeHead(404, { "content-type": "application/json" }).end('{"error":"not_found"}');
      return;
    }
    const method = request.method ?? "";
    if (!FORWARDED_METHODS.includes(method)) {
      response.writeHead(405, { "content-type": "application/json", allow: FORWARDED_METHODS.join(", ") }).end('{"error":"method_not_allowed"}');
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      size += (chunk as Buffer).length;
      if (size > MAX_REQUEST_BYTES) {
        response.writeHead(413, { "content-type": "application/json" }).end('{"error":"request_too_large"}');
        return;
      }
      chunks.push(chunk as Buffer);
    }
    const body = Buffer.concat(chunks);
    const calls = onCall ? toolCalls(body) : [];
    const started = Date.now();
    const record = (httpStatus: number | null, error?: DirectHttpMcpCallRecord["error"]) => {
      for (const call of calls) {
        try {
          onCall!({ server: target.name, ...call, httpStatus, durationMs: Date.now() - started, requestBytes: body.length, ...(error ? { error } : {}) });
        } catch { /* A log line must never change the call. */ }
      }
    };
    const headers: Record<string, string> = { authorization: `Bearer ${target.bearerToken}` };
    for (const name of FORWARDED_REQUEST_HEADERS) {
      const value = request.headers[name];
      if (typeof value === "string") headers[name] = value;
    }
    const controller = new AbortController();
    inFlight.add(controller);
    response.on("close", () => { if (!response.writableEnded) controller.abort(); });
    let status: number | null = null;
    try {
      // A redirect is refused: the real credential goes to the configured address only.
      const upstream = await fetch(target.url, {
        method, headers, signal: controller.signal, redirect: "error",
        ...(method === "POST" ? { body } : {}),
      });
      status = upstream.status;
      if (refusalPossible && (status === 401 || status === 403)) {
        // A wrong or expired token fails the provider's first request, which
        // is not a tool call and would otherwise leave no trace. Once the
        // target has accepted a request, a later 401 or 403 is about that one
        // request, and a tool call's own record already shows it.
        refusalPossible = false;
        try { onRefused?.({ server: target.name, httpStatus: status }); } catch { /* As for a call record. */ }
      } else if (upstream.ok) refusalPossible = false;
      const out: Record<string, string> = {};
      for (const name of FORWARDED_RESPONSE_HEADERS) {
        const value = upstream.headers.get(name);
        if (value !== null) out[name] = value;
      }
      response.writeHead(status, out);
      // Settles when the caller goes away mid-stream too.
      if (upstream.body) await pipeline(Readable.fromWeb(upstream.body as never), response);
      else response.end();
      record(status);
    } catch (error) {
      // The caller leaving or close() shows as an abort or an early close of
      // the response; anything else is the target's failure.
      const { name, code, cause } = error as { name?: string; code?: string; cause?: { code?: string } };
      record(status, name === "AbortError" || code === "ERR_STREAM_PREMATURE_CLOSE" ? "aborted"
        // Node's fetch waited five minutes without response headers or a further chunk.
        : cause?.code === "UND_ERR_HEADERS_TIMEOUT" || cause?.code === "UND_ERR_BODY_TIMEOUT" ? "upstream_timeout"
        : status === null ? "upstream_unreachable" : "response_interrupted");
      throw error;
    } finally {
      inFlight.delete(controller);
    }
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  server.unref();
  const { port } = server.address() as AddressInfo;
  return {
    binding: { name: target.name, url: `http://127.0.0.1:${port}/mcp`, bearerToken: secret, runnerOwned: false },
    // Cleanup may be retried, so a second close joins the first.
    close: () => closing ??= new Promise<void>((resolve) => {
      for (const controller of inFlight) controller.abort();
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}

/** The `tools/call` messages in a request body; a JSON-RPC batch can carry several. */
function toolCalls(body: Buffer): Array<{ tool: string; argumentsSha256: string }> {
  if (!body.length) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(body.toString("utf8")); } catch { return []; }
  return (Array.isArray(parsed) ? parsed : [parsed]).flatMap((value) => {
    const message = value as { method?: unknown; params?: { name?: unknown; arguments?: unknown } } | null;
    if (message?.method !== "tools/call" || typeof message.params?.name !== "string") return [];
    return [{
      // The name comes from the provider and ends up in a stored notice.
      tool: message.params.name.slice(0, 128).replace(/[^\w.\-/]/g, "?") || "?",
      argumentsSha256: createHash("sha256").update(JSON.stringify(message.params.arguments ?? {})).digest("hex"),
    }];
  });
}
