"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { quietButton } from "@/components/mpc/ui";
import { startPreviewRun } from "@/lib/research/preview-action";

export const PREVIEW_HELP = "Finds companies and decision makers without using Apollo credits. Results are not drafted.";

/** Starts a preview research run for one MPC. The server checks permission and the daily limits. */
export function PreviewButton({ mpcId, disabledReason }: { mpcId: string; disabledReason: string | null }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [started, setStarted] = useState(false);
  const [pending, start] = useTransition();

  function run() {
    setError(null);
    start(async () => {
      const r = await startPreviewRun(mpcId);
      if (r.ok) {
        setStarted(true);
        router.refresh();
      } else {
        setError(r.error);
      }
    });
  }

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div>
        <button type="button" onClick={run} disabled={pending || started || disabledReason !== null} className={quietButton}>
          {pending ? "Starting" : "Preview research"}
        </button>
      </div>
      <p className="text-xs text-muted">{PREVIEW_HELP}</p>
      {disabledReason && !started && <p className="text-xs text-text-soft">{disabledReason}</p>}
      {started && (
        <p role="status" className="text-sm text-ok">
          Preview started. Results show here within a few minutes; refresh to see them.
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-deny [overflow-wrap:anywhere]">
          {error}
        </p>
      )}
    </div>
  );
}
