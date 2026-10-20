/**
 * pi startup-filter extension
 *
 * Hides two pieces of the interactive startup UI that pi has no settings
 * for:
 *   - the built-in header is reduced to its logo block (logo art +
 *     version): no keybinding hints, no "Press ctrl+o to show full startup
 *     help.", no "Pi can explain its own features ..." onboarding line
 *   - the "[Skill conflicts]" diagnostics block under the header (the
 *     conflicting skill lives in a separate project, so the warning is
 *     noise here)
 *
 * On session_start (tui mode only) the extension borrows the TUI root
 * through a throwaway setWidget probe, locates the built-in header and the
 * loaded-resources container, and wraps their render() with line filters
 * from lib/startup-filter.ts. The components stay mounted, so expansion,
 * theme changes, and mouse input keep working; only their output changes.
 * pi flushes its first full render after extensions bind, so the filtered
 * output is normally what hits the terminal; a slower start can at worst
 * flash the unfiltered header until the patch lands. Every failure is
 * swallowed - a cosmetic filter must never break startup.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  filterHeaderLines,
  filterSkillConflictLines,
  findStartupTargets,
  patchComponentRender,
  type Renderable,
} from "../lib/startup-filter.ts";

const PROBE_WIDGET_KEY = "startup-filter-probe";

export default function (pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    try {
      const tui = captureTui(ctx);
      if (!tui) return;
      const targets = findStartupTargets(tui);
      let changed = false;
      if (targets.header) {
        changed = patchComponentRender(targets.header, "header-minimal", filterHeaderLines) || changed;
      }
      if (targets.loadedResources) {
        changed = patchComponentRender(targets.loadedResources, "skill-conflicts", filterSkillConflictLines) || changed;
      }
      if (changed) tui.requestRender?.();
    } catch {
      // Cosmetic only: never disturb startup.
    }
  });
}

/**
 * setWidget's factory is invoked synchronously with the live TUI, which is
 * the only extension-reachable handle to the component tree. The probe
 * widget renders zero lines and is removed immediately.
 */
function captureTui(ctx: { ui: { setWidget: (key: string, content: unknown, options?: unknown) => void } }): Renderable | undefined {
  let tui: Renderable | undefined;
  ctx.ui.setWidget(PROBE_WIDGET_KEY, (captured: Renderable) => {
    tui = captured;
    return { render: () => [] };
  });
  ctx.ui.setWidget(PROBE_WIDGET_KEY, undefined);
  return tui;
}
