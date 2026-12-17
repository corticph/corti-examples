/**
 * Rendering for pipeline steps (status icon, timings, details), used by the
 * review card under each drug.
 */
import { Check, Circle, Loader2, MinusCircle, X } from "lucide-react";
import { useEffect, useState } from "react";
import { cn } from "../_shared/utils";
import type { PipelineStep, StepDetail, StepStatus } from "./types";

/** Re-render every 100 ms while something is running, for live timers. */
export function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) {
      return;
    }
    const t = setInterval(() => setNow(Date.now()), 100);
    return () => clearInterval(t);
  }, [active]);
  return active ? now : Date.now();
}

export function formatMs(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

function elapsed(startedAt: number | undefined, endedAt: number | undefined, now: number) {
  return startedAt ? formatMs((endedAt ?? now) - startedAt) : null;
}

/** Pretty-print a raw value (strings as-is, everything else as JSON). */
function formatValue(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function StatusIcon({ status }: { status: StepStatus }) {
  switch (status) {
    case "running":
      return <Loader2 className="h-3.5 w-3.5 animate-spin text-foreground/60" />;
    case "done":
      return <Check className="h-3.5 w-3.5 text-success" />;
    case "failed":
      return <X className="h-3.5 w-3.5 text-variant-error-text" />;
    case "skipped":
      return <MinusCircle className="h-3.5 w-3.5 text-muted-foreground/50" />;
    default:
      return <Circle className="h-3.5 w-3.5 text-muted-foreground/30" />;
  }
}

function Detail({ detail }: { detail: StepDetail }) {
  if (detail.kind === "text") {
    return (
      <p className="text-[11px] text-muted-foreground">
        <span className="font-medium text-foreground/80">{detail.label}:</span> {detail.value}
      </p>
    );
  }
  if (detail.kind === "list") {
    return (
      <div className="text-[11px] text-muted-foreground">
        <p className="font-medium text-foreground/80">{detail.label}</p>
        <ul className="mt-0.5 list-disc space-y-0.5 pl-4">
          {detail.items.map((item, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: static list, never reordered
            <li key={i}>{item}</li>
          ))}
        </ul>
      </div>
    );
  }
  return (
    <details className="rounded-[4px] border border-border">
      <summary className="cursor-pointer px-1.5 py-1 text-[10px] text-muted-foreground hover:text-foreground">
        {detail.label}
      </summary>
      <pre className="max-h-[220px] overflow-auto whitespace-pre-wrap break-words border-t border-border bg-muted px-1.5 py-1 font-mono text-[10px] text-muted-foreground">
        {formatValue(detail.value)}
      </pre>
    </details>
  );
}

export function StepRow({
  step,
  number,
  now,
}: {
  step: PipelineStep;
  number: string;
  now: number;
}) {
  const time = elapsed(step.startedAt, step.endedAt, now);
  return (
    <li className="flex gap-2">
      <div className="mt-0.5 shrink-0">
        <StatusIcon status={step.status} />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline justify-between gap-2">
          <p
            className={cn(
              "text-xs font-medium",
              step.status === "pending" || step.status === "skipped"
                ? "text-muted-foreground/60"
                : "text-foreground",
            )}
          >
            <span className="font-mono text-muted-foreground">{number}</span> {step.title}
          </p>
          {time && (
            <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{time}</span>
          )}
        </div>
        {step.summary && (
          <p
            className={cn(
              "mt-0.5 text-[11px]",
              step.status === "failed" ? "text-variant-error-text" : "text-muted-foreground",
            )}
          >
            {step.summary}
          </p>
        )}
        {step.details.length > 0 && (
          <div className="mt-1 space-y-1">
            {step.details.map((d, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: details are append-only
              <Detail key={i} detail={d} />
            ))}
          </div>
        )}
      </div>
    </li>
  );
}
