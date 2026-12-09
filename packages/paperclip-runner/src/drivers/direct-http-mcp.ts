import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { CONFIGURED_ENVIRONMENT_KEYS, SECRET_ENVIRONMENT_KEYS } from "../configured-environment.js";
import { GENERATED_ACPX_DIRECT_HTTP_MCP_NAME_ENV, GENERATED_ACPX_DIRECT_HTTP_MCP_TOKEN_ENV, GENERATED_ACPX_DIRECT_HTTP_MCP_URL_ENV } from "./acpx/generated-sidecar-contract.js";

export const DIRECT_HTTP_MCP_URL_ENV = GENERATED_ACPX_DIRECT_HTTP_MCP_URL_ENV;
export const DIRECT_HTTP_MCP_TOKEN_ENV = GENERATED_ACPX_DIRECT_HTTP_MCP_TOKEN_ENV;
export const DIRECT_HTTP_MCP_NAME_ENV = GENERATED_ACPX_DIRECT_HTTP_MCP_NAME_ENV;
const DIRECT_HTTP_MCP_ENV_NAMES = [DIRECT_HTTP_MCP_URL_ENV, DIRECT_HTTP_MCP_TOKEN_ENV, DIRECT_HTTP_MCP_NAME_ENV];
const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
const FORWARDED_METHODS = ["POST", "GET", "DELETE"];
const FORWARDED_REQUEST_HEADERS = ["content-type", "accept", "mcp-session-id", "mcp-protocol-version", "last-event-id"];
const FORWARDED_RESPONSE_HEADERS = ["content-type", "mcp-session-id", "cache-control"];

export interface DirectHttpMcpRefusal { server: string; httpStatus: number }
export interface DirectHttpMcpTarget { name: string; url: string; bearerToken: string }
export interface DirectHttpMcpBinding { name: string; url: string; bearerToken: string; runnerOwned: false }
export interface DirectHttpMcpRelay { binding: DirectHttpMcpBinding; close(): Promise<void> }
export interface DirectHttpMcpCallRecord {
  server: string; tool: string; argumentsSha256: string;
  httpStatus: number | null;
  durationMs: number; requestBytes: number;
  error?: "aborted" | "upstream_timeout" | "upstream_unreachable" | "response_interrupted";
}
export type DirectHttpMcpCallStart = () => (record: DirectHttpMcpCallRecord) => void;

export function directHttpMcpTarget(environment: NodeJS.ProcessEnv): DirectHttpMcpTarget | null {
  const rawUrl = environment[DIRECT_HTTP_MCP_URL_ENV]?.trim();
  if (!rawUrl) return null;
  const invalid = (reason: string) => new Error(`direct HTTP MCP binding is invalid: ${reason}`);
  const bearerToken = environment[DIRECT_HTTP_MCP_TOKEN_ENV]?.trim();
  if (!bearerToken || !/^[\x21-\x7e]{1,4096}$/.test(bearerToken)) throw invalid("token");
  const name = environment[DIRECT_HTTP_MCP_NAME_ENV]?.trim() || "desktop";
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name) || name === "paperclip" || name.startsWith("paperclip_runner_")) throw invalid("name");
  let url: URL;
  try { url = new URL(rawUrl); } catch { throw invalid("url"); }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) throw invalid("url");
  return { name, url: url.toString(), bearerToken };
}

export function withoutDirectHttpMcpEnvironment<T extends NodeJS.ProcessEnv | undefined>(environment: T): T {
  if (!environment || !DIRECT_HTTP_MCP_ENV_NAMES.some((name) => Object.hasOwn(environment, name))) return environment;
  const copy = { ...environment };
  for (const name of DIRECT_HTTP_MCP_ENV_NAMES) delete copy[name];
  for (const marker of [CONFIGURED_ENVIRONMENT_KEYS, SECRET_ENVIRONMENT_KEYS]) {
    const raw = copy[marker];
    if (raw === undefined) continue;
    try {
      const names: unknown = JSON.parse(raw);
      if (Array.isArray(names)) copy[marker] = JSON.stringify(names.filter((name) => !DIRECT_HTTP_MCP_ENV_NAMES.includes(name as string)));
    } catch {}
  }
  return copy as T;
}

export async function startDirectHttpMcpRelay(
  target: DirectHttpMcpTarget,
  onCallStart?: DirectHttpMcpCallStart,
  onRefused?: (refusal: DirectHttpMcpRefusal) => void,
): Promise<DirectHttpMcpRelay> {
  const secret = randomBytes(32).toString("hex");
  const expected = Buffer.from(`Bearer ${secret}`);
  const inFlight = new Set<AbortController>();
  let closing: Promise<void> | null = null;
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
    const calls = onCallStart ? toolCalls(body) : [];
    const started = Date.now();
    let finish: ReturnType<DirectHttpMcpCallStart> | null = null;
    if (calls.length > 0) {
      try { finish = onCallStart!(); } catch {}
    }
    const record = (httpStatus: number | null, error?: DirectHttpMcpCallRecord["error"]) => {
      for (const call of calls) {
        try {
          finish?.({ server: target.name, ...call, httpStatus, durationMs: Date.now() - started, requestBytes: body.length, ...(error ? { error } : {}) });
        } catch {}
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
      const upstream = await fetch(target.url, {
        method, headers, signal: controller.signal, redirect: "error",
        ...(method === "POST" ? { body } : {}),
      });
      status = upstream.status;
      if (refusalPossible && (status === 401 || status === 403)) {
        refusalPossible = false;
        try { onRefused?.({ server: target.name, httpStatus: status }); } catch {}
      } else if (upstream.ok) refusalPossible = false;
      const out: Record<string, string> = {};
      for (const name of FORWARDED_RESPONSE_HEADERS) {
        const value = upstream.headers.get(name);
        if (value !== null) out[name] = value;
      }
      response.writeHead(status, out);
      if (upstream.body) await pipeline(Readable.fromWeb(upstream.body as never), response);
      else response.end();
      record(status);
    } catch (error) {
      const { name, code, cause } = error as { name?: string; code?: string; cause?: { code?: string } };
      record(status, name === "AbortError" || code === "ERR_STREAM_PREMATURE_CLOSE" ? "aborted"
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
    close: () => closing ??= new Promise<void>((resolve) => {
      for (const controller of inFlight) controller.abort();
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}

function toolCalls(body: Buffer): Array<{ tool: string; argumentsSha256: string }> {
  if (!body.length) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(body.toString("utf8")); } catch { return []; }
  return (Array.isArray(parsed) ? parsed : [parsed]).flatMap((value) => {
    const message = value as { method?: unknown; params?: { name?: unknown; arguments?: unknown } } | null;
    if (message?.method !== "tools/call" || typeof message.params?.name !== "string") return [];
    return [{
      tool: message.params.name.slice(0, 128).replace(/[^\w.\-/]/g, "?") || "?",
      argumentsSha256: createHash("sha256").update(JSON.stringify(message.params.arguments ?? {})).digest("hex"),
    }];
  });
}
