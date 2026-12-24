/**
 * Host operations for the card, built over browser Remote namespaces. Top level so tests can drive
 * it. The generated bundle inlines it alongside its caller.
 * @param {object} remote - browser Remote root (`settings`, `llm`, `$on`).
 * @param {string} settingsNs - settings namespace the card edits.
 */
export function createOperations(remote, settingsNs) {
  const onEvent = (name, listener) => {
    const off = remote.$on?.(name, listener);
    return typeof off === "function" ? off : () => {};
  };
  return {
    describe: () => remote.settings.describe(),
    // `provider` selects the discovery target. The Models page uses the settings namespace. The
    // composer indicator passes `ping:<route>` to refresh that model's account (lib/index.js checks
    // the prefix).
    discoverModels: (provider) =>
      remote.llm.discoverModels(settingsNs, { provider: provider ?? settingsNs }),
    writeModels: (ops, expectedRevision) =>
      remote.settings.mutate(settingsNs, ops, expectedRevision),
    onAdaptersUpdated: (listener) => onEvent("llm/adapters-updated", listener),
    // Any settings write, including the account mirror and usage snapshots, bumps the document
    // revision and emits this event. The vanilla page invalidates its data. A sign-in elsewhere or
    // a background usage fetch refreshes the card without a reload.
    onSettingsUpdated: (listener) => onEvent("settings/document-updated", listener),
    /** Forward one host event, and do nothing if the subscription API is unavailable. */
    onEvent,
  };
}

/**
 * Entry point of the browser app. `scripts/build-client.mjs` serializes it and `client-models.js`
 * into the factory-form ModuleLoader bundle.
 *
 * @param {{
 *   React: object;
 *   ReactDOM?: object;
 *   helpers: object;
 *   pluginName: string;
 *   primitives?: object;
 *   storeFactory?: (initial?: unknown) => {
 *     getSnapshot: () => unknown;
 *     subscribe: (listener: () => void) => () => void;
 *     set: (value: unknown) => void;
 *   };
 *   nativeCss?: string;
 * }} deps
 *   Without `primitives` (host UI modules), tooltips and CSS-anchored panels are missing. Without
 *   `ReactDOM.createPortal`, the panel renders inline. `storeFactory` creates the quota marker
 *   store. `nativeCss` is the DSH stylesheet copy from scripts/native-css.mjs.
 * @returns {{ name: string, inject: string[], apply: (ctx: object) => void }}
 */
export function createClientApp({
  React,
  ReactDOM,
  helpers,
  pluginName,
  primitives,
  storeFactory,
  nativeCss = "",
}) {
  const {
    SETTINGS_NS,
    CATALOG_PREFIX,
    CATALOG_REFRESH_SUFFIX,
    isAccountRoute,
    normalizeRow,
    availableModelIds,
    setModelsOp,
    unsetModelsOp,
    moveRow,
    orderCatalogIds,
    inheritedModel,
    insertInCatalogOrder,
    parseCapacity,
    formatCapacity,
    invalidCapacities,
    readAccounts,
    readMirror,
    readQuotaMarker,
    rowsDiffer,
    parseUsageText,
    parseAccountText,
    splitExtra,
    popoverAlign,
    normalizeUsageView,
    resetDetail,
    withoutClock,
    countdownDuration,
    ACCOUNT_TAG,
    EXTRA_LABEL,
    FIVE_HOUR_LABEL,
    OTHER_ACCOUNTS_HINT,
    unsetQuotaMarkerOp,
  } = helpers;
  const h = React.createElement;
  /** Host tooltip used by the context meter, when resolved. */
  const Tooltip = primitives?.Tooltip;
  /** The native list's glide animation. Without it, rows move in one step. */
  const AnimatedRows = primitives?.AnimatedRows;
  /** Fallback drag preview. clear() returns true so drag state still resets on drag end. */
  const noDragPreview = { start() {}, clear: () => true };
  const useRowDragPreview = primitives?.useRowDragPreview ?? (() => noDragPreview);
  /**
   * Shared placement hook behind the vanilla stat dialog's seat. Anchors to a trigger and returns
   * viewport-clamped portal coordinates, with side and alignment chosen by the caller.
   */
  const useAnchoredPosition = primitives?.useAnchoredPosition ?? useFallbackAnchoredPosition;
  /** Selection-ping marker. The host refreshes even during its cooldown. */
  const SELECT_PING = "select";
  const SELECT_SUFFIX = "#select";
  /** Whether react-dom can portal the fixed seat. */
  const anchored = ReactDOM?.createPortal !== undefined;

  /**
   * Fallback when the shared `useDismissOnOutsidePointer` is missing. It listens for capture-phase
   * clicks and checks containment against both anchor and panel, which matters because the portal
   * is outside this subtree. It does not rely on propagation stopping and matches the shared hook's
   * signature.
   */
  function useLocalOutsideDismiss(anchorRef, open, onDismiss, panelRef) {
    React.useEffect(() => {
      if (
        !open ||
        typeof document === "undefined" ||
        typeof document.addEventListener !== "function"
      )
        return;
      const onClick = (event) => {
        if (
          event.target instanceof Node &&
          anchorRef.current?.contains(event.target) !== true &&
          panelRef.current?.contains(event.target) !== true
        )
          onDismiss();
      };
      document.addEventListener("click", onClick, true);
      return () => document.removeEventListener("click", onClick, true);
    }, [anchorRef, open, onDismiss, panelRef]);
  }

  /**
   * Shared outside-pointer dismissal hook, or the local fallback above. Chosen once at factory time
   * so hook identity and call order never change. Escape stays plugin-local because the shared hook
   * handles only pointer dismissal.
   */
  const useOutsideDismiss = primitives?.useDismissOnOutsidePointer ?? useLocalOutsideDismiss;

  /**
   * Fallback when host primitives lack `useAnchoredPosition` (removed in DSH 0.3). It repeats the
   * fixed seat's measurement.
   * @param {{
   *   open: boolean;
   *   anchorRef: object;
   *   panelRef: object;
   *   side?: "top" | "bottom";
   *   align?: "start" | "end";
   *   gap: number;
   *   margin: number;
   * }} options
   * @returns {{ left: number, top: number } | null} the fixed coordinates.
   */
  function useFallbackAnchoredPosition({
    open,
    anchorRef,
    panelRef,
    side = "bottom",
    align = "start",
    gap,
    margin,
  }) {
    const [position, setPosition] = React.useState(null);
    React.useLayoutEffect(() => {
      if (!open) {
        setPosition(null);
        return undefined;
      }
      if (typeof window === "undefined") return undefined;
      const place = () => {
        const rect = anchorRef.current?.getBoundingClientRect?.();
        if (rect === undefined) return;
        const panel = panelRef.current;
        const width = panel?.offsetWidth ?? 0;
        const height = panel?.offsetHeight ?? 0;
        let left = align === "end" ? rect.right - width : rect.left;
        let top = side === "top" ? rect.top - gap - height : rect.bottom + gap;
        if (width > 0) left = Math.min(Math.max(left, margin), window.innerWidth - width - margin);
        if (height > 0) top = Math.min(Math.max(top, margin), window.innerHeight - height - margin);
        setPosition({ left, top });
      };
      place();
      window.addEventListener("scroll", place, true);
      window.addEventListener("resize", place);
      const panel = panelRef.current;
      let observer;
      if (typeof ResizeObserver !== "undefined" && panel !== null) {
        observer = new ResizeObserver(place);
        observer.observe(panel);
      }
      return () => {
        observer?.disconnect();
        window.removeEventListener("scroll", place, true);
        window.removeEventListener("resize", place);
      };
    }, [open, anchorRef, panelRef, side, align, gap, margin]);
    return position;
  }

  /** Claude logo path on a 0-100 box, used by panel sparks and both composer mark layers. */
  const SPARK_PATH =
    "m19.6 66.5 19.7-11 .3-1-.3-.5h-1l-3.3-.2-11.2-.3L14 53l-9.5-.5-2.4-.5L0 49l.2-1.5 2-1.3 2.9.2 6.3.5 9.5.6 6.9.4L38 49.1h1.6l.2-.7-.5-.4-.4-.4L29 41l-10.6-7-5.6-4.1-3-2-1.5-2-.6-4.2 2.7-3 3.7.3.9.2 3.7 2.9 8 6.1L37 36l1.5 1.2.6-.4.1-.3-.7-1.1L33 25l-6-10.4-2.7-4.3-.7-2.6c-.3-1-.4-2-.4-3l3-4.2L28 0l4.2.6L33.8 2l2.6 6 4.1 9.3L47 29.9l2 3.8 1 3.4.3 1h.7v-.5l.5-7.2 1-8.7 1-11.2.3-3.2 1.6-3.8 3-2L61 2.6l2 2.9-.3 1.8-1.1 7.7L59 27.1l-1.5 8.2h.9l1-1.1 4.1-5.4 6.9-8.6 3-3.5L77 13l2.3-1.8h4.3l3.1 4.7-1.4 4.9-4.4 5.6-3.7 4.7-5.3 7.1-3.2 5.7.3.4h.7l12-2.6 6.4-1.1 7.6-1.3 3.5 1.6.4 1.6-1.4 3.4-8.2 2-9.6 2-14.3 3.3-.2.1.2.3 6.4.6 2.8.2h6.8l12.6 1 3.3 2 1.9 2.7-.3 2-5.1 2.6-6.8-1.6-16-3.8-5.4-1.3h-.8v.4l4.6 4.5 8.3 7.5L89 80.1l.5 2.4-1.3 2-1.4-.2-9.2-7-3.6-3-8-6.8h-.5v.7l1.8 2.7 9.8 14.7.5 4.5-.7 1.4-2.6 1-2.7-.6-5.8-8-6-9-4.7-8.2-.5.4-2.9 30.2-1.3 1.5-3 1.2-2.5-2-1.4-3 1.4-6.2 1.6-8 1.3-6.4 1.2-7.9.7-2.6v-.2H49L43 72l-9 12.3-7.2 7.6-1.7.7-3-1.5.3-2.8L24 86l10-12.8 6-7.9 4-4.6-.1-.5h-.3L17.2 77.4l-4.7.6-2-2 .2-3 1-1 8-5.5Z";

  /**
   * Claude spark mark for plan-panel headers and the composer mark's clay layer. Its fill comes
   * from `--dsh-cs-brand-clay`.
   */
  function ClaudeSpark({ size = 16 }) {
    return h(
      "svg",
      {
        viewBox: "0 0 100 100",
        width: size,
        height: size,
        className: "dsh-cs-spark",
        "aria-hidden": true,
      },
      h("path", { d: SPARK_PATH }),
    );
  }

  /** Neutral mark for a missing reading or a refused token. */
  function neutralMark() {
    return h(
      "svg",
      { viewBox: "0 0 100 100", width: 14, height: 14, "aria-hidden": true },
      h("path", { d: SPARK_PATH, className: "dsh-cs-pieDepleted" }),
    );
  }

  /**
   * Browser-side usage cache with one versioned localStorage key per account route. Same-document
   * and `storage` events notify the indicator and other tabs of changes. Data comes from the host's
   * published snapshot.
   */
  const USAGE_CACHE_PREFIX = "claude-subscription:usage:v2:";
  const USAGE_CACHE_EVENT = "claude-subscription:usage-updated";

  /** One account's cached plan panel, or undefined when absent or unusable. */
  function readUsageCache(route) {
    try {
      const raw = localStorage.getItem(USAGE_CACHE_PREFIX + route);
      if (raw === null) return undefined;
      const value = JSON.parse(raw);
      if (value === null || typeof value !== "object" || !Array.isArray(value.windows))
        return undefined;
      // planLabel calls startsWith on the plan string, so a corrupt cache must not crash the slot
      // entry. A non-string plan becomes null.
      if (typeof value.plan !== "string") value.plan = null;
      return value;
    } catch {
      return undefined;
    }
  }

  function writeUsageCache(route, value) {
    try {
      localStorage.setItem(USAGE_CACHE_PREFIX + route, JSON.stringify(value));
      if (typeof window.dispatchEvent === "function" && typeof CustomEvent === "function") {
        window.dispatchEvent(new CustomEvent(USAGE_CACHE_EVENT));
      }
    } catch {
      // Storage unavailable (private mode, hardened browser). Keep the current render.
    }
  }

  /**
   * Subscribe to the session's model directory store. The directory is an implementation detail of
   * dsh-client-ui-model-selection, so every use is guarded. A missing store or unexpected shape
   * means no selection, hiding the indicator.
   */
  function useStoreSnapshot(store) {
    const subscribe = React.useCallback(
      (onChange) =>
        store !== null && typeof store?.subscribe === "function"
          ? store.subscribe(onChange)
          : () => {},
      [store],
    );
    const getSnapshot = React.useCallback(
      () =>
        store !== null && typeof store?.getSnapshot === "function"
          ? store.getSnapshot()
          : undefined,
      [store],
    );
    return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  }

  const CSS = `
:root {
  /* Brand clay. The host theme has no token, so define it here and reference
     this variable throughout. */
  --dsh-cs-brand-clay: #d97757;
  /* Type roles measured from the vanilla classes (dsh 0.2.1-rc.5,
     dsh-client-ui-settings-models ModelsSection.module.css unless noted). The
     host has no type tokens, so styles use literal size, weight, and leading.
     Each type rule references one of these roles. */
  /* The usage popover's title weight: [fieldLabel]. */
  --dsh-cs-type-label-weight: 500;
  /* Help and status text, one step dimmer: [advancedHint], [modelEmpty],
     [modelFieldLabel], [editorRoute], [error], [notice], [savedNotice],
     [linkButton]. */
  --dsh-cs-type-meta-size: 12px;
  --dsh-cs-type-meta-leading: 18px;
  /* Control and body text: [input], [intro], [addButton], [dangerButton]. */
  --dsh-cs-type-body-size: 14px;
  --dsh-cs-type-body-leading: 22px;
  /* Card heading: [editorTitle], [rowName]. */
  --dsh-cs-type-title-size: 14px;
  --dsh-cs-type-title-weight: 500;
  --dsh-cs-type-title-leading: 22px;
  /* Command-card roles follow deliverables' changed-files card: title
     13/500/20, subtitle 10/16. The guidance footer uses the meta role to line
     up with the rows. */
  --dsh-cs-type-card-title-size: 13px;
  --dsh-cs-type-card-title-weight: 500;
  --dsh-cs-type-card-title-leading: 20px;
  --dsh-cs-type-sub-size: 10px;
  --dsh-cs-type-sub-leading: 16px;
  /* Content inset for the usage dialog (the composer popover) and command-card
     header and rows. The list and each row take half the inset vertically, so
     the first and last rows sit one inset from the edges. */
  --dsh-cs-inset: 16px;
}
/* Models card rules beyond the DSH styles copied by scripts/native-css.mjs
   (\`dsh-cs-n-*\`). Borrows [rowCard] and [editorHeader], and stacks the title
   over the descriptor because "org · plan · state" is wide. */
.dsh-cs-group {
  max-width: 720px;
}
.dsh-cs-card {
  border: 0.5px solid var(--dsw-alias-settings-card-stroke);
  background: var(--dsw-alias-settings-card-fill);
  border-radius: var(--dsw-radius-xl);
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  color: var(--dsw-alias-label-primary);
}
/* Clips a sticky footer's fill to its account like [rowCardOpen]. */
.dsh-cs-panel {
  overflow: clip;
}
/* A footer with nothing to apply or report stays in the page flow. */
.dsh-cs-footerRest {
  position: relative;
}
/* Account email, following [editorTitle]/[rowName]. Long values truncate, with
   the full value in the title attribute. */
.dsh-cs-panelTitle {
  min-width: 0;
  max-width: 100%;
  color: var(--dsw-alias-label-primary);
  font-size: var(--dsh-cs-type-title-size);
  font-weight: var(--dsh-cs-type-title-weight);
  line-height: var(--dsh-cs-type-title-leading);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-cs-titleRow {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
}
.dsh-cs-chip {
  display: inline-flex;
  align-items: center;
  flex: none;
  padding: 1px 8px;
  border: none;
  border-radius: 999px;
  corner-shape: round;
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent);
  color: var(--dsw-alias-state-error-primary);
  font-size: 11px;
  font-weight: 500;
  line-height: 17px;
  white-space: nowrap;
}
.dsh-cs-reconnect {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
  padding: 10px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-layer-1);
}
.dsh-cs-reconnectText {
  margin: 0;
  color: var(--dsw-alias-label-secondary);
  font-size: var(--dsh-cs-type-meta-size);
  line-height: var(--dsh-cs-type-meta-leading);
}
.dsh-cs-reconnect code {
  max-width: 100%;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  overflow-wrap: anywhere;
  user-select: all;
}
.dsh-cs-headerActions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  align-items: center;
  gap: 8px;
}
.dsh-cs-account {
  margin: 0;
  font-size: var(--dsh-cs-type-meta-size);
  line-height: var(--dsh-cs-type-meta-leading);
  color: var(--dsw-alias-label-tertiary);
  overflow-wrap: anywhere;
}
.dsh-cs-sectionHead {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
}
.dsh-cs-heading {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.dsh-cs-meta {
  margin: 0;
  color: var(--dsw-alias-label-tertiary);
  font-size: var(--dsh-cs-type-meta-size);
  line-height: var(--dsh-cs-type-meta-leading);
}
.dsh-cs-panelActions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
}
/* Native checkbox for a host without the Checkbox primitive. */
.dsh-cs-choice {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: var(--dsh-cs-type-body-size);
  line-height: var(--dsh-cs-type-body-leading);
}
.dsh-cs-emptyError {
  color: var(--dsw-alias-state-error-primary);
}
.dsh-cs-addRow {
  display: flex;
  align-items: center;
  gap: 8px;
}
/* Picker note for loading, failure, or no remaining models. It shares a row
   with Retry and must wrap without pushing the button out. */
.dsh-cs-addNote {
  flex: 1 1 auto;
  min-width: 0;
}
/* Clear [addModelButton]'s top margin since it shares the picker's row. */
.dsh-cs-addRow .dsh-cs-n-addModelButton {
  margin-top: 0;
}
/* Pin color-scheme so dark cards don't open light native option lists. */
.dsh-cs-select {
  flex: 1 1 auto;
  min-width: 0;
  color-scheme: light;
}
body[data-ds-dark-theme] .dsh-cs-select {
  color-scheme: dark;
}
/* Fallback for DSH's Button primitive at 28px, same metrics as
   [secondaryButton]. */
.dsh-cs-smallButton {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
  height: 28px;
  padding: 0 10px;
  font: inherit;
  font-size: var(--dsh-cs-type-meta-size);
  line-height: var(--dsh-cs-type-meta-leading);
  border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-sm);
  background: 0 0;
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
}
.dsh-cs-smallButton:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover);
}
.dsh-cs-smallButton:disabled {
  opacity: 0.4;
  cursor: default;
}
/* Label-only state colors. The element selector outranks the Button primitive
   regardless of stylesheet order. */
button.dsh-cs-danger {
  color: var(--dsw-alias-state-error-primary);
}
button.dsh-cs-danger:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover-danger, var(--dsw-alias-interactive-bg-hover));
}
button.dsh-cs-accent {
  color: var(--dsw-alias-state-business-primary);
}
.dsh-cs-status {
  margin: 0;
  font-size: var(--dsh-cs-type-meta-size);
  line-height: var(--dsh-cs-type-meta-leading);
  color: var(--dsw-alias-label-tertiary);
}
.dsh-cs-statusError {
  color: var(--dsw-alias-state-error-primary);
}
/* Mirrors deliverables' ChangedFiles card (border/l2 shell, 40px tile, hairline
   rows) with an untinted auto-height header because the vanilla 60px tinted
   header renders white in composer scope. Uses 4px context-meter bars and
   --dsh-cs-inset so the tile, labels, values, and bottom padding share one
   edge. */
.dsh-cs-uroot {
  border: 0.5px solid var(--dsw-alias-border-l2);
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-alias-bg-layer-1);
  min-width: 0;
  color: var(--dsw-alias-label-primary);
  flex-direction: column;
  margin-top: 4px;
  display: flex;
  overflow: hidden;
}
.dsh-cs-uhead {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  color: inherit;
  font: inherit;
  text-align: left;
  border: 0;
  align-items: center;
  gap: 10px;
  margin: 0;
  padding: 10px var(--dsh-cs-inset);
  display: flex;
}
.dsh-cs-utile {
  box-sizing: border-box;
  border: 0.5px solid var(--dsw-alias-border-l1);
  background: color-mix(in srgb, var(--dsw-static-neutral-00) 50%, transparent);
  border-radius: 10px;
  flex: none;
  place-items: center;
  width: 40px;
  height: 40px;
  display: grid;
  color: var(--dsw-alias-label-primary);
}
body[data-ds-dark-theme] .dsh-cs-utile {
  background: color-mix(in srgb, var(--dsw-static-neutral-00) 5%, transparent);
}
.dsh-cs-utitles {
  flex-direction: column;
  flex: 1;
  min-width: 0;
  display: flex;
}
.dsh-cs-utitle {
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--dsh-cs-type-card-title-size);
  font-weight: var(--dsh-cs-type-card-title-weight);
  line-height: var(--dsh-cs-type-card-title-leading);
  overflow: hidden;
}
/* Header 10px subtitle (.dsh-cs-uplan): plan label on usage, signed-in email on
   account. Unbroken user text wraps to stay inside the title column. */
.dsh-cs-uplan {
  color: var(--dsw-alias-label-tertiary);
  font-size: var(--dsh-cs-type-sub-size);
  line-height: var(--dsh-cs-type-sub-leading);
  overflow-wrap: anywhere;
}
.dsh-cs-ulist {
  border-top: 0.5px solid var(--dsw-alias-border-l2);
  margin: 0;
  padding: calc(var(--dsh-cs-inset) / 2) 0;
}
.dsh-cs-uitem {
  padding: calc(var(--dsh-cs-inset) / 2) var(--dsh-cs-inset);
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.dsh-cs-urow {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 10px;
  min-width: 0;
  font-size: var(--dsh-cs-type-meta-size);
  line-height: var(--dsh-cs-type-meta-leading);
}
.dsh-cs-ulabel {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-cs-upct {
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
  flex: none;
}
/* Unlike changed-files counts, which sit in tertiary next to paths, the percent
   is the row's main value and keeps label-secondary. */
/* Extra-usage details without utilization (no meter) and account facts wrap
   here to avoid clipping. */
.dsh-cs-uextraVal {
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
  flex: 1 1 auto;
  min-width: 0;
  text-align: right;
  overflow-wrap: anywhere;
}
/* Track and fill use the context-meter bar tokens, with interactive-bg-hover
   for the track instead of a changed-files row color. */
.dsh-cs-utrack {
  corner-shape: round;
  height: 4px;
  border-radius: 999px;
  background: var(--dsw-alias-interactive-bg-hover);
  overflow: hidden;
}
.dsh-cs-ufill {
  height: 100%;
  border-radius: 999px;
  background: var(--dsh-cs-brand-clay);
}
.dsh-cs-uextraNote {
  color: var(--dsw-alias-label-tertiary);
  font-size: var(--dsh-cs-type-meta-size);
  line-height: var(--dsh-cs-type-meta-leading);
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
/* Guidance closes the card on the fact-row metrics, lining its text up with the
   labels. With rows present, the hairline separates guidance from them, not
   from the header. */
.dsh-cs-ulist > .dsh-cs-unotes:not(:first-child) {
  border-top: 0.5px solid var(--dsw-alias-border-l2);
}
.dsh-cs-unote {
  margin: 0;
  color: var(--dsw-alias-label-tertiary);
  font-size: var(--dsh-cs-type-meta-size);
  line-height: var(--dsh-cs-type-meta-leading);
  overflow-wrap: anywhere;
}
.dsh-cs-uerr {
  font-size: var(--dsh-cs-type-meta-size);
  color: var(--dsw-alias-state-error-primary);
  overflow-wrap: anywhere;
}
.dsh-cs-upre {
  margin: 0;
  font-family: var(--ds-font-family-code, monospace);
  font-size: var(--dsh-cs-type-meta-size);
  line-height: var(--dsh-cs-type-meta-leading);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--dsw-alias-label-primary);
}
/* Host InputBar gaps are literal (12px, or 8px under 560px) with no spacing
   tokens. Negative horizontal margins keep the 30x28 trigger button's layout
   footprint at the 14px glyph while the panel anchors to the button box. */
.dsh-cs-pie {
  position: relative;
  display: inline-flex;
}
.dsh-cs-pieBtn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 7px 8px;
  margin: 0 -8px;
  border: none;
  background: none;
  cursor: pointer;
  border-radius: var(--dsw-radius-sm);
  color: inherit;
}
.dsh-cs-pieBtn:hover {
  background: var(--dsw-alias-interactive-bg-hover);
}
/* Focus paint comes from host global :focus-visible rules (outline via
   --dsw-focus-ring-color/--dsw-focus-ring-width), measured against dsh
   0.2.1-rc.5. The plugin ships no focus rule. */
.dsh-cs-pie[data-stale] .dsh-cs-pieBtn {
  opacity: 0.45;
}
/* The mark tooltip's two lines left-align inside the shared bubble. Since the
   bubble portals outside this subtree, a .dsh-cs-pie [role=tooltip] centering
   rule cannot reach it. See triggerButton for why it portals. */
/* Depleted layer uses caption ink so a 100%-used mark stays visible against the
   composer card (unlike border-l3's low contrast on a filled glyph). No-reading
   and needs-sign-in marks stay opaque. Stale marks dim via [data-stale]. */
.dsh-cs-spark {
  fill: var(--dsh-cs-brand-clay);
}
.dsh-cs-pieDepleted {
  fill: var(--dsw-alias-label-caption);
}
/* The gauge dims its spent share because clay is the reading, while the track
   is only context. At 0.5, caption ink composites to 1.43:1 light / 1.96:1 dark
   on the card (1.36:1 / 1.75:1 on hover), about 2.2x below clay in both modes.
   At that opacity, 49% used reads as half a mark. */
.dsh-cs-pieTrack {
  fill-opacity: 0.5;
}
/* Mirrors DialogPill's stat panel. Pins --dsw-elevation-stroke-color to
   border-l1 to match host stat panels. Portals use position: fixed (z-index
   1100) with inline left/top. Without react-dom, renders inline at this
   absolute seat. */
.dsh-cs-piePop {
  position: absolute;
  bottom: calc(100% + 8px);
  left: -8px;
  z-index: 1100;
}
.dsh-cs-piePopFixed {
  position: fixed;
  bottom: auto;
  left: auto;
}
.dsh-cs-sPanel {
  --dsw-elevation-stroke-color: var(--dsw-alias-border-l1);
  box-sizing: border-box;
  border-radius: var(--dsw-radius-lg);
  background: var(--dsw-specific-menu);
  width: max-content;
  min-width: min(300px, 100vw - 24px);
  max-width: min(440px, 100vw - 24px);
  backdrop-filter: var(--dsw-menu-backdrop-filter);
  box-shadow: var(--dsw-elevation-prominent);
  color: var(--dsw-alias-label-secondary);
  cursor: default;
  border: 0;
  padding: var(--dsh-cs-inset);
  font-size: var(--dsh-cs-type-meta-size);
  line-height: var(--dsh-cs-type-meta-leading);
  text-align: left;
}
.dsh-cs-sTitle {
  color: var(--dsw-alias-label-primary);
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 8px;
  font-weight: var(--dsh-cs-type-label-weight);
  display: flex;
}
.dsh-cs-sTitleLabel {
  align-items: center;
  gap: 6px;
  min-width: 0;
  display: inline-flex;
}
.dsh-cs-sTitleValue {
  font-variant-numeric: tabular-nums;
}
.dsh-cs-sRule {
  border-top: 0.5px solid var(--dsw-alias-border-l2);
  margin-bottom: 10px;
}
.dsh-cs-sDetails {
  color: var(--dsw-alias-label-tertiary);
  grid-template-columns: minmax(76px, auto) minmax(0, 1fr);
  gap: 6px 16px;
  margin: 0;
  display: grid;
}
.dsh-cs-sDetails dt,
.dsh-cs-sDetails dd {
  min-width: 0;
  margin: 0;
}
.dsh-cs-sDetails dd {
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
  text-align: right;
}
.dsh-cs-sWindow {
  display: contents;
}
.dsh-cs-sBar {
  grid-column: 1 / -1;
  corner-shape: round;
  height: 4px;
  border-radius: 999px;
  background: var(--dsw-alias-interactive-bg-hover);
  overflow: hidden;
}
.dsh-cs-sFill {
  height: 100%;
  border-radius: 999px;
  background: var(--dsh-cs-brand-clay);
}
.dsh-cs-sExtraNote {
  grid-column: 1 / -1;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
/* Quota modal's other-accounts paragraph. Its measurements match the harness
   Modal description paragraph (dsh-client-ui-primitives Modal.module.css, dsh
   0.2.2-rc.1). */
.dsh-cs-quotaLine {
  margin: 0;
  font-size: 14px;
  line-height: 22px;
  font-weight: 400;
  color: var(--dsw-alias-label-primary);
}
`;

  const COPY = {
    title: "Claude subscription",
    models: "Models",
    customized: "Customized",
    restoreDefaults: "Restore defaults",
    stateAllAvailable: "All available models are in use.",
    stateNoCatalog: "No model catalog is available yet.",
    stateAllStaged: "The available models will be used when you apply.",
    emptyList: "No models in the list. Add one below, or restore the defaults.",
    customize: "Customize models",
    customizeHint: "Copy every available model into an editable list.",
    restoreStashHint: "Bring back the list you had before.",
    useAllHint: "Remove your custom list. Every available model becomes available again.",
    addAccount: "Add account",
    addAccountHint:
      "Opens a new chat with /claude-login ready to send. The browser's claude.ai session decides which account is authorized: to add a different one, sign in to it there first, or open the URL in a private window.",
    loginHint: "Run /claude-login in any session to sign in.",
    signOutHint: "Opens a new chat with /claude-logout for this account ready to send.",
    signOut: "Sign out",
    signBackLabel: "Sign in again",
    signBackHint: "Opens a new chat with /claude-login for this account ready to send.",
    signBackFallback: "This host cannot open a chat. Copy the command and paste it into any chat.",
    copyCommand: "Copy command",
    copied: "Copied",
    copyFailed: "Copy failed. Select and copy the command instead.",
    statusNeedsReauth: "Sign-in required",
    statusApiKey: "API key",
    noneSignedIn: "No account is signed in.",
    addModel: "Add",
    idLabel: "Model to add",
    selectPlaceholder: "Select a model…",
    allModelsAdded: "Every available model is already in the list.",
    noModelsAvailable: "No models are available to add.",
    catalogLoading: "Loading available models…",
    catalogFailed: "Available models could not be loaded.",
    catalogRefresh: "Refresh models",
    catalogRefreshHint: "Re-read every account's model catalog. Your saved lists are not changed.",
    catalogRefreshing: "Refreshing…",
    catalogUpdated: "Updated",
    catalogPublished: "Published catalog",
    retry: "Retry",
    // Model row, footer, and failure wording follows the native editor's.
    modelId: "Model ID",
    modelName: "Display name",
    modelOptions: "Model options",
    deleteModel: "Delete model",
    contextLabel: "Context window",
    maxTokensLabel: "Max output tokens",
    contextInvalid: "Context window must be a positive count, like 131072, 256K, or 1M.",
    maxTokensInvalid: "Max output tokens must be a positive count, like 8192, 64K, or 1M.",
    inheritPlaceholder: "Catalog",
    inputTypes: "Input types",
    modalityText: "Text",
    modalityImage: "Image",
    cancel: "Cancel",
    apply: "Apply",
    applying: "Applying…",
    unsaved: "Unsaved changes",
    loading: "Loading…",
    conflict: "The settings document changed while you were editing. Please apply again.",
  };

  /** Host primitive icon at the requested size, with a text fallback when the primitive is missing,
   * so a missing module cannot take the card down. */
  function icon(exportName, fallback, size) {
    const Icon = primitives?.[exportName];
    return Icon === undefined ? fallback : h(Icon, size === undefined ? {} : { size });
  }

  function choice({ label, checked, disabled, onChange }) {
    const Checkbox = primitives?.Checkbox;
    if (Checkbox !== undefined)
      return h(Checkbox, { key: label, label, checked, disabled, onChange });
    return h(
      "label",
      { key: label, className: "dsh-cs-choice" },
      h("input", {
        type: "checkbox",
        checked,
        disabled,
        onChange: (event) => onChange(event.target.checked),
      }),
      label,
    );
  }

  function outlineButton({ className, ...props }, ...children) {
    const Button = primitives?.Button;
    if (Button === undefined)
      return h(
        "button",
        {
          ...props,
          className: ["dsh-cs-smallButton", className].filter(Boolean).join(" "),
        },
        ...children,
      );
    return h(Button, { ...props, variant: "outline", size: "sm", className }, ...children);
  }

  /** Wrap a button in the host Tooltip, or give it a native `title`. Never both. */
  function withTooltip(label, props, text, render = outlineButton) {
    if (Tooltip === undefined) return render({ ...props, title: label }, text);
    return h(
      Tooltip,
      { key: props.key, label, side: "top", delayMs: 200, portal: true },
      render(props, text),
    );
  }

  /** Account panel styled like [editor]/[editorHeader]. Title truncates, actions are optional. */
  function panelShell({
    key,
    label,
    title,
    subtitle,
    badge,
    actions = [],
    footerNote,
    children = [],
  }) {
    const items = actions.filter(Boolean);
    return h(
      "section",
      {
        key,
        className: "dsh-cs-panel dsh-cs-n-editor",
        role: "group",
        "aria-label": label,
        "data-footer-note": footerNote || undefined,
      },
      h(
        "div",
        { className: "dsh-cs-sectionHead" },
        h(
          "div",
          { className: "dsh-cs-heading" },
          h(
            "div",
            { className: "dsh-cs-titleRow" },
            h("span", { className: "dsh-cs-panelTitle", title: label }, title),
            badge ?? null,
          ),
          subtitle ? h("p", { className: "dsh-cs-meta" }, subtitle) : null,
        ),
        items.length > 0 ? h("div", { className: "dsh-cs-panelActions" }, items) : null,
      ),
      children,
    );
  }

  /**
   * Add the plan noun for a card descriptor ("Pro" becomes "Pro plan"). Non-string plans from
   * untyped snapshots are left out, never coerced. Unlike `planLabel`, it does not preserve the
   * composer popover's "unavailable (…)" text.
   * @param {unknown} plan
   * @returns {string | undefined}
   */
  function planText(plan) {
    return typeof plan === "string" ? `${plan} plan` : undefined;
  }

  /**
   * Descriptor for the editor header: organization, plan, and optional status joined by the host's
   * list-row middot.
   * @param {{ orgName?: string }} item
   * @param {unknown} plan
   * @param {string | undefined} [status]
   * @returns {string}
   */
  function descriptor(item, plan, status) {
    return [item.orgName, planText(plan), status].filter(Boolean).join(" · ");
  }

  function rowHalf(event) {
    const rect = event.currentTarget.getBoundingClientRect();
    return event.clientY < rect.top + rect.height / 2 ? "before" : "after";
  }

  function withoutKeys(map, prefix) {
    return Object.fromEntries(Object.entries(map).filter(([key]) => !key.startsWith(prefix)));
  }

  /**
   * The Models card, with one editor per signed-in account. Staged edits survive reloads because
   * the host only writes mirrors and snapshots, never the user's model lists.
   *
   * The card copies FoldSection, ModelRow, useModelRows, and EditorFooter from
   * dsh-client-ui-settings-models, which DSH doesn't export. Markup and drag updates are written by
   * hand, and scripts/native-css.mjs copies the styles.
   * @param {{ operations: object, startLogin?: (prompt: string) => void }} props
   */
  function ClaudeModelsCard({ operations, startLogin }) {
    const [state, setState] = React.useState({ phase: "loading" });
    /** Staged rows per route. Absent routes show the saved list. */
    const [staged, setStaged] = React.useState({});
    const [resetStaged, setResetStaged] = React.useState({});
    /** Rows replaced by a staged reset, so "Customize models" can restore them. */
    const [stash, setStash] = React.useState({});
    const [drafts, setDrafts] = React.useState({});
    const [busy, setBusy] = React.useState(null);
    const [notice, setNotice] = React.useState(null);
    const [copiedCommand, setCopiedCommand] = React.useState(null);
    const [copyFailure, setCopyFailure] = React.useState(null);
    /** Unfolded model rows, keyed `route/id`. */
    const [openRows, setOpenRows] = React.useState({});
    /** Folded "Models" headings per route. */
    const [folded, setFolded] = React.useState({});
    /** The row being dragged. Its route limits drops to the same account. */
    const [drag, setDrag] = React.useState(null);
    /** Capacity text as typed, keyed `route/id/field`. */
    const [editing, setEditing] = React.useState({});
    /** Capacity fields flagged by the last refused Apply, by route and id. */
    const [marked, setMarked] = React.useState({});
    const [refreshing, setRefreshing] = React.useState(false);
    // Union of the live accounts' available models (own reading, else published). Loading and
    // failure are kept distinct from an empty list.
    const [catalog, setCatalog] = React.useState({ status: "loading", ids: [] });
    // The card shares one drag preview. Rows are render functions, so a hook per row would change
    // the hook count.
    const dragPreview = useRowDragPreview("dsh-cs-n-modelDragPreview");
    // After the next render, focus the first of these ids that exists. Needed because buttons
    // disable or replace themselves.
    const focusRequest = React.useRef(null);
    React.useEffect(() => {
      const ids = focusRequest.current;
      if (ids === null || typeof document === "undefined") return;
      focusRequest.current = null;
      ids
        .map((id) => document.getElementById(id))
        .find((node) => node !== null)
        ?.focus();
    });

    const reload = React.useCallback(async () => {
      try {
        const view = await operations.describe();
        if (!view.ok) {
          setState({ phase: "error", message: view.error.message });
          return;
        }
        // describe() answers { writable, hasDocument, namespaces: [view] }, which readAccounts
        // expects. Only the baseline moves, so staged edits persist across reloads.
        const accounts = readAccounts(view.value?.namespaces);
        const writable = view.value?.writable !== false;
        setState((current) => ({ ...current, phase: "ready", writable, ...accounts }));
      } catch (error) {
        setState({ phase: "error", message: error?.message ?? String(error) });
      }
    }, [operations]);

    React.useEffect(() => {
      reload();
    }, [reload]);

    /**
     * Load the catalog and return the outcome. "Customize" seeds from it, and the picker's Retry
     * needs the failure message. This always resolves, and a transport fault reports like a refused
     * discovery.
     * @returns {Promise<{ ok: true, ids: string[] } | { ok: false, message: string }>}
     */
    const loadCatalog = React.useCallback(async () => {
      // Retry leaves the failure state immediately, so the picker shows "loading" and the Retry
      // button cannot be pressed twice.
      setCatalog((current) =>
        current.status === "ready" ? current : { status: "loading", ids: [] },
      );
      try {
        const answer = await operations.discoverModels?.();
        if (answer?.ok && Array.isArray(answer.value)) {
          const ids = answer.value
            .map((model) => model?.id)
            .filter((id) => typeof id === "string" && id.length > 0);
          setCatalog({ status: "ready", ids });
          return { ok: true, ids };
        }
        setCatalog({ status: "failed", ids: [] });
        return { ok: false, message: answer?.error?.message ?? COPY.catalogFailed };
      } catch (error) {
        setCatalog({ status: "failed", ids: [] });
        return { ok: false, message: error?.message ?? String(error) };
      }
    }, [operations]);

    React.useEffect(() => {
      loadCatalog();
    }, [loadCatalog]);

    // A catalog reading that arrives while the card is open must reach the add picker. The settings
    // event only re-reads `state`. Keying on reading timestamps prevents an unrelated reload from
    // starting another load and discarding a shown failure.
    const catalogStamp = JSON.stringify([
      Object.entries(state.catalog?.accounts ?? {}).map(([route, snapshot]) => [
        route,
        snapshot.fetchedAt,
      ]),
      state.catalog?.published?.fetchedAt ?? null,
    ]);
    const seenCatalogStamp = React.useRef(catalogStamp);
    React.useEffect(() => {
      if (seenCatalogStamp.current === catalogStamp) return;
      seenCatalogStamp.current = catalogStamp;
      void loadCatalog();
    }, [catalogStamp, loadCatalog]);

    /**
     * Send `catalog:<route>#refresh` for each live account. The host refreshes in the background,
     * so re-read after 2s. One failure doesn't affect other accounts.
     */
    const refreshCatalogs = React.useCallback(() => {
      if (refreshing) return;
      const routes = (state.mirror?.accounts ?? []).map((account) => account.route);
      if (routes.length === 0) return;
      setRefreshing(true);
      for (const route of routes) {
        Promise.resolve(
          operations.discoverModels?.(`${CATALOG_PREFIX}${route}#${CATALOG_REFRESH_SUFFIX}`),
        ).catch(() => {});
      }
      const reread = setTimeout(() => {
        void loadCatalog();
        setRefreshing(false);
      }, 2000);
      reread.unref?.();
    }, [operations, loadCatalog, refreshing, state.mirror]);

    /** Reading age, as "3 h ago". */
    const catalogAge = (at) => {
      const minutes = Math.max(0, Math.round((Date.now() - at) / 60000));
      if (minutes < 1) return "just now";
      if (minutes < 60) return `${minutes} min ago`;
      const hours = Math.round(minutes / 60);
      return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} d ago`;
    };

    /**
     * Source and age of one route's catalog. Its own reading shows only the age. The published
     * catalog is named because it is not plan-accurate and Refresh models can replace it. Without a
     * reading the result stays empty, since a placeholder under every account tells the user
     * nothing actionable.
     */
    const catalogSource = (route) => {
      const own = state.catalog?.accounts?.[route];
      if (Number.isFinite(own?.fetchedAt))
        return `${COPY.catalogUpdated} ${catalogAge(own.fetchedAt)}`;
      const published = state.catalog?.published;
      if (Number.isFinite(published?.fetchedAt))
        return `${COPY.catalogPublished} · ${catalogAge(published.fetchedAt)}`;
      return "";
    };

    React.useEffect(() => operations.onAdaptersUpdated(reload), [operations, reload]);
    React.useEffect(() => operations.onSettingsUpdated(reload), [operations, reload]);

    const ready = state.phase === "ready";
    const accounts = ready ? state.mirror.accounts : [];
    const catalogIds = catalog.status === "ready" ? catalog.ids : null;
    const disabled = busy !== null || state.writable === false;

    const catalogOrder = (route, ids) =>
      orderCatalogIds(
        ids,
        state.catalog?.accounts?.[route]?.models,
        state.catalog?.published?.models,
      );

    /** Saved rows of one route, or `null` when the available catalog serves. */
    const savedRows = (route) => state.models?.[route] ?? null;
    const rows = (route) => (resetStaged[route] ? null : (staged[route] ?? savedRows(route)));
    const invalidRows = (route) =>
      (rows(route) ?? []).filter((row) => invalidCapacities(row).length > 0);
    // An unreadable capacity normalizes to empty and can look unchanged. Count it as dirty so Apply
    // can report it.
    const listDirty = (route) =>
      resetStaged[route]
        ? savedRows(route) !== null
        : staged[route] !== undefined &&
          (rowsDiffer(savedRows(route) ?? [], staged[route]) || invalidRows(route).length > 0);

    const clearStaged = (route) => {
      const drop = (current) => {
        if (current[route] === undefined) return current;
        const next = { ...current };
        delete next[route];
        return next;
      };
      setStaged(drop);
      setResetStaged(drop);
      setStash(drop);
      setDrafts(drop);
      setMarked(drop);
      setEditing((current) => withoutKeys(current, `${route}/`));
    };

    const stage = (route, next) => {
      setStaged((current) => ({ ...current, [route]: next }));
      setResetStaged((current) => ({ ...current, [route]: false }));
      setStash((current) => ({ ...current, [route]: undefined }));
      setNotice(null);
    };

    const patchRow = (route, index, fields) =>
      stage(
        route,
        rows(route).map((row, at) => (at === index ? { ...row, ...fields } : row)),
      );

    const controlId = (name, route) => `dsh-cs-${name}-${route}`;

    const applySaved = (accounts) =>
      setState((current) => ({
        ...current,
        phase: "ready",
        revision: accounts.revision,
        models: accounts.models,
        mirror: accounts.mirror,
      }));

    /**
     * Write one route's ops at the loaded revision. On `settings/conflict`, refresh and retry once
     * if this route's saved rows did not change.
     */
    const commit = async (route, ops, retried = false, expectedRevision = state.revision) => {
      setBusy(route);
      setNotice(null);
      try {
        const written = await operations.writeModels(ops, expectedRevision);
        if (!written.ok) {
          if (written.error?.code === "settings/conflict" && !retried) {
            const view = await operations.describe();
            if (view.ok) {
              const fresh = readAccounts(view.value?.namespaces);
              const base = fresh.models?.[route] ?? null;
              const moved = rowsDiffer(savedRows(route) ?? [], base ?? []);
              applySaved(fresh);
              // The retry needs the document's new revision. `state` is still the pre-conflict
              // render, so reusing it would conflict forever.
              if (!moved) {
                // Await the retry so the outer finally leaves `busy` set while it runs.
                await commit(route, ops, true, fresh.revision);
                return;
              }
            }
          }
          setNotice({
            route,
            text:
              written.error?.code === "settings/conflict"
                ? COPY.conflict
                : (written.error?.message ?? COPY.conflict),
          });
          return;
        }
        applySaved(readAccounts([written.value]));
        focusRequest.current = [controlId("toggle", route)];
        clearStaged(route);
      } catch (error) {
        // A rejected remote call is a local fault (no connection, marshalling). Ordinary transport
        // failures resolve as { ok: false }.
        setNotice({ route, text: error?.message ?? String(error) });
      } finally {
        setBusy(null);
      }
    };

    const save = (route) => {
      // Only a changed list writes models. A staged reset removes the saved list.
      if (!listDirty(route)) return;
      // Refuse to save unreadable capacities, which would silently drop them. Unfold their rows.
      const failing = invalidRows(route);
      setMarked((current) => ({
        ...current,
        [route]: Object.fromEntries(failing.map((row) => [row.id, invalidCapacities(row)])),
      }));
      if (failing.length > 0) {
        setOpenRows((current) => ({
          ...current,
          ...Object.fromEntries(failing.map((row) => [`${route}/${row.id}`, true])),
        }));
        setFolded((current) => ({ ...current, [route]: false }));
        const [first] = failing;
        const [field] = invalidCapacities(first);
        focusRequest.current = [controlId("field", `${route}-${first.id}-${field}`)];
        setNotice({
          route,
          text: field === "contextWindow" ? COPY.contextInvalid : COPY.maxTokensInvalid,
        });
        return;
      }
      const ops = [
        resetStaged[route] ? unsetModelsOp(route) : setModelsOp(rows(route) ?? [], route),
      ];
      commit(route, ops);
    };

    const discard = (route) => {
      focusRequest.current = [controlId("toggle", route)];
      clearStaged(route);
      setNotice(null);
    };

    const TITLE_ID = "dsh-cs-title";
    const frame = (...children) =>
      h(
        "section",
        { className: "dsh-cs-group dsh-cs-n-group", "aria-labelledby": TITLE_ID },
        h("h3", { id: TITLE_ID, className: "dsh-cs-n-groupTitle" }, COPY.title),
        h("div", { className: "dsh-cs-card" }, ...children),
      );

    if (state.phase === "loading") {
      return frame(h("p", { className: "dsh-cs-status" }, COPY.loading));
    }
    if (state.phase === "error") {
      return frame(h("p", { className: "dsh-cs-status dsh-cs-statusError" }, state.message));
    }

    const capacityField = (route, row, index, field, label, message, failed) => {
      const key = `${route}/${row.id}/${field}`;
      const errorId = `dsh-cs-error-${route}-${row.id}-${field}`;
      return h(
        "label",
        { key: field, className: "dsh-cs-n-modelField" },
        h("span", { className: "dsh-cs-n-modelFieldLabel" }, label),
        h("input", {
          id: controlId("field", `${route}-${row.id}-${field}`),
          className: "dsh-cs-n-input",
          type: "text",
          inputMode: "numeric",
          value: editing[key] ?? (row[field] === undefined ? "" : formatCapacity(row[field])),
          placeholder: COPY.inheritPlaceholder,
          "aria-label": `${row.id} ${label.toLowerCase()}`,
          "aria-invalid": failed || undefined,
          "aria-describedby": failed ? errorId : undefined,
          disabled,
          onChange: (event) => {
            const text = event.target.value;
            setEditing((current) => ({ ...current, [key]: text }));
            patchRow(route, index, { [field]: parseCapacity(text) });
          },
        }),
        failed ? h("span", { id: errorId, className: "dsh-cs-n-error" }, message) : null,
      );
    };

    /** Input types. Inherited until overridden, and at least one stays checked. */
    const inputTypes = (route, row, index) => {
      const selected =
        row.input?.length > 0
          ? row.input
          : (inheritedModel(state.catalog, route, row.id).input ?? ["text", "image"]);
      const modality = (value, label) => {
        const checked = selected.includes(value);
        return choice({
          label,
          checked,
          disabled: disabled || (selected.length === 1 && checked),
          onChange: (next) =>
            patchRow(route, index, {
              input: ["text", "image"].filter((type) =>
                type === value ? next : selected.includes(type),
              ),
            }),
        });
      };
      return h(
        "fieldset",
        {
          className: "dsh-cs-n-modelInputTypes",
          "aria-label": `${COPY.inputTypes}: ${row.id}`,
        },
        h("legend", { className: "dsh-cs-n-modelFieldLabel" }, COPY.inputTypes),
        h(
          "div",
          { className: "dsh-cs-n-modelInputChoices" },
          modality("text", COPY.modalityText),
          modality("image", COPY.modalityImage),
        ),
      );
    };

    /** Render a model row like native ModelRow. Drag it when folded, edit it when unfolded. */
    const entry = (route, row, index) => {
      const key = `${route}/${row.id}`;
      const open = openRows[key] === true;
      const draggable = !open && !disabled;
      const dragging = drag?.route === route && drag.id === row.id;
      const canDrop = !disabled && drag?.route === route;
      const target = drag?.route === route && drag.target?.id === row.id ? drag.target.half : null;
      const inheritedName = inheritedModel(state.catalog, route, row.id).name;
      const name = row.name || inheritedName;
      const toggle = () => setOpenRows((current) => ({ ...current, [key]: !open }));
      const remove = () => {
        stage(
          route,
          rows(route).filter((_, at) => at !== index),
        );
        setEditing((current) => withoutKeys(current, `${key}/`));
        setOpenRows((current) => ({ ...current, [key]: false }));
      };
      const refused = invalidCapacities(row).filter((field) =>
        marked[route]?.[row.id]?.includes(field),
      );
      return h(
        "div",
        {
          key: row.id,
          className: "dsh-cs-n-modelEntry",
          "data-row-key": row.id,
          "data-invalid": refused.length > 0 || undefined,
          "data-dragging": dragging || undefined,
          "data-drop-target": dragging ? undefined : (target ?? undefined),
          draggable: draggable || undefined,
          onDragStart: draggable
            ? (event) => {
                event.dataTransfer.effectAllowed = "move";
                event.dataTransfer.setData("application/x-dsh-claude-model-order", row.id);
                setDrag({ route, id: row.id });
                dragPreview.start(event);
              }
            : undefined,
          onDragEnd: () => {
            if (dragPreview.clear()) setDrag(null);
          },
          onDragOver: (event) => {
            if (!canDrop) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = "move";
            const half = rowHalf(event);
            setDrag((current) =>
              current === null || (current.target?.id === row.id && current.target.half === half)
                ? current
                : { ...current, target: { id: row.id, half } },
            );
          },
          onDragLeave: (event) => {
            if (event.currentTarget.contains(event.relatedTarget)) return;
            setDrag((current) =>
              current?.target?.id === row.id ? { ...current, target: undefined } : current,
            );
          },
          onDrop: (event) => {
            if (!canDrop) return;
            event.preventDefault();
            const current = rows(route);
            const next = moveRow(current, drag.id, row.id, rowHalf(event));
            if (next !== current) stage(route, next);
            setDrag(null);
          },
        },
        // Decorative grip mark. The row itself is the drag source.
        draggable
          ? h(
              "span",
              { className: "dsh-cs-n-modelGrip", "aria-hidden": "true" },
              icon("IconDragDotsFillRegular", "⠿"),
            )
          : null,
        h(
          "div",
          { className: "dsh-cs-n-modelRow", "data-expanded": open || undefined },
          open
            ? [
                h(
                  "label",
                  { key: "id", className: "dsh-cs-n-modelField" },
                  h("input", {
                    className: "dsh-cs-n-input",
                    type: "text",
                    value: row.id,
                    readOnly: true,
                    disabled,
                    "aria-label": `${COPY.modelId}: ${row.id}`,
                  }),
                ),
                h(
                  "label",
                  { key: "name", className: "dsh-cs-n-modelField dsh-cs-n-modelName" },
                  h(
                    "span",
                    { className: "dsh-cs-n-modelFieldLabel dsh-cs-n-modelNameLabel" },
                    COPY.modelName,
                  ),
                  h("input", {
                    className: "dsh-cs-n-input",
                    type: "text",
                    value: row.name ?? "",
                    placeholder: inheritedName ?? COPY.modelName,
                    disabled,
                    "aria-label": `${row.id} display name`,
                    onChange: (event) => patchRow(route, index, { name: event.target.value }),
                  }),
                ),
              ]
            : // A pointer shortcut for the button beside it, which keyboards and
              // assistive technology use.
              h(
                "div",
                { className: "dsh-cs-n-modelSummary", onClick: toggle },
                h("span", { className: "dsh-cs-n-modelSummaryId" }, row.id),
                name === undefined
                  ? null
                  : [" ", h("span", { key: "name", className: "dsh-cs-n-modelSummaryName" }, name)],
              ),
          h(
            "button",
            {
              type: "button",
              className: "dsh-cs-n-iconButton",
              "aria-label": `${COPY.modelOptions}: ${row.id}`,
              "aria-expanded": open,
              title: COPY.modelOptions,
              onClick: (event) => {
                event?.currentTarget.focus();
                toggle();
              },
            },
            open
              ? icon("IconChevronDownOutlineRegular", "▾")
              : icon("IconChevronRightOutlineRegular", "▸"),
          ),
          h(
            "button",
            {
              type: "button",
              className: "dsh-cs-n-iconButton dsh-cs-n-iconButtonDanger",
              disabled,
              "aria-label": `${COPY.deleteModel} ${row.id}`,
              title: COPY.deleteModel,
              onClick: remove,
            },
            icon("IconTrashOutlineRegular", "×", 14),
          ),
          open
            ? h(
                "div",
                { className: "dsh-cs-n-modelAdvanced" },
                capacityField(
                  route,
                  row,
                  index,
                  "contextWindow",
                  COPY.contextLabel,
                  COPY.contextInvalid,
                  refused.includes("contextWindow"),
                ),
                capacityField(
                  route,
                  row,
                  index,
                  "maxTokens",
                  COPY.maxTokensLabel,
                  COPY.maxTokensInvalid,
                  refused.includes("maxTokens"),
                ),
                inputTypes(route, row, index),
              )
            : null,
        ),
      );
    };

    const modelList = (route, current) => {
      const children = current.map((row, index) => entry(route, row, index));
      return AnimatedRows === undefined
        ? h("div", { key: "list", className: "dsh-cs-n-modelList" }, ...children)
        : h(
            AnimatedRows,
            {
              key: "list",
              className: "dsh-cs-n-modelList",
              rowKeys: current.map((row) => row.id),
              ready: true,
              resetKey: "",
            },
            ...children,
          );
    };

    const customize = async (route) => {
      const show = (next) => {
        focusRequest.current = [controlId("restore", route), controlId("toggle", route)];
        setFolded((current) => ({ ...current, [route]: false }));
        stage(route, next);
      };
      const restored = stash[route];
      if (restored !== undefined) {
        show(restored);
        return;
      }
      // Not the bare route, which the footer reads as a save in flight.
      setBusy(`customize:${route}`);
      setNotice(null);
      try {
        // Retry a failed mount load on the user's request.
        let ids = catalogIds;
        if (ids === null) {
          const answer = await loadCatalog();
          if (!answer.ok) {
            setNotice({ route, text: answer.message });
            return;
          }
          ids = answer.ids;
        }
        show(catalogOrder(route, ids).map((id) => normalizeRow({ id }) ?? { id }));
      } catch (error) {
        setNotice({ route, text: error?.message ?? String(error) });
      } finally {
        setBusy(null);
      }
    };

    const addRow = (route) => {
      const current = rows(route) ?? [];
      const normalized = normalizeRow({ id: drafts[route] ?? "" });
      if (normalized === undefined || current.some((row) => row.id === normalized.id)) return;
      // Back to the picker, or to the heading once the last model is added.
      focusRequest.current = [controlId("add", route), controlId("toggle", route)];
      stage(
        route,
        insertInCatalogOrder(current, normalized, catalogOrder(route, catalogIds ?? [])),
      );
      setDrafts((currentDrafts) => ({ ...currentDrafts, [route]: "" }));
    };

    const restoreDefaults = (route) => {
      focusRequest.current = [controlId("customize", route), controlId("toggle", route)];
      setStash((current) => ({ ...current, [route]: rows(route) }));
      setStaged((current) => ({ ...current, [route]: undefined }));
      setResetStaged((current) => ({ ...current, [route]: true }));
      setNotice(null);
    };

    const modelsBody = (route, stateId) => {
      const current = rows(route);
      const customized = current !== null;
      const open = folded[route] !== true;
      const bodyId = controlId("models-body", route);
      // Restoring a list that was never saved leaves nothing to apply.
      const stateText =
        resetStaged[route] && savedRows(route) !== null
          ? COPY.stateAllStaged
          : catalogIds === null
            ? COPY.stateAllAvailable
            : catalogIds.length === 0
              ? COPY.stateNoCatalog
              : `All ${String(catalogIds.length)} available models are in use.`;
      const emptyText = (text, tone) =>
        h(
          "p",
          {
            key: "state",
            className: "dsh-cs-n-modelEmpty" + tone,
            id: stateId,
            role: "status",
            "aria-live": "polite",
          },
          text,
        );
      const body = !customized
        ? emptyText(stateText, "")
        : current.length === 0
          ? emptyText(COPY.emptyList, " dsh-cs-emptyError")
          : modelList(route, current);
      const sourceText = catalogSource(route);
      return h(
        "section",
        { key: "models", className: "dsh-cs-n-fold", "aria-label": COPY.models },
        h(
          "div",
          { className: "dsh-cs-n-foldHead" },
          h(
            "button",
            {
              id: controlId("toggle", route),
              type: "button",
              className: "dsh-cs-n-foldToggle",
              "aria-expanded": open,
              "aria-controls": bodyId,
              onClick: () => setFolded((all) => ({ ...all, [route]: open })),
            },
            COPY.models,
            open
              ? icon("IconChevronDownOutlineRegular", "▾")
              : icon("IconChevronRightOutlineRegular", "▸"),
          ),
          customized ? h("span", { className: "dsh-cs-n-foldMeta" }, COPY.customized) : null,
          customized
            ? withTooltip(
                COPY.useAllHint,
                {
                  id: controlId("restore", route),
                  type: "button",
                  className: "dsh-cs-n-textAction",
                  disabled,
                  onClick: () => restoreDefaults(route),
                },
                COPY.restoreDefaults,
                (props, text) => h("button", props, text),
              )
            : h(
                "span",
                { className: "dsh-cs-n-foldActions" },
                withTooltip(
                  stash[route] !== undefined ? COPY.restoreStashHint : COPY.customizeHint,
                  {
                    id: controlId("customize", route),
                    type: "button",
                    disabled,
                    "aria-describedby": stateId,
                    onClick: () => customize(route),
                  },
                  COPY.customize,
                ),
              ),
        ),
        sourceText === "" ? null : h("p", { className: "dsh-cs-meta" }, sourceText),
        // Stays mounted while folded, so rows and drafts survive the fold.
        h(
          "div",
          { id: bodyId, className: "dsh-cs-n-foldBody", hidden: !open },
          body,
          customized ? addPicker(route, current) : null,
        ),
      );
    };

    /**
     * Native select of unlisted catalog models plus an Add button. Shows a status note instead
     * while loading, on failure (with Retry), or when there's nothing to add.
     */
    const addPicker = (route, current) => {
      const note = (text) => h("p", { className: "dsh-cs-addNote dsh-cs-meta" }, text);
      if (catalog.status === "loading") return note(COPY.catalogLoading);
      if (catalog.status === "failed") {
        return h(
          "div",
          { className: "dsh-cs-addRow" },
          note(COPY.catalogFailed),
          h(
            "button",
            {
              type: "button",
              className: "dsh-cs-n-textAction",
              disabled,
              onClick: () => void loadCatalog(),
            },
            COPY.retry,
          ),
        );
      }
      const available = availableModelIds(catalogOrder(route, catalogIds), current);
      const picked = drafts[route] ?? "";
      if (available.length === 0) {
        return note(catalog.ids.length === 0 ? COPY.noModelsAvailable : COPY.allModelsAdded);
      }
      return h(
        "div",
        { className: "dsh-cs-addRow" },
        h(
          "select",
          {
            id: controlId("add", route),
            className: "dsh-cs-n-input dsh-cs-n-selectInput dsh-cs-select",
            value: picked,
            "aria-label": COPY.idLabel,
            disabled,
            onChange: (event) =>
              setDrafts((currentDrafts) => ({ ...currentDrafts, [route]: event.target.value })),
          },
          h("option", { value: "" }, COPY.selectPlaceholder),
          available.map((id) => h("option", { key: id, value: id }, id)),
        ),
        h(
          "button",
          {
            type: "button",
            className: "dsh-cs-n-addModelButton",
            disabled: disabled || !available.includes(picked),
            onClick: () => addRow(route),
          },
          icon("IconPlusOutlineRegular", null, 14),
          COPY.addModel,
        ),
      );
    };

    const footer = (route) => {
      const emptyBlocked = rows(route) !== null && rows(route).length === 0;
      const dirty = listDirty(route);
      const statusFor = notice?.route === route ? notice : undefined;
      const statusText = statusFor !== undefined ? statusFor.text : dirty ? COPY.unsaved : null;
      const statusClass = statusFor !== undefined ? "dsh-cs-n-error" : "dsh-cs-n-advancedHint";
      // Only stick an account's footer while it has pending changes, activity, or a notice.
      const sticky = dirty || busy === route || statusFor !== undefined;
      return h(
        "div",
        {
          key: "footer",
          className:
            "dsh-cs-n-editorFooter dsh-cs-n-editorFooterSticky" +
            (sticky ? "" : " dsh-cs-footerRest"),
        },
        h(
          "div",
          { className: "dsh-cs-n-editorNotes" },
          statusText === null
            ? null
            : h("p", { className: statusClass, role: "status" }, statusText),
        ),
        h(
          "div",
          { className: "dsh-cs-n-editorActions" },
          h(
            "button",
            {
              type: "button",
              className: "dsh-cs-n-secondaryButton",
              disabled: busy !== null || !dirty,
              onClick: () => discard(route),
            },
            COPY.cancel,
          ),
          h(
            "button",
            {
              type: "button",
              className: "dsh-cs-n-primaryButton",
              disabled: disabled || !dirty || emptyBlocked,
              onClick: () => save(route),
            },
            busy === route ? COPY.applying : COPY.apply,
          ),
        ),
      );
    };

    const copyLoginCommand = async (command) => {
      try {
        if (
          typeof navigator === "undefined" ||
          typeof navigator.clipboard?.writeText !== "function"
        )
          throw new Error("Clipboard unavailable");
        await navigator.clipboard.writeText(command);
        setCopiedCommand(command);
        setCopyFailure(null);
      } catch {
        setCopyFailure(command);
      }
    };

    const accountSection = (item) => {
      const route = item.route;
      const email = item.email ?? `account …${route.slice(-6)}`;
      // Personal and Team seats can share an email, so reconnect has to name the route.
      const loginCommand = `/claude-login --account ${route}`;
      const plan = item.plan ?? state.snapshots?.[route]?.plan;
      const needsReauth = item.status === "needsReauth";
      const subtitle = descriptor(
        item,
        plan,
        item.status === "apiKey" ? COPY.statusApiKey : undefined,
      );
      const actions = [
        needsReauth && startLogin !== undefined
          ? withTooltip(
              COPY.signBackHint,
              {
                key: "sign-in",
                type: "button",
                className: "dsh-cs-accent",
                "aria-label": `${COPY.signBackLabel}: ${email}`,
                onClick: () => startLogin(loginCommand),
              },
              COPY.signBackLabel,
            )
          : null,
        startLogin !== undefined
          ? withTooltip(
              COPY.signOutHint,
              {
                key: "sign-out",
                type: "button",
                className: "dsh-cs-danger",
                "aria-label": `${COPY.signOut}: ${email}`,
                onClick: () => startLogin(`/claude-logout ${route}`),
              },
              COPY.signOut,
            )
          : null,
      ];
      return panelShell({
        key: route,
        label: email,
        title: email,
        subtitle: subtitle.length > 0 ? subtitle : undefined,
        badge: needsReauth
          ? h(
              "span",
              {
                className: "dsh-cs-chip",
                role: "status",
                "aria-label": `${email}: ${COPY.statusNeedsReauth}`,
              },
              COPY.statusNeedsReauth,
            )
          : undefined,
        actions,
        footerNote: notice?.route === route,
        children: [
          needsReauth && startLogin === undefined
            ? h(
                "div",
                { key: `reconnect-${route}`, className: "dsh-cs-reconnect" },
                h("p", { className: "dsh-cs-reconnectText" }, COPY.signBackFallback),
                h("code", null, loginCommand),
                outlineButton(
                  { type: "button", onClick: () => copyLoginCommand(loginCommand) },
                  copiedCommand === loginCommand ? COPY.copied : COPY.copyCommand,
                ),
                copyFailure === loginCommand
                  ? h(
                      "p",
                      { className: "dsh-cs-status dsh-cs-statusError", role: "alert" },
                      COPY.copyFailed,
                    )
                  : null,
              )
            : null,
          modelsBody(route, `${STATE_ID}-${route}`),
          footer(route),
        ],
      });
    };

    return frame(
      // One refresh covers all accounts, since the card offers the union of their models.
      h(
        "div",
        { className: "dsh-cs-headerActions" },
        withTooltip(
          COPY.catalogRefreshHint,
          {
            type: "button",
            disabled: busy !== null || refreshing || accounts.length === 0,
            onClick: refreshCatalogs,
          },
          refreshing ? COPY.catalogRefreshing : COPY.catalogRefresh,
        ),
        startLogin === undefined
          ? null
          : withTooltip(
              COPY.addAccountHint,
              {
                type: "button",
                className: "dsh-cs-accent",
                "aria-label": COPY.addAccount,
                onClick: () => startLogin(LOGIN_COMMAND),
              },
              COPY.addAccount,
            ),
      ),
      // Without a session-opening service, show the command as text so the user still gets it.
      startLogin === undefined ? h("p", { className: "dsh-cs-account" }, COPY.loginHint) : null,
      accounts.length === 0 ? h("p", { className: "dsh-cs-account" }, COPY.noneSignedIn) : null,
      accounts.map(accountSection),
    );
  }

  /**
   * Append "plan" to a bare plan name ("Pro" becomes "Pro plan"). "unavailable (…)" stays as
   * written.
   */
  function planLabel(plan) {
    return plan === undefined || plan.startsWith("unavailable") ? plan : `${plan} plan`;
  }
  /**
   * Subtitle for both command cards, such as "email · Pro plan" with the host's list-row middot. If
   * neither is known, returns undefined, so the usage card has no subtitle and the account card
   * shows its `Auth:` label.
   * @param {string | undefined} account - the parsed `Account:` line.
   * @param {string | undefined} plan - the parsed `Plan:` line.
   */
  function identitySubtitle(account, plan) {
    const label = plan === undefined ? undefined : planLabel(plan);
    if (account === undefined) return label;
    return label === undefined ? account : `${account} · ${label}`;
  }

  /**
   * Command-card frame based on ChangedFiles, with an untinted auto-height header.
   * @param {{ title: string, subtitle?: string, children: unknown[] }} parts
   */
  function commandPanelShell({ title, subtitle, children }) {
    // With no rows (organization and expiry both unknown), render only the header. The list carries
    // the hairline and inset, so an empty list would leave a bare strip.
    const rows = children.flat().filter((child) => child !== null && child !== undefined);
    return h(
      "div",
      { className: "dsh-cs-uroot" },
      h(
        "div",
        { className: "dsh-cs-uhead" },
        h("span", { className: "dsh-cs-utile" }, h(ClaudeSpark, { size: 20 })),
        h(
          "span",
          { className: "dsh-cs-utitles" },
          h("span", { className: "dsh-cs-utitle" }, title),
          subtitle === undefined ? null : h("span", { className: "dsh-cs-uplan" }, subtitle),
        ),
      ),
      rows.length === 0 ? null : h("div", { className: "dsh-cs-ulist" }, rows),
    );
  }

  /**
   * Guidance footer, inset like the fact rows so its text lines up with their labels. The
   * stylesheet draws the hairline.
   */
  function noteFooter(note) {
    return h(
      "div",
      { className: "dsh-cs-uitem dsh-cs-unotes" },
      h("div", { className: "dsh-cs-unote" }, note),
    );
  }

  /** Extra usage with the same meter as plan windows, plus its details below. Without a percentage,
   * only the details show. */
  function extraRow(extra) {
    const split = splitExtra(extra);
    if (split === undefined) return null;
    if (split.percent === undefined) {
      return h(
        "div",
        { key: "extra", className: "dsh-cs-uitem" },
        h(
          "div",
          { className: "dsh-cs-urow" },
          h("span", { className: "dsh-cs-ulabel" }, EXTRA_LABEL),
          h("span", { className: "dsh-cs-upct dsh-cs-uextraVal" }, split.detail),
        ),
      );
    }
    return h(
      "div",
      { key: "extra", className: "dsh-cs-uitem" },
      h(
        "div",
        { className: "dsh-cs-urow" },
        h("span", { className: "dsh-cs-ulabel" }, EXTRA_LABEL),
        h("span", { className: "dsh-cs-upct" }, `${split.percent}%`),
      ),
      h(
        "div",
        { className: "dsh-cs-utrack" },
        h("div", {
          className: "dsh-cs-ufill",
          style: { width: `${Math.max(0, Math.min(100, split.percent))}%` },
        }),
      ),
      split.detail === "" ? null : h("div", { className: "dsh-cs-uextraNote" }, split.detail),
    );
  }

  function usagePanel(parsed) {
    return commandPanelShell({
      title: "Usage quota",
      subtitle: identitySubtitle(parsed.account, parsed.plan),
      children: [
        parsed.windows.map((window) => {
          const relative = withoutClock(window.reset);
          return h(
            "div",
            { key: window.label, className: "dsh-cs-uitem" },
            h(
              "div",
              { className: "dsh-cs-urow" },
              h(
                "span",
                { className: "dsh-cs-ulabel" },
                window.label,
                relative === "" ? null : ` · ${relative}`,
              ),
              h("span", { className: "dsh-cs-upct" }, `${window.percent}%`),
            ),
            h(
              "div",
              { className: "dsh-cs-utrack" },
              h("div", {
                className: "dsh-cs-ufill",
                style: { width: `${Math.max(0, Math.min(100, window.percent))}%` },
              }),
            ),
          );
        }),
        extraRow(parsed.extra),
        parsed.note === undefined ? null : noteFooter(parsed.note),
      ],
    });
  }

  /** One label/value fact row. Its value uses the extra-usage details' wrapping pair, so a long
   * expiry wraps instead of clipping. */
  function accountRow(label, value) {
    return h(
      "div",
      { key: label, className: "dsh-cs-uitem" },
      h(
        "div",
        { className: "dsh-cs-urow" },
        h("span", { className: "dsh-cs-ulabel" }, label),
        h("span", { className: "dsh-cs-upct dsh-cs-uextraVal" }, value),
      ),
    );
  }

  /**
   * `/claude-account` panel. Falls back to the `Auth:` label when identity and plan are both
   * unknown.
   */
  function accountPanel(parsed) {
    return commandPanelShell({
      title: ACCOUNT_TAG,
      subtitle: identitySubtitle(parsed.account, parsed.plan) ?? parsed.auth,
      children: [
        parsed.organization === undefined ? null : accountRow("Organization", parsed.organization),
        parsed.tokenExpires === undefined ? null : accountRow("OAuth token", parsed.tokenExpires),
        parsed.note === undefined ? null : noteFooter(parsed.note),
      ],
    });
  }

  /**
   * Picks a command card's body (nothing while running, else the error, parsed panel, or raw text).
   * No hooks, so each card keeps its own hook order.
   * @param {{
   *   outcome?: { kind: string; text?: string } | null;
   *   parsed?: object;
   *   panel: (parsed: object) => unknown;
   *   errorText: string;
   * }} parts
   */
  function commandOutcomeBody({ outcome, parsed, panel, errorText }) {
    if (outcome === undefined || outcome === null) {
      // Nothing until the result lands. The host keeps the command node open while its handler
      // runs, so a placeholder would show a box where the card will appear.
      return null;
    }
    if (outcome.kind === "error") {
      return h(
        "div",
        { className: "dsh-cs-uroot" },
        h("span", { className: "dsh-cs-uerr" }, outcome.text ?? errorText),
      );
    }
    if (parsed === undefined) {
      // Fall back to raw text when parsing fails, such as on a cancelled run.
      return h("pre", { className: "dsh-cs-upre" }, outcome.text ?? "");
    }
    return panel(parsed);
  }

  /**
   * The `/claude-usage` result card. Also updates the composer indicator's cache, stamped with
   * `Observed` so old cards can't overwrite newer readings.
   * @param {{ node?: { name?: string, outcome?: { kind: string, text?: string } | null } }} props
   */
  function ClaudeUsageCard({ node }) {
    const outcome = node?.outcome;
    const parsed = outcome?.kind === "success" ? parseUsageText(outcome.text ?? "") : undefined;
    // Cache the parsed panel for the composer indicator (mark, tooltip, popover), before any
    // conditional return so hook order never changes.
    React.useEffect(() => {
      if (parsed === undefined) return;
      // Cached per account, ordered by Observed time. Unstamped guidance clears it.
      const stamp = Date.parse(parsed.observed ?? "");
      if (!Number.isFinite(stamp) && parsed.windows.length > 0) return;
      const observedAt = Number.isFinite(stamp) ? stamp : Date.now();
      // Account routes are hashes now, with no default to fall back on. Without a Route, the result
      // cannot name the account whose mark it feeds, and a guess would show another account's
      // quota.
      const route =
        typeof parsed.route === "string" && parsed.route.length > 0 ? parsed.route : undefined;
      if (route === undefined) return;
      try {
        const previous = readUsageCache(route);
        if (
          previous !== undefined &&
          Number.isFinite(previous.observedAt) &&
          previous.observedAt > observedAt
        )
          return;
        writeUsageCache(route, {
          plan: parsed.plan ?? null,
          windows: parsed.windows,
          extra: parsed.extra ?? null,
          observedAt,
        });
      } catch {
        // Without storage (private mode, hardened browser), the indicator stays empty.
      }
    }, [node]);

    return commandOutcomeBody({
      outcome,
      parsed,
      panel: usagePanel,
      errorText: "The usage request failed.",
    });
  }

  /**
   * /claude-account card in the keyed commandview slot: `parseAccountText`, the command-card shell,
   * and shared outcome handling. It feeds nothing forward, so it is a pure props function with no
   * effects.
   * @param {{ node?: { name?: string, outcome?: { kind: string, text?: string } | null } }} props
   */
  function ClaudeAccountCard({ node }) {
    const outcome = node?.outcome;
    const parsed = outcome?.kind === "success" ? parseAccountText(outcome.text ?? "") : undefined;
    return commandOutcomeBody({
      outcome,
      parsed,
      panel: accountPanel,
      errorText: "The account request failed.",
    });
  }

  /** Gap between trigger top and panel bottom (the vanilla stat dialog's PANEL_GAP). */
  const PANEL_GAP = 8;
  /** Viewport margin kept by the placement clamp (the vanilla stat dialog's PANEL_MARGIN). */
  const PANEL_MARGIN = 12;
  /**
   * An unplaced portal panel stays hidden but laid out so the clamp can measure real dimensions
   * during the placement hook's measure pass.
   */
  const MEASURE_STYLE = { visibility: "hidden", left: 0, top: 0 };
  /**
   * Primary-quota indicator for the selected Claude account, left of the model selector. The clay
   * mark drains to neutral from 0% to 100% used. Sends `ping:<route>`, shows a Tooltip on hover,
   * and opens a portaled quota panel on click.
   */
  function UsagePie({ operations, sessionId, directory: injected, resolveDirectory } = {}) {
    // The slot caches its inject result per session binding, so a failed lookup would stay failed.
    // Re-resolve lazily until the directory answers.
    const [lateDirectory, setLateDirectory] = React.useState(undefined);
    const directory = injected ?? lateDirectory;
    React.useEffect(() => {
      if (injected !== undefined && injected !== null) return;
      if (typeof resolveDirectory !== "function") return;
      let attempts = 0;
      let timer;
      const attempt = () => {
        let found;
        try {
          found = resolveDirectory();
        } catch {}
        if (found !== undefined && found !== null) {
          setLateDirectory(found);
          return;
        }
        attempts += 1;
        if (attempts < 30) timer = setTimeout(attempt, 1000);
      };
      attempt();
      return () => clearTimeout(timer);
    }, [injected, resolveDirectory, sessionId]);
    const snapshot = useStoreSnapshot(directory);
    // The selected model's provider route decides whether the indicator shows and whose quota it
    // reports. The account comes from the model, never a setting.
    const route =
      typeof snapshot?.current?.provider === "string" ? snapshot.current.provider : undefined;
    const [cached, setCached] = React.useState(undefined);
    const [open, setOpen] = React.useState(false);
    // Panel side, using the placement hook's align values: "end" opens left of the button's right
    // edge, "start" opens right of its left edge. The effect measures after mount, for the hidden
    // pass only. Left wins ties (see popoverAlign).
    const [align, setAlign] = React.useState("end");
    const [, tick] = React.useState(0);
    // The selected account's mirror row and the signed-in account count. The row gates visibility,
    // and the count decides whether the open panel names the account.
    const [mirror, setMirror] = React.useState(undefined);
    // Only the selected route's row counts. After a switch, the previous account's row must not
    // name or gate the new indicator.
    const mirrorLoaded = route !== undefined && mirror?.route === route;
    const mirrorRow = mirrorLoaded ? mirror.row : undefined;
    const [accountCount, setAccountCount] = React.useState(0);
    const btnRef = React.useRef(null);
    const popRef = React.useRef(null);
    // Stable, so an open panel keeps one dismissal subscription. The shared hook re-subscribes when
    // callback identity changes.
    const close = React.useCallback(() => setOpen(false), []);
    // Ping the host without waiting. lib/index.js schedules the fetch. Remote failures usually
    // resolve to { ok: false }, but a broken transport can reject, so catch that and any error
    // building the call to keep the indicator up.
    const ping = React.useCallback(
      (select) => {
        if (route === undefined || !isAccountRoute(route)) return;
        try {
          Promise.resolve(
            operations?.discoverModels?.(
              `ping:${route}${select === SELECT_PING ? SELECT_SUFFIX : ""}`,
            ),
          ).catch(() => {});
        } catch {}
      },
      [operations, route],
    );
    // Selecting another account's model, or mounting on one, refreshes that quota immediately and
    // ignores the engine's cooldown. The effect is keyed by route, so switching models within one
    // account reruns nothing.
    React.useEffect(() => {
      ping(SELECT_PING);
    }, [route, ping]);
    // Viewport-clamped placement from the host primitive, the same one the vanilla stat dialog
    // uses. Fixed coordinates are recomputed on scroll and resize and applied inline, with null
    // until measured.
    const pos = useAnchoredPosition({
      open,
      anchorRef: btnRef,
      panelRef: popRef,
      side: "top",
      align,
      gap: PANEL_GAP,
      margin: PANEL_MARGIN,
    });
    React.useEffect(() => {
      if (typeof window === "undefined" || typeof window.addEventListener !== "function") return;
      const refresh = () => setCached(route === undefined ? undefined : readUsageCache(route));
      window.addEventListener(USAGE_CACHE_EVENT, refresh);
      window.addEventListener("storage", refresh);
      return () => {
        window.removeEventListener(USAGE_CACHE_EVENT, refresh);
        window.removeEventListener("storage", refresh);
      };
    }, [route]);
    // After a model switch, show the new account's cached reading at once, dimmed if stale, so the
    // mark doesn't flicker to empty.
    React.useEffect(() => {
      setCached(route === undefined ? undefined : readUsageCache(route));
    }, [route]);
    // Settings pull scoped to the selected account. The mirror row identifies the signed-in account
    // and supplies its name, and its snapshot feeds the cache. Ordering by observation keeps an
    // older snapshot from replacing a newer manual /claude-usage run.
    React.useEffect(() => {
      let disposed = false;
      const pull = async () => {
        if (route === undefined) return;
        try {
          const view = await operations?.describe?.();
          if (disposed || view?.ok !== true) return;
          const accounts = readAccounts(view.value?.namespaces);
          setAccountCount(accounts.mirror.accounts.length);
          const row = accounts.mirror.accounts.find((entry) => entry.route === route);
          setMirror({ route, row });
          if (row === undefined || row.status !== "signedIn") return;
          const next = normalizeUsageView(accounts.snapshots?.[route]);
          if (next === undefined) return;
          const previous = readUsageCache(route);
          const stamp = previous?.observedAt ?? previous?.ts;
          if (previous !== undefined && Number.isFinite(stamp) && next.observedAt < stamp) return;
          writeUsageCache(route, {
            plan: next.plan ?? null,
            windows: next.windows,
            extra: next.extra ?? null,
            observedAt: next.observedAt,
          });
          setCached(readUsageCache(route));
        } catch {
          // A failed pull keeps the cache. The next trigger retries.
        }
      };
      pull();
      const offSettings = operations?.onSettingsUpdated?.((ns) => {
        if (ns === SETTINGS_NS) pull();
      });
      return () => {
        disposed = true;
        offSettings?.();
      };
    }, [operations, route]);
    // Refresh on this session's activity and status events, and every 2:30. The engine's
    // per-account throttle absorbs bursts.
    React.useEffect(() => {
      const offActivity = operations?.onEvent?.("api-session/activity", (id) => {
        if (id === undefined || id === sessionId) ping();
      });
      const offStatus = operations?.onEvent?.("api-session/status", (id, running) => {
        if ((id === undefined || id === sessionId) && running === false) ping();
      });
      const interval = setInterval(() => ping(), 150_000);
      interval?.unref?.();
      return () => {
        offActivity?.();
        offStatus?.();
        clearInterval(interval);
      };
    }, [operations, sessionId, ping]);
    // The staleness dim is computed at render, so a long-lived composer needs a minute nudge to
    // re-evaluate it. `unref` keeps a Node test run from hanging on the timer handle.
    React.useEffect(() => {
      if (cached === undefined) return;
      const id = setInterval(() => tick((value) => value + 1), 60_000);
      id?.unref?.();
      return () => clearInterval(id);
    }, [cached]);
    // Close on Escape or an outside click. The shared hook checks both the anchor and the portal.
    useOutsideDismiss(btnRef, open, close, popRef);
    React.useEffect(() => {
      if (
        !open ||
        typeof document === "undefined" ||
        typeof document.addEventListener !== "function"
      )
        return;
      const onKeyDown = (event) => {
        if (event.key === "Escape") close();
      };
      document.addEventListener("keydown", onKeyDown);
      return () => document.removeEventListener("keydown", onKeyDown);
    }, [open, close]);
    // Align the panel before first paint to avoid a visible flip, and again on resize, scroll, or
    // cache updates.
    React.useLayoutEffect(() => {
      if (!open || typeof window === "undefined" || typeof window.addEventListener !== "function")
        return;
      const decide = () => {
        const button = btnRef.current;
        const panel = popRef.current;
        if (button === null || panel === null) return;
        const box = button.getBoundingClientRect();
        setAlign(
          popoverAlign({
            anchorLeft: box.left,
            anchorRight: box.right,
            width: panel.offsetWidth,
            viewportWidth: window.innerWidth,
            margin: PANEL_MARGIN,
          }),
        );
      };
      decide();
      window.addEventListener("resize", decide);
      window.addEventListener("scroll", decide, true);
      return () => {
        window.removeEventListener("resize", decide);
        window.removeEventListener("scroll", decide, true);
      };
    }, [open, cached]);
    // Hide with no selection, no directory, or a non-account route. A needs-sign-in account shows
    // the dimmed mark. Visibility follows the route alone, so a slow or failed settings pull cannot
    // hide an account model. Once the pull answers, an API-key or removed route hides it.
    if (route === undefined || !isAccountRoute(route)) return null;
    if (
      mirrorLoaded &&
      (mirrorRow === undefined ||
        (mirrorRow.status !== "signedIn" && mirrorRow.status !== "needsReauth"))
    )
      return null;
    const email = mirrorRow?.email ?? `account …${route.slice(-6)}`;
    // Tooltip-wrapped button, or a bare one with the same props if primitives are missing. The
    // outer `dsh-cs-pie` span is left out so both states can share this.
    const triggerButton = (markElement, label, ariaLabel, withPanel) =>
      Tooltip === undefined
        ? h(
            "button",
            {
              ref: btnRef,
              className: "dsh-cs-pieBtn",
              type: "button",
              "aria-label": ariaLabel,
              onMouseEnter: () => ping(),
              onFocus: () => ping(),
              onClick: () => {
                ping();
                if (withPanel) setOpen((value) => !value);
              },
            },
            markElement,
          )
        : h(
            Tooltip,
            // Portal the bubble because the host Tooltip is fixed-position at viewport coordinates.
            // Without a portal, the slot row's container-type becomes its containing block and
            // hides the bubble. The host context meter portals too.
            { label, side: "top", delayMs: 200, disabled: open, portal: true },
            h(
              "button",
              {
                ref: btnRef,
                className: "dsh-cs-pieBtn",
                type: "button",
                "aria-label": ariaLabel,
                "aria-haspopup": withPanel ? "dialog" : undefined,
                "aria-expanded": withPanel ? open : undefined,
                onMouseEnter: () => ping(),
                onFocus: () => ping(),
                onClick: () => {
                  ping();
                  if (withPanel) setOpen(!open);
                },
              },
              markElement,
            ),
          );
    if (mirrorRow?.status === "needsReauth") {
      const reauthLabel = `${email} needs sign-in again. Run /claude-login ${email}`;
      return h(
        "span",
        { className: "dsh-cs-pie", "data-stale": true },
        triggerButton(neutralMark(), reauthLabel, reauthLabel, false),
      );
    }
    // Primary quota is the 5-hour window. Ultra accounts only have weekly ones, so fall back to
    // weekly, then an active extra-usage pool, then the first window.
    const windows = Array.isArray(cached?.windows) ? cached.windows : [];
    const usable = (window) => typeof window?.label === "string" && Number.isFinite(window.percent);
    const fiveHour = windows.find(
      (window) =>
        usable(window) &&
        (window.label === FIVE_HOUR_LABEL || window.label.startsWith(`${FIVE_HOUR_LABEL} (`)),
    );
    // Prefer the general weekly window to scoped ones like "Weekly (Opus)". A used-up weekly limit
    // overrides the mark below.
    const weekly =
      windows.find((window) => usable(window) && window.label === "Weekly") ??
      windows.find((window) => usable(window) && window.label.startsWith("Weekly"));
    // Extra usage is active while credits remain and it is not disabled. Once any plan limit runs
    // out, show that pool instead.
    const extraReading = splitExtra(cached?.extra);
    const extraActive =
      extraReading !== undefined &&
      Number.isFinite(extraReading.percent) &&
      extraReading.percent < 100 &&
      !extraReading.detail.includes("disabled");
    const extraWindow = extraActive
      ? { label: EXTRA_LABEL, percent: extraReading.percent }
      : undefined;
    // An active credit pool replaces a used-up plan limit, since the account keeps sending while
    // credits last.
    const weeklySpent = weekly !== undefined && weekly.percent >= 100;
    const planLimitSpent = windows.some((window) => usable(window) && window.percent >= 100);
    const poolGates = extraActive && planLimitSpent;
    const primary = poolGates
      ? extraWindow
      : (fiveHour ?? weekly ?? extraWindow ?? windows.find(usable));
    const pending = primary === undefined;
    const percent = primary?.percent ?? 0;
    const clamped = Math.max(0, Math.min(100, percent));
    const weeklyOut = !extraActive && weeklySpent;
    const markSpent = weeklyOut ? 100 : clamped;
    // A stale snapshot dims but does not disappear. The stamp is observation time and anchors the
    // countdown.
    const now = Date.now();
    const stamp = typeof cached?.observedAt === "number" ? cached.observedAt : cached?.ts;
    const stale = !pending && typeof stamp === "number" && now - stamp > 5 * 60 * 60 * 1000;
    // Countdown recomputes from the epoch reset (engine-published) or the string reset anchored at
    // the stamp, so it ticks between fetches instead of freezing on stored text. A spent weekly
    // keeps its own because the 5-hour reset would not unblock it.
    const readingWindow = weeklyOut ? weekly : primary;
    const relative = pending ? "" : resetDetail(readingWindow, stamp, now);
    // The accessible name includes the countdown in parentheses. The tooltip shows it on a second
    // line and does not name the account. The open panel names the account.
    const detail = relative === "" ? "" : ` (${relative})`;
    // Use "Quota", not the wire payload's "limits", since these show consumed share of the periodic
    // allowance and "limit" reads as rate limiting. The mark and panel titles share this wording.
    // For a spent weekly window, "Weekly limit reached" names the state instead.
    const quotaLabel = primary?.label ?? FIVE_HOUR_LABEL;
    const quotaName =
      quotaLabel === EXTRA_LABEL
        ? "extra"
        : quotaLabel === "Weekly"
          ? "weekly"
          : quotaLabel.startsWith(FIVE_HOUR_LABEL)
            ? FIVE_HOUR_LABEL
            : quotaLabel;
    const reading = pending
      ? `Fetching ${email} usage…`
      : weeklyOut
        ? "Weekly limit reached"
        : `${percent}% of the ${quotaName} quota was used`;
    const countdown =
      relative === "" ? "" : `\n${relative.charAt(0).toUpperCase()}${relative.slice(1)}`;
    // Keep the label a plain string. The shared bubble's white-space: pre-line rule
    // (_bubble_44yfq_1, dsh 0.2.1-rc.5 web bundle) breaks it at the newline, and both lines share
    // the bubble's single text color.
    const label = `${reading}${countdown}`;
    const ariaLabel = `${reading}${detail}`;
    // Pending means no reading yet, so show the neutral mark.
    const mark = pending
      ? neutralMark()
      : h(
          "svg",
          { viewBox: "0 0 100 100", width: 14, height: 14, "aria-hidden": true },
          // Depletion gauge. A nested svg viewport (xMinYMax slice) clips the clay mark to its
          // bottom (100 - used)%. It stays aligned with the neutral base without unique clipPath or
          // mask ids.
          h("path", { d: SPARK_PATH, className: "dsh-cs-pieDepleted dsh-cs-pieTrack" }),
          h(
            "svg",
            {
              x: 0,
              y: markSpent,
              width: 100,
              height: 100 - markSpent,
              viewBox: "0 0 100 100",
              preserveAspectRatio: "xMinYMax slice",
              overflow: "hidden",
            },
            h("path", { d: SPARK_PATH, className: "dsh-cs-spark" }),
          ),
        );
    const panel = open
      ? h(
          "div",
          {
            ref: popRef,
            className: "dsh-cs-piePop dsh-cs-sPanel" + (anchored ? " dsh-cs-piePopFixed" : ""),
            role: "dialog",
            "aria-label": "Usage quota",
            // Placement hook coordinates, hidden at 0,0 until measured, same as the vanilla seat.
            // Without react-dom the stylesheet's absolute seat applies and no inline style is set.
            style: anchored ? (pos ?? MEASURE_STYLE) : undefined,
          },
          h(
            "div",
            { className: "dsh-cs-sTitle" },
            h(
              "span",
              { className: "dsh-cs-sTitleLabel" },
              h(ClaudeSpark, {}),
              accountCount > 1 ? `Usage quota · ${email}` : "Usage quota",
            ),
            cached?.plan === null || cached?.plan === undefined
              ? null
              : h("span", { className: "dsh-cs-sTitleValue" }, planLabel(cached.plan)),
          ),
          h("div", { className: "dsh-cs-sRule", "aria-hidden": true }),
          h(
            "dl",
            { className: "dsh-cs-sDetails" },
            (pending ? [] : windows).map((window) => {
              const relative = resetDetail(window, stamp, now);
              return h(
                "div",
                { key: window?.label ?? "window", className: "dsh-cs-sWindow" },
                h("dt", null, window?.label ?? "", relative === "" ? null : ` · ${relative}`),
                h("dd", null, `${window?.percent ?? 0}%`),
                h(
                  "div",
                  { className: "dsh-cs-sBar" },
                  h("div", {
                    className: "dsh-cs-sFill",
                    style: { width: `${Math.max(0, Math.min(100, window?.percent ?? 0))}%` },
                  }),
                ),
              );
            }),
            pending
              ? h(
                  "div",
                  { className: "dsh-cs-sWindow" },
                  h("dt", null, "Status"),
                  h("dd", null, "Fetching…"),
                )
              : null,
            (() => {
              const extra = extraReading;
              if (extra === undefined) return null;
              if (extra.percent === undefined) {
                return h(
                  "div",
                  { className: "dsh-cs-sWindow" },
                  h("dt", null, EXTRA_LABEL),
                  h("dd", null, extra.detail),
                );
              }
              // Same shape as the quota windows above (label, percent, meter), with
              // status/spend/cap details on a full-width line below.
              return h(
                "div",
                { className: "dsh-cs-sWindow" },
                h("dt", null, EXTRA_LABEL),
                h("dd", null, `${extra.percent}%`),
                h(
                  "div",
                  { className: "dsh-cs-sBar" },
                  h("div", {
                    className: "dsh-cs-sFill",
                    style: { width: `${Math.max(0, Math.min(100, extra.percent))}%` },
                  }),
                ),
                extra.detail === ""
                  ? null
                  : h("div", { className: "dsh-cs-sExtraNote" }, extra.detail),
              );
            })(),
          ),
        )
      : null;
    // The vanilla stat dialog portals its panel to document.body, outside the composer's clipping
    // and stacking context. This does too when react-dom is available. Otherwise it renders inline
    // at the stylesheet's absolute seat.
    const seat =
      panel !== null && anchored && ReactDOM?.createPortal !== undefined
        ? ReactDOM.createPortal(panel, document.body)
        : panel;
    return h(
      "span",
      { className: "dsh-cs-pie", "data-stale": stale || undefined },
      triggerButton(mark, label, ariaLabel, true),
      seat,
    );
  }

  /** Id of the Models section state sentence, the toggle's description. */
  const STATE_ID = "dsh-cs-models-state";

  /** Command the sign-in button pre-fills into a new session's composer. */
  const LOGIN_COMMAND = "/claude-login";

  // ---- the quota notice -------------------------------------------------------
  //
  // Claim QUOTA notices, then check the marker for ownership. Show the account modal for this
  // plugin's failures and the usual Toast for everything else.

  /** Placeholders for reset text. The error line already names the account. */
  const QUOTA_COPY = {
    title: "Claude usage limit reached",
    description: "Usage limit for this account reached.",
    windowReset: "The {label} limit resets in {countdown}.",
    otherAccounts: OTHER_ACCOUNTS_HINT,
    close: "Close",
  };

  /** Wait this long for the failure's marker before falling back to Toast. */
  const QUOTA_GUARD_MS = 4_000;
  /** Reject leftovers from earlier failures. */
  const QUOTA_MARKER_LAG_MS = 30_000;

  /**
   * Decide once against the marker store, then render the account modal or fallback Toast.
   * @param {object} props
   * @param {() => void} props.dismiss - chain owner dismissal.
   * @param {string} props.message - provider-neutral fallback text.
   * @param {(select: (marker: object | null | undefined) => unknown) => unknown} [props.useMarker]
   *   store hook from inject, undefined when there is no store.
   * @param {object} props.operations - card host operations.
   * @param {number} [props.guardMs] - the dead-end guard, shrunk by tests.
   * @returns {object | null} rendered element.
   */
  function ClaudeQuotaNotice({
    dismiss,
    message,
    useMarker,
    operations,
    guardMs = QUOTA_GUARD_MS,
  }) {
    const live = useMarker?.((current) => current);
    // The marker was written just before this failure but may reach the store after the notice.
    // Null can mean that write is still in flight, so wait.
    const mountedAt = React.useRef(Date.now());
    const [decided, setDecided] = React.useState(undefined);
    React.useEffect(() => {
      if (live !== undefined && live !== null && decided === undefined) setDecided(live);
    }, [live, decided]);
    // If the wait ends without a marker, assume this is not our failure.
    React.useEffect(() => {
      if (decided !== undefined) return undefined;
      const timer = setTimeout(() => setDecided(null), guardMs);
      return () => clearTimeout(timer);
    }, [decided, guardMs]);
    // Clear only the marker that was displayed. On a revision conflict, re-read once. If another
    // failure has replaced it, leave it alone.
    const consumed = React.useRef(false);
    React.useEffect(() => {
      if (decided === undefined || decided === null || consumed.current) return;
      consumed.current = true;
      const consume = async () => {
        try {
          const unset = [unsetQuotaMarkerOp()];
          const first = await operations.writeModels(unset, decided.revision);
          if (first?.ok !== false || first?.error?.code !== "settings/conflict") return;
          const view = await operations.describe();
          if (view?.ok !== true) return;
          const fresh = readAccounts(view.value?.namespaces);
          const current = readQuotaMarker(
            fresh.lastQuotaFailure,
            fresh.mirror.accounts,
            Date.now(),
          );
          if (current === undefined || current.at !== decided.at || current.route !== decided.route)
            return;
          await operations.writeModels(unset, fresh.revision);
        } catch {
          // Cleanup is best-effort. The age check keeps an old marker out of future notices.
        }
      };
      consume();
    }, [decided, operations]);
    if (decided === undefined) {
      // Cannot hand the notice back while still deciding.
      return null;
    }
    if (decided === null || decided.at < mountedAt.current - QUOTA_MARKER_LAG_MS) {
      // Show the usual Toast if this isn't our failure or its marker is too old.
      return h(primitives.Toast, {
        text: message,
        icon: h(primitives.IconWarningOutlineRegular, { size: 18 }),
        onDone: dismiss,
      });
    }
    try {
      return renderQuotaModal({ decided, dismiss });
    } catch (error) {
      // Do not let a bad modal break this slot for later notices.
      console.warn("claude-subscription: the quota notice rendered nothing:", error);
      return null;
    }
  }

  /**
   * Render the modal for the account that just ran out of quota, with the reset time when known and
   * one Close action.
   * @param {{ decided: object, dismiss: () => void }} parts
   * @returns {object} the Modal element.
   */
  function renderQuotaModal({ decided, dismiss }) {
    // The most-used window. The modal quotes its reset time.
    let binding;
    for (const window of decided.usage?.windows ?? []) {
      if (binding === undefined || window.percent > binding.percent) binding = window;
    }
    const now = Date.now();
    const reset =
      binding !== undefined && Number.isFinite(binding.resetsAt) && binding.resetsAt > now
        ? ` ${QUOTA_COPY.windowReset
            .replace("{label}", binding.label.toLowerCase())
            .replace("{countdown}", countdownDuration(binding.resetsAt - now))}`
        : "";
    // The others hint is the Modal body paragraph, with the same measurements. The description
    // paragraph carries the reset sentence, where the payload's capitalized label ("Weekly") is
    // lowercased.
    const description = `${QUOTA_COPY.description}${reset}`;
    return h(primitives.Modal, {
      open: true,
      title: QUOTA_COPY.title,
      description,
      // Undefined body children read as no paragraph (value semantics).
      children:
        decided.others !== true
          ? undefined
          : h("p", { className: "dsh-cs-quotaLine" }, QUOTA_COPY.otherAccounts),
      closeLabel: QUOTA_COPY.close,
      onClose: dismiss,
      footer: h(primitives.Button, { variant: "outline", onClick: dismiss }, QUOTA_COPY.close),
    });
  }

  /** Cordis plugin name in the browser and module-system id. */
  const name = pluginName;
  const inject = ["slots", "remote", "remote.llm", "remote.settings"];

  /**
   * @param {object} ctx - client root context.
   */
  function apply(ctx) {
    ctx.effect(() => {
      const style = document.createElement("style");
      style.dataset.plugin = name;
      // Native rules first, so the plugin's own rules win a tie.
      style.textContent = `${nativeCss}\n${CSS}`;
      document.head.append(style);
      return () => style.remove();
    }, "claude-subscription: styles");

    const operations = createOperations(ctx.remote, SETTINGS_NS);
    // `startSession` opens the current workspace's blank session. `prompt` pre-fills the draft, and
    // `whenDraftExists: "replace"` overwrites a stale one. Nothing submits. The optional service
    // omits the button when missing and is resolved per render because it may mount later.
    const workspace = () => ctx.get?.("uiWorkspace");
    const startLogin = (prompt) => {
      try {
        workspace()?.startSession(undefined, { prompt, whenDraftExists: "replace" });
      } catch {
        // A refused open is already surfaced by the host's workspace notice.
      }
    };
    ctx.slots.inject("settings.models.footer", () =>
      ctx.slots.register(
        {
          name: "settings.models.footer",
          id: "claude-subscription-models",
          order: 10,
          inject: () => ({
            operations,
            startLogin: typeof workspace()?.startSession === "function" ? startLogin : undefined,
          }),
        },
        ClaudeModelsCard,
      ),
    );

    // Keep a browser-side copy of the failed account's marker and latest usage. Without a host
    // store, skip the custom modal.
    let quotaMarker;
    try {
      quotaMarker = storeFactory !== undefined ? storeFactory(undefined) : undefined;
    } catch {
      quotaMarker = undefined;
    }
    if (quotaMarker !== undefined) {
      ctx.effect(() => {
        let disposed = false;
        // A slow describe answered after a newer one must not win.
        let generation = 0;
        const refresh = async () => {
          const issue = ++generation;
          try {
            const view = await operations.describe();
            if (disposed || generation !== issue) return;
            if (view?.ok !== true) {
              // Offline reads as absence, like the card's own pulls.
              quotaMarker.set(null);
              return;
            }
            // Read just the marker, its mirror row, and the route's usage snapshot. readAccounts
            // would also normalize the catalogs, which we don't need.
            const section = view?.value?.namespaces?.find?.(
              (descriptor) => descriptor.ns === SETTINGS_NS,
            );
            const raw = section?.value;
            const marker = readQuotaMarker(
              raw?.usage?.lastQuotaFailure ?? null,
              readMirror(raw?.accounts?.mirror).accounts,
              Date.now(),
            );
            quotaMarker.set(
              marker === undefined
                ? null
                : {
                    ...marker,
                    revision: section.revision,
                    usage: normalizeUsageView(raw?.usage?.snapshots?.[marker.route]),
                  },
            );
          } catch {
            // A thrown fault keeps the previous value. The next push re-pulls.
          }
        };
        refresh();
        const off = operations.onSettingsUpdated?.((ns) => {
          if (ns === SETTINGS_NS) refresh();
        });
        return () => {
          disposed = true;
          if (typeof off === "function") off();
        };
      }, "claude-subscription: quota marker");
    }

    // The marker may arrive after the notice, so ownership is decided here. If Modal is
    // unavailable, decline and leave the toast to the host.
    ctx.slots.inject("shell.quota-notice", () =>
      ctx.slots.register(
        {
          name: "shell.quota-notice",
          id: "claude-subscription.quota-notice",
          select:
            primitives?.Modal !== undefined
              ? // The browser bundle cannot import dsh-llm, so repeat its quota
                // code here and in the notice tests.
                (owner) => (owner?.code === "QUOTA" ? owner : null)
              : () => null,
          inject: () => ({
            ...(quotaMarker !== undefined ? { hooks: { marker: quotaMarker } } : {}),
            operations,
          }),
        },
        ClaudeQuotaNotice,
      ),
    );

    // These keyed commandview slots replace the generic multi-line code-block card for
    // `/claude-usage` and `/claude-account`.
    ctx.slots.inject("conversation.chat.commandview", () =>
      ctx.slots.register(
        { name: "conversation.chat.commandview", key: "claude-usage" },
        ClaudeUsageCard,
      ),
    );
    ctx.slots.inject("conversation.chat.commandview", () =>
      ctx.slots.register(
        { name: "conversation.chat.commandview", key: "claude-account" },
        ClaudeAccountCard,
      ),
    );

    // The composer renders this slot before the model seat. Host usage snapshots and the
    // indicator's own refresh pulls feed it. The operations prop provides settings access and the
    // ping.
    ctx.slots.inject("conversation.input.right", () =>
      ctx.slots.register(
        {
          name: "conversation.input.right",
          id: "claude-subscription-usage",
          order: 0,
          // The session model directory is an internal host service. If it's unavailable, hide the
          // indicator instead of guessing.
          inject: (sessionId) => {
            const resolveDirectory = () => {
              try {
                return ctx.get?.("modelDirectories")?.directoryFor?.(sessionId)?.store;
              } catch {
                return undefined;
              }
            };
            return { operations, sessionId, directory: resolveDirectory(), resolveDirectory };
          },
        },
        UsagePie,
      ),
    );
  }

  return { name, inject, apply };
}
