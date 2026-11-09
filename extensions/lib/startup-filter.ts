/**
 * Startup UI filters applied by wrapping render() of built-in components,
 * located by walking the TUI tree and matching rendered text. No pi
 * internals are imported, so a pi wording change degrades to a no-op.
 */

const ANSI_PATTERN =
  /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

export const ONBOARDING_SENTENCE =
  'Pi can explain its own features and look up its docs. Ask it how to use or extend Pi.';

const SKILL_CONFLICTS_HEADING = '[Skill conflicts]';

// The dim attribute is how the header styles every hint segment (keys,
// descriptions, and separators); the logo glyphs use explicit colors.
const DIM_START = '\x1b[2m';

export function stripAnsi(line: string): string {
  return line.replace(ANSI_PATTERN, '');
}

/**
 * Keep line 1 (logo top + version), cut line 2 at its first dim segment
 * (where hints begin), drop the rest. A line 2 without dim styling is kept
 * whole, so the cut is idempotent and an unstyled logo row survives.
 */
export function filterHeaderLines(lines: string[]): string[] {
  if (lines.length === 0) return lines;
  const kept = [lines[0]];
  const logoBottom = cutAtHints(lines[1] ?? '').trimEnd();
  if (stripAnsi(logoBottom).trim() !== '') kept.push(logoBottom);
  return kept;
}

function cutAtHints(line: string): string {
  // theme.fg("dim") emits an fg-set immediately before the dim attribute;
  // cut before the whole sequence, and drop a dangling SGR at the fallback
  // cut so no half-open style leaks into the kept logo row.
  const combined = line.indexOf('\x1b[39m\x1b[2m');
  if (combined !== -1) return line.slice(0, combined);
  const dim = line.indexOf(DIM_START);
  return dim === -1 ? line : line.slice(0, dim).replace(/\x1b\[[0-9;?]*m$/, '');
}

/** The block (heading, details, trailing blank spacer) ends at the next bracketed heading or end of output. */
export function filterSkillConflictLines(lines: string[]): string[] {
  const stripped = lines.map((line) => stripAnsi(line).trim());
  const start = stripped.findIndex((text) => text === SKILL_CONFLICTS_HEADING);
  if (start === -1) return lines;
  const isHeading = (text: string) =>
    text.startsWith('[') && text.endsWith(']') && text.length > 2;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (stripped[i] !== '' && isHeading(stripped[i])) {
      end = i;
      break;
    }
  }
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
    return component.render(width).map(stripAnsi).join(' ');
  } catch {
    return '';
  }
}

function isContainer(
  component: Renderable | undefined,
): component is Renderable {
  return (
    !!component &&
    typeof component.render === 'function' &&
    Array.isArray(component.children)
  );
}

/**
 * The loaded-resources container renders directly after the header container
 * inside the document container; fall back to its structural position
 * (first tree child's second child) when the header itself is absent, e.g.
 * under quietStartup: true.
 */
function siblingAfterParentContainer(
  entries: TreeEntry[],
  entry: TreeEntry,
): Renderable | undefined {
  const headerContainer = entry.parent;
  if (!headerContainer) return undefined;
  const document = entries.find(
    (candidate) => candidate.component === headerContainer,
  )?.parent;
  if (!document) return undefined;
  const siblings = document.children ?? [];
  const index = siblings.indexOf(headerContainer);
  return isContainer(siblings[index + 1]) ? siblings[index + 1] : undefined;
}

function fallbackResourcesContainer(root: Renderable): Renderable | undefined {
  return isContainer(root.children?.[0]?.children?.[1])
    ? root.children[0].children[1]
    : undefined;
}

export type StartupTargets = {
  header?: Renderable;
  loadedResources?: Renderable;
};

/** Depth-first in mount order, so the header is found before the chat transcript is rendered. */
export function findStartupTargets(
  root: Renderable,
  probeWidth = 120,
): StartupTargets {
  const entries = walkTree(root);
  const headerEntry = entries.find(
    (entry) =>
      isLeaf(entry.component) &&
      renderedText(entry.component, probeWidth).includes('Pi can explain'),
  );
  const header = headerEntry?.component;
  const loadedResources = headerEntry
    ? siblingAfterParentContainer(entries, headerEntry)
    : fallbackResourcesContainer(root);
  return { header, loadedResources };
}

const PATCH_MARKER = '__startupFilterPatch';

/**
 * The instance marker makes repeated patches (e.g. after /reload)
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
