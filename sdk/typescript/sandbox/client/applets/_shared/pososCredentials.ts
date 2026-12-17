/**
 * Browser side of the POSOS credential flow (server: server/routes/posos.ts).
 *
 * POSOS is an optional partner integration used by the Dot-agents with
 * dictation applet. The browser only ever sees non-secret status: whether
 * POSOS is configured, where the credentials come from (`.env` or this
 * session), and the endpoints in effect. The secret is sent once to the
 * local server, which verifies it by fetching a token and then keeps it in
 * memory for this browser session. It is never written to localStorage.
 *
 * A tiny external store keeps the home page and the applet in sync.
 */
import { useEffect, useSyncExternalStore } from "react";

export interface PososStatus {
  configured: boolean;
  source: "session" | "env" | null;
  clientId: string;
  tokenUrl: string;
  mcpUrl: string;
  scope: string;
}

export interface PososCredentialsInput {
  clientId: string;
  clientSecret: string;
  tokenUrl: string;
  mcpUrl: string;
  scope: string;
}

interface PososState {
  status: PososStatus | null;
  loading: boolean;
  error: string | null;
}

let state: PososState = { status: null, loading: false, error: null };
const listeners = new Set<() => void>();
let inflight: Promise<void> | null = null;

function set(patch: Partial<PososState>) {
  state = { ...state, ...patch };
  for (const l of listeners) {
    l();
  }
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  return (await res.json().catch(() => ({}))) as Record<string, unknown>;
}

/** Fetch the current status from the server (deduplicated). */
export function refreshPososStatus(): Promise<void> {
  inflight ??= (async () => {
    try {
      const res = await fetch("/api/posos/status");
      const body = await readJson(res);
      if (!res.ok) {
        throw new Error(String(body.error ?? `Status request failed (${res.status})`));
      }
      set({ status: body as unknown as PososStatus });
    } catch (e) {
      set({ error: e instanceof Error ? e.message : String(e) });
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

/** Verify and store POSOS credentials for this browser session. */
export async function savePososCredentials(input: PososCredentialsInput): Promise<void> {
  set({ loading: true, error: null });
  try {
    const res = await fetch("/api/posos/credentials", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
    const body = await readJson(res);
    if (!res.ok) {
      throw new Error(String(body.message ?? body.error ?? `POSOS sign-in failed (${res.status})`));
    }
    set({ status: body as unknown as PososStatus, loading: false });
  } catch (e) {
    set({ loading: false, error: e instanceof Error ? e.message : String(e) });
    throw e;
  }
}

/** Forget this session's POSOS credentials (`.env` credentials, if any, apply again). */
export async function clearPososCredentials(): Promise<void> {
  const res = await fetch("/api/posos/credentials", { method: "DELETE" });
  const body = await readJson(res);
  if (res.ok) {
    set({ status: body as unknown as PososStatus, error: null });
  }
}

/** Current POSOS status; fetches it on first use. */
export function usePososStatus(): PososState {
  const snapshot = useSyncExternalStore(
    subscribe,
    () => state,
    () => state,
  );
  useEffect(() => {
    if (!state.status) {
      void refreshPososStatus();
    }
  }, []);
  return snapshot;
}
