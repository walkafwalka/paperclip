import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { configuredEnvironment, configuredEnvironmentProjection, configuredSecretEnvironment, CONFIGURED_ENVIRONMENT_KEYS, SECRET_ENVIRONMENT_KEYS } from "../configured-environment.js";
import {
  directHttpMcpTarget, startDirectHttpMcpRelay, withoutDirectHttpMcpEnvironment,
  type DirectHttpMcpCallRecord, type DirectHttpMcpRefusal, type DirectHttpMcpRelay,
} from "./direct-http-mcp.js";

const REAL_TOKEN = "fixture-real-token";
const closers: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of closers.splice(0)) await close(); });

interface Seen { method: string; url: string; headers: IncomingMessage["headers"]; body: string }
async function upstream(handler: (request: IncomingMessage, response: ServerResponse, body: string) => void) {
  const seen: Seen[] = [];
  const server: Server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8").on("data", (chunk: string) => { body += chunk; }).on("end", () => {
      seen.push({ method: request.method!, url: request.url!, headers: request.headers, body });
      handler(request, response, body);
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return { seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` };
}
async function relayTo(url: string) {
  const records: DirectHttpMcpCallRecord[] = [];
  const refusals: DirectHttpMcpRefusal[] = [];
  const starts = { count: 0 };
  const relay = await startDirectHttpMcpRelay({ name: "desktop", url, bearerToken: REAL_TOKEN },
    () => { starts.count += 1; return record => { records.push(record); }; }, refusal => { refusals.push(refusal); });
  closers.push(() => relay.close());
  return { relay, records, refusals, starts };
}
function call(relay: DirectHttpMcpRelay, message: unknown, init: RequestInit = {}) {
  return fetch(relay.binding.url, {
    method: "POST", body: typeof message === "string" ? message : JSON.stringify(message), ...init,
    headers: { authorization: `Bearer ${relay.binding.bearerToken}`, "content-type": "application/json", accept: "application/json, text/event-stream", ...init.headers },
  });
}
const toolCall = (name: string, args: unknown = {}) => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
const json = (response: ServerResponse, value: unknown) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));

describe("direct HTTP MCP target", () => {
  it("is absent without a URL and defaults the server name", () => {
    expect(directHttpMcpTarget({})).toBeNull();
    expect(directHttpMcpTarget({ DESKTOP_MCP_TOKEN: REAL_TOKEN, DESKTOP_MCP_NAME: "desktop" })).toBeNull();
    expect(directHttpMcpTarget({ DESKTOP_MCP_URL: " http://127.0.0.1:3211/mcp ", DESKTOP_MCP_TOKEN: ` ${REAL_TOKEN}\n` }))
      .toEqual({ name: "desktop", url: "http://127.0.0.1:3211/mcp", bearerToken: REAL_TOKEN });
    expect(directHttpMcpTarget({ DESKTOP_MCP_URL: "https://sandbox.example/mcp", DESKTOP_MCP_TOKEN: REAL_TOKEN, DESKTOP_MCP_NAME: "cua-1" })?.name).toBe("cua-1");
  });
  it.each([
    ["missing token", { DESKTOP_MCP_TOKEN: undefined }, "token"],
    ["token with a space", { DESKTOP_MCP_TOKEN: "two parts" }, "token"],
    ["token that is not a header value", { DESKTOP_MCP_TOKEN: "tøken" }, "token"],
    ["reserved name", { DESKTOP_MCP_NAME: "paperclip" }, "name"],
    ["reserved name prefix", { DESKTOP_MCP_NAME: "paperclip_runner_1" }, "name"],
    ["dotted name", { DESKTOP_MCP_NAME: "nested.server" }, "name"],
    ["unparsable URL", { DESKTOP_MCP_URL: "not a url" }, "url"],
    ["other scheme", { DESKTOP_MCP_URL: "file:///etc/passwd" }, "url"],
    ["credentials in the URL", { DESKTOP_MCP_URL: "http://user:pass@127.0.0.1/mcp" }, "url"],
  ])("refuses a %s without repeating a value", (_label, change, reason) => {
    const environment = { DESKTOP_MCP_URL: "http://127.0.0.1:3211/mcp", DESKTOP_MCP_TOKEN: REAL_TOKEN, ...change };
    let message = "";
    try { directHttpMcpTarget(environment); } catch (error) { message = (error as Error).message; }
    expect(message).toBe(`direct HTTP MCP binding is invalid: ${reason}`);
  });
});

describe("direct HTTP MCP environment", () => {
  it("returns the same environment when nothing is configured", () => {
    const environment = { OTHER: "kept" };
    expect(withoutDirectHttpMcpEnvironment(environment)).toBe(environment);
    expect(withoutDirectHttpMcpEnvironment(undefined)).toBeUndefined();
  });
  it("removes the settings and their names from the controller's lists, and nothing else", () => {
    const environment = {
      ...configuredEnvironmentProjection({
        DESKTOP_MCP_URL: "http://127.0.0.1:3211/mcp", DESKTOP_MCP_TOKEN: REAL_TOKEN, DESKTOP_MCP_NAME: "desktop",
        OTHER: "kept", OTHER_SECRET: "also-kept",
      }, ["DESKTOP_MCP_TOKEN", "OTHER_SECRET"]),
      PATH: "/usr/bin",
    };
    const before = JSON.stringify(environment);
    const stripped = withoutDirectHttpMcpEnvironment(environment);
    expect(JSON.stringify(environment)).toBe(before);
    expect(JSON.stringify(stripped)).not.toMatch(/DESKTOP_MCP|fixture-real-token|3211/);
    expect(stripped.PATH).toBe("/usr/bin");
    expect(configuredEnvironment(stripped)).toEqual({
      OTHER: "kept", OTHER_SECRET: "also-kept",
      [CONFIGURED_ENVIRONMENT_KEYS]: '["OTHER","OTHER_SECRET"]', [SECRET_ENVIRONMENT_KEYS]: '["OTHER_SECRET"]',
    });
    expect(configuredSecretEnvironment(stripped)).toEqual([{ name: "OTHER_SECRET", value: "also-kept" }]);
  });
  it("leaves a malformed list for the existing check to refuse", () => {
    const stripped = withoutDirectHttpMcpEnvironment({ DESKTOP_MCP_URL: "http://127.0.0.1:3211/mcp", [CONFIGURED_ENVIRONMENT_KEYS]: "{not json" });
    expect(stripped).toEqual({ [CONFIGURED_ENVIRONMENT_KEYS]: "{not json" });
    expect(() => configuredEnvironment(stripped)).toThrow("Invalid configured environment projection");
  });
});

describe("direct HTTP MCP relay", () => {
  it("gives the provider a loopback address and its own secret, never the real token", async () => {
    const { relay } = await relayTo("http://127.0.0.1:9/mcp");
    expect(relay.binding).toMatchObject({ name: "desktop", runnerOwned: false });
    expect(relay.binding.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(relay.binding.bearerToken).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(relay.binding)).not.toContain(REAL_TOKEN);
  });

  it("refuses a caller without the run's secret before contacting the target", async () => {
    const target = await upstream((_request, response) => json(response, {}));
    const { relay, records } = await relayTo(target.url);
    for (const authorization of [undefined, "Bearer wrong", `Bearer ${REAL_TOKEN}`, relay.binding.bearerToken]) {
      const response = await fetch(relay.binding.url, { method: "POST", body: JSON.stringify(toolCall("click")), headers: authorization ? { authorization } : {} });
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toBeNull();
    }
    expect(target.seen).toEqual([]);
    expect(records).toEqual([]);
  });

  it("forwards a call with the real token and only the MCP headers, and relays the answer", async () => {
    const target = await upstream((_request, response) => response.writeHead(200, {
      "content-type": "application/json", "mcp-session-id": "session-1", "set-cookie": "a=b", "www-authenticate": "Bearer",
    }).end('{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"image","data":"AAAA","mimeType":"image/png"}]}}'));
    const { relay, records } = await relayTo(target.url);
    const body = JSON.stringify(toolCall("get_desktop_state", { window: 1 }));
    const response = await call(relay, body, { headers: { "mcp-session-id": "session-1", "mcp-protocol-version": "2025-06-18", cookie: "c=d", "x-other": "dropped" } });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ result: { content: [{ type: "image" }] } });
    expect(response.headers.get("mcp-session-id")).toBe("session-1");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("www-authenticate")).toBeNull();
    expect(target.seen).toHaveLength(1);
    const seen = target.seen[0]!;
    expect(seen).toMatchObject({ method: "POST", url: "/mcp", body });
    expect(seen.headers).toMatchObject({ authorization: `Bearer ${REAL_TOKEN}`, "content-type": "application/json", "mcp-session-id": "session-1", "mcp-protocol-version": "2025-06-18" });
    expect(seen.headers.cookie).toBeUndefined();
    expect(seen.headers["x-other"]).toBeUndefined();
    expect(JSON.stringify(seen)).not.toContain(relay.binding.bearerToken);
    expect(records).toEqual([{
      server: "desktop", tool: "get_desktop_state", argumentsSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      httpStatus: 200, durationMs: expect.any(Number), requestBytes: Buffer.byteLength(body),
    }]);
    expect(JSON.stringify(records)).not.toMatch(/window|fixture-real-token/);
  });

  it("records every tool call, a batch included, and nothing else", async () => {
    const target = await upstream((_request, response) => json(response, {}));
    const { relay, records } = await relayTo(target.url);
    await (await call(relay, { jsonrpc: "2.0", id: 1, method: "tools/list" })).text();
    await (await call(relay, { jsonrpc: "2.0", method: "notifications/initialized" })).text();
    await (await call(relay, "not json")).text();
    expect(records).toEqual([]);
    await (await call(relay, [toolCall("click"), { jsonrpc: "2.0", id: 2, method: "tools/list" }, toolCall("type_text")])).text();
    expect(records.map(record => record.tool)).toEqual(["click", "type_text"]);
    await (await call(relay, toolCall(`bad name\n"<script>${"x".repeat(300)}`))).text();
    expect(records[2]!.tool).toMatch(/^bad\?name\?\?\?script\?x+$/);
    expect(records[2]!.tool).toHaveLength(128);
    expect(target.seen).toHaveLength(5);
  });

  it("passes the target's own failure status through and records it", async () => {
    const target = await upstream((_request, response) => response.writeHead(500, { "content-type": "application/json" }).end('{"error":"broken"}'));
    const { relay, records, refusals } = await relayTo(target.url);
    const response = await call(relay, toolCall("click"));
    expect(response.status).toBe(500);
    await response.text();
    expect(records).toMatchObject([{ tool: "click", httpStatus: 500 }]);
    expect(records[0]!.error).toBeUndefined();
    expect(refusals).toEqual([]);
  });

  it.each([401, 403])("reports once that the target refused the real token (%s)", async status => {
    const target = await upstream((_request, response) => response.writeHead(status, { "content-type": "application/json" }).end('{"error":"bad token"}'));
    const { relay, records, refusals } = await relayTo(target.url);
    const first = await call(relay, { jsonrpc: "2.0", id: 1, method: "initialize" });
    expect(first.status).toBe(status);
    await first.text();
    expect(refusals).toEqual([{ server: "desktop", httpStatus: status }]);
    expect(records).toEqual([]);
    await (await call(relay, toolCall("click"))).text();
    expect(refusals).toHaveLength(1);
    expect(records).toMatchObject([{ tool: "click", httpStatus: status }]);
  });

  it("does not report a refusal once the target has accepted a request", async () => {
    let status = 200;
    const target = await upstream((_request, response) => response.writeHead(status, { "content-type": "application/json" }).end("{}"));
    const { relay, records, refusals } = await relayTo(target.url);
    await (await call(relay, { jsonrpc: "2.0", id: 1, method: "initialize" })).text();
    status = 403;
    await (await call(relay, toolCall("click"))).text();
    expect(refusals).toEqual([]);
    expect(records).toMatchObject([{ tool: "click", httpStatus: 403 }]);
  });

  it("serves only /mcp and only the methods MCP uses", async () => {
    const target = await upstream((request, response) => request.method === "GET"
      ? response.writeHead(200, { "content-type": "text/event-stream" }).end("data: {}\n\n") : response.writeHead(204).end());
    const { relay } = await relayTo(target.url);
    const authorization = `Bearer ${relay.binding.bearerToken}`;
    expect((await fetch(relay.binding.url.replace("/mcp", "/other"), { headers: { authorization } })).status).toBe(404);
    for (const method of ["PUT", "PATCH", "OPTIONS", "HEAD"]) {
      expect((await fetch(relay.binding.url, { method, headers: { authorization } })).status).toBe(405);
    }
    expect(target.seen).toEqual([]);
    const stream = await fetch(relay.binding.url, { headers: { authorization, accept: "text/event-stream", "last-event-id": "7" } });
    expect(stream.headers.get("content-type")).toBe("text/event-stream");
    expect(await stream.text()).toBe("data: {}\n\n");
    expect((await fetch(relay.binding.url, { method: "DELETE", headers: { authorization, "mcp-session-id": "session-1" } })).status).toBe(204);
    expect(target.seen.map(({ method, body, headers }) => [method, body, headers["last-event-id"] ?? headers["mcp-session-id"]]))
      .toEqual([["GET", "", "7"], ["DELETE", "", "session-1"]]);
  });

  it("refuses an oversized request without forwarding it", async () => {
    const target = await upstream((_request, response) => json(response, {}));
    const { relay, records } = await relayTo(target.url);
    const status = await new Promise<number>((resolve, reject) => {
      const request = httpRequest(relay.binding.url, { method: "POST", headers: { authorization: `Bearer ${relay.binding.bearerToken}` } },
        response => { response.resume(); resolve(response.statusCode!); });
      request.on("error", reject);
      request.end(Buffer.alloc(4 * 1024 * 1024 + 1, "a"));
    });
    expect(status).toBe(413);
    expect(target.seen).toEqual([]);
    expect(records).toEqual([]);
  });

  it("does not follow a redirect with the real token", async () => {
    const elsewhere = await upstream((_request, response) => json(response, {}));
    const target = await upstream((_request, response) => response.writeHead(307, { location: elsewhere.url }).end());
    const { relay, records } = await relayTo(target.url);
    const response = await call(relay, toolCall("click"));
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "relay_failed" });
    expect(elsewhere.seen).toEqual([]);
    expect(records).toMatchObject([{ tool: "click", httpStatus: null, error: "upstream_unreachable" }]);
  });

  it("answers 502 without detail when the target is unreachable", async () => {
    const gone = await upstream(() => undefined);
    await closers.pop()!();
    const { relay, records } = await relayTo(gone.url);
    const response = await call(relay, toolCall("click"));
    expect(response.status).toBe(502);
    expect(await response.text()).toBe('{"error":"relay_failed"}');
    expect(records).toMatchObject([{ httpStatus: null, error: "upstream_unreachable" }]);
  });

  it("opens a call's record when the request arrives, before a stream that outlives its answer ends", async () => {
    let end!: () => void;
    const target = await upstream((_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" }).write('data: {"jsonrpc":"2.0","id":1,"result":{}}\n\n');
      end = () => response.end();
    });
    const { relay, records, starts } = await relayTo(target.url);
    await (await call(relay, { jsonrpc: "2.0", id: 1, method: "tools/list" })).body!.getReader().read();
    end();
    expect(starts.count).toBe(0);
    const response = await call(relay, toolCall("click"));
    expect(new TextDecoder().decode((await response.body!.getReader().read()).value)).toContain('"result"');
    expect(starts.count).toBe(1);
    expect(records).toEqual([]);
    end();
    await expect.poll(() => records).toMatchObject([{ tool: "click", httpStatus: 200 }]);
    expect(starts.count).toBe(1);
  });

  it("records an answer that breaks off as interrupted", async () => {
    const target = await upstream((_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write("data: partial\n\n", () => response.destroy());
    });
    const { relay, records } = await relayTo(target.url);
    const response = await call(relay, toolCall("click"));
    expect(response.status).toBe(200);
    await expect(response.text()).rejects.toThrow();
    await expect.poll(() => records).toMatchObject([{ httpStatus: 200, error: "response_interrupted" }]);
  });

  it("stops the target request when the caller goes away", async () => {
    let targetClosed!: () => void;
    const closed = new Promise<void>(resolve => { targetClosed = resolve; });
    const target = await upstream((request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" }).write("data: first\n\n");
      request.socket.on("close", targetClosed);
    });
    const { relay, records } = await relayTo(target.url);
    const abort = new AbortController();
    const response = await call(relay, toolCall("wait"), { signal: abort.signal });
    await response.body!.getReader().read();
    abort.abort();
    await closed;
    await expect.poll(() => records).toMatchObject([{ tool: "wait", httpStatus: 200, error: "aborted" }]);
  });

  it("close ends calls in flight, stops listening and can be repeated", async () => {
    const target = await upstream(() => undefined);
    const { relay, records } = await relayTo(target.url);
    const pending = call(relay, toolCall("wait")).then(response => response.status, () => "failed");
    await expect.poll(() => target.seen.length).toBe(1);
    const first = relay.close();
    expect(relay.close()).toBe(first);
    await first;
    expect(await pending).toBe("failed");
    expect(records).toMatchObject([{ tool: "wait", httpStatus: null, error: "aborted" }]);
    await expect(call(relay, toolCall("click"))).rejects.toThrow();
    await relay.close();
  });

  it("keeps relaying when the record callback throws", async () => {
    const target = await upstream((_request, response) => json(response, { ok: true }));
    let starts = 0;
    const relay = await startDirectHttpMcpRelay({ name: "desktop", url: target.url, bearerToken: REAL_TOKEN },
      () => { if (++starts > 1) throw new Error("log failed"); return () => { throw new Error("log failed"); }; }, () => { throw new Error("log failed"); });
    closers.push(() => relay.close());
    expect(await (await call(relay, toolCall("click"))).json()).toEqual({ ok: true });
    expect(await (await call(relay, toolCall("click"))).json()).toEqual({ ok: true });
    expect(starts).toBe(2);
  });
});
