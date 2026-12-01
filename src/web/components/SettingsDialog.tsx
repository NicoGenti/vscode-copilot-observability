import { useEffect, useState, type FormEvent } from "react";
import {
  Close as DialogClose,
  Content as DialogContent,
  Description as DialogDescription,
  Overlay as DialogOverlay,
  Portal as DialogPortal,
  Root as DialogRoot,
  Title as DialogTitle,
} from "@radix-ui/react-dialog";
import * as Label from "@radix-ui/react-label";

import type { ApiClient } from "../lib/api.ts";
import type { GuardrailThresholds, StoreSummary } from "../lib/apiTypes.ts";
import { formatCount } from "../lib/format.ts";
import {
  createGroupingPreferenceStore,
  GROUP_BY_PROJECT_STORAGE_KEY,
} from "../lib/sessions.ts";
import {
  ALL_STORES_VALUE,
  getSelectedStore,
  getSettings,
  GUARDRAIL_BUDGETS,
  putSelectedStore,
  putSettings,
  resolveSelectedStore,
  type WebSettings,
} from "../lib/settings.ts";

const BUDGET_LABELS: Readonly<Record<keyof GuardrailThresholds, string>> = {
  tokensTotal: "Total tokens",
  elapsedMinutes: "Elapsed minutes",
  requestCount: "Request count",
  waitP90: "p90 wait (ms)",
};

const BUDGET_STEPS: Readonly<Record<keyof GuardrailThresholds, string>> = {
  tokensTotal: "1",
  elapsedMinutes: "0.1",
  requestCount: "1",
  waitP90: "1",
};

type BudgetDraft = Record<keyof GuardrailThresholds, string>;

function draftFromThresholds(thresholds: GuardrailThresholds): BudgetDraft {
  return {
    tokensTotal: String(thresholds.tokensTotal),
    elapsedMinutes: String(thresholds.elapsedMinutes),
    requestCount: String(thresholds.requestCount),
    waitP90: String(thresholds.waitP90),
  };
}

/**
 * Parse every draft field. A blank, non-numeric, non-finite or negative value
 * rejects the whole form: the dialog validates instead of silently substituting
 * a default, so a user who typed `-1` is told rather than having it replaced.
 */
function parseDraft(draft: BudgetDraft): GuardrailThresholds | null {
  const parsed = {} as GuardrailThresholds;
  for (const budget of GUARDRAIL_BUDGETS) {
    const raw = draft[budget].trim();
    if (raw.length === 0) return null;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) return null;
    parsed[budget] = value;
  }
  return parsed;
}

export interface SettingsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Used to discover the origin stores for the Data source dropdown. */
  client: ApiClient;
  /** Called after a successful save with the effective document. */
  onSaved?: (settings: WebSettings) => void;
}

/**
 * Settings editor: the four advisory guardrail budgets, the project-grouping
 * default, the card 009 session-content toggle and the global Data source scope.
 *
 * - Thresholds are stored by `lib/settings.ts` under `vco.settings`; the
 *   grouping toggle keeps its Phase 5 key (`vco.groupByProject`) and is written
 *   through `createGroupingPreferenceStore`, so the list picks it up on the next
 *   mount.
 * - Data source (card 004 R4) lists `GET /api/stores` with each store's
 *   unfiltered scan count. The selection persists under `vco.selectedStore` and
 *   is applied ON SAVE — Cancel, Discard and Escape never change the scope. A
 *   persisted key that no longer exists in the discovered list is reconciled to
 *   `(all)` when the list loads (B14).
 * - Numeric inputs are labelled, `min=0`, and show one visible error line when
 *   validation fails; Radix supplies the focus trap and Escape close.
 */
export function SettingsDialog({ open, onOpenChange, client, onSaved }: SettingsDialogProps) {
  const [draft, setDraft] = useState<BudgetDraft>(() =>
    draftFromThresholds(getSettings().guardrails),
  );
  const [grouping, setGrouping] = useState(false);
  const [showContent, setShowContent] = useState(true);
  const [store, setStore] = useState<string>(ALL_STORES_VALUE);
  const [stores, setStores] = useState<readonly StoreSummary[] | null>(null);
  const [storeError, setStoreError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setDraft(draftFromThresholds(getSettings().guardrails));
    setGrouping(createGroupingPreferenceStore().read());
    setShowContent(getSettings().showContent);
    setStore(getSelectedStore());
    setStores(null);
    setStoreError(null);
    setError(null);

    let cancelled = false;
    client
      .fetchStores()
      .then((list) => {
        if (cancelled) return;
        setStores(list);
        // B14: a stored key that is gone from the scan falls back to (all).
        setStore((current) =>
          resolveSelectedStore(
            current,
            list.map((entry) => entry.key),
          ),
        );
      })
      .catch(() => {
        if (!cancelled) setStoreError("Could not load the origin-store list.");
      });

    return () => {
      cancelled = true;
    };
  }, [open, client]);

  function updateBudget(budget: keyof GuardrailThresholds, value: string): void {
    setDraft((current) => ({ ...current, [budget]: value }));
  }

  function save(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const thresholds = parseDraft(draft);
    if (thresholds === null) {
      setError("Each budget must be a non-negative number. Nothing was saved.");
      return;
    }
    const effective = putSettings({ guardrails: thresholds, showContent });
    createGroupingPreferenceStore().write(grouping);
    // Apply moment pinned: the store scope changes only on a successful save.
    putSelectedStore(store);
    setError(null);
    onSaved?.(effective);
    onOpenChange(false);
  }

  return (
    <DialogRoot open={open} onOpenChange={onOpenChange}>
      <DialogPortal>
        <DialogOverlay className="dialog-overlay" />
        <DialogContent className="dialog-content glass-panel">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <DialogTitle className="text-lg font-semibold text-ink">Settings</DialogTitle>
              <DialogDescription className="mt-1 text-sm text-ink-soft">
                Advisory guardrail budgets, the default list layout and the global data source.
              </DialogDescription>
            </div>
            <DialogClose asChild>
              <button type="button" className="glass-button" data-size="sm">
                Cancel
              </button>
            </DialogClose>
          </div>

          <form className="mt-5 space-y-4" onSubmit={save}>
            <fieldset className="space-y-3">
              <legend className="text-sm font-semibold text-ink">Guardrail budgets</legend>
              <p className="text-xs text-ink-muted">
                Advisory only: a value is never blocked. Zero means “any recorded value is
                exceeded”.
              </p>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {GUARDRAIL_BUDGETS.map((budget) => {
                  const inputId = `settings-${budget}`;
                  return (
                    <div key={budget} className="space-y-1.5">
                      <Label.Root
                        htmlFor={inputId}
                        className="block text-sm font-medium text-ink-soft"
                      >
                        {BUDGET_LABELS[budget]}
                      </Label.Root>
                      <input
                        id={inputId}
                        name={budget}
                        type="number"
                        inputMode={budget === "elapsedMinutes" ? "decimal" : "numeric"}
                        min={0}
                        step={BUDGET_STEPS[budget]}
                        className="glass-input w-full px-3 py-2 text-sm"
                        value={draft[budget]}
                        aria-invalid={error === null ? undefined : true}
                        aria-describedby={error === null ? undefined : "settings-error"}
                        onChange={(event) => updateBudget(budget, event.target.value)}
                      />
                    </div>
                  );
                })}
              </div>
            </fieldset>

            <div className="glass-raised flex items-start gap-3 px-3 py-3">
              <input
                id="settings-grouping"
                name="groupingDefault"
                type="checkbox"
                className="mt-0.5 h-4 w-4 accent-[var(--glass-accent)]"
                checked={grouping}
                onChange={(event) => setGrouping(event.target.checked)}
              />
              <div>
                <Label.Root
                  htmlFor="settings-grouping"
                  className="block text-sm font-medium text-ink-soft"
                >
                  Group sessions by project by default
                </Label.Root>
                <p className="text-xs text-ink-muted">
                  Stored under <code className="font-mono">{GROUP_BY_PROJECT_STORAGE_KEY}</code>.
                </p>
              </div>
            </div>

            <div className="glass-raised flex items-start gap-3 px-3 py-3">
              <input
                id="settings-show-content"
                name="showContent"
                type="checkbox"
                className="mt-0.5 h-4 w-4 accent-[var(--glass-accent)]"
                checked={showContent}
                onChange={(event) => setShowContent(event.target.checked)}
              />
              <div>
                <Label.Root
                  htmlFor="settings-show-content"
                  className="block text-sm font-medium text-ink-soft"
                >
                  Show session content
                </Label.Root>
                <p className="text-xs text-ink-muted">
                  Show your own prompts, responses and tool rounds in request details. Content
                  stays on this machine and is never logged or uploaded.
                </p>
              </div>
            </div>

            <div className="glass-raised space-y-2 px-3 py-3">
              <Label.Root
                htmlFor="settings-store"
                className="block text-sm font-medium text-ink-soft"
              >
                Data source
              </Label.Root>
              <p className="text-xs text-ink-muted">
                Scope every dashboard surface to one origin store. Counts come from the current
                scan and are not filtered; “(all)” removes the store filter. Exports always include
                the complete dataset and are not limited by the store scope.
              </p>
              <select
                id="settings-store"
                name="selectedStore"
                className="glass-input w-full px-3 py-2 text-sm"
                value={store}
                onChange={(event) => setStore(event.target.value)}
              >
                <option value={ALL_STORES_VALUE}>(all)</option>
                {stores === null && store !== ALL_STORES_VALUE ? (
                  <option value={store}>{store}</option>
                ) : null}
                {stores?.map((entry) => (
                  <option key={entry.key} value={entry.key}>
                    {entry.label} ({formatCount(entry.sessionCount)})
                  </option>
                ))}
              </select>
              {storeError !== null ? (
                <p role="alert" className="text-xs text-danger">
                  {storeError}
                </p>
              ) : null}
              <p className="text-xs text-ink-muted">
                The scope applies when you save and is stored under{" "}
                <code className="font-mono">vco.selectedStore</code>.
              </p>
            </div>

            {error !== null ? (
              <p id="settings-error" role="alert" className="text-sm text-danger">
                {error}
              </p>
            ) : null}

            <div className="flex flex-wrap justify-end gap-2">
              <DialogClose asChild>
                <button type="button" className="glass-button">
                  Discard
                </button>
              </DialogClose>
              <button type="submit" className="glass-button" data-variant="accent">
                Save settings
              </button>
            </div>
          </form>
        </DialogContent>
      </DialogPortal>
    </DialogRoot>
  );
}
