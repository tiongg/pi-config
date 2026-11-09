/**
 * Reduces pi's startup header to its logo block and hides the
 * "[Skill conflicts]" block (the conflicting skill lives in a separate
 * project, so the warning is noise). Components stay mounted and only their
 * render() output is filtered. pi flushes its first render after extensions
 * bind, so a slow start can at worst flash the unfiltered header.
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import {
  filterHeaderLines,
  filterSkillConflictLines,
  findStartupTargets,
  patchComponentRender,
  type Renderable,
} from '../lib/startup-filter.ts';

const PROBE_WIDGET_KEY = 'startup-filter-probe';

export default function (pi: ExtensionAPI) {
  pi.on('session_start', (_event, ctx) => {
    if (ctx.mode !== 'tui') return;
    try {
      const tui = captureTui(ctx);
      if (!tui) return;
      const targets = findStartupTargets(tui);
      let changed = false;
      if (targets.header) {
        changed =
          patchComponentRender(
            targets.header,
            'header-minimal',
            filterHeaderLines,
          ) || changed;
      }
      if (targets.loadedResources) {
        changed =
          patchComponentRender(
            targets.loadedResources,
            'skill-conflicts',
            filterSkillConflictLines,
          ) || changed;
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
function captureTui(ctx: {
  ui: { setWidget: (key: string, content: unknown, options?: unknown) => void };
}): Renderable | undefined {
  let tui: Renderable | undefined;
  ctx.ui.setWidget(PROBE_WIDGET_KEY, (captured: Renderable) => {
    tui = captured;
    return { render: () => [] };
  });
  ctx.ui.setWidget(PROBE_WIDGET_KEY, undefined);
  return tui;
}
