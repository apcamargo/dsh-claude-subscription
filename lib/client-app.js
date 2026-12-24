/**
 * Host operations for the card, built over browser Remote namespaces. Top level
 * so tests can drive it. The generated bundle inlines it alongside its caller.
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
    // `provider` selects the discovery target. The Models page uses the
    // settings namespace. The composer indicator passes `ping:<route>` to
    // refresh that model's account (lib/index.js checks the prefix).
    discoverModels: (provider) =>
      remote.llm.discoverModels(settingsNs, { provider: provider ?? settingsNs }),
    writeModels: (ops, expectedRevision) =>
      remote.settings.mutate(settingsNs, ops, expectedRevision),
    onAdaptersUpdated: (listener) => onEvent("llm/adapters-updated", listener),
    // Any settings write, including the account mirror and usage snapshots,
    // bumps the document revision and emits this event. The vanilla page
    // invalidates its data. A sign-in elsewhere or a background usage fetch
    // refreshes the card without a reload.
    onSettingsUpdated: (listener) => onEvent("settings/document-updated", listener),
    /** Forward one host event, and do nothing if the subscription API is
     * unavailable. */
    onEvent,
  };
}

/**
 * Browser composition root, serialized with `client-models.js` by
 * `scripts/build-client.mjs` into the factory-form ModuleLoader bundle.
 *
 * @param {{ React: object, ReactDOM?: object, helpers: object, pluginName: string, primitives?: object, storeFactory?: (initial?: unknown) => { getSnapshot: () => unknown, subscribe: (listener: () => void) => () => void, set: (value: unknown) => void } }} deps
 *   `primitives` holds the host UI modules. Without it, tooltips and
 *   CSS-anchored panels are missing. `ReactDOM.createPortal` places the panel,
 *   or it renders inline. `storeFactory` creates the quota marker store.
 * @returns {{ name: string, inject: string[], apply: (ctx: object) => void }}
 */
export function createClientApp({
  React,
  ReactDOM,
  helpers,
  pluginName,
  primitives,
  storeFactory,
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
  /**
   * Shared placement hook behind the vanilla stat dialog's seat. Anchors to a
   * trigger and returns viewport-clamped portal coordinates, with side and
   * alignment chosen by the caller.
   */
  const useAnchoredPosition = primitives?.useAnchoredPosition ?? useFallbackAnchoredPosition;
  /** Selection-ping marker. The host refreshes even during its cooldown. */
  const SELECT_PING = "select";
  const SELECT_SUFFIX = "#select";
  /** Whether react-dom can portal the fixed seat. */
  const anchored = ReactDOM?.createPortal !== undefined;

  /**
   * Fallback when the shared `useDismissOnOutsidePointer` is missing. It
   * listens for capture-phase clicks and checks containment against both anchor
   * and panel, which matters because the portal is outside this subtree. It
   * does not rely on propagation stopping and matches the shared hook's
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
   * Shared outside-pointer dismissal hook, or the local fallback above. Chosen
   * once at factory time so hook identity and call order never change. Escape
   * stays plugin-local because the shared hook handles only pointer dismissal.
   */
  const useOutsideDismiss = primitives?.useDismissOnOutsidePointer ?? useLocalOutsideDismiss;

  /**
   * Fallback when host primitives lack `useAnchoredPosition` (removed in DSH
   * 0.3). It repeats the fixed seat's measurement.
   * @param {{ open: boolean, anchorRef: object, panelRef: object, side?: "top"|"bottom", align?: "start"|"end", gap: number, margin: number }} options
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

  /** Claude logo path on a 0-100 box, used by panel sparks and both composer
   * mark layers. */
  const SPARK_PATH =
    "m19.6 66.5 19.7-11 .3-1-.3-.5h-1l-3.3-.2-11.2-.3L14 53l-9.5-.5-2.4-.5L0 49l.2-1.5 2-1.3 2.9.2 6.3.5 9.5.6 6.9.4L38 49.1h1.6l.2-.7-.5-.4-.4-.4L29 41l-10.6-7-5.6-4.1-3-2-1.5-2-.6-4.2 2.7-3 3.7.3.9.2 3.7 2.9 8 6.1L37 36l1.5 1.2.6-.4.1-.3-.7-1.1L33 25l-6-10.4-2.7-4.3-.7-2.6c-.3-1-.4-2-.4-3l3-4.2L28 0l4.2.6L33.8 2l2.6 6 4.1 9.3L47 29.9l2 3.8 1 3.4.3 1h.7v-.5l.5-7.2 1-8.7 1-11.2.3-3.2 1.6-3.8 3-2L61 2.6l2 2.9-.3 1.8-1.1 7.7L59 27.1l-1.5 8.2h.9l1-1.1 4.1-5.4 6.9-8.6 3-3.5L77 13l2.3-1.8h4.3l3.1 4.7-1.4 4.9-4.4 5.6-3.7 4.7-5.3 7.1-3.2 5.7.3.4h.7l12-2.6 6.4-1.1 7.6-1.3 3.5 1.6.4 1.6-1.4 3.4-8.2 2-9.6 2-14.3 3.3-.2.1.2.3 6.4.6 2.8.2h6.8l12.6 1 3.3 2 1.9 2.7-.3 2-5.1 2.6-6.8-1.6-16-3.8-5.4-1.3h-.8v.4l4.6 4.5 8.3 7.5L89 80.1l.5 2.4-1.3 2-1.4-.2-9.2-7-3.6-3-8-6.8h-.5v.7l1.8 2.7 9.8 14.7.5 4.5-.7 1.4-2.6 1-2.7-.6-5.8-8-6-9-4.7-8.2-.5.4-2.9 30.2-1.3 1.5-3 1.2-2.5-2-1.4-3 1.4-6.2 1.6-8 1.3-6.4 1.2-7.9.7-2.6v-.2H49L43 72l-9 12.3-7.2 7.6-1.7.7-3-1.5.3-2.8L24 86l10-12.8 6-7.9 4-4.6-.1-.5h-.3L17.2 77.4l-4.7.6-2-2 .2-3 1-1 8-5.5Z";

  /**
   * Claude spark mark for plan-panel headers and the composer mark's clay
   * layer. Its fill comes from `--dsh-cs-brand-clay`.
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

  /** Neutral mark when there is no reading: a pending fetch or a refused
   * token. */
  function neutralMark() {
    return h(
      "svg",
      { viewBox: "0 0 100 100", width: 14, height: 14, "aria-hidden": true },
      h("path", { d: SPARK_PATH, className: "dsh-cs-pieDepleted" }),
    );
  }

  /**
   * Browser-side usage cache with one versioned localStorage key per account
   * route. Same-document and `storage` events notify the indicator and other
   * tabs of changes. Data comes from the host's published snapshot.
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
      // planLabel calls startsWith on the plan string, so a corrupt cache must
      // not crash the slot entry. A non-string plan becomes null.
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
   * Subscribe to the session's model directory store. The directory is an
   * implementation detail of dsh-client-ui-model-selection, so every use is
   * guarded. A missing store or unexpected shape means no selection, hiding
   * the indicator.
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
  /* Field labels, the collapsible summary, and the list heading:
     [fieldLabel], [customizedSummary], [modelCatalogTitle]. */
  --dsh-cs-type-label-size: 12px;
  --dsh-cs-type-label-weight: 500;
  --dsh-cs-type-label-leading: 18px;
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
  /* Model ids in the code face: [candidateId], [modelReasoningValueInput]. */
  --dsh-cs-type-code-size: 13px;
  --dsh-cs-type-code-leading: 22px;
  /* Account panels copy [editor] from dsh-client-ui-settings-models
     ModelsSection.module.css (dsh 0.2.1-rc.5): radius-lg, bg-module-platform,
     14px 16px padding, 14px gap. Fill and radius use host aliases. Both spacing
     literals live here, with the horizontal inset below. */
  --dsh-cs-panel-padding: 14px var(--dsh-cs-inset);
  --dsh-cs-panel-gap: 14px;
  /* Command-card roles follow deliverables' changed-files card: title
     13/500/20, subtitle 10/16. The guidance footer uses the meta role to line
     up with the rows. */
  --dsh-cs-type-card-title-size: 13px;
  --dsh-cs-type-card-title-weight: 500;
  --dsh-cs-type-card-title-leading: 20px;
  --dsh-cs-type-sub-size: 10px;
  --dsh-cs-type-sub-leading: 16px;
  /* Content inset for the usage dialog (the composer popover), command-card
   header and rows, and the Models editor's horizontal padding. The list and
   each row take half the inset vertically, so the first and last rows sit one
   inset from the edges. */
  --dsh-cs-inset: 16px;
}
/* Shell and list container for the Models card. It borrows the provider row-card
   surface [rowCard] (settings-card fill/stroke, radius-xl, 12px 14px, 12px gap)
   for the lone Models footer. Each account uses a row card's grey [editor] box.
   Inside a panel, the model list uses the vanilla catalog [modelCatalog:
   border-top .5px border-l2, 12px padding-top, 10px gap], with [editorActions]
   as the footer. The account head follows
   [editorHeader]/[editorTitle]/[editorRoute] but stacks the title over the
   descriptor, unlike vanilla's baseline row, because org · plan · state is
   long. Type values never appear as literals. */
.dsh-cs-card { border: 0.5px solid var(--dsw-alias-settings-card-stroke); background: var(--dsw-alias-settings-card-fill); border-radius: var(--dsw-radius-xl); padding: 12px 14px; display: flex; flex-direction: column; gap: 12px; max-width: 720px; color: var(--dsw-alias-label-primary); }
/* [editor]: grey account surface. No border or shadow. The fill separates it from
   the card, as in the vanilla provider editor. */
.dsh-cs-panel { border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-bg-module-platform); display: flex; flex-direction: column; gap: var(--dsh-cs-panel-gap); padding: var(--dsh-cs-panel-padding); }
/* Account email, following [editorTitle]/[rowName]. Long values truncate, with
   the full value in the title attribute. */
.dsh-cs-panelTitle { min-width: 0; max-width: 100%; color: var(--dsw-alias-label-primary); font-size: var(--dsh-cs-type-title-size); font-weight: var(--dsh-cs-type-title-weight); line-height: var(--dsh-cs-type-title-leading); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-cs-titleRow { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; min-width: 0; }
.dsh-cs-chip { display: inline-flex; align-items: center; flex: none; padding: 1px 8px; border: none; border-radius: 999px; corner-shape: round; background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent); color: var(--dsw-alias-state-error-primary); font-size: 11px; font-weight: 500; line-height: 17px; white-space: nowrap; }
.dsh-cs-reconnect { display: flex; flex-direction: column; align-items: flex-start; gap: 6px; padding: 10px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-1); }
.dsh-cs-reconnectText { margin: 0; color: var(--dsw-alias-label-secondary); font-size: var(--dsh-cs-type-meta-size); line-height: var(--dsh-cs-type-meta-leading); }
.dsh-cs-reconnect code { max-width: 100%; color: var(--dsw-alias-label-primary); font: inherit; overflow-wrap: anywhere; user-select: all; }
/* Action rows center their button. Vanilla [modelListHead] uses flex-start,
   which sits 5px high beside the 28px button and the 38px two-line heading. */
.dsh-cs-header { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; min-width: 0; }
.dsh-cs-title { margin: 0; color: var(--dsw-alias-label-primary); font-size: var(--dsh-cs-type-title-size); font-weight: var(--dsh-cs-type-title-weight); line-height: var(--dsh-cs-type-title-leading); }
.dsh-cs-headerActions { display: flex; align-items: center; gap: 8px; margin-left: auto; }
.dsh-cs-account { margin: 0; font-size: var(--dsh-cs-type-meta-size); line-height: var(--dsh-cs-type-meta-leading); color: var(--dsw-alias-label-tertiary); overflow-wrap: anywhere; }
/* [modelCatalog] is the model list inside a panel. Panels delimit accounts, so
   the hairline separates only catalog from panel header. */
.dsh-cs-section { border-top: 0.5px solid var(--dsw-alias-border-l2); display: flex; flex-direction: column; gap: 10px; padding-top: 12px; }
/* Parts, type roles, and 12px gap from [modelListHead], [modelCatalogHeading],
   [modelCatalogTitle], and [modelCatalogMeta]. The card sets its own alignment,
   as noted above. */
.dsh-cs-sectionHead { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; }
.dsh-cs-heading { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dsh-cs-headingTitle { color: var(--dsw-alias-label-secondary); font-size: var(--dsh-cs-type-label-size); font-weight: var(--dsh-cs-type-label-weight); line-height: var(--dsh-cs-type-label-leading); }
.dsh-cs-meta { margin: 0; color: var(--dsw-alias-label-tertiary); font-size: var(--dsh-cs-type-meta-size); line-height: var(--dsh-cs-type-meta-leading); }
/* Right-aligned action seat for panel account actions and [modelListHead]'s
   editor action (the models mode toggle). Vanilla keeps row actions outside the
   editor and puts one inside the catalog head. */
.dsh-cs-headActions, .dsh-cs-panelActions { display: inline-flex; align-items: center; gap: 4px; flex: none; }
.dsh-cs-advancedHint { grid-column: 1 / -1; }
/* Structure from [modelList], [modelEntry], and [modelRow]. The id cell
   replaces vanilla's id input. As the row key, the id is shown but not
   editable. The expanded body uses [modelAdvanced], [modelField],
   [modelFieldLabel], and [modelInputChoices]. */
.dsh-cs-list { display: flex; flex-direction: column; gap: 8px; }
.dsh-cs-entry { border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-lg); padding: 6px; }
.dsh-cs-entryRow { display: grid; grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr) auto auto; align-items: center; gap: 6px; }
.dsh-cs-id { min-width: 0; padding: 0 10px; font-family: var(--ds-font-family-code, monospace); font-size: var(--dsh-cs-type-code-size); line-height: var(--dsh-cs-type-code-leading); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-cs-advanced { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; padding: 8px 4px 2px; }
.dsh-cs-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.dsh-cs-fieldLabel { color: var(--dsw-alias-label-tertiary); font-size: var(--dsh-cs-type-meta-size); line-height: var(--dsh-cs-type-meta-leading); }
.dsh-cs-inputTypes { grid-column: 1 / -1; min-width: 0; margin: 0; padding: 0; border: none; }
.dsh-cs-inputTypes legend { margin-bottom: 4px; padding: 0; }
.dsh-cs-choices { display: flex; flex-wrap: wrap; align-items: center; gap: 16px; min-height: 32px; }
.dsh-cs-choice { display: inline-flex; align-items: center; gap: 6px; font-size: var(--dsh-cs-type-body-size); line-height: var(--dsh-cs-type-body-leading); }
/* Dashed centered panel for an empty editable list ([modelEmpty]). */
.dsh-cs-empty { margin: 0; border: 1px dashed var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-lg); text-align: center; padding: 12px; color: var(--dsw-alias-label-tertiary); font-size: var(--dsh-cs-type-meta-size); line-height: var(--dsh-cs-type-meta-leading); }
.dsh-cs-emptyError { color: var(--dsw-alias-state-error-primary); }
.dsh-cs-addRow { display: flex; align-items: center; gap: 8px; }
/* Picker note for loading, failure, or no remaining models. It shares a row
   with Retry and must wrap without pushing the button out. */
.dsh-cs-addNote { flex: 1 1 auto; min-width: 0; }
/* Model picker: the [input] chrome sits over a native select, preserving
   platform listbox keyboard and assistive-technology behavior. Its arrow is
   hidden for the card's chevron, so the control follows the theme in both
   modes. */
.dsh-cs-selectWrap { position: relative; display: flex; flex: 1 1 auto; min-width: 0; }
.dsh-cs-select { flex: 1 1 auto; min-width: 0; appearance: none; -webkit-appearance: none; padding-right: 28px; color-scheme: light; }
/* Native options follow the document color scheme, not the app's data attribute
   (used by the composer tile selector). Pin the scheme so a dark card never
   opens a light list. */
body[data-ds-dark-theme] .dsh-cs-select { color-scheme: dark; }
.dsh-cs-selectChevron { position: absolute; top: 50%; right: 9px; transform: translateY(-50%); display: inline-flex; align-items: center; color: var(--dsw-alias-label-tertiary); pointer-events: none; }
/* Matches [input]: 32px tall, 14px/22px text, radius-md, border-l4 on
   bg-layer-1. Focus uses the business-primary border and the placeholder
   label-dimmed. */
.dsh-cs-input { box-sizing: border-box; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md); width: 100%; height: 32px; font: inherit; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); padding: 0 10px; font-size: var(--dsh-cs-type-body-size); line-height: var(--dsh-cs-type-body-leading); }
.dsh-cs-input:focus { border-color: var(--dsw-alias-state-business-primary); outline: none; }
.dsh-cs-input::placeholder { color: var(--dsw-alias-label-dimmed); }
.dsh-cs-input:disabled { opacity: 0.6; cursor: default; }
/* Matches [addModelButton], which is the same as row-actions [secondaryButton]:
   28px, radius-sm, 12px/18px, border-l3. */
.dsh-cs-smallButton { box-sizing: border-box; display: inline-flex; align-items: center; gap: 4px; flex: none; height: 28px; padding: 0 10px; font: inherit; font-size: var(--dsh-cs-type-meta-size); line-height: var(--dsh-cs-type-meta-leading); border: 0.5px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-sm); background: 0 0; color: var(--dsw-alias-label-primary); cursor: pointer; }
.dsh-cs-smallButton:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
/* State colors go on the label, never the border. Vanilla [dangerButton] uses
   state-error-primary with border: none. Bordered small buttons
   ([secondaryButton], [addModelButton]) keep their neutral border-l3 whatever
   the label color. DSH blue is state-business-primary, also used by the focus
   ring and reference-chip text. Lightness comes from theme aliases (red-600
   light / red-400 dark, deepseek-500 light / deepseek-400 dark). Destructive
   hover uses interactive-bg-hover-danger ([dangerButton]:hover), other hovers
   the neutral wash. */
.dsh-cs-danger { color: var(--dsw-alias-state-error-primary); }
.dsh-cs-danger:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover-danger, var(--dsw-alias-interactive-bg-hover)); }
.dsh-cs-accent { color: var(--dsw-alias-state-business-primary); }
.dsh-cs-accent:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
/* [linkButton]: borderless, tertiary, hover wash. */
.dsh-cs-linkButton { box-sizing: border-box; display: inline-flex; align-items: center; height: 28px; padding: 0 10px; font: inherit; font-size: var(--dsh-cs-type-meta-size); line-height: var(--dsh-cs-type-meta-leading); border: none; border-radius: var(--dsw-radius-sm); background: 0 0; color: var(--dsw-alias-label-tertiary); cursor: pointer; }
.dsh-cs-linkButton:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); }
/* [iconButton] / [iconButtonDanger]: 28px square, tertiary glyph. */
.dsh-cs-iconButton { box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; padding: 0; border: none; border-radius: var(--dsw-radius-sm); background: 0 0; color: var(--dsw-alias-label-tertiary); font: inherit; cursor: pointer; }
.dsh-cs-iconButton:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); }
.dsh-cs-iconDanger:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover-danger); color: var(--dsw-alias-state-error-primary); }
/* 36px editor-footer pair from [primaryButton] and [secondaryButton].
   [editorActions] is the right-aligned row. */
.dsh-cs-primaryButton, .dsh-cs-secondaryButton { box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; gap: 4px; height: 36px; padding: 0 14px; font: inherit; font-size: var(--dsh-cs-type-body-size); line-height: var(--dsh-cs-type-body-leading); border: none; border-radius: var(--dsw-radius-md); cursor: pointer; }
.dsh-cs-primaryButton { background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground); }
.dsh-cs-primaryButton:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); }
.dsh-cs-secondaryButton { border: 0.5px solid var(--dsw-alias-border-l3); background: 0 0; color: var(--dsw-alias-label-primary); }
.dsh-cs-secondaryButton:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover-solid); }
.dsh-cs-smallButton:disabled, .dsh-cs-linkButton:disabled, .dsh-cs-iconButton:disabled, .dsh-cs-primaryButton:disabled, .dsh-cs-secondaryButton:disabled { opacity: 0.4; cursor: default; }
/* Right-aligned actions from [editorActions], with no rule of their own. The
   panel gap and catalog hairline separate them. The plugin adds a status line
   on the left. */
.dsh-cs-footer { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.dsh-cs-actions { display: flex; gap: 8px; margin-left: auto; }
/* Status tones: [error], [savedNotice], and section meta's tertiary. */
.dsh-cs-status { margin: 0; font-size: var(--dsh-cs-type-meta-size); line-height: var(--dsh-cs-type-meta-leading); color: var(--dsw-alias-label-tertiary); }
.dsh-cs-statusSuccess { color: var(--dsw-alias-state-success-primary); }
.dsh-cs-statusError { color: var(--dsw-alias-state-error-primary); }
/* Mirrors the vanilla changed-files card (deliverables' ChangedFiles), using
   values from its compiled stylesheet: border/l2 shell, 40px icon tile, title
   with stat subtitle, and hairline-divided rows. The vanilla 60px tinted header
   renders white in composer scope, so this header is untinted and auto-height.
   The 4px bars follow the context meter, vanilla's only 4px bar.

   Inset deviation: changed-files pads its header 8px 10px and rows 7px 18px
   7px 14px, leaving the tile 4px left of the row text and 7px under the last
   row. This card uses --dsh-cs-inset (the .dsh-cs-sPanel padding), so the tile,
   labels, and values share one edge and the last row keeps the inset below. The
   list and each row take half the inset, putting the first row one inset below
   the rule and the last one an inset above the border. The header keeps 10px
   above and below its 40px tile. */
.dsh-cs-uroot { border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-bg-layer-1); min-width: 0; color: var(--dsw-alias-label-primary); flex-direction: column; margin-top: 4px; display: flex; overflow: hidden; }
.dsh-cs-uhead { box-sizing: border-box; width: 100%; min-width: 0; color: inherit; font: inherit; text-align: left; border: 0; align-items: center; gap: 10px; margin: 0; padding: 10px var(--dsh-cs-inset); display: flex; }
.dsh-cs-utile { box-sizing: border-box; border: 0.5px solid var(--dsw-alias-border-l1); background: color-mix(in srgb, var(--dsw-static-neutral-00) 50%, transparent); border-radius: 10px; flex: none; place-items: center; width: 40px; height: 40px; display: grid; color: var(--dsw-alias-label-primary); }
body[data-ds-dark-theme] .dsh-cs-utile { background: color-mix(in srgb, var(--dsw-static-neutral-00) 5%, transparent); }
.dsh-cs-utitles { flex-direction: column; flex: 1; min-width: 0; display: flex; }
.dsh-cs-utitle { text-overflow: ellipsis; white-space: nowrap; font-size: var(--dsh-cs-type-card-title-size); font-weight: var(--dsh-cs-type-card-title-weight); line-height: var(--dsh-cs-type-card-title-leading); overflow: hidden; }
/* Header 10px subtitle (.dsh-cs-uplan): plan label on usage, signed-in email on
   account. Unbroken user text wraps to stay inside the title column. */
.dsh-cs-uplan { color: var(--dsw-alias-label-tertiary); font-size: var(--dsh-cs-type-sub-size); line-height: var(--dsh-cs-type-sub-leading); overflow-wrap: anywhere; }
.dsh-cs-ulist { border-top: 0.5px solid var(--dsw-alias-border-l2); margin: 0; padding: calc(var(--dsh-cs-inset) / 2) 0; }
.dsh-cs-uitem { padding: calc(var(--dsh-cs-inset) / 2) var(--dsh-cs-inset); display: flex; flex-direction: column; gap: 7px; }
.dsh-cs-urow { display: flex; justify-content: space-between; align-items: baseline; gap: 10px; min-width: 0; font-size: var(--dsh-cs-type-meta-size); line-height: var(--dsh-cs-type-meta-leading); }
.dsh-cs-ulabel { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dsh-cs-upct { color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; flex: none; }
/* Unlike changed-files counts, which sit in tertiary next to paths, the percent
   is the row's main value and keeps label-secondary. */
/* Extra-usage details without utilization (no meter) and account facts wrap
   here to avoid clipping. */
.dsh-cs-uextraVal { color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; flex: 1 1 auto; min-width: 0; text-align: right; overflow-wrap: anywhere; }
/* Track and fill use the context-meter bar tokens, with interactive-bg-hover
   for the track instead of a changed-files row color. */
.dsh-cs-utrack { corner-shape: round; height: 4px; border-radius: 999px; background: var(--dsw-alias-interactive-bg-hover); overflow: hidden; }
.dsh-cs-ufill { height: 100%; border-radius: 999px; background: var(--dsh-cs-brand-clay); }
/* Extra-usage status, spend, and cap details under its meter. */
.dsh-cs-uextraNote { color: var(--dsw-alias-label-tertiary); font-size: var(--dsh-cs-type-meta-size); line-height: var(--dsh-cs-type-meta-leading); font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
/* Guidance closes the card on the fact-row metrics, lining its text up with the
   labels. With rows present, the hairline separates guidance from them, not
   from the header. */
.dsh-cs-ulist > .dsh-cs-unotes:not(:first-child) { border-top: 0.5px solid var(--dsw-alias-border-l2); }
.dsh-cs-unote { margin: 0; color: var(--dsw-alias-label-tertiary); font-size: var(--dsh-cs-type-meta-size); line-height: var(--dsh-cs-type-meta-leading); overflow-wrap: anywhere; }
.dsh-cs-uerr { font-size: var(--dsh-cs-type-meta-size); color: var(--dsw-alias-state-error-primary); overflow-wrap: anywhere; }
.dsh-cs-upre { margin: 0; font-family: var(--ds-font-family-code, monospace); font-size: var(--dsh-cs-type-meta-size); line-height: var(--dsh-cs-type-meta-leading); white-space: pre-wrap; overflow-wrap: anywhere; color: var(--dsw-alias-label-primary); }
/* Drift: host row gaps are literals in its compiled stylesheet (InputBar
   css-module: 12px between adjacent controls, 8px under the 560px container
   query for leading groups, and the model seat group stays at 12), not custom
   properties, and the theme has no spacing tokens. The indicator adds no space
   of its own, so the host's 12px entry gap is the only space before the model
   seat. Its button is a real 30x28 control (the vanilla trigger shape, as in
   TurnUsagePanel), with 8px horizontal padding offset by negative margins. The
   layout footprint stays at the 14px glyph. The panel anchors to the button
   box, which is the visible chrome. Measured against dsh 0.2.1-rc.5. */
.dsh-cs-pie { position: relative; display: inline-flex; }
.dsh-cs-pieBtn { display: inline-flex; align-items: center; justify-content: center; padding: 7px 8px; margin: 0 -8px; border: none; background: none; cursor: pointer; border-radius: var(--dsw-radius-sm); color: inherit; }
.dsh-cs-pieBtn:hover { background: var(--dsw-alias-interactive-bg-hover); }
/* Focus paint comes from host global :focus-visible rules (outline via
   --dsw-focus-ring-color/--dsw-focus-ring-width), measured against dsh
   0.2.1-rc.5. The plugin ships no focus rule. */
.dsh-cs-pie[data-stale] .dsh-cs-pieBtn { opacity: 0.45; }
/* The mark tooltip's two lines left-align inside the shared bubble. Since the
   bubble portals outside this subtree, a .dsh-cs-pie [role=tooltip] centering
   rule cannot reach it. See triggerButton for why it portals. */
/* Composer mark JSX carries only geometry. The depleted layer uses host caption
   ink, the clay layer the brand clay variable. The vanilla context meter's
   track stroke (border-l3) is a 2px ring line, while here the depleted layer is
   a filled 14px glyph. Against the composer card (--dsw-specific-input-major,
   #fff / #2c2c2e) it measures 1.32:1 in light mode and 1.68:1 in dark. At the
   limit the clay band has zero height, so the caption fill keeps the glyph
   visible. label-caption measures 2.13:1 / 3.76:1, legible for a glyph but
   below clay's 3.12:1 / 4.46:1. No-reading and needs-sign-in marks keep the
   opaque fill because they have no clay band to contrast with. The
   needs-sign-in mark dims through .dsh-cs-pie[data-stale]. Measured against dsh
   0.2.1-rc.5 (theme bundle tokens). */
.dsh-cs-spark { fill: var(--dsh-cs-brand-clay); }
.dsh-cs-pieDepleted { fill: var(--dsw-alias-label-caption); }
/* The gauge dims its spent share because clay is the reading, while the track
   is only context. At 0.5, caption ink composites to 1.43:1 light / 1.96:1 dark
   on the card (1.36:1 / 1.75:1 on hover), about 2.2x below clay in both modes.
   At that opacity, 49% used reads as half a mark. */
.dsh-cs-pieTrack { fill-opacity: 0.5; }
/* Mirrors the vanilla stat dialog (DialogPill's panel): the same tokens,
   padding, header row with the value on the right, hairline rule, muted dt/dd
   grid, and the same seat when the placement hook is available (the host's when
   exported, the local fallback otherwise). The portaled seat uses position:
   fixed, inline left and top from measurements, and z-index 1100. Values come
   from the compiled vanilla stylesheet. The stroke-color override handles
   --dsw-elevation-prominent's 0.5px ring, tinted by
   --dsw-elevation-stroke-color, which defaults to border-l4 in the theme and
   border-l2 in the composer card. Both stat panels pin border-l1, so this
   popover does too. Without react-dom the panel renders inline at this absolute
   seat, off the button's left chrome edge. With the portal, the fixed-seat
   class lets inline left and top take over. */
.dsh-cs-piePop { position: absolute; bottom: calc(100% + 8px); left: -8px; z-index: 1100; }
.dsh-cs-piePopFixed { position: fixed; bottom: auto; left: auto; }
.dsh-cs-sPanel { --dsw-elevation-stroke-color: var(--dsw-alias-border-l1); box-sizing: border-box; border-radius: var(--dsw-radius-lg); background: var(--dsw-specific-menu); width: max-content; min-width: min(300px, 100vw - 24px); max-width: min(440px, 100vw - 24px); backdrop-filter: var(--dsw-menu-backdrop-filter); box-shadow: var(--dsw-elevation-prominent); color: var(--dsw-alias-label-secondary); cursor: default; border: 0; padding: var(--dsh-cs-inset); font-size: var(--dsh-cs-type-meta-size); line-height: var(--dsh-cs-type-meta-leading); text-align: left; }
.dsh-cs-sTitle { color: var(--dsw-alias-label-primary); justify-content: space-between; gap: 16px; margin-bottom: 8px; font-weight: var(--dsh-cs-type-label-weight); display: flex; }
.dsh-cs-sTitleLabel { align-items: center; gap: 6px; min-width: 0; display: inline-flex; }
.dsh-cs-sTitleValue { font-variant-numeric: tabular-nums; }
.dsh-cs-sRule { border-top: 0.5px solid var(--dsw-alias-border-l2); margin-bottom: 10px; }
.dsh-cs-sDetails { color: var(--dsw-alias-label-tertiary); grid-template-columns: minmax(76px, auto) minmax(0, 1fr); gap: 6px 16px; margin: 0; display: grid; }
.dsh-cs-sDetails dt, .dsh-cs-sDetails dd { min-width: 0; margin: 0; }
.dsh-cs-sDetails dd { color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; text-align: right; }
.dsh-cs-sWindow { display: contents; }
.dsh-cs-sBar { grid-column: 1 / -1; corner-shape: round; height: 4px; border-radius: 999px; background: var(--dsw-alias-interactive-bg-hover); overflow: hidden; }
.dsh-cs-sFill { height: 100%; border-radius: 999px; background: var(--dsh-cs-brand-clay); }
.dsh-cs-sExtraNote { grid-column: 1 / -1; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
/* Quota modal's other-accounts paragraph. Its measurements match the harness
   Modal description paragraph (dsh-client-ui-primitives Modal.module.css, dsh
   0.2.2-rc.1). */
.dsh-cs-quotaLine { margin: 0; font-size: 14px; line-height: 22px; font-weight: 400; color: var(--dsw-alias-label-primary); }
`;

  const COPY = {
    title: "Claude subscription",
    models: "Models",
    stateAllAvailable: "All available models are in use.",
    stateNoCatalog: "No model catalog is available yet.",
    stateAllStaged: "The available models will be used when you save.",
    stateCustomNone: "Only the models you add are available.",
    stateCustomOne: "Only this model is available.",
    emptyList: "No models in the list. Add one below, or use all available models.",
    customize: "Customize models",
    customizeHint: "Copy every available model into an editable list.",
    restoreStashHint: "Bring back the list you had before.",
    useAll: "Use all available models",
    useAllHint: "Remove your custom list. Every available model becomes available again.",
    blankHint: "Blank fields use the catalog values.",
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
    namePlaceholder: "Custom display name",
    contextLabel: "Context window",
    maxTokensLabel: "Max output tokens",
    inheritPlaceholder: "Catalog",
    inputTypes: "Input types",
    modalityText: "Text",
    modalityImage: "Image",
    remove: "Remove",
    showDetails: "Show settings",
    hideDetails: "Hide settings",
    discard: "Discard",
    save: "Save",
    saving: "Saving…",
    unsaved: "Unsaved changes",
    loading: "Loading…",
    saved: "Saved.",
    conflict: "The settings document changed while you were editing. Please apply again.",
  };

  /** Whether the collapsed row hides a capacity or image-off override. */
  function hasOverride(row) {
    return (
      row !== undefined &&
      (row.contextWindow !== undefined ||
        row.maxTokens !== undefined ||
        (row.input !== undefined && !row.input.includes("image")))
    );
  }

  /** Host primitive icon at the requested size, with a text fallback when the
   * primitive is missing, so a missing module cannot take the card down. */
  function icon(exportName, fallback, size) {
    const Icon = primitives?.[exportName];
    return Icon === undefined ? fallback : h(Icon, size === undefined ? {} : { size });
  }

  /** One input-type choice: the host Checkbox, or a native checkbox. */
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

  /**
   * Wrap a button in the host Tooltip (the context meter's, 200ms delay), or
   * return a bare button with a native `title` when Tooltip is missing. Never
   * both, so hosts with the primitive show one tooltip.
   */
  function withTooltip(label, props, ...children) {
    if (Tooltip === undefined) return h("button", { ...props, title: label }, ...children);
    return h(
      Tooltip,
      { label, side: "top", delayMs: 200, portal: true },
      h("button", props, ...children),
    );
  }

  /**
   * Panel shell for an account: the vanilla provider [editor] box,
   * [editorHeader] (title plus descriptor), and optional right-aligned actions.
   * Long titles truncate, with the full value in the title attribute.
   * @param {{ key?: string, label: string, title: string, subtitle?: string, badge?: unknown, actions?: unknown[], children?: unknown[] }} parts
   */
  function panelShell({ key, label, title, subtitle, badge, actions = [], children = [] }) {
    const items = actions.filter(Boolean);
    return h(
      "section",
      { key, className: "dsh-cs-panel", role: "group", "aria-label": label },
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
   * Add the plan noun for a card descriptor ("Pro" becomes "Pro plan").
   * Non-string plans from untyped snapshots are left out, never coerced. Unlike
   * `planLabel`, it does not preserve the composer popover's "unavailable (…)"
   * text.
   * @param {unknown} plan
   * @returns {string | undefined}
   */
  function planText(plan) {
    return typeof plan === "string" ? `${plan} plan` : undefined;
  }

  /**
   * Descriptor for the editor header: organization, plan, and optional status
   * joined by the host's list-row middot.
   * @param {{ orgName?: string }} item
   * @param {unknown} plan
   * @param {string | undefined} [status]
   * @returns {string}
   */
  function descriptor(item, plan, status) {
    return [item.orgName, planText(plan), status].filter(Boolean).join(" · ");
  }

  /**
   * Models card: persistent sign-in button and one grey panel per signed-in
   * account with identity, model list, and Save/Discard. Staged edits survive
   * reloads because the host writes settings (account mirror, usage snapshots)
   * but not the user-owned model list.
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
    const [openRows, setOpenRows] = React.useState({});
    const [refreshing, setRefreshing] = React.useState(false);
    // Available catalog: the union across live accounts, preferring each
    // account's own reading and falling back to the published one. Loaded once,
    // best-effort, without await. `ids` holds the picker's full option set.
    // Loading and failure have separate states, so neither looks like an empty
    // select.
    const [catalog, setCatalog] = React.useState({ status: "loading", ids: [] });

    const reload = React.useCallback(async () => {
      try {
        const view = await operations.describe();
        if (!view.ok) {
          setState({ phase: "error", message: view.error.message });
          return;
        }
        // describe() answers { writable, hasDocument, namespaces: [view] },
        // which readAccounts expects. Only the baseline moves, so staged edits
        // persist across reloads.
        const accounts = readAccounts(view.value?.namespaces);
        setState((current) => ({ ...current, phase: "ready", ...accounts }));
      } catch (error) {
        setState({ phase: "error", message: error?.message ?? String(error) });
      }
    }, [operations]);

    React.useEffect(() => {
      reload();
    }, [reload]);

    /**
     * Load the catalog and return the outcome. "Customize" seeds from it, and
     * the picker's Retry needs the failure message. This always resolves, and a
     * transport fault reports like a refused discovery.
     * @returns {Promise<{ ok: true, ids: string[] } | { ok: false, message: string }>}
     */
    const loadCatalog = React.useCallback(async () => {
      // Retry leaves the failure state immediately, so the picker shows
      // "loading" and the Retry button cannot be pressed twice.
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

    // A catalog reading that arrives while the card is open must reach the add
    // picker. The settings event only re-reads `state`. Keying on reading
    // timestamps prevents an unrelated reload from starting another load and
    // discarding a shown failure.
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
     * Re-read every signed-in account's catalog with one
     * `catalog:<route>#refresh` call per route, each using its own credential.
     * Routes without a live account are skipped. The host returns its current
     * lists and fetches in the background, so the card re-reads after the first
     * fetch window (2s) instead of waiting on N calls. Failures stay isolated per
     * account.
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
     * Source and age of one route's catalog. Its own reading shows only the age.
     * The published catalog is named because it is not plan-accurate and Refresh
     * models can replace it. Without a reading the result stays empty, since a
     * placeholder under every account tells the user nothing actionable.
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
    /** Catalog ids once ready, `null` while loading or after failure. */
    const catalogIds = catalog.status === "ready" ? catalog.ids : null;

    /** Saved rows of one route, or `null` when the available catalog serves. */
    const savedRows = (route) => state.models?.[route] ?? null;
    /** Displayed list per route: staged reset, staged edit, then saved rows. */
    const rows = (route) => (resetStaged[route] ? null : (staged[route] ?? savedRows(route)));
    const listDirty = (route) =>
      resetStaged[route]
        ? savedRows(route) !== null
        : staged[route] !== undefined && rowsDiffer(savedRows(route) ?? [], staged[route]);

    const clearStaged = (route) => {
      setStaged((current) => {
        if (current[route] === undefined) return current;
        const next = { ...current };
        delete next[route];
        return next;
      });
      setResetStaged((current) => {
        if (!current[route]) return current;
        const next = { ...current };
        delete next[route];
        return next;
      });
      setStash((current) => {
        if (current[route] === undefined) return current;
        const next = { ...current };
        delete next[route];
        return next;
      });
      setDrafts((current) => {
        if (current[route] === undefined) return current;
        const next = { ...current };
        delete next[route];
        return next;
      });
    };

    const stage = (route, next) => {
      setStaged((current) => ({ ...current, [route]: next }));
      setResetStaged((current) => ({ ...current, [route]: false }));
      setStash((current) => ({ ...current, [route]: undefined }));
      setNotice(null);
    };

    const toNotice = (route, tone, text) => ({ route, tone, text });

    const applySaved = (accounts) =>
      setState((current) => ({
        ...current,
        phase: "ready",
        revision: accounts.revision,
        models: accounts.models,
        mirror: accounts.mirror,
      }));

    /**
     * Write one section's operations at the loaded revision. A settings/conflict
     * means the document changed during editing. Mirror and usage writes land
     * constantly, so refresh the revision and retry once if this route's saved
     * rows did not change. Only a real concurrent edit asks the user to apply
     * again.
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
              // The retry needs the document's new revision. `state` is still
              // the pre-conflict render, so reusing it would conflict forever.
              if (!moved) {
                // Await the retry so the outer finally leaves `busy` set while it runs.
                await commit(route, ops, true, fresh.revision);
                return;
              }
            }
          }
          setNotice(
            toNotice(
              route,
              "error",
              written.error?.code === "settings/conflict"
                ? COPY.conflict
                : (written.error?.message ?? COPY.conflict),
            ),
          );
          return;
        }
        applySaved(readAccounts([written.value]));
        clearStaged(route);
        setNotice(toNotice(route, "success", COPY.saved));
      } catch (error) {
        // A rejected remote call is a local fault (no connection, marshalling).
        // Ordinary transport failures resolve as { ok: false }.
        setNotice(toNotice(route, "error", error?.message ?? String(error)));
      } finally {
        setBusy(null);
      }
    };

    const save = (route) => {
      // Only a changed list writes models. A staged reset removes the saved list.
      if (!listDirty(route)) return;
      const ops = [
        resetStaged[route] ? unsetModelsOp(route) : setModelsOp(rows(route) ?? [], route),
      ];
      commit(route, ops);
    };

    const discard = (route) => {
      clearStaged(route);
      setNotice(null);
    };

    if (state.phase === "loading") {
      return h(
        "section",
        { className: "dsh-cs-card", "aria-label": COPY.title },
        h("p", { className: "dsh-cs-status" }, COPY.loading),
      );
    }
    if (state.phase === "error") {
      return h(
        "section",
        { className: "dsh-cs-card", "aria-label": COPY.title },
        h("p", { className: "dsh-cs-status dsh-cs-statusError" }, state.message),
      );
    }

    const isOpen = (route, row) =>
      openRows[`${route}/${row.id}`] ??
      hasOverride((savedRows(route) ?? []).find((saved) => saved.id === row.id));
    const capacityField = (route, row, index, key, label, ariaLabel) =>
      h(
        "label",
        { key, className: "dsh-cs-field" },
        h("span", { className: "dsh-cs-fieldLabel" }, label),
        h("input", {
          className: "dsh-cs-input",
          value: row[key] ?? "",
          placeholder: COPY.inheritPlaceholder,
          inputMode: "numeric",
          "aria-label": `${row.id} ${ariaLabel}`,
          onChange: (event) =>
            stage(
              route,
              rows(route).map((candidate, at) =>
                at === index
                  ? {
                      ...candidate,
                      ...{
                        [key]: event.target.value === "" ? undefined : Number(event.target.value),
                      },
                    }
                  : candidate,
              ),
            ),
        }),
      );

    const entry = (route, row, index) => {
      const open = isOpen(route, row);
      const image = (row.input ?? ["text", "image"]).includes("image");
      return h(
        "div",
        { key: row.id ?? String(index), className: "dsh-cs-entry" },
        h(
          "div",
          { className: "dsh-cs-entryRow" },
          h("span", { className: "dsh-cs-id", title: row.id }, row.id),
          h("input", {
            className: "dsh-cs-input",
            value: row.name ?? "",
            placeholder: COPY.namePlaceholder,
            "aria-label": `${row.id} display name`,
            onChange: (event) =>
              stage(
                route,
                rows(route).map((candidate, at) =>
                  at === index ? { ...candidate, name: event.target.value } : candidate,
                ),
              ),
          }),
          h(
            "button",
            {
              type: "button",
              className: "dsh-cs-iconButton",
              "aria-label": `${open ? COPY.hideDetails : COPY.showDetails}: ${row.id}`,
              "aria-expanded": open,
              title: open ? COPY.hideDetails : COPY.showDetails,
              onClick: () =>
                setOpenRows((current) => ({ ...current, [`${route}/${row.id}`]: !open })),
            },
            open
              ? icon("IconChevronDownOutlineRegular", "▾")
              : icon("IconChevronRightOutlineRegular", "▸"),
          ),
          h(
            "button",
            {
              type: "button",
              className: "dsh-cs-iconButton dsh-cs-iconDanger",
              disabled: busy !== null,
              "aria-label": `${COPY.remove} ${row.id}`,
              title: COPY.remove,
              onClick: () =>
                stage(
                  route,
                  rows(route).filter((_, at) => at !== index),
                ),
            },
            icon("IconTrashOutlineRegular", "×", 14),
          ),
        ),
        open
          ? h(
              "div",
              { className: "dsh-cs-advanced" },
              h("p", { className: "dsh-cs-meta dsh-cs-advancedHint" }, COPY.blankHint),
              capacityField(
                route,
                row,
                index,
                "contextWindow",
                COPY.contextLabel,
                "context window",
              ),
              capacityField(route, row, index, "maxTokens", COPY.maxTokensLabel, "max output"),
              h(
                "fieldset",
                { className: "dsh-cs-inputTypes" },
                h("legend", { className: "dsh-cs-fieldLabel" }, COPY.inputTypes),
                h(
                  "div",
                  { className: "dsh-cs-choices" },
                  choice({
                    label: COPY.modalityText,
                    checked: true,
                    disabled: true,
                    onChange: () => {},
                  }),
                  choice({
                    label: COPY.modalityImage,
                    checked: image,
                    disabled: busy !== null,
                    onChange: (checked) =>
                      stage(
                        route,
                        rows(route).map((candidate, at) =>
                          at === index
                            ? { ...candidate, input: checked ? ["text", "image"] : ["text"] }
                            : candidate,
                        ),
                      ),
                  }),
                ),
              ),
            )
          : null,
      );
    };

    const customize = async (route) => {
      const restored = stash[route];
      if (restored !== undefined) {
        stage(route, restored);
        return;
      }
      setBusy(route);
      setNotice(null);
      try {
        // Retry a failed mount load on the user's request.
        let ids = catalogIds;
        if (ids === null) {
          const answer = await loadCatalog();
          if (!answer.ok) {
            setNotice(toNotice(route, "error", answer.message));
            return;
          }
          ids = answer.ids;
        }
        stage(
          route,
          ids.map((id) => normalizeRow({ id }) ?? { id }),
        );
      } catch (error) {
        setNotice(toNotice(route, "error", error?.message ?? String(error)));
      } finally {
        setBusy(null);
      }
    };

    const addRow = (route) => {
      const current = rows(route) ?? [];
      const normalized = normalizeRow({ id: drafts[route] ?? "" });
      if (normalized === undefined || current.some((row) => row.id === normalized.id)) return;
      stage(route, [...current, normalized]);
      setDrafts((currentDrafts) => ({ ...currentDrafts, [route]: "" }));
    };

    const selectAll = (route) => {
      setStash((current) => ({ ...current, [route]: rows(route) }));
      setStaged((current) => ({ ...current, [route]: undefined }));
      setResetStaged((current) => ({ ...current, [route]: true }));
      setNotice(null);
    };

    const modelsBody = (route, stateId) => {
      const current = rows(route);
      const customized = current !== null;
      // Without a saved list, the state sentence already says all available
      // models are in use. Fetch ids only when the user asks to customize.
      const listBody = !customized
        ? null
        : current.length === 0
          ? h("p", { className: "dsh-cs-empty dsh-cs-emptyError" }, COPY.emptyList)
          : h(
              "div",
              { className: "dsh-cs-list" },
              current.map((row, index) => entry(route, row, index)),
            );
      const stateText = !customized
        ? resetStaged[route]
          ? COPY.stateAllStaged
          : catalogIds === null
            ? COPY.stateAllAvailable
            : catalogIds.length === 0
              ? COPY.stateNoCatalog
              : `All ${String(catalogIds.length)} available models are in use.`
        : current.length === 0
          ? COPY.stateCustomNone
          : current.length === 1
            ? COPY.stateCustomOne
            : `${String(current.length)} models are selected.`;
      const toggleLabel = customized ? COPY.useAll : COPY.customize;
      const toggleHint = customized
        ? COPY.useAllHint
        : stash[route] !== undefined
          ? COPY.restoreStashHint
          : COPY.customizeHint;
      const sourceText = catalogSource(route);
      return h(
        "section",
        { className: "dsh-cs-section", "aria-label": COPY.models },
        h(
          "div",
          { className: "dsh-cs-sectionHead" },
          h(
            "div",
            { className: "dsh-cs-heading" },
            h("span", { className: "dsh-cs-headingTitle" }, COPY.models),
            h(
              "p",
              { className: "dsh-cs-meta", id: stateId, role: "status", "aria-live": "polite" },
              stateText,
            ),
            sourceText === "" ? null : h("p", { className: "dsh-cs-meta" }, sourceText),
          ),
          h(
            "div",
            { className: "dsh-cs-headActions" },
            // Same slot and element in both modes, with only the label and
            // handler changing, so keyboard focus persists.
            withTooltip(
              toggleHint,
              {
                key: "mode-toggle",
                type: "button",
                className: "dsh-cs-smallButton",
                disabled: busy !== null,
                "aria-describedby": stateId,
                onClick: () => (customized ? selectAll(route) : customize(route)),
              },
              toggleLabel,
            ),
          ),
        ),
        listBody,
        customized ? addPicker(route, current) : null,
      );
    };

    /**
     * Add picker: a select of catalog entries not already listed, plus Add.
     * Only this plugin's catalog (lib/catalog.js) is offered, so ids cannot be
     * typed or duplicated. A native select keeps listbox keyboard and
     * screen-reader behavior under the card chrome. Unavailable states explain
     * themselves: loading, failed with Retry, or every model already listed.
     */
    const addPicker = (route, current) => {
      const available = availableModelIds(catalogIds, current);
      const picked = drafts[route] ?? "";
      if (catalog.status === "loading")
        return h("p", { className: "dsh-cs-addNote dsh-cs-meta" }, COPY.catalogLoading);
      if (catalog.status === "failed") {
        return h(
          "div",
          { className: "dsh-cs-addRow" },
          h("p", { className: "dsh-cs-addNote dsh-cs-meta" }, COPY.catalogFailed),
          h(
            "button",
            {
              type: "button",
              className: "dsh-cs-linkButton",
              disabled: busy !== null,
              onClick: () => void loadCatalog(),
            },
            COPY.retry,
          ),
        );
      }
      if (available.length === 0) {
        return h(
          "p",
          { className: "dsh-cs-addNote dsh-cs-meta" },
          catalog.ids.length === 0 ? COPY.noModelsAvailable : COPY.allModelsAdded,
        );
      }
      return h(
        "div",
        { className: "dsh-cs-addRow" },
        h(
          "span",
          { className: "dsh-cs-selectWrap" },
          h(
            "select",
            {
              className: "dsh-cs-input dsh-cs-select",
              value: picked,
              "aria-label": COPY.idLabel,
              disabled: busy !== null,
              onChange: (event) =>
                setDrafts((currentDrafts) => ({ ...currentDrafts, [route]: event.target.value })),
            },
            h("option", { value: "" }, COPY.selectPlaceholder),
            available.map((id) => h("option", { key: id, value: id }, id)),
          ),
          h(
            "span",
            { className: "dsh-cs-selectChevron", "aria-hidden": true },
            icon("IconChevronDownOutlineRegular", "▾", 14),
          ),
        ),
        h(
          "button",
          {
            type: "button",
            className: "dsh-cs-smallButton",
            disabled: busy !== null || !available.includes(picked),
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
      const statusTone =
        statusFor !== undefined
          ? statusFor.tone === "success"
            ? " dsh-cs-statusSuccess"
            : statusFor.tone === "error"
              ? " dsh-cs-statusError"
              : ""
          : "";
      const onSave = () => save(route);
      return h(
        "div",
        { className: "dsh-cs-footer" },
        statusText === null
          ? h("span", null)
          : h("p", { className: "dsh-cs-status" + statusTone, role: "status" }, statusText),
        h(
          "div",
          { className: "dsh-cs-actions" },
          h(
            "button",
            {
              type: "button",
              className: "dsh-cs-secondaryButton",
              disabled: busy !== null || !dirty,
              onClick: () => discard(route),
            },
            COPY.discard,
          ),
          h(
            "button",
            {
              type: "button",
              className: "dsh-cs-primaryButton",
              disabled: busy !== null || !dirty || emptyBlocked,
              onClick: onSave,
            },
            busy === route ? COPY.saving : COPY.save,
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
      // Personal and Team seats can share an email, so reconnect has to name
      // the route.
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
                type: "button",
                className: "dsh-cs-smallButton dsh-cs-accent",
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
                type: "button",
                className: "dsh-cs-smallButton dsh-cs-danger",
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
        children: [
          needsReauth && startLogin === undefined
            ? h(
                "div",
                { key: `reconnect-${route}`, className: "dsh-cs-reconnect" },
                h("p", { className: "dsh-cs-reconnectText" }, COPY.signBackFallback),
                h("code", null, loginCommand),
                h(
                  "button",
                  {
                    type: "button",
                    className: "dsh-cs-smallButton",
                    onClick: () => copyLoginCommand(loginCommand),
                  },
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

    return h(
      "section",
      { className: "dsh-cs-card", "aria-label": COPY.title },
      h(
        "div",
        { className: "dsh-cs-header" },
        h("h6", { className: "dsh-cs-title" }, COPY.title),
        // One refresh covers every account: each reading uses its own credential,
        // while the card's list is their union. A per-panel button would refresh
        // one reading while changing every panel's options.
        h(
          "div",
          { className: "dsh-cs-headerActions" },
          withTooltip(
            COPY.catalogRefreshHint,
            {
              type: "button",
              className: "dsh-cs-linkButton",
              "aria-label": COPY.catalogRefresh,
              disabled: busy !== null || refreshing || accounts.length === 0,
              onClick: refreshCatalogs,
            },
            refreshing ? COPY.catalogRefreshing : COPY.catalogRefresh,
          ),
          // Adding an account never signs another one out.
          startLogin === undefined
            ? null
            : withTooltip(
                COPY.addAccountHint,
                {
                  type: "button",
                  className: "dsh-cs-smallButton dsh-cs-accent",
                  "aria-label": COPY.addAccount,
                  onClick: () => startLogin(LOGIN_COMMAND),
                },
                COPY.addAccount,
              ),
        ),
      ),
      // Without a session-opening service, show the command as text so the user
      // still gets it.
      startLogin === undefined ? h("p", { className: "dsh-cs-account" }, COPY.loginHint) : null,
      accounts.length === 0 ? h("p", { className: "dsh-cs-account" }, COPY.noneSignedIn) : null,
      accounts.map(accountSection),
    );
  }

  /**
   * Header plan reading: add "plan" to a bare name ("Pro" becomes "Pro plan").
   * "unavailable (…)" is left as written.
   */
  function planLabel(plan) {
    return plan === undefined || plan.startsWith("unavailable") ? plan : `${plan} plan`;
  }
  /**
   * Identity and plan joined by the host's list-row middot ("email · Pro plan")
   * for both command cards. A lone fact stands alone. When neither is known
   * this returns undefined: usage has no subtitle, and the account card uses
   * its `Auth:` label.
   * @param {string | undefined} account - the parsed `Account:` line.
   * @param {string | undefined} plan - the parsed `Plan:` line.
   */
  function identitySubtitle(account, plan) {
    const label = plan === undefined ? undefined : planLabel(plan);
    if (account === undefined) return label;
    return label === undefined ? account : `${account} · ${label}`;
  }

  /**
   * Command-card shell modeled on vanilla changed-files (deliverables'
   * ChangedFiles): icon tile, title, stat subtitle, hairline, and caller rows.
   * The tinted header renders white in composer scope, so this one is untinted
   * and auto-height.
   * @param {{ title: string, subtitle?: string, children: unknown[] }} parts
   */
  function commandPanelShell({ title, subtitle, children }) {
    // With no rows (organization and expiry both unknown), render only the
    // header. The list carries the hairline and inset, so an empty list would
    // leave a bare strip.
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
   * Guidance footer: a list row with the same inset as the fact rows, so its
   * text aligns with their labels. The stylesheet draws the hairline.
   */
  function noteFooter(note) {
    return h(
      "div",
      { className: "dsh-cs-uitem dsh-cs-unotes" },
      h("div", { className: "dsh-cs-unote" }, note),
    );
  }

  /** Extra usage with the same meter as plan windows, plus its details below.
   * Without a percentage, only the details show. */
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

  /**
   * Full plan-usage panel: command-card shell, label/value rows, and a
   * full-width bar per window. Bars use the context meter's 4px recipe, since
   * ChangedFiles has none. The subtitle pairs identity with plan. Fills and the
   * composer mark use `--dsh-cs-brand-clay`, since the host has no token.
   */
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

  /** One label/value fact row. Its value uses the extra-usage details' wrapping
   * pair, so a long expiry wraps instead of clipping. */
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
   * /claude-account panel: the usage shell, credential rows, and the
   * identity · plan pairing. When neither is known (no email, degraded plan
   * fetch), the subtitle falls back to the `Auth:` label verbatim
   * ("Subscription (OAuth)", "API key", "Not signed in"). Guidance (API-key
   * route, sign-out) is a note like the usage card's.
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
   * Outcome handling shared by both cards: nothing while running, host error
   * text, the parsed panel, or raw text when parsing fails. It uses no hooks,
   * so each card keeps its own hook order.
   * @param {{ outcome?: { kind: string, text?: string } | null, parsed?: object, panel: (parsed: object) => unknown, errorText: string }} parts
   */
  function commandOutcomeBody({ outcome, parsed, panel, errorText }) {
    if (outcome === undefined || outcome === null) {
      // Nothing until the result lands. The host keeps the command node open
      // while its handler runs, so a placeholder would show a box where the
      // card will appear.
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
      // Not our parse (for example, a cancelled run): raw text.
      return h("pre", { className: "dsh-cs-upre" }, outcome.text ?? "");
    }
    return panel(parsed);
  }

  /**
   * /claude-usage result card in the keyed commandview slot. The node contains
   * only this plugin's text, so the card parses its own format. Guidance
   * outcomes are Note lines. A successful parse feeds the composer indicator
   * (UsagePie), stamped with the run's Observed time so a historical card
   * cannot re-stamp the cache.
   * @param {{ node?: { name?: string, outcome?: { kind: string, text?: string } | null } }} props
   */
  function ClaudeUsageCard({ node }) {
    const outcome = node?.outcome;
    const parsed = outcome?.kind === "success" ? parseUsageText(outcome.text ?? "") : undefined;
    // Cache the parsed panel for the composer indicator (mark, tooltip, popover),
    // before any conditional return so hook order never changes.
    React.useEffect(() => {
      if (parsed === undefined) return;
      // Cache per account, keyed by Route. Order by observation time, not write
      // time, so an older card cannot re-stamp the indicator or overwrite a
      // newer run. Only Observed dates the data. Unstamped guidance ("no
      // credential", "API key") is fresh and clears the cache, while unstamped
      // windows must not appear current.
      const stamp = Date.parse(parsed.observed ?? "");
      if (!Number.isFinite(stamp) && parsed.windows.length > 0) return;
      const observedAt = Number.isFinite(stamp) ? stamp : Date.now();
      // Account routes are hashes now, with no default to fall back on. Without
      // a Route, the result cannot name the account whose mark it feeds, and a
      // guess would show another account's quota.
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
        // Storage unavailable (private mode, hardened browser): the indicator
        // stays empty.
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
   * /claude-account card in the keyed commandview slot: `parseAccountText`, the
   * command-card shell, and shared outcome handling. It feeds nothing forward,
   * so it is a pure props function with no effects.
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
   * An unplaced portal panel stays hidden but laid out so the clamp can measure
   * real dimensions during the placement hook's measure pass.
   */
  const MEASURE_STYLE = { visibility: "hidden", left: 0, top: 0 };
  /**
   * Primary-quota indicator left of the model selector. The Claude mark depletes
   * as utilization rises (clay at 0%, neutral at 100%). It shows the selected
   * model's account from the session directory, only for a signed-in Claude
   * account. The trigger pings `ping:<route>` for that account alone. Hover
   * shows the host Tooltip (200ms) with quota and countdown. Click opens a
   * portaled plan panel anchored to the trigger. A refused token refresh shows
   * a dimmed "needs sign-in again" mark.
   */
  function UsagePie({ operations, sessionId, directory: injected, resolveDirectory } = {}) {
    // The slot caches its inject result per session binding, so a failed lookup
    // would stay failed. Re-resolve lazily until the directory answers.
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
    // The selected model's provider route decides whether the indicator shows
    // and whose quota it reports. The account comes from the model, never a
    // setting.
    const route =
      typeof snapshot?.current?.provider === "string" ? snapshot.current.provider : undefined;
    const [cached, setCached] = React.useState(undefined);
    const [open, setOpen] = React.useState(false);
    // Panel side, using the placement hook's align values: "end" opens left of
    // the button's right edge, "start" opens right of its left edge. The effect
    // measures after mount, for the hidden pass only. Left wins ties (see
    // popoverAlign).
    const [align, setAlign] = React.useState("end");
    const [, tick] = React.useState(0);
    // The selected account's mirror row and the signed-in account count. The
    // row gates visibility, and the count decides whether the open panel names
    // the account.
    const [mirror, setMirror] = React.useState(undefined);
    // Only the selected route's row counts. After a switch, the previous
    // account's row must not name or gate the new indicator.
    const mirrorLoaded = route !== undefined && mirror?.route === route;
    const mirrorRow = mirrorLoaded ? mirror.row : undefined;
    const [accountCount, setAccountCount] = React.useState(0);
    const btnRef = React.useRef(null);
    const popRef = React.useRef(null);
    // Stable, so an open panel keeps one dismissal subscription. The shared
    // hook re-subscribes when callback identity changes.
    const close = React.useCallback(() => setOpen(false), []);
    // Refresh ping: fire-and-forget discovery for this account. The host
    // callback schedules the engine fetch (lib/index.js). Ordinary remote
    // failures resolve { ok: false }. A broken transport can reject, so catch
    // rejections and local assembly faults to keep the indicator up.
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
    // Selecting another account's model, or mounting on one, refreshes that
    // quota immediately and ignores the engine's cooldown. The effect is keyed
    // by route, so switching models within one account reruns nothing.
    React.useEffect(() => {
      ping(SELECT_PING);
    }, [route, ping]);
    // Viewport-clamped placement from the host primitive, the same one the
    // vanilla stat dialog uses. Fixed coordinates are recomputed on scroll and
    // resize and applied inline, with null until measured.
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
    // A model switch shows the new account's cached reading immediately, stale
    // or not, avoiding a flicker to nothing. The dim marks stale data.
    React.useEffect(() => {
      setCached(route === undefined ? undefined : readUsageCache(route));
    }, [route]);
    // Settings pull scoped to the selected account. The mirror row identifies
    // the signed-in account and supplies its name, and its snapshot feeds the
    // cache. Ordering by observation keeps an older snapshot from replacing a
    // newer manual /claude-usage run.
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
    // Refresh on forwarded `api-session/activity` and settled
    // `api-session/status`, scoped to this session so accounts never drive each
    // other's fetches. The interval enforces the 2:30 cadence. Hover and click
    // ping from handlers below. The engine's per-account fetch floors coalesce
    // bursts.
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
    // The staleness dim is computed at render, so a long-lived composer needs a
    // minute nudge to re-evaluate it. `unref` keeps a Node test run from hanging
    // on the timer handle.
    React.useEffect(() => {
      if (cached === undefined) return;
      const id = setInterval(() => tick((value) => value + 1), 60_000);
      id?.unref?.();
      return () => clearInterval(id);
    }, [cached]);
    // The vanilla stat dialog's dismissal: the shared outside-pointer hook
    // closes the panel on a press outside the trigger and portaled panel,
    // checking containment in either without relying on propagation stopping.
    // Escape is handled here because the shared hook covers pointer dismissal
    // only.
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
    // Side is measured at runtime. Panel width is max-content between a 300px
    // floor and a 440px cap, and the right side depends on the button.
    // useLayoutEffect decides before first paint, so no flip is visible. It
    // re-decides while open on resize, scroll (the primitive's re-measure
    // triggers), and cache changes.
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
    // Hide with no selection, no directory, or a non-account route. A
    // needs-sign-in account shows the dimmed mark. Visibility follows the route
    // alone, so a slow or failed settings pull cannot hide an account model.
    // Once the pull answers, an API-key or removed route hides it.
    if (route === undefined || !isAccountRoute(route)) return null;
    if (
      mirrorLoaded &&
      (mirrorRow === undefined ||
        (mirrorRow.status !== "signedIn" && mirrorRow.status !== "needsReauth"))
    )
      return null;
    const email = mirrorRow?.email ?? `account …${route.slice(-6)}`;
    // The mark's interactive control: the host Tooltip, or a bare button with
    // the same props when primitives are absent. It omits the wrapping
    // `dsh-cs-pie` span so both states share one definition.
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
            // Portal the bubble because the host Tooltip is fixed-position at
            // viewport coordinates. Without a portal, the slot row's
            // container-type becomes its containing block and hides the bubble.
            // The host context meter portals too.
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
    // The mark tracks primary quota: the 5-hour family when cached, then
    // weekly, then the active extra-usage pool, then the first usable window.
    // Verified Ultra accounts have weekly windows and no session window.
    const windows = Array.isArray(cached?.windows) ? cached.windows : [];
    const usable = (window) => typeof window?.label === "string" && Number.isFinite(window.percent);
    const fiveHour = windows.find(
      (window) =>
        usable(window) &&
        (window.label === FIVE_HOUR_LABEL || window.label.startsWith(`${FIVE_HOUR_LABEL} (`)),
    );
    // Weekly window: the general one first, then scoped ones ("Weekly (Opus)"),
    // what the primary falls back to without a 5-hour window. A spent weekly
    // gate overrides the mark and reading below.
    const weekly =
      windows.find((window) => usable(window) && window.label === "Weekly") ??
      windows.find((window) => usable(window) && window.label.startsWith("Weekly"));
    // Extra usage is active while credits remain and it is not disabled. Once
    // any plan limit runs out, show that pool instead.
    const extraReading = splitExtra(cached?.extra);
    const extraActive =
      extraReading !== undefined &&
      Number.isFinite(extraReading.percent) &&
      extraReading.percent < 100 &&
      !extraReading.detail.includes("disabled");
    const extraWindow = extraActive
      ? { label: EXTRA_LABEL, percent: extraReading.percent }
      : undefined;
    // An active pool replaces an exhausted included plan limit: with credits
    // left the account keeps sending, and the pool becomes the applicable
    // limit.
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
    // A stale snapshot dims but does not disappear. The stamp is observation
    // time and anchors the countdown.
    const now = Date.now();
    const stamp = typeof cached?.observedAt === "number" ? cached.observedAt : cached?.ts;
    const stale = !pending && typeof stamp === "number" && now - stamp > 5 * 60 * 60 * 1000;
    // Countdown recomputes from the epoch reset (engine-published) or the string
    // reset anchored at the stamp, so it ticks between fetches instead of
    // freezing on stored text. A spent weekly keeps its own because the 5-hour
    // reset would not unblock it.
    const readingWindow = weeklyOut ? weekly : primary;
    const relative = pending ? "" : resetDetail(readingWindow, stamp, now);
    // The accessible name includes the countdown in parentheses. The tooltip
    // shows it on a second line and does not name the account. The open panel
    // names the account.
    const detail = relative === "" ? "" : ` (${relative})`;
    // Use "Quota", not the wire payload's "limits", since these show consumed
    // share of the periodic allowance and "limit" reads as rate limiting. The
    // mark and panel titles share this wording. For a spent weekly window,
    // "Weekly limit reached" names the state instead.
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
    // Keep the label a plain string: the shared bubble's white-space: pre-line
    // rule (_bubble_44yfq_1, dsh 0.2.1-rc.5 web bundle) breaks it at the newline,
    // and both lines share the bubble's single text color.
    const label = `${reading}${countdown}`;
    const ariaLabel = `${reading}${detail}`;
    // Pending: use the neutral base mark, because a gauge needs a reading.
    const mark = pending
      ? neutralMark()
      : h(
          "svg",
          { viewBox: "0 0 100 100", width: 14, height: 14, "aria-hidden": true },
          // Depletion gauge: a neutral base plus a clay mark clipped to the
          // bottom (100 - used)%. The dimmed .dsh-cs-pieTrack keeps the spent
          // share from competing with clay. The nested svg viewport sets y =
          // percent used and height = 100 - used, anchored to the bottom with
          // xMinYMax slice. `meet` would rescale and break alignment with the
          // base, and YMin would paint the top band. DSH 0.2.1-rc.5 has no glyph
          // depletion (ring dasharray and width-% bars, clipPath is static-only,
          // mask and clipPath need unique ids). Overflow is pinned even though
          // inner svgs clip by default (svg:not(:root)).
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
            // Placement hook coordinates, hidden at 0,0 until measured, same as
            // the vanilla seat. Without react-dom the stylesheet's absolute seat
            // applies and no inline style is set.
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
              // Same shape as the quota windows above (label, percent, meter),
              // with status/spend/cap details on a full-width line below.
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
    // The vanilla stat dialog portals its panel to document.body, outside the
    // composer's clipping and stacking context. This does too when react-dom is
    // available. Otherwise it renders inline at the stylesheet's absolute seat.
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
  // Claim QUOTA notices, then check the marker for ownership. Show the account
  // modal for this plugin's failures and the usual Toast for everything else.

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
   * Decide once against the marker store, then render the account modal or
   * fallback Toast.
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
    // The marker was written just before this failure but may reach the store
    // after the notice. Null can mean that write is still in flight, so wait.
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
    // Clear only the marker that was displayed. On a revision conflict, re-read
    // once. If another failure has replaced it, leave it alone.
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
          // Cleanup is best-effort. The age check keeps an old marker out of
          // future notices.
        }
      };
      consume();
    }, [decided, operations]);
    if (decided === undefined) {
      // Cannot hand the notice back while still deciding.
      return null;
    }
    if (decided === null || decided.at < mountedAt.current - QUOTA_MARKER_LAG_MS) {
      // Not our failure, or its marker is too old: show the usual Toast.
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
   * Render the modal for the account that just ran out of quota, with the reset
   * time when known and one Close action.
   * @param {{ decided: object, dismiss: () => void }} parts
   * @returns {object} the Modal element.
   */
  function renderQuotaModal({ decided, dismiss }) {
    // Binding window: the most-consumed one, whose reset the modal quotes.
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
    // The others hint is the Modal body paragraph, with the same measurements.
    // The description paragraph carries the reset sentence, where the payload's
    // capitalized label ("Weekly") is lowercased.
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
   * Mount the Models card and its stylesheet.
   * @param {object} ctx - client root context.
   */
  function apply(ctx) {
    ctx.effect(() => {
      const style = document.createElement("style");
      style.dataset.plugin = name;
      style.textContent = CSS;
      document.head.append(style);
      return () => style.remove();
    }, "claude-subscription: styles");

    const operations = createOperations(ctx.remote, SETTINGS_NS);
    // `startSession` opens the current workspace's blank session. `prompt`
    // pre-fills the draft, and `whenDraftExists: "replace"` overwrites a stale
    // one. Nothing submits. The optional service omits the button when missing
    // and is resolved per render because it may mount later.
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

    // Keep a browser-side copy of the failed account's marker and latest usage.
    // Without a host store, skip the custom modal.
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
            // A light read: only the marker, its mirror row, and the route's
            // usage snapshot, not the catalogs that readAccounts also normalizes.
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

    // The marker may arrive after the notice, so ownership is decided here. If
    // Modal is unavailable, decline and leave the toast to the host.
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

    // Command results use this keyed slot, where the entry key is the command
    // name. Occupying it replaces the generic card that shows multi-line output
    // as a code block. The two cards sit under separate keys, and keyed dispatch
    // picks one per name. Neither draws while the command runs (see
    // commandOutcomeBody).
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

    // The composer renders this slot before the model seat. Host usage snapshots
    // and the indicator's own refresh pulls feed it. The operations prop
    // provides settings access and the ping.
    ctx.slots.inject("conversation.input.right", () =>
      ctx.slots.register(
        {
          name: "conversation.input.right",
          id: "claude-subscription-usage",
          order: 0,
          // Session-scoped list slots receive the session id, as
          // conversation.input.plan does, which scopes pings. The session's
          // model directory names the selected model's account. That directory
          // is an implementation-level host service, not a documented
          // extension. A guarded lookup hides the indicator when it is
          // unavailable or unresolved and never guesses an account.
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
