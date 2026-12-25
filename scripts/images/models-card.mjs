/**
 * The "Claude subscription" section of the Models page, with one signed-in account, a customized
 * model list, and the Cancel/Apply row.
 * @module scripts/images/models-card
 */

import { MOCK, SHADOW, page } from "./kit.mjs";

/** Demo-only shadow. The host row card has none. */
const DEMO = `
.dsh-cs-card {
  box-shadow: ${SHADOW};
}
`;

const button = (className, label, disabled = false) =>
  `<button type="button" class="${className}"${disabled ? " disabled" : ""}>${label}</button>`;

/** Stand-ins for the host's outline icons. */
const glyph = (path, size = 14) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;
const CHEVRON_DOWN = "M4 6l4 4 4-4";
const CHEVRON_RIGHT = "M6 4l4 4-4 4";
const TRASH = "M2.5 4h11M6 4V2.5h4V4M4 4l.7 9.5h6.6L12 4M6.5 6.5v4.5M9.5 6.5v4.5";
const PLUS = "M8 3v10M3 8h10";

const row = ([id, name]) => `<div class="dsh-cs-n-modelEntry" draggable="true">
          <div class="dsh-cs-n-modelRow">
            <div class="dsh-cs-n-modelSummary"><span class="dsh-cs-n-modelSummaryId">${id}</span> <span class="dsh-cs-n-modelSummaryName">${name}</span></div>
            ${button("dsh-cs-n-iconButton", glyph(CHEVRON_RIGHT))}
            ${button("dsh-cs-n-iconButton dsh-cs-n-iconButtonDanger", glyph(TRASH))}
          </div>
        </div>`;

const MODELS = [
  ["claude-opus-5-6", "Claude Opus 5.6"],
  ["claude-sonnet-5-6", "Claude Sonnet 5.6"],
  ["claude-haiku-5-5", "Claude Haiku 5.5"],
];

export const slug = "claude-models-card";
export const viewport = { width: 900, height: 820 };

/** @param {"light" | "dark"} theme */
export function build(theme) {
  const body = `<section class="dsh-cs-group dsh-cs-n-group" aria-labelledby="title">
  <h3 id="title" class="dsh-cs-n-groupTitle">Claude subscription</h3>
  <div class="dsh-cs-card">
    <div class="dsh-cs-headerActions">
      ${button("dsh-cs-smallButton", "Refresh models")}
      ${button("dsh-cs-smallButton dsh-cs-accent", "Add account")}
    </div>
    <section class="dsh-cs-panel dsh-cs-n-editor" role="group" aria-label="${MOCK.email}">
      <div class="dsh-cs-sectionHead">
        <div class="dsh-cs-heading">
          <span class="dsh-cs-panelTitle" title="${MOCK.email}">${MOCK.email}</span>
          <p class="dsh-cs-meta">${MOCK.organization} &middot; ${MOCK.plan}</p>
        </div>
        <div class="dsh-cs-panelActions">${button("dsh-cs-smallButton dsh-cs-danger", "Sign out")}</div>
      </div>
      <section class="dsh-cs-n-fold" aria-label="Models">
        <div class="dsh-cs-n-foldHead">
          ${button("dsh-cs-n-foldToggle", `Models${glyph(CHEVRON_DOWN)}`)}
          <span class="dsh-cs-n-foldMeta">Customized</span>
          ${button("dsh-cs-n-textAction", "Restore defaults")}
        </div>
        <p class="dsh-cs-meta">Updated 2 h ago</p>
        <div class="dsh-cs-n-foldBody">
          <div class="dsh-cs-n-modelList">
        ${MODELS.map(row).join("\n        ")}
          </div>
          <div class="dsh-cs-addRow">
            <select class="dsh-cs-n-input dsh-cs-n-selectInput dsh-cs-select" aria-label="Model to add"><option>Select a model…</option></select>
            ${button("dsh-cs-n-addModelButton", `${glyph(PLUS)}Add`, true)}
          </div>
        </div>
      </section>
      <div class="dsh-cs-n-editorFooter dsh-cs-n-editorFooterSticky dsh-cs-footerRest">
        <div class="dsh-cs-n-editorNotes"></div>
        <div class="dsh-cs-n-editorActions">${button("dsh-cs-n-secondaryButton", "Cancel", true)}${button("dsh-cs-n-primaryButton", "Apply", true)}</div>
      </div>
    </section>
  </div>
</section>`;
  return page({ theme, demo: DEMO }) + body + "</body></html>";
}
