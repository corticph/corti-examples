/**
 * POSOS credentials block for the home page Authentication card.
 *
 * Optional: only the Dot-agents with dictation applet needs POSOS. Anyone with
 * a POSOS API client can bring it: client ID, secret, token URL, MCP URL, and
 * scope — all required, none baked in. The secret goes to the local server
 * only, which verifies it and keeps it in memory for this browser session.
 * It is never stored in localStorage.
 */
import { CheckCircle2, Loader2, Pill } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import {
  clearPososCredentials,
  type PososCredentialsInput,
  savePososCredentials,
  usePososStatus,
} from "../applets/_shared/pososCredentials";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";

function PososStatusBadge({ configured, source }: { configured: boolean; source: string | null }) {
  if (!configured) {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-border px-2.5 py-0.5 text-xs font-semibold text-muted-foreground">
        Not configured
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-variant-success-border bg-variant-success-bg px-2.5 py-0.5 text-xs font-semibold text-variant-success-text dark:border-corti-lime/50 dark:bg-corti-lime/10 dark:text-corti-lime">
      <CheckCircle2 className="h-3 w-3" />
      {source === "env" ? "Configured (env file)" : "Configured"}
    </span>
  );
}

export function PososCredentialsSection() {
  const { status, loading, error } = usePososStatus();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<PososCredentialsInput>({
    clientId: "",
    clientSecret: "",
    tokenUrl: "",
    mcpUrl: "",
    scope: "",
  });

  // Prefill non-secret fields from the credentials the server has in effect
  // (this session's, or the .env ones).
  useEffect(() => {
    if (!status) {
      return;
    }
    setForm((f) => ({
      ...f,
      clientId: f.clientId || status.clientId,
      tokenUrl: f.tokenUrl || status.tokenUrl,
      mcpUrl: f.mcpUrl || status.mcpUrl,
      scope: f.scope || status.scope,
    }));
  }, [status]);

  const update = (patch: Partial<PososCredentialsInput>) => setForm((f) => ({ ...f, ...patch }));

  const complete =
    !!form.clientId.trim() &&
    !!form.clientSecret.trim() &&
    !!form.tokenUrl.trim() &&
    !!form.mcpUrl.trim() &&
    !!form.scope.trim();

  const save = async () => {
    try {
      await savePososCredentials(form);
      update({ clientSecret: "" });
      toast.success("POSOS connected");
    } catch {
      // The error is shown inline from the store.
    }
  };

  const configured = !!status?.configured;

  return (
    <div className="space-y-3 border-t border-border pt-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <Pill className="h-4 w-4 text-muted-foreground" />
          <span className="text-sm font-semibold text-foreground">POSOS (optional)</span>
          <PososStatusBadge configured={configured} source={status?.source ?? null} />
        </div>
        <Button variant="ghost" size="sm" className="text-xs" onClick={() => setOpen((v) => !v)}>
          {open ? "Hide" : configured ? "Change" : "Add credentials"}
        </Button>
      </div>
      <p className="text-xs leading-relaxed text-muted-foreground">
        The Dot-agents with dictation applet looks up guideline dosages in the POSOS drug database.
        Bring your own POSOS API client — enter all five values here, or set the{" "}
        <code>POSOS_*</code> variables in <code>.env</code>.
      </p>

      {open && (
        <div className="space-y-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-2">
              <Label className="text-sm">POSOS client ID</Label>
              <Input
                value={form.clientId}
                onChange={(e) => update({ clientId: e.target.value })}
                placeholder="From your POSOS API client"
              />
            </div>
            <div className="space-y-2">
              <Label className="text-sm">POSOS client secret</Label>
              <Input
                type="password"
                value={form.clientSecret}
                onChange={(e) => update({ clientSecret: e.target.value })}
                placeholder="Enter POSOS client secret"
                autoComplete="off"
              />
            </div>
            <div className="space-y-2">
              <Label className="text-sm">Token URL</Label>
              <Input
                value={form.tokenUrl}
                onChange={(e) => update({ tokenUrl: e.target.value })}
                placeholder="https://…"
              />
            </div>
            <div className="space-y-2">
              <Label className="text-sm">MCP URL</Label>
              <Input
                value={form.mcpUrl}
                onChange={(e) => update({ mcpUrl: e.target.value })}
                placeholder="https://…"
              />
            </div>
          </div>
          <div className="space-y-2">
            <Label className="text-sm">Scope</Label>
            <Input value={form.scope} onChange={(e) => update({ scope: e.target.value })} />
          </div>

          {error && (
            <div className="rounded-md border border-variant-error-border bg-variant-error-bg px-3 py-2 text-sm text-variant-error-text">
              {error}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" onClick={save} disabled={loading || !complete}>
              {loading ? (
                <>
                  <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                  Connecting…
                </>
              ) : (
                "Connect POSOS"
              )}
            </Button>
            {status?.source === "session" && (
              <Button variant="ghost" onClick={() => void clearPososCredentials()}>
                Forget POSOS credentials
              </Button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
