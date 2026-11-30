/**
 * Tests for the POSOS routes and server/lib/pososMcp.ts, driven over real
 * HTTP against a minimal Express app. POSOS itself is never contacted: the
 * global `fetch` the server uses for the token and MCP calls is stubbed.
 */

import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface TestResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

const POSOS_ENV = [
  "POSOS_CLIENT_ID",
  "POSOS_CLIENT_SECRET",
  "POSOS_TOKEN_URL",
  "POSOS_MCP_URL",
  "POSOS_SCOPE",
];

let server: http.Server;
let port: number;
const fetchMock = vi.fn();

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

/** A complete credential set, with per-test overrides. */
function fullCreds(overrides: Record<string, string> = {}) {
  return {
    clientId: "acme",
    clientSecret: "s",
    tokenUrl: "https://token.example.com/oauth/v2/token",
    mcpUrl: "https://mcp.example.com/api/v1/mcp",
    scope: "openid",
    ...overrides,
  };
}

/** Stub POSOS: token endpoint, MCP initialize, and a tools/call echo. */
function stubPosos({ tokenStatus = 200 }: { tokenStatus?: number } = {}) {
  fetchMock.mockImplementation(async (url: string, init: RequestInit) => {
    if (url.includes("/oauth/")) {
      return tokenStatus === 200
        ? jsonResponse({ access_token: "posos-token", expires_in: 3600 })
        : jsonResponse({ error: "invalid_client" }, tokenStatus);
    }
    const rpc = JSON.parse(String(init.body));
    if (rpc.method === "initialize") {
      return jsonResponse({ result: {} }, 200, { "mcp-session-id": "mcp-1" });
    }
    if (rpc.method === "notifications/initialized") {
      return new Response("", { status: 202 });
    }
    const text = JSON.stringify({ echo: rpc.params });
    return new Response(
      `event: message\ndata: ${JSON.stringify({ result: { content: [{ type: "text", text }] } })}\n\n`,
      {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      },
    );
  });
}

async function startServer() {
  vi.resetModules();
  const { default: router } = await import("./posos");
  const app = express();
  app.use(express.json());
  app.use("/api/posos", router);
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  port = (server.address() as AddressInfo).port;
}

function request(
  method: string,
  path: string,
  { cookie, json }: { cookie?: string; json?: unknown } = {},
): Promise<TestResponse> {
  const payload = json === undefined ? undefined : JSON.stringify(json);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        headers: {
          ...(payload ? { "Content-Type": "application/json" } : {}),
          ...(cookie ? { Cookie: cookie } : {}),
        },
      },
      (res) => {
        let raw = "";
        res.on("data", (chunk) => {
          raw += chunk;
        });
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: JSON.parse(raw || "{}"),
          }),
        );
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

function cookieOf(res: TestResponse): string {
  return String(res.headers["set-cookie"]?.[0] ?? "").split(";")[0];
}

beforeEach(async () => {
  for (const key of POSOS_ENV) {
    delete process.env[key];
  }
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  await startServer();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await new Promise((resolve) => server.close(resolve));
});

describe("GET /api/posos/status", () => {
  it("reports unconfigured with empty settings", async () => {
    const res = await request("GET", "/api/posos/status");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      configured: false,
      source: null,
      clientId: "",
      tokenUrl: "",
      mcpUrl: "",
      scope: "",
    });
  });

  it("reports env credentials without exposing the secret", async () => {
    process.env.POSOS_CLIENT_ID = "acme";
    process.env.POSOS_CLIENT_SECRET = "env-secret";
    process.env.POSOS_TOKEN_URL = "https://token.example.com/oauth/v2/token";
    process.env.POSOS_MCP_URL = "https://mcp.example.com/api/v1/mcp";
    process.env.POSOS_SCOPE = "openid";
    const res = await request("GET", "/api/posos/status");
    expect(res.body).toMatchObject({ configured: true, source: "env", clientId: "acme" });
    expect(JSON.stringify(res.body)).not.toContain("env-secret");
  });

  it("reports unconfigured when the env credentials are incomplete", async () => {
    process.env.POSOS_CLIENT_SECRET = "env-secret";
    const res = await request("GET", "/api/posos/status");
    expect(res.body).toMatchObject({ configured: false, source: null });
  });
});

describe("POST /api/posos/credentials", () => {
  it("verifies, stores per session, and never returns the secret", async () => {
    stubPosos();
    const first = await request("GET", "/api/posos/status");
    const cookie = cookieOf(first);

    const res = await request("POST", "/api/posos/credentials", {
      cookie,
      json: fullCreds({ clientId: "acme", clientSecret: "ui-secret" }),
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ configured: true, source: "session", clientId: "acme" });
    expect(JSON.stringify(res.body)).not.toContain("ui-secret");

    // Another browser (no cookie) does not see this session's credentials.
    const other = await request("GET", "/api/posos/status");
    expect(other.body).toMatchObject({ configured: false });
  });

  it("rejects incomplete credentials without calling POSOS", async () => {
    stubPosos();
    const res = await request("POST", "/api/posos/credentials", {
      json: { clientSecret: "s" },
    });
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects credentials POSOS refuses and stores nothing", async () => {
    stubPosos({ tokenStatus: 401 });
    const cookie = cookieOf(await request("GET", "/api/posos/status"));
    const res = await request("POST", "/api/posos/credentials", {
      cookie,
      json: fullCreds({ clientSecret: "wrong" }),
    });
    expect(res.status).toBe(401);
    expect((await request("GET", "/api/posos/status", { cookie })).body.configured).toBe(false);
  });

  it("rejects non-https endpoints without calling them", async () => {
    stubPosos();
    const res = await request("POST", "/api/posos/credentials", {
      json: fullCreds({ tokenUrl: "http://example.com/token" }),
    });
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("forgets session credentials on DELETE", async () => {
    stubPosos();
    const cookie = cookieOf(await request("GET", "/api/posos/status"));
    await request("POST", "/api/posos/credentials", {
      cookie,
      json: fullCreds({ clientSecret: "s" }),
    });
    const res = await request("DELETE", "/api/posos/credentials", { cookie });
    expect(res.body).toMatchObject({ configured: false, source: null });
  });
});

describe("POST /api/posos/tools/:name", () => {
  it("only allows the pipeline's read-only tools", async () => {
    const res = await request("POST", "/api/posos/tools/delete-everything", { json: {} });
    expect(res.status).toBe(400);
  });

  it("returns 503 when POSOS is not configured", async () => {
    const res = await request("POST", "/api/posos/tools/search_drugs", {
      json: { arguments: { query: ["ramipril"] } },
    });
    expect(res.status).toBe(503);
  });

  it("calls the tool over MCP with the server-held token and parses the SSE reply", async () => {
    process.env.POSOS_CLIENT_ID = "acme";
    process.env.POSOS_CLIENT_SECRET = "env-secret";
    process.env.POSOS_TOKEN_URL = "https://token.example.com/oauth/v2/token";
    process.env.POSOS_MCP_URL = "https://mcp.example.com/api/v1/mcp";
    process.env.POSOS_SCOPE = "openid";
    stubPosos();
    const res = await request("POST", "/api/posos/tools/search_drugs", {
      json: { arguments: { query: ["ramipril"] } },
    });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      echo: { name: "search_drugs", arguments: { query: ["ramipril"] } },
    });
    const toolCall = fetchMock.mock.calls.find(([, init]) =>
      String(init.body).includes("tools/call"),
    );
    expect(toolCall[1].headers).toMatchObject({
      Authorization: "Bearer posos-token",
      "mcp-session-id": "mcp-1",
    });
  });
});
