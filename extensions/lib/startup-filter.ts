/**
 * Display filters for pi's interactive startup UI.
 *
 * Two purely cosmetic tweaks that pi has no settings for:
 *   1. The built-in header reduced to its logo block (logo art + version):
 *      keybinding hints, the "Press ctrl+o ..." line, and the onboarding
 *      line ("Pi can explain its own features ...") are all dropped.
 *   2. The "[Skill conflicts]" diagnostics block rendered under the header.
 *
 * Filters are applied by wrapping the render() of the built-in components,
 * which are located by walking the TUI tree and matching their rendered
 * text. No pi internals are imported, so a pi update that changes either
 * wording degrades the filter to a no-op instead of breaking the UI.
 */

const ANSI_PATTERN = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

export const ONBOARDING_SENTENCE =
  "Pi can explain its own features and look up its docs. Ask it how to use or extend Pi.";

const SKILL_CONFLICTS_HEADING = "[Skill conflicts]";

// The dim attribute is how the header styles every hint segment (keys,
// descriptions, and separators); the logo glyphs use explicit colors.
const DIM_START = "\x1b[2m";

export function stripAnsi(line: string): string {
  return line.replace(ANSI_PATTERN, "");
}

/**
 * Reduce the header to its logo block: keep the first rendered line (logo
 * top + version) as-is, truncate the second line at its first dim-styled
 * segment (where the hints begin on the logo's bottom row), and drop every
 * further line (wrapped hints, "Press ctrl+o ...", the onboarding line, in
 * both the compact and the expanded layout). Terminals without the logo get
 * a plain "Pi vX" first line whose hint-only second line collapses away.
 * A second line with no dim styling at all is kept unchanged, so the cut is
 * idempotent and an unstyled logo row is never eaten.
 */
export function filterHeaderLines(lines: string[]): string[] {
  if (lines.length === 0) return lines;
  const kept = [lines[0]];
  const logoBottom = cutAtHints(lines[1] ?? "").trimEnd();
  if (stripAnsi(logoBottom).trim() !== "") kept.push(logoBottom);
  return kept;
}

function cutAtHints(line: string): string {
  // theme.fg("dim") emits an fg-set immediately before the dim attribute;
  // cut before the whole sequence, and drop a dangling SGR at the fallback
  // cut so no half-open style leaks into the kept logo row.
  const combined = line.indexOf("\x1b[39m\x1b[2m");
  if (combined !== -1) return line.slice(0, combined);
  const dim = line.indexOf(DIM_START);
  return dim === -1 ? line : line.slice(0, dim).replace(/\x1b\[[0-9;?]*m$/, "");
}

/**
 * Drop the "[Skill conflicts]" diagnostics block: its heading, its detail
 * lines, and the blank spacer line that follows it. The block ends at the
 * next bracketed heading ("[Prompt conflicts]", "[Extension issues]", ...) or
 * at the end of the output.
 */
export function filterSkillConflictLines(lines: string[]): string[] {
  const stripped = lines.map((line) => stripAnsi(line).trim());
  const start = stripped.findIndex((text) => text === SKILL_CONFLICTS_HEADING);
  if (start === -1) return lines;
  const isHeading = (text: string) => text.startsWith("[") && text.endsWith("]") && text.length > 2;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (stripped[i] !== "" && isHeading(stripped[i])) {
      end = i;
      break;
    }
  }
  // The dropped range [start, end) covers the heading, the detail lines,
  // and the spacer blank that follows the block.
  return [...lines.slice(0, start), ...lines.slice(end)];
}

export type Renderable = {
  render(width: number): string[];
  children?: Renderable[];
  requestRender?: () => void;
};

type TreeEntry = { component: Renderable; parent?: Renderable };

function walkTree(root: Renderable): TreeEntry[] {
  const entries: TreeEntry[] = [];
  const visit = (component: Renderable, parent: Renderable | undefined) => {
    entries.push({ component, parent });
    for (const child of component.children ?? []) visit(child, component);
  };
  visit(root, undefined);
  return entries;
}

function isLeaf(component: Renderable): boolean {
  return !component.children || component.children.length === 0;
}

function renderedText(component: Renderable, width: number): string {
  try {
    return component.render(width).map(stripAnsi).join(" ");
  } catch {
    return "";
  }
}

function isContainer(component: Renderable | undefined): component is Renderable {
  return !!component && typeof component.render === "function" && Array.isArray(component.children);
}

/**
 * The loaded-resources container renders directly after the header container
 * inside the document container; fall back to its structural position
 * (first tree child's second child) when the header itself is absent, e.g.
 * under quietStartup: true.
 */
function siblingAfterParentContainer(entries: TreeEntry[], entry: TreeEntry): Renderable | undefined {
  const headerContainer = entry.parent;
  if (!headerContainer) return undefined;
  const document = entries.find((candidate) => candidate.component === headerContainer)?.parent;
  if (!document) return undefined;
  const siblings = document.children ?? [];
  const index = siblings.indexOf(headerContainer);
  return isContainer(siblings[index + 1]) ? siblings[index + 1] : undefined;
}

function fallbackResourcesContainer(root: Renderable): Renderable | undefined {
  return isContainer(root.children?.[0]?.children?.[1]) ? root.children[0].children[1] : undefined;
}

export type StartupTargets = {
  header?: Renderable;
  loadedResources?: Renderable;
};

/**
 * Locate the built-in startup header (a leaf whose rendered text contains
 * the onboarding sentence) and the loaded-resources container that follows
 * it. Traversal is depth-first in mount order, so the header is usually
 * found before the chat transcript is ever rendered.
 */
export function findStartupTargets(root: Renderable, probeWidth = 120): StartupTargets {
  const entries = walkTree(root);
  const headerEntry = entries.find(
    (entry) => isLeaf(entry.component) && renderedText(entry.component, probeWidth).includes("Pi can explain"),
  );
  const header = headerEntry?.component;
  const loadedResources = headerEntry
    ? siblingAfterParentContainer(entries, headerEntry)
    : fallbackResourcesContainer(root);
  return { header, loadedResources };
}

const PATCH_MARKER = "__startupFilterPatch";

/**
 * Wrap a component's render() with a line filter. The marker on the instance
 * makes repeated patches (e.g. after /reload re-evaluates the extension)
 * idempotent. Filters must tolerate already-filtered input.
 */
export function patchComponentRender(
  component: Renderable,
  marker: string,
  filter: (lines: string[]) => string[],
): boolean {
  const existing = (component as Record<string, unknown>)[PATCH_MARKER];
  if (existing === marker) return false;
  (component as Record<string, unknown>)[PATCH_MARKER] = marker;
  const original = component.render.bind(component);
  component.render = (width: number) => filter(original(width));
  return true;
}
