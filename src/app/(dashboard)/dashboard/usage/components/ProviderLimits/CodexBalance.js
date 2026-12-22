"use client";

import { useState } from "react";
import Toggle from "@/shared/components/Toggle";

const credits = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export default function CodexBalance({ connection, balance, onChange, disabled }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const enabled = connection.codexAutoReset === true;
  const label = connection.name || connection.email || "this account";

  async function toggle(next) {
    if (
      next &&
      !window.confirm(
        `Enable automatic Codex resets for ${label}?\n\nThis spends one eligible reset credit in its final hour, or when weekly quota is exhausted and the next refill is at least 24 hours away. Spending cannot be undone.`,
      )
    )
      return;
    setSaving(true);
    setError(false);
    try {
      const response = await fetch(`/api/usage/${connection.id}/codex-reset-credits`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: next, workspace: connection.codexWorkspace }),
      });
      if (!response.ok || (await response.json()).enabled !== next) throw new Error();
      onChange(next);
    } catch {
      setError(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="border-t border-black/10 px-3 py-2 text-xs dark:border-white/10">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-text-muted">Account credit balance</span>
        <span className="font-medium tabular-nums text-text-primary">
          {balance === "unlimited"
            ? "Unlimited"
            : Number.isFinite(balance)
              ? `${credits.format(balance)} credits`
              : "Unavailable"}
        </span>
      </div>
      <div className="mt-2 flex items-center justify-between gap-2">
        <span>Auto-redeem reset credits</span>
        <Toggle
          size="sm"
          aria-label={`Auto-redeem reset credits for ${label}`}
          checked={enabled}
          disabled={disabled || saving || (!enabled && connection.isActive === false)}
          onChange={toggle}
        />
      </div>
      {error && (
        <p role="alert" className="mt-1 text-red-600 dark:text-red-400">
          Could not confirm the change. Refresh to check the setting.
        </p>
      )}
    </div>
  );
}
