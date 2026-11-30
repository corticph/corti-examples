/**
 * POSOS routes for the Dot-agents with dictation applet.
 *
 * - `GET  /api/posos/status`      non-secret status (configured, source, endpoints)
 * - `POST /api/posos/credentials` validate UI-entered credentials and keep them
 *                                 for this browser session
 * - `DELETE /api/posos/credentials` forget this session's UI-entered credentials
 * - `POST /api/posos/tools/:name` allowlisted, read-only POSOS MCP tool call
 *
 * The POSOS secret and tokens never leave the server.
 */
import { Router } from "express";
import {
  callPososTool,
  clearSessionPososCreds,
  getPososStatus,
  listPososTools,
  PososNotConfiguredError,
  setSessionPososCreds,
} from "../lib/pososMcp";
import { getSessionId } from "../lib/session";

/** The read-only lookups the `.dosage` pipeline uses. */
export const ALLOWED_POSOS_TOOLS = new Set(["search_drugs", "get_drug_monograph"]);

const router = Router();

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

router.get("/status", (req, res) => {
  res.json(getPososStatus(getSessionId(req, res)));
});

router.post("/credentials", async (req, res) => {
  const sessionId = getSessionId(req, res);
  const { clientId, clientSecret, tokenUrl, mcpUrl, scope } = req.body ?? {};
  const fields = { clientId, clientSecret, tokenUrl, mcpUrl, scope };
  if (Object.values(fields).some((v) => v !== undefined && typeof v !== "string")) {
    return res.status(400).json({ error: "BAD_REQUEST", message: "Fields must be strings" });
  }
  try {
    await setSessionPososCreds(sessionId, fields);
    res.json(getPososStatus(sessionId));
  } catch (e) {
    const text = message(e);
    const status = /required|must/.test(text) ? 400 : 401;
    res.status(status).json({ error: "POSOS_AUTH_FAILED", message: text });
  }
});

router.delete("/credentials", (req, res) => {
  const sessionId = getSessionId(req, res);
  clearSessionPososCreds(sessionId);
  res.json(getPososStatus(sessionId));
});

/** Tools the POSOS MCP server exposes to this session (diagnostic). */
router.get("/tools", async (req, res) => {
  const sessionId = getSessionId(req, res);
  try {
    res.json({ tools: await listPososTools(sessionId) });
  } catch (e) {
    res.status(e instanceof PososNotConfiguredError ? 503 : 502).json({ error: message(e) });
  }
});

router.post("/tools/:name", async (req, res) => {
  const { name } = req.params;
  if (!ALLOWED_POSOS_TOOLS.has(name)) {
    return res.status(400).json({ error: `Tool not allowed: ${name}` });
  }
  const args = req.body?.arguments;
  if (args !== undefined && (typeof args !== "object" || args === null || Array.isArray(args))) {
    return res.status(400).json({ error: "arguments must be an object" });
  }
  const sessionId = getSessionId(req, res);
  const started = Date.now();
  try {
    const result = await callPososTool(sessionId, name, args ?? {});
    res.json({ ...result, ms: Date.now() - started });
  } catch (e) {
    res.status(e instanceof PososNotConfiguredError ? 503 : 502).json({ error: message(e) });
  }
});

export default router;
