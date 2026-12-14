"use client";

import { useState, useTransition } from "react";
import { Section } from "@/components/mpc/section";
import { dangerButton, fieldClass, primaryButton, quietButton } from "@/components/mpc/ui";
import { removeApolloKey, saveApolloKey, testApolloKey } from "@/lib/apollo/actions";

export type ApolloView = {
  connected: boolean;
  hint: string | null;
  status: "ok" | "failing" | null;
  lastError: string | null;
};

const HELP =
  "RGE uses your Apollo key for people search (free) and work email lookups (uses your Apollo credits). It never looks up phones or personal emails.";

/** Top of Settings for Owners and Admins while the Apollo key is failing. */
export function ApolloFailingBanner({ apollo }: { apollo: ApolloView }) {
  if (!apollo.connected || apollo.status !== "failing") return null;
  return (
    <p className="rounded-xl border border-deny bg-card p-4 text-sm text-text [overflow-wrap:anywhere]">
      The Apollo key is failing. Research is using free checks only and no work emails are being looked up.{" "}
      <a href="#integrations" className="text-gold underline underline-offset-2">
        Fix it in Integrations
      </a>
    </p>
  );
}

/** Apollo connection for Owners and Admins. The saved key is never shown; only its last four characters. */
export function IntegrationsSection({ apollo }: { apollo: ApolloView }) {
  const [key, setKey] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [pending, start] = useTransition();

  function run(action: () => Promise<{ ok: true } | { ok: false; error: string }>, success: string, after?: () => void) {
    setError(null);
    setDone(null);
    start(async () => {
      const r = await action();
      if (r.ok) {
        setDone(success);
        after?.();
      } else {
        setError(r.error);
      }
    });
  }

  const failing = apollo.connected && apollo.status === "failing";
  const status = !apollo.connected
    ? "Not connected."
    : failing
      ? `Not working: ${apollo.lastError ?? "Apollo rejected the key"}. Research is using free checks only until this is fixed.`
      : `Connected, key ending ${apollo.hint ?? ""}`;

  return (
    <div id="integrations" className="scroll-mt-20 md:scroll-mt-6">
      <Section title="Integrations">
        <p className="text-sm text-text-soft">{HELP}</p>
        <p className={`text-sm [overflow-wrap:anywhere] ${failing ? "text-deny" : "text-text"}`} role={failing ? "alert" : "status"}>
          {status}
        </p>
        <form
          className="flex min-w-0 flex-col gap-3 rounded border border-line bg-surface p-4"
          onSubmit={(e) => {
            e.preventDefault();
            run(() => saveApolloKey(key), "Apollo key saved.", () => setKey(""));
          }}
        >
          <label className="flex min-w-0 flex-col gap-1 text-xs text-muted">
            Apollo API key
            <input
              type="password"
              name="apollo-key"
              value={key}
              onChange={(e) => setKey(e.target.value)}
              autoComplete="off"
              maxLength={200}
              className={fieldClass}
            />
          </label>
          <div className="flex flex-wrap gap-2">
            <button type="submit" disabled={pending || !key.trim()} className={primaryButton}>
              {pending ? "Working" : "Save"}
            </button>
            <button
              type="button"
              disabled={pending || !apollo.connected}
              onClick={() => run(() => testApolloKey(), "The key works.")}
              className={quietButton}
            >
              Test
            </button>
            <button
              type="button"
              disabled={pending || !apollo.connected}
              onClick={() => {
                if (!window.confirm("Remove the Apollo key? Research will use free checks only.")) return;
                run(() => removeApolloKey(), "Apollo key removed.");
              }}
              className={dangerButton}
            >
              Remove
            </button>
          </div>
          {error && (
            <p role="alert" className="text-sm text-deny [overflow-wrap:anywhere]">
              {error}
            </p>
          )}
          {done && (
            <p role="status" className="text-sm text-ok [overflow-wrap:anywhere]">
              {done}
            </p>
          )}
        </form>
      </Section>
    </div>
  );
}
