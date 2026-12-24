import { Platform } from "react-native";
import {
  type KnownPill,
  type NewTabMenuConfig,
  NEW_TAB_HISTORY_IDS,
  type PillsConfig,
  isNewTabItemHidden,
  isPillHidden,
  shouldShowNewTabHistorySeparator,
} from "../shared/contracts";
import { getPillsHub } from "./hub";
import type { PillsStore } from "./store";

interface StyleLike {
  setProperty(name: string, value: string, priority?: string): void;
  removeProperty(name: string): string;
}

interface ElementLike {
  tagName?: string;
  textContent?: string | null;
  style?: StyleLike;
  parentElement?: ElementLike | null;
  children: ArrayLike<ElementLike>;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  closest?(selector: string): ElementLike | null;
  querySelector(selector: string): ElementLike | null;
  querySelectorAll(selector: string): ArrayLike<ElementLike>;
}

interface MutationObserverLike {
  observe(target: unknown, options: { childList?: boolean; subtree?: boolean; attributes?: boolean; attributeFilter?: string[] }): void;
  takeRecords?(): unknown[];
  disconnect(): void;
}

interface WebGlobals {
  document?: {
    body?: ElementLike | null;
    querySelectorAll(selector: string): ArrayLike<ElementLike>;
  };
  getComputedStyle?: (el: ElementLike) => { display?: string; flexDirection?: string };
  MutationObserver?: new (callback: () => void) => MutationObserverLike;
  requestAnimationFrame?: (cb: () => void) => number;
  cancelAnimationFrame?: (id: number) => void;
  queueMicrotask?: (cb: () => void) => void;
}

const BUILTIN_TESTID_MAP: Readonly<Record<string, string>> = {
  "composer-diff-stat-pill": "builtin:diff",
  "agent-task-list-header": "builtin:tasks",
  "subagents-track-header": "builtin:subagents",
  "agent-heartbeats": "builtin:heartbeats",
};

const HIDDEN_ATTR = "data-paseo-pills-hidden";
const ORDERED_ATTR = "data-paseo-pills-ordered";
const NW_LAYOUT_ATTR = "data-paseo-pills-nw";

function declarativeTestIdForPill(pillId: string): string | null {
  if (!pillId.startsWith("plugin:")) return null;
  const rest = pillId.slice("plugin:".length);
  const slash = rest.indexOf("/");
  if (slash <= 0) return null;
  const pluginId = rest.slice(0, slash);
  const itemId = rest.slice(slash + 1);
  return `plugin-composer-pill-${pluginId}-${itemId}`;
}

function leadingWords(text: string): string {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  return words.slice(0, 2).join(" ");
}

function buildLookupTables(config: PillsConfig) {
  const testIdToPillId = new Map<string, string>(Object.entries(BUILTIN_TESTID_MAP));
  const labelToPillId = new Map<string, string>();
  const prefixCounts = new Map<string, number>();
  const prefixToPillId = new Map<string, string>();

  for (const pill of config.knownPills) {
    const tid = declarativeTestIdForPill(pill.id);
    if (tid) testIdToPillId.set(tid, pill.id);
    const trimmedLabel = pill.label.trim();
    if (trimmedLabel) {
      labelToPillId.set(trimmedLabel, pill.id);
      const prefix = leadingWords(trimmedLabel);
      if (prefix.length >= 4) {
        prefixCounts.set(prefix, (prefixCounts.get(prefix) ?? 0) + 1);
        prefixToPillId.set(prefix, pill.id);
      }
    }
  }

  // Only keep unambiguous prefixes for dynamic imperative pill titles (e.g. "turn speed ...").
  for (const [prefix, count] of prefixCounts) {
    if (count > 1) prefixToPillId.delete(prefix);
  }

  return { testIdToPillId, labelToPillId, prefixToPillId };
}

function resolvePillIdForElement(
  el: ElementLike,
  tables: ReturnType<typeof buildLookupTables>,
  liveTitleToId: ReadonlyMap<string, string>,
): { pillId: string; discovered?: KnownPill } | null {
  const ownTid = el.getAttribute("data-testid");
  const nestedTid = ownTid ?? el.querySelector("[data-testid]")?.getAttribute("data-testid") ?? null;

  if (nestedTid) {
    const exact = tables.testIdToPillId.get(nestedTid);
    if (exact) return { pillId: exact };
    if (nestedTid.startsWith("background-work")) {
      return { pillId: "builtin:background-work" };
    }
    if (nestedTid.startsWith("plugin-composer-pill-")) {
      // Fallback if a declarative pill rendered in DOM before React discovery recorded it.
      const suffix = nestedTid.slice("plugin-composer-pill-".length);
      for (const [tid, pid] of tables.testIdToPillId) {
        if (tid === nestedTid) return { pillId: pid };
      }
      const aria = el.getAttribute("aria-label")?.trim() || suffix;
      return { pillId: `dom:${suffix}`, discovered: undefined };
    }
  }

  const aria =
    el.getAttribute("aria-label")?.trim() ||
    el.querySelector("[aria-label]")?.getAttribute("aria-label")?.trim() ||
    "";

  if (aria) {
    const liveHit = liveTitleToId.get(aria);
    if (liveHit) return { pillId: liveHit };

    const exactLabel = tables.labelToPillId.get(aria);
    if (exactLabel) return { pillId: exactLabel };

    const prefix = leadingWords(aria);
    if (prefix.length >= 4) {
      const prefixHit = tables.prefixToPillId.get(prefix);
      if (prefixHit) return { pillId: prefixHit };
    }
  }

  return null;
}

function findTrackRow(
  scroller: ElementLike,
  getCS: NonNullable<WebGlobals["getComputedStyle"]>,
): ElementLike {
  // Walk down single-child ScrollView wrappers until we reach the multi-child track row (or the leaf flex row).
  let cur = scroller;
  for (let depth = 0; depth < 3; depth += 1) {
    if (cur.children.length !== 1) break;
    const only = cur.children[0]!;
    if (
      only.tagName === "BUTTON" ||
      only.getAttribute("role") === "button" ||
      only.getAttribute("data-testid") !== null ||
      only.getAttribute("aria-label") !== null
    ) {
      break;
    }
    const disp = getCS(only)?.display;
    if (disp === "contents") break;
    cur = only;
  }
  return cur;
}

function collectFlexItems(
  trackRow: ElementLike,
  getCS: NonNullable<WebGlobals["getComputedStyle"]>,
): ElementLike[] {
  // MenuRoot/Tooltip wrappers use display:contents so their child buttons are the actual flex items.
  const items: ElementLike[] = [];
  const visit = (parent: ElementLike) => {
    for (const child of Array.from(parent.children)) {
      const disp = getCS(child)?.display;
      if (disp === "contents") {
        visit(child);
      } else {
        items.push(child);
      }
    }
  };
  visit(trackRow);
  return items;
}

function clearElementOverrides(el: ElementLike): void {
  if (!el.style) return;
  if (el.getAttribute(HIDDEN_ATTR) === "1") {
    el.style.removeProperty("display");
    el.removeAttribute(HIDDEN_ATTR);
  }
  if (el.getAttribute(ORDERED_ATTR) === "1") {
    el.style.removeProperty("order");
    el.removeAttribute(ORDERED_ATTR);
  }
}

function resolveNewTabItemFromElement(el: ElementLike): { id: string; discovered?: KnownPill } | null {
  const tid =
    el.getAttribute("data-testid") ?? el.querySelector("[data-testid]")?.getAttribute("data-testid");
  if (!tid) return null;

  if (tid === "workspace-new-tab-menu-reopen-closed") {
    return {
      id: "tab:reopen-closed",
      discovered: { id: "tab:reopen-closed", label: "Reopen closed tab", source: "Paseo", kind: "builtin" },
    };
  }
  if (tid === "workspace-header-archived-agents") {
    return {
      id: "tab:archived-agents",
      discovered: { id: "tab:archived-agents", label: "Archived agents", source: "Paseo", kind: "builtin" },
    };
  }
  const prefix = "workspace-new-tab-menu-";
  if (!tid.startsWith(prefix)) return null;
  const rawId = tid.slice(prefix.length);
  if (!rawId || rawId.startsWith("terminal-profile:") || rawId === "edit-terminal-profiles") {
    return null;
  }
  const id = `tab:${rawId}`;
  const isPlugin = rawId.startsWith("plugin:");
  const source = isPlugin ? rawId.slice("plugin:".length).split(":")[0] || "plugin" : "Paseo";
  const rawText = (el.textContent ?? "").replace(/\s+/g, " ").trim();
  const label = rawText || rawId;
  return {
    id,
    discovered: {
      id,
      label,
      source,
      kind: isPlugin ? "plugin" : "builtin",
    },
  };
}

function applyWebNewTabMenus(
  doc: NonNullable<WebGlobals["document"]>,
  active: boolean,
  menuConfig: NewTabMenuConfig,
  store: PillsStore,
): void {
  const menus = Array.from(doc.querySelectorAll('[data-testid="workspace-new-tab-menu"]'));
  if (menus.length === 0) return;

  const rank = new Map<string, number>();
  menuConfig.order.forEach((id, index) => {
    if (!rank.has(id)) rank.set(id, index);
  });

  const discoveredBatch: KnownPill[] = [];

  for (const menu of menus) {
    // React's PillsNewTabMenuController already owns freshly mounted menus.
    if (menu.querySelector('[data-testid="pills-controlled-new-tab-section"]')) {
      continue;
    }

    // Locate the first section container holding the main menu items (above Terminal profiles).
    const candidates = [menu, ...Array.from(menu.children)];
    let tabsSection: ElementLike | null = null;
    for (const candidate of candidates) {
      const hasMainItem =
        candidate.querySelector('[data-testid="workspace-new-tab-menu-reopen-closed"]') ||
        candidate.querySelector('[data-testid="workspace-header-archived-agents"]') ||
        candidate.querySelector('[data-testid="workspace-new-tab-menu-agent"]');
      if (!hasMainItem) continue;
      // Pick the innermost container whose direct children are the menu rows.
      let cur = candidate;
      for (let depth = 0; depth < 3; depth += 1) {
        const directMatches = Array.from(cur.children).filter(
          (ch) => resolveNewTabItemFromElement(ch) !== null,
        );
        if (directMatches.length > 0) {
          tabsSection = cur;
          break;
        }
        if (cur.children.length === 1) {
          cur = cur.children[0]!;
        } else {
          // Multi-section wrapper: inspect first child section.
          const firstChild = cur.children[0];
          if (firstChild) cur = firstChild;
          else break;
        }
      }
      if (tabsSection) break;
    }

    if (!tabsSection) continue;

    const directChildren = Array.from(tabsSection.children);
    const items: Array<{ el: ElementLike; id: string; naturalIndex: number }> = [];
    let sepEl: ElementLike | null = null;

    directChildren.forEach((child, naturalIndex) => {
      const resolved = resolveNewTabItemFromElement(child);
      if (resolved) {
        items.push({ el: child, id: resolved.id, naturalIndex });
        if (resolved.discovered) discoveredBatch.push(resolved.discovered);
      } else if (items.length > 0 && !sepEl) {
        sepEl = child;
      }
    });

    if (items.length === 0) continue;

    const hasMainMarkers = items.some(
      (item) =>
        item.id === "tab:reopen-closed" ||
        item.id === "tab:archived-agents" ||
        item.id === "tab:agent",
    );
    if (!hasMainMarkers) continue;

    if (!active || !menuConfig.enabled) {
      for (const child of directChildren) clearElementOverrides(child);
      continue;
    }

    const visibleEntries: Array<{ el: ElementLike; id: string; sortKey: number; naturalIndex: number }> = [];
    for (const item of items) {
      if (isNewTabItemHidden(item.id, menuConfig)) {
        if (item.el.style) {
          item.el.style.setProperty("display", "none", "important");
          item.el.setAttribute(HIDDEN_ATTR, "1");
          if (item.el.getAttribute(ORDERED_ATTR) === "1") {
            item.el.style.removeProperty("order");
            item.el.removeAttribute(ORDERED_ATTR);
          }
        }
        continue;
      }
      if (item.el.style && item.el.getAttribute(HIDDEN_ATTR) === "1") {
        item.el.style.removeProperty("display");
        item.el.removeAttribute(HIDDEN_ATTR);
      }
      const sortKey = rank.get(item.id) ?? 10_000 + item.naturalIndex;
      visibleEntries.push({ el: item.el, id: item.id, sortKey, naturalIndex: item.naturalIndex });
    }

    visibleEntries.sort((a, b) => a.sortKey - b.sortKey || a.naturalIndex - b.naturalIndex);

    let lastLaunchOrder = -1;
    visibleEntries.forEach((entry, idx) => {
      const orderVal = idx * 2;
      if (!NEW_TAB_HISTORY_IDS.has(entry.id)) {
        lastLaunchOrder = orderVal;
      }
      if (entry.el.style) {
        if (menuConfig.order.length > 0) {
          entry.el.style.setProperty("order", String(orderVal));
          entry.el.setAttribute(ORDERED_ATTR, "1");
        } else if (entry.el.getAttribute(ORDERED_ATTR) === "1") {
          entry.el.style.removeProperty("order");
          entry.el.removeAttribute(ORDERED_ATTR);
        }
      }
    });

    if (sepEl && (sepEl as ElementLike).style) {
      const sep = sepEl as ElementLike;
      const showSep = shouldShowNewTabHistorySeparator(visibleEntries.map((v) => v.id));
      if (!showSep) {
        sep.style!.setProperty("display", "none", "important");
        sep.setAttribute(HIDDEN_ATTR, "1");
      } else {
        if (sep.getAttribute(HIDDEN_ATTR) === "1") {
          sep.style!.removeProperty("display");
          sep.removeAttribute(HIDDEN_ATTR);
        }
        if (menuConfig.order.length > 0 && lastLaunchOrder >= 0) {
          sep.style!.setProperty("order", String(lastLaunchOrder + 1));
          sep.setAttribute(ORDERED_ATTR, "1");
        } else if (sep.getAttribute(ORDERED_ATTR) === "1") {
          sep.style!.removeProperty("order");
          sep.removeAttribute(ORDERED_ATTR);
        }
      }
    }
  }

  if (discoveredBatch.length > 0) {
    store.reportDiscoveredNewTabItems(discoveredBatch);
  }
}

function resolveNewTabPanelItemFromElement(
  el: ElementLike,
): { id: string; discovered?: KnownPill } | null {
  const tid =
    el.getAttribute("data-testid") ?? el.querySelector("[data-testid]")?.getAttribute("data-testid");
  if (!tid) return null;
  const prefix = "workspace-new-tab-";
  if (!tid.startsWith(prefix)) return null;
  const rawId = tid.slice(prefix.length);
  if (
    !rawId ||
    rawId.startsWith("menu-") ||
    rawId.startsWith("terminal-profile:") ||
    rawId.startsWith("archived-") ||
    rawId === "panel" ||
    rawId === "launchers" ||
    rawId === "edit-terminal-profiles"
  ) {
    return null;
  }
  const id = `tab:${rawId}`;
  const isPlugin = rawId.startsWith("plugin:");
  const source = isPlugin ? rawId.slice("plugin:".length).split(":")[0] || "plugin" : "Paseo";
  const rawText = (el.textContent ?? "").replace(/\s+/g, " ").trim();
  const label = rawText || rawId;
  return {
    id,
    discovered: {
      id,
      label,
      source,
      kind: isPlugin ? "plugin" : "builtin",
    },
  };
}

function applyWebNewTabPanels(
  doc: NonNullable<WebGlobals["document"]>,
  active: boolean,
  menuConfig: NewTabMenuConfig,
  store: PillsStore,
): void {
  const panels = Array.from(doc.querySelectorAll('[data-testid="workspace-new-tab-panel"]'));
  if (panels.length === 0) return;

  const rank = new Map<string, number>();
  menuConfig.order.forEach((id, index) => {
    if (!rank.has(id)) rank.set(id, index);
  });

  const discoveredBatch: KnownPill[] = [];

  for (const panel of panels) {
    const launchers = panel.querySelector('[data-testid="workspace-new-tab-launchers"]');
    if (launchers && !launchers.querySelector('[data-testid="pills-controlled-new-tab-section"]')) {
      const groups = Array.from(launchers.children);
      let tabsGroup: ElementLike | null = null;
      for (const group of groups) {
        if (group.querySelector('[data-testid="workspace-new-tab-agent"]')) {
          tabsGroup = group;
          break;
        }
      }

      if (tabsGroup) {
        const directChildren = Array.from(tabsGroup.children);
        const items: Array<{ el: ElementLike; id: string; naturalIndex: number }> = [];
        directChildren.forEach((child, naturalIndex) => {
          const resolved = resolveNewTabPanelItemFromElement(child);
          if (resolved) {
            items.push({ el: child, id: resolved.id, naturalIndex });
            if (resolved.discovered) discoveredBatch.push(resolved.discovered);
          }
        });

        if (items.length > 0) {
          if (!active || !menuConfig.enabled) {
            clearElementOverrides(tabsGroup);
            for (const child of directChildren) clearElementOverrides(child);
          } else {
            const visibleEntries: Array<{
              el: ElementLike;
              id: string;
              sortKey: number;
              naturalIndex: number;
            }> = [];
            for (const item of items) {
              if (isNewTabItemHidden(item.id, menuConfig)) {
                if (item.el.style) {
                  item.el.style.setProperty("display", "none", "important");
                  item.el.setAttribute(HIDDEN_ATTR, "1");
                  if (item.el.getAttribute(ORDERED_ATTR) === "1") {
                    item.el.style.removeProperty("order");
                    item.el.removeAttribute(ORDERED_ATTR);
                  }
                }
                continue;
              }
              if (item.el.style && item.el.getAttribute(HIDDEN_ATTR) === "1") {
                item.el.style.removeProperty("display");
                item.el.removeAttribute(HIDDEN_ATTR);
              }
              const sortKey = rank.get(item.id) ?? 10_000 + item.naturalIndex;
              visibleEntries.push({
                el: item.el,
                id: item.id,
                sortKey,
                naturalIndex: item.naturalIndex,
              });
            }

            if (visibleEntries.length === 0 && tabsGroup.style) {
              tabsGroup.style.setProperty("display", "none", "important");
              tabsGroup.setAttribute(HIDDEN_ATTR, "1");
            } else {
              clearElementOverrides(tabsGroup);
            }

            visibleEntries.sort((a, b) => a.sortKey - b.sortKey || a.naturalIndex - b.naturalIndex);
            visibleEntries.forEach((entry, idx) => {
              if (!entry.el.style) return;
              if (menuConfig.order.length > 0) {
                entry.el.style.setProperty("order", String(idx));
                entry.el.setAttribute(ORDERED_ATTR, "1");
              } else if (entry.el.getAttribute(ORDERED_ATTR) === "1") {
                entry.el.style.removeProperty("order");
                entry.el.removeAttribute(ORDERED_ATTR);
              }
            });
          }
        }
      }
    }

    const archivedGroup = panel.querySelector('[data-testid="workspace-new-tab-archived-group"]');
    if (archivedGroup && archivedGroup.style) {
      if (active && menuConfig.enabled && isNewTabItemHidden("tab:archived-agents", menuConfig)) {
        archivedGroup.style.setProperty("display", "none", "important");
        archivedGroup.setAttribute(HIDDEN_ATTR, "1");
      } else {
        clearElementOverrides(archivedGroup);
      }
    }
  }

  if (discoveredBatch.length > 0) {
    store.reportDiscoveredNewTabItems(discoveredBatch);
  }
}

function clearNewWorkspaceOverrides(el: ElementLike): void {
  if (!el.style || !el.getAttribute(NW_LAYOUT_ATTR)) return;
  for (const prop of [
    "display",
    "flex-direction",
    "flex-wrap",
    "align-items",
    "column-gap",
    "padding-left",
    "padding-right",
    "width",
    "max-width",
    "flex-basis",
  ]) {
    el.style.removeProperty(prop);
  }
  el.removeAttribute(NW_LAYOUT_ATTR);
}

/**
 * Fallback for already-mounted New workspace tabs on Desktop/Web (before React remounts ComposerDock):
 * merges stacked standalone draft pill rows (e.g. MCPsly + SKILLsly) into one horizontal row above the composer.
 */
function applyWebNewWorkspacePills(
  doc: NonNullable<WebGlobals["document"]>,
  active: boolean,
): void {
  const submitBtns = Array.from(doc.querySelectorAll('[data-testid="workspace-create-submit"]'));
  if (submitBtns.length === 0) return;

  for (const btn of submitBtns) {
    const reactHost = btn.closest?.('[data-testid="pills-new-workspace-composer-host"]');
    if (reactHost) {
      // Safety net if a plugin loaded before Pills captured an unpatched jsx reference for its pill row.
      for (const child of Array.from(reactHost.children)) {
        if (child.getAttribute("data-testid") === "pills-nw-pill-item") continue;
        if (!child.querySelector('[data-testid$="-draft-pill"]')) continue;
        if (!active) {
          clearNewWorkspaceOverrides(child);
          if (child.children[0]) clearNewWorkspaceOverrides(child.children[0]);
          continue;
        }
        if (child.style) {
          child.style.setProperty("width", "auto", "important");
          child.style.setProperty("padding-left", "0px", "important");
          child.style.setProperty("padding-right", "0px", "important");
          child.style.setProperty("align-items", "flex-start", "important");
          child.setAttribute(NW_LAYOUT_ATTR, "row");
        }
        const inner = child.children[0];
        if (inner?.style) {
          inner.style.setProperty("width", "auto", "important");
          inner.style.setProperty("max-width", "none", "important");
          inner.setAttribute(NW_LAYOUT_ATTR, "inner");
        }
      }
      continue;
    }
    const rail = btn.closest?.('[data-chat-rail-lane="true"]');
    const composerContainer = rail?.parentElement ?? null;
    const slotParent = composerContainer?.parentElement ?? null;
    if (!rail || !composerContainer || !slotParent) continue;

    const siblings = Array.from(slotParent.children);
    const composerIdx = siblings.indexOf(composerContainer);
    if (composerIdx <= 0) continue;

    const pillRows: ElementLike[] = [];
    for (let i = 0; i < composerIdx; i += 1) {
      const sib = siblings[i]!;
      if (sib.querySelector('[data-testid$="-draft-pill"]')) {
        pillRows.push(sib);
      }
    }
    if (pillRows.length === 0) continue;

    const trailingImport = siblings
      .slice(composerIdx + 1)
      .find((sib) => Boolean(sib.querySelector('[data-testid="new-workspace-import-session"]')));

    if (!active) {
      clearNewWorkspaceOverrides(slotParent);
      clearNewWorkspaceOverrides(composerContainer);
      clearNewWorkspaceOverrides(rail);
      if (trailingImport) clearNewWorkspaceOverrides(trailingImport);
      for (const row of pillRows) {
        clearNewWorkspaceOverrides(row);
        if (row.children[0]) clearNewWorkspaceOverrides(row.children[0]);
      }
      continue;
    }

    if (slotParent.style) {
      slotParent.style.setProperty("display", "flex");
      slotParent.style.setProperty("flex-direction", "row");
      slotParent.style.setProperty("flex-wrap", "wrap");
      slotParent.style.setProperty("align-items", "center");
      slotParent.style.setProperty("column-gap", "6px");
      slotParent.style.setProperty("padding-left", "16px");
      slotParent.style.setProperty("padding-right", "16px");
      slotParent.setAttribute(NW_LAYOUT_ATTR, "host");
    }

    for (const row of pillRows) {
      if (row.style) {
        row.style.setProperty("width", "auto", "important");
        row.style.setProperty("padding-left", "0px", "important");
        row.style.setProperty("padding-right", "0px", "important");
        row.style.setProperty("align-items", "flex-start", "important");
        row.setAttribute(NW_LAYOUT_ATTR, "row");
      }
      const inner = row.children[0];
      if (inner?.style) {
        inner.style.setProperty("width", "auto", "important");
        inner.style.setProperty("max-width", "none", "important");
        inner.setAttribute(NW_LAYOUT_ATTR, "inner");
      }
    }

    if (composerContainer.style) {
      composerContainer.style.setProperty("flex-basis", "100%", "important");
      composerContainer.style.setProperty("width", "100%", "important");
      composerContainer.setAttribute(NW_LAYOUT_ATTR, "composer");
    }
    if (rail.style) {
      rail.style.setProperty("padding-left", "0px", "important");
      rail.style.setProperty("padding-right", "0px", "important");
      rail.setAttribute(NW_LAYOUT_ATTR, "rail");
    }
    if (trailingImport?.style) {
      trailingImport.style.setProperty("flex-basis", "100%", "important");
      trailingImport.style.setProperty("width", "100%", "important");
      trailingImport.style.setProperty("padding-left", "0px", "important");
      trailingImport.style.setProperty("padding-right", "0px", "important");
      trailingImport.setAttribute(NW_LAYOUT_ATTR, "import");
    }
  }
}

/**
 * Applies visibility and CSS flexbox order immediately across every rendered ComposerTrackBar
 * on Desktop and Web (including already-open and background tabs) with zero reloads.
 * Strictly a no-op on native iOS/Android, where client/pill-controller.ts handles React rendering.
 */
export function installWebPillSync(store: PillsStore): () => void {
  if (Platform.OS !== "web") return () => {};

  const g = globalThis as unknown as WebGlobals;
  const doc = g.document;
  const getCS = g.getComputedStyle;
  if (!doc || !getCS) return () => {};

  const hub = getPillsHub();
  let disposed = false;
  let scheduled = false;
  let rafId: number | null = null;
  let applying = false;
  let observer: MutationObserverLike | null = null;

  const applyAll = () => {
    scheduled = false;
    rafId = null;
    if (disposed) return;

    const snap = store.getSnapshot();
    const active = snap.active && snap.config.enabled;
    const scrollers = Array.from(doc.querySelectorAll('[data-testid="composer-track-scroll"]'));

    applying = true;
    try {
      applyWebNewTabMenus(doc, snap.active, snap.config.newTabMenu, store);
      applyWebNewTabPanels(doc, snap.active, snap.config.newTabMenu, store);
      applyWebNewWorkspacePills(doc, snap.active);

      if (scrollers.length > 0) {
        const tables = buildLookupTables(snap.config);
        const rank = new Map<string, number>();
        snap.config.order.forEach((id, index) => {
          if (!rank.has(id)) rank.set(id, index);
        });

        for (const scroller of scrollers) {
          const trackRow = findTrackRow(scroller, getCS);
          const flexItems = collectFlexItems(trackRow, getCS);

          flexItems.forEach((el, naturalIndex) => {
            if (!el.style) return;
            if (!active) {
              clearElementOverrides(el);
              return;
            }

            const resolved = resolvePillIdForElement(el, tables, hub.liveTitleToId);
            if (!resolved) {
              clearElementOverrides(el);
              return;
            }

            const { pillId } = resolved;
            if (isPillHidden(pillId, snap.config)) {
              if (el.getAttribute(HIDDEN_ATTR) !== "1") {
                el.style.setProperty("display", "none", "important");
                el.setAttribute(HIDDEN_ATTR, "1");
              }
              if (el.getAttribute(ORDERED_ATTR) === "1") {
                el.style.removeProperty("order");
                el.removeAttribute(ORDERED_ATTR);
              }
              return;
            }

            if (el.getAttribute(HIDDEN_ATTR) === "1") {
              el.style.removeProperty("display");
              el.removeAttribute(HIDDEN_ATTR);
            }

            if (snap.config.order.length > 0) {
              const targetOrder = String(rank.get(pillId) ?? 10_000 + naturalIndex);
              if (el.getAttribute(ORDERED_ATTR) !== "1" || el.style) {
                el.style.setProperty("order", targetOrder);
                el.setAttribute(ORDERED_ATTR, "1");
              }
            } else if (el.getAttribute(ORDERED_ATTR) === "1") {
              el.style.removeProperty("order");
              el.removeAttribute(ORDERED_ATTR);
            }
          });
        }
      }
    } finally {
      // Drain mutations generated by our own attribute/style writes so they never re-trigger applyAll.
      observer?.takeRecords?.();
      applying = false;
    }
  };

  // Coalesce high-frequency streaming DOM mutations to at most once per animation frame.
  const scheduleApply = () => {
    if (disposed || scheduled || applying) return;
    scheduled = true;
    if (typeof g.requestAnimationFrame === "function") {
      rafId = g.requestAnimationFrame(applyAll);
    } else if (typeof g.queueMicrotask === "function") {
      g.queueMicrotask(applyAll);
    } else {
      void Promise.resolve().then(applyAll);
    }
  };

  // Immediate synchronous pass whenever settings change so toggling/reordering takes effect in 0ms.
  const stopStore = store.subscribe(applyAll);
  const stopHub = hub.subscribe(scheduleApply);

  if (g.MutationObserver && doc.body) {
    observer = new g.MutationObserver(() => {
      if (!applying) scheduleApply();
    });
    observer.observe(doc.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["aria-label", "data-testid"],
    });
  }

  applyAll();

  return () => {
    disposed = true;
    if (rafId !== null && typeof g.cancelAnimationFrame === "function") {
      g.cancelAnimationFrame(rafId);
      rafId = null;
    }
    stopStore();
    stopHub();
    observer?.disconnect();
    const managed = Array.from(doc.querySelectorAll(`[${HIDDEN_ATTR}="1"], [${ORDERED_ATTR}="1"]`));
    for (const el of managed) {
      clearElementOverrides(el);
    }
    const nwManaged = Array.from(doc.querySelectorAll(`[${NW_LAYOUT_ATTR}]`));
    for (const el of nwManaged) {
      clearNewWorkspaceOverrides(el);
    }
  };
}
