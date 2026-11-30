/**
 * Server-side client for the POSOS MCP server (French drug database), used by
 * the Dot-agents with dictation applet's `.dosage` pipeline.
 *
 * The browser never holds POSOS credentials or tokens: it calls
 * `POST /api/posos/tools/:name` (routes/posos.ts) and this module handles the
 * OAuth client-credentials token and the MCP session.
 *
 * Credential model mirrors lib/cortiToken.ts:
 *   - `POSOS_*` env vars are server-operator-trusted and shared.
 *   - Credentials entered in the UI are scoped to the browser session that
 *     submitted them (cookie session id from lib/session.ts) and take
 *     priority for that session only.
 *
 * Every field comes from the user's own POSOS API client (client id, secret,
 * token URL, MCP URL, and scope): no POSOS endpoints are baked in.
 */

export interface PososCreds {
  clientId: string;
  clientSecret: string;
  tokenUrl: string;
  mcpUrl: string;
  scope: string;
}

const PROTOCOL_VERSION = "2025-06-18";

export class PososNotConfiguredError extends Error {
  constructor() {
    super("POSOS is not configured: add POSOS credentials on the home page or in .env");
  }
}

/** Reject anything that isn't an absolute https URL (no plain-http token traffic). */
export function validatePososUrl(value: string, field: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${field} must be a valid URL`);
  }
  if (url.protocol !== "https:") {
    throw new Error(`${field} must use https`);
  }
  return url.toString();
}

/** Validate a complete credential set. Every field is required. */
export function normalizePososCreds(input: Partial<PososCreds>): PososCreds {
  const clientId = input.clientId?.trim();
  if (!clientId) {
    throw new Error("POSOS client id is required");
  }
  const clientSecret = input.clientSecret?.trim();
  if (!clientSecret) {
    throw new Error("POSOS client secret is required");
  }
  const tokenUrl = input.tokenUrl?.trim();
  if (!tokenUrl) {
    throw new Error("POSOS token URL is required");
  }
  const mcpUrl = input.mcpUrl?.trim();
  if (!mcpUrl) {
    throw new Error("POSOS MCP URL is required");
  }
  const scope = input.scope?.trim();
  if (!scope) {
    throw new Error("POSOS scope is required");
  }
  return {
    clientId,
    clientSecret,
    tokenUrl: validatePososUrl(tokenUrl, "Token URL"),
    mcpUrl: validatePososUrl(mcpUrl, "MCP URL"),
    scope,
  };
}

function readEnvCreds(): PososCreds | null {
  const env = process.env;
  if (!env.POSOS_CLIENT_SECRET) {
    return null;
  }
  try {
    return normalizePososCreds({
      clientId: env.POSOS_CLIENT_ID,
      clientSecret: env.POSOS_CLIENT_SECRET,
      tokenUrl: env.POSOS_TOKEN_URL,
      mcpUrl: env.POSOS_MCP_URL,
      scope: env.POSOS_SCOPE,
    });
  } catch {
    return null;
  }
}

/** One authenticated MCP connection: token + session, refreshed on demand. */
class PososConnection {
  private token: { value: string; expiresAt: number } | null = null;
  private sessionId: string | null = null;
  private sessionInit: Promise<void> | null = null;
  private rpcId = 1;

  constructor(readonly creds: PososCreds) {}

  async getToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 60_000) {
      return this.token.value;
    }
    const { clientId, clientSecret, scope, tokenUrl } = this.creds;
    const res = await fetch(tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: clientSecret,
        scope,
      }),
    });
    const body = (await res.json().catch(() => ({}))) as {
      access_token?: string;
      expires_in?: number;
      error?: string;
      error_description?: string;
    };
    if (!res.ok || !body.access_token) {
      const reason = body.error_description ?? body.error;
      throw new Error(`POSOS token request failed (${res.status}${reason ? `: ${reason}` : ""})`);
    }
    this.token = {
      value: body.access_token,
      expiresAt: Date.now() + (body.expires_in ?? 3600) * 1000,
    };
    return this.token.value;
  }

  private async post(body: Record<string, unknown>, withSession: boolean): Promise<Response> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${await this.getToken()}`,
      "mcp-protocol-version": PROTOCOL_VERSION,
    };
    if (withSession && this.sessionId) {
      headers["mcp-session-id"] = this.sessionId;
    }
    return fetch(this.creds.mcpUrl, { method: "POST", headers, body: JSON.stringify(body) });
  }

  private async initSession(): Promise<void> {
    const res = await this.post(
      {
        jsonrpc: "2.0",
        id: this.rpcId++,
        method: "initialize",
        params: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "corti-sdk-sandbox-dot-agents", version: "1.0.0" },
        },
      },
      false,
    );
    await res.text();
    if (!res.ok) {
      throw new Error(`POSOS MCP initialize failed (${res.status})`);
    }
    this.sessionId = res.headers.get("mcp-session-id") ?? "";
    await (await this.post({ jsonrpc: "2.0", method: "notifications/initialized" }, true)).text();
  }

  private async ensureSession(): Promise<void> {
    if (this.sessionId !== null) {
      return;
    }
    this.sessionInit ??= this.initSession().finally(() => {
      this.sessionInit = null;
    });
    await this.sessionInit;
  }

  /** Tool descriptors the MCP server exposes, via `tools/list`. */
  async listTools(): Promise<PososToolDescriptor[]> {
    await this.ensureSession();
    const res = await this.post(
      {
        jsonrpc: "2.0",
        id: this.rpcId++,
        method: "tools/list",
      },
      true,
    );
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`POSOS tools/list failed (${res.status})`);
    }
    const rpc = parseRpcBody(text);
    if (rpc.error) {
      const err = rpc.error as { message?: string };
      throw new Error(`POSOS tools/list: ${err.message ?? "error"}`);
    }
    const result = (rpc.result ?? {}) as { tools?: PososToolDescriptor[] };
    return result.tools ?? [];
  }

  /** Call one MCP tool. Retries once with a fresh session/token on 401/404. */
  async callTool(name: string, args: Record<string, unknown>): Promise<PososToolResult> {
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.ensureSession();
      const res = await this.post(
        {
          jsonrpc: "2.0",
          id: this.rpcId++,
          method: "tools/call",
          params: { name, arguments: args },
        },
        true,
      );
      const text = await res.text();
      if ((res.status === 401 || res.status === 404) && attempt === 0) {
        // Expired token or MCP session: start over once.
        if (res.status === 401) {
          this.token = null;
        }
        this.sessionId = null;
        continue;
      }
      if (!res.ok) {
        throw new Error(`POSOS tool ${name} failed (${res.status})`);
      }
      return parseToolResult(name, text);
    }
    throw new Error(`POSOS tool ${name} failed after re-authenticating`);
  }
}

export interface PososToolResult {
  /** Parsed JSON of the tool's text content (or the raw text if not JSON). */
  data: unknown;
  isError: boolean;
}

export interface PososToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

/** MCP over streamable HTTP answers either as JSON or as a one-event SSE body. */
export function parseRpcBody(text: string): Record<string, unknown> {
  const dataLines = text
    .split("\n")
    .filter((l) => l.startsWith("data: "))
    .map((l) => l.slice(6));
  return JSON.parse(dataLines.length > 0 ? dataLines.join("\n") : text);
}

function parseToolResult(name: string, text: string): PososToolResult {
  const rpc = parseRpcBody(text);
  if (rpc.error) {
    const err = rpc.error as { message?: string };
    throw new Error(`POSOS tool ${name}: ${err.message ?? "error"}`);
  }
  const result = (rpc.result ?? {}) as {
    content?: { type: string; text?: string }[];
    isError?: boolean;
  };
  const raw = (result.content ?? [])
    .map((c) => c.text ?? "")
    .join("")
    .trim();
  let data: unknown = raw;
  try {
    data = JSON.parse(raw);
  } catch {
    // Non-JSON tool output: pass the text through.
  }
  return { data, isError: !!result.isError };
}

// UI-entered credentials and their connections, keyed by session id. The env
// connection is shared (env creds are operator-trusted).
const sessionConnections = new Map<string, PososConnection>();
let envConnection: PososConnection | null = null;

function connectionFor(sessionId: string): PososConnection | null {
  const own = sessionConnections.get(sessionId);
  if (own) {
    return own;
  }
  const env = readEnvCreds();
  if (!env) {
    return null;
  }
  if (!envConnection || JSON.stringify(envConnection.creds) !== JSON.stringify(env)) {
    envConnection = new PososConnection(env);
  }
  return envConnection;
}

/**
 * Validate UI-entered credentials by fetching a token, then store them for
 * this browser session. Throws (and stores nothing) if the token request fails.
 */
export async function setSessionPososCreds(
  sessionId: string,
  input: Partial<PososCreds>,
): Promise<void> {
  const connection = new PososConnection(normalizePososCreds(input));
  await connection.getToken();
  sessionConnections.set(sessionId, connection);
}

/** Forget this session's UI-entered credentials (env creds, if any, apply again). */
export function clearSessionPososCreds(sessionId: string): void {
  sessionConnections.delete(sessionId);
}

export interface PososStatus {
  configured: boolean;
  source: "session" | "env" | null;
  /** Non-secret settings in effect (empty when unconfigured). */
  clientId: string;
  tokenUrl: string;
  mcpUrl: string;
  scope: string;
}

/** Non-secret POSOS status for the UI. Never includes the secret or a token. */
export function getPososStatus(sessionId: string): PososStatus {
  const own = sessionConnections.get(sessionId);
  const creds = own?.creds ?? readEnvCreds();
  const { clientId, tokenUrl, mcpUrl, scope } = creds ?? {
    clientId: "",
    tokenUrl: "",
    mcpUrl: "",
    scope: "",
  };
  return {
    configured: !!creds,
    source: own ? "session" : creds ? "env" : null,
    clientId,
    tokenUrl,
    mcpUrl,
    scope,
  };
}

/** Call a POSOS tool with this session's credentials (or the env ones). */
export async function callPososTool(
  sessionId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<PososToolResult> {
  const connection = connectionFor(sessionId);
  if (!connection) {
    throw new PososNotConfiguredError();
  }
  return connection.callTool(name, args);
}

/** Tool descriptors the POSOS MCP server exposes to this session (diagnostic). */
export async function listPososTools(sessionId: string): Promise<PososToolDescriptor[]> {
  const connection = connectionFor(sessionId);
  if (!connection) {
    throw new PososNotConfiguredError();
  }
  return connection.listTools();
}
