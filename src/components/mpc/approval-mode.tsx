"use client";

import { useId, useState, useTransition } from "react";
import { setMpcApprovalMode } from "@/lib/drafting/actions";
import { APPROVAL_AUTO_WARNING } from "@/lib/settings-defaults";
import { fieldClass, quietButton } from "./ui";

type Mode = "manual" | "auto";
type Choice = "default" | Mode;

const toChoice = (mode: Mode | null): Choice => mode ?? "default";

/**
 * Per-MPC approval mode: the agency default, or Manual or Auto for this MPC. Manual and the default save
 * at once. Auto shows the warning and saves only after the recruiter confirms it. Rendered only for people
 * who can edit the MPC; the server checks that again. Only the MPC's owner may turn on Auto (canAuto), since
 * the email goes out from their inbox: for anyone else the option is shown but disabled.
 */
export function ApprovalMode({
  mpcId,
  mode,
  agencyMode,
  canAuto,
}: {
  mpcId: string;
  mode: Mode | null;
  agencyMode: Mode;
  canAuto: boolean;
}) {
  const id = useId();
  const [saved, setSaved] = useState<Choice>(toChoice(mode));
  const [choice, setChoice] = useState<Choice>(toChoice(mode));
  const [message, setMessage] = useState<{ text: string; ok: boolean } | null>(null);
  const [pending, start] = useTransition();
  const confirming = canAuto && choice === "auto" && saved !== "auto";

  function save(next: Choice, confirmed: boolean) {
    setMessage(null);
    start(async () => {
      try {
        const res = await setMpcApprovalMode(mpcId, next === "default" ? null : next, confirmed);
        if (res.ok) {
          setSaved(next);
          setMessage({ text: "Approval mode saved.", ok: true });
        } else {
          setChoice(saved);
          setMessage({ text: res.error, ok: false });
        }
      } catch {
        setChoice(saved);
        setMessage({ text: "Could not save. Check your connection and try again.", ok: false });
      }
    });
  }

  function onChange(next: Choice) {
    setChoice(next);
    setMessage(null);
    // Auto waits for the confirm button; everything else saves at once.
    if (next !== "auto" && next !== saved) save(next, false);
  }

  const effective = saved === "default" ? agencyMode : saved;
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="flex min-w-0 flex-col gap-1.5">
        <label htmlFor={id} className="text-xs font-semibold uppercase tracking-[0.14em] text-text-soft">
          Approval mode
        </label>
        <select
          id={id}
          value={choice}
          disabled={pending}
          onChange={(e) => onChange(e.target.value as Choice)}
          className={fieldClass}
        >
          <option value="default">Agency default ({agencyMode})</option>
          <option value="manual">Manual</option>
          <option value="auto" disabled={!canAuto}>
            {canAuto ? "Auto" : "Auto (owner only)"}
          </option>
        </select>
        {!canAuto && (
          <p className="text-sm text-text-soft [overflow-wrap:anywhere]">Only the recruiter who owns this MPC can turn on Auto.</p>
        )}
        <p className="text-sm text-text-soft [overflow-wrap:anywhere]">
          {effective === "auto"
            ? "Clean drafts for this MPC are approved automatically. Flagged drafts and replies still wait for you."
            : "You approve each draft for this MPC before anything is sent."}
        </p>
      </div>
      {confirming && (
        <div role="alert" className="flex min-w-0 flex-col gap-3 rounded border border-flag p-4 text-sm text-text">
          <p className="[overflow-wrap:anywhere]">{APPROVAL_AUTO_WARNING}</p>
          <p className="text-text-soft [overflow-wrap:anywhere]">Auto only approves clean drafts. Flagged drafts and replies always wait for you.</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => save("auto", true)} disabled={pending} className={quietButton}>
              {pending ? "Saving" : "Turn on Auto"}
            </button>
            <button type="button" onClick={() => setChoice(saved)} disabled={pending} className={quietButton}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {message && (
        <p role="status" className={`text-sm [overflow-wrap:anywhere] ${message.ok ? "text-ok" : "text-deny"}`}>
          {message.text}
        </p>
      )}
    </div>
  );
}
