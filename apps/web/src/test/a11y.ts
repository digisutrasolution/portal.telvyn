import { queryAllByRole } from "@testing-library/react";

/**
 * Automated structural accessibility checks for rendered component trees (jsdom).
 *
 * Dependency-free: built only on Testing Library's role / accessible-name engine
 * (the same computation assistive technology uses), so it runs in the existing
 * vitest + jsdom suite. It covers the WCAG 2.2 A/AA rules that are decidable
 * without layout or colour:
 *
 *   control-name     every interactive control has a non-empty accessible name (4.1.2, 2.4.6, 3.3.2)
 *   image-alt        <img> has alt; role="img" has a name (1.1.1)
 *   duplicate-id     ids are unique (4.1.1 / ARIA references stay unambiguous)
 *   idref            aria-labelledby / -describedby / -controls / -activedescendant / <label for> resolve (1.3.1, 4.1.2)
 *   table-structure  data tables have a caption or accessible name, and column headers (1.3.1)
 *   heading-order    heading levels never skip downwards (1.3.1, 2.4.6)
 *   tabs             a tablist has exactly one selected tab, whose panel exists and is labelled by it (4.1.2)
 *   tabindex         no positive tabindex (2.4.3)
 *   field-error      an invalid field (aria-invalid=true) references a description (3.3.1)
 *
 * It is NOT a replacement for axe-core (colour contrast, target size and layout
 * need a browser) or for a screen-reader test; see docs/UI_UX.md.
 */
export interface A11yViolation {
  rule: string;
  detail: string;
}

const NAMED_ROLES = [
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "checkbox",
  "radio",
  "switch",
  "slider",
  "spinbutton",
  "tab",
  "tabpanel",
  "menuitem",
  "option",
  "dialog",
  "alertdialog",
  "table",
] as const;

function describe(el: Element): string {
  const id = el.id ? `#${el.id}` : "";
  const text = (el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 40);
  return `<${el.tagName.toLowerCase()}${id}>${text ? ` "${text}"` : ""}`;
}

export function collectA11yViolations(container: HTMLElement): A11yViolation[] {
  const v: A11yViolation[] = [];
  const doc = container.ownerDocument;
  const byId = (id: string) => doc.getElementById(id);

  // control-name — compare all elements of a role against those with a non-empty name.
  for (const role of NAMED_ROLES) {
    const all = queryAllByRole(container, role);
    const named = new Set(queryAllByRole(container, role, { name: /\S/ }));
    for (const el of all) {
      if (named.has(el)) continue;
      if (role === "table") continue; // reported by table-structure with a clearer message
      v.push({ rule: "control-name", detail: `${role} without an accessible name: ${describe(el)}` });
    }
  }

  // image-alt
  for (const img of Array.from(container.querySelectorAll("img"))) {
    if (!img.hasAttribute("alt")) v.push({ rule: "image-alt", detail: `img without alt: ${describe(img)}` });
  }
  const imgs = queryAllByRole(container, "img");
  const namedImgs = new Set(queryAllByRole(container, "img", { name: /\S/ }));
  for (const el of imgs) {
    if (el.tagName !== "IMG" && !namedImgs.has(el)) v.push({ rule: "image-alt", detail: `role=img without a name: ${describe(el)}` });
  }

  // duplicate-id
  const seen = new Map<string, number>();
  for (const el of Array.from(container.querySelectorAll("[id]"))) seen.set(el.id, (seen.get(el.id) ?? 0) + 1);
  for (const [id, n] of seen) if (n > 1) v.push({ rule: "duplicate-id", detail: `id "${id}" used ${n} times` });

  // idref
  const refAttrs = ["aria-labelledby", "aria-describedby", "aria-controls", "aria-activedescendant", "aria-errormessage"];
  for (const attr of refAttrs) {
    for (const el of Array.from(container.querySelectorAll(`[${attr}]`))) {
      // As axe-core: a collapsed disclosure may control content that is not rendered yet.
      if (attr === "aria-controls" && el.getAttribute("aria-expanded") === "false") continue;
      for (const id of (el.getAttribute(attr) ?? "").split(/\s+/).filter(Boolean)) {
        if (!byId(id)) v.push({ rule: "idref", detail: `${attr}="${id}" on ${describe(el)} points nowhere` });
      }
    }
  }
  for (const label of Array.from(container.querySelectorAll("label[for]"))) {
    const id = label.getAttribute("for")!;
    if (!byId(id)) v.push({ rule: "idref", detail: `<label for="${id}"> points nowhere` });
  }

  // table-structure (data tables only; role=presentation/none tables are layout)
  for (const table of Array.from(container.querySelectorAll("table"))) {
    const role = table.getAttribute("role");
    if (role === "presentation" || role === "none") continue;
    const hasName = Boolean(table.querySelector(":scope > caption")?.textContent?.trim()) || table.hasAttribute("aria-label") || table.hasAttribute("aria-labelledby");
    if (!hasName) v.push({ rule: "table-structure", detail: `table without caption or name: ${describe(table)}` });
    if (!table.querySelector("th")) v.push({ rule: "table-structure", detail: `table without header cells: ${describe(table)}` });
  }

  // heading-order
  let last = 0;
  for (const h of Array.from(container.querySelectorAll("h1, h2, h3, h4, h5, h6"))) {
    const level = Number(h.tagName[1]);
    if (last && level > last + 1) v.push({ rule: "heading-order", detail: `h${level} after h${last}: ${describe(h)}` });
    last = level;
  }

  // tabs
  for (const list of queryAllByRole(container, "tablist")) {
    const tabs = queryAllByRole(list, "tab");
    const selected = tabs.filter((t) => t.getAttribute("aria-selected") === "true");
    if (tabs.length === 0) v.push({ rule: "tabs", detail: `tablist without tabs: ${describe(list)}` });
    if (selected.length !== 1) v.push({ rule: "tabs", detail: `tablist with ${selected.length} selected tabs: ${describe(list)}` });
    for (const tab of selected) {
      const panelId = tab.getAttribute("aria-controls");
      const panel = panelId ? byId(panelId) : null;
      if (!panel) v.push({ rule: "tabs", detail: `selected tab controls no panel: ${describe(tab)}` });
      else if (!(panel.getAttribute("aria-labelledby") ?? "").split(/\s+/).includes(tab.id)) {
        v.push({ rule: "tabs", detail: `panel #${panel.id} is not labelled by its tab` });
      }
    }
  }

  // tabindex
  for (const el of Array.from(container.querySelectorAll("[tabindex]"))) {
    if (Number(el.getAttribute("tabindex")) > 0) v.push({ rule: "tabindex", detail: `positive tabindex on ${describe(el)}` });
  }

  // field-error
  for (const el of Array.from(container.querySelectorAll('[aria-invalid="true"]'))) {
    if (!el.getAttribute("aria-describedby") && !el.getAttribute("aria-errormessage")) {
      v.push({ rule: "field-error", detail: `invalid field without a described error: ${describe(el)}` });
    }
  }

  return v;
}

/** Assert no violations; the failure message lists every violation. */
export function expectAccessible(container: HTMLElement = document.body): void {
  const violations = collectA11yViolations(container);
  if (violations.length > 0) {
    throw new Error(`Accessibility violations (${violations.length}):\n${violations.map((x) => `  [${x.rule}] ${x.detail}`).join("\n")}`);
  }
}
