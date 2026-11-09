import type { ImageContent } from '@earendil-works/pi-ai';
import type {
  ExtensionContext,
  SessionEntry,
} from '@earendil-works/pi-coding-agent';
import type { PendingImage } from './vision.types.ts';

const MARKER_PATTERN = /\[Image #(\d+)\]/g;
const BYTES_PER_MB = 1024 * 1024;

export function imageMarker(n: number): string {
  return `[Image #${n}]`;
}

/** Marker numbers in order of first appearance, without duplicates. */
export function markerNumbers(text: string): number[] {
  const numbers = new Set<number>();
  for (const match of text.matchAll(MARKER_PATTERN))
    numbers.add(Number(match[1]));
  return [...numbers];
}

/** Pending images whose marker appears in `text`, in order of first appearance. */
export function referencedImages(
  text: string,
  pending: ReadonlyMap<number, PendingImage>,
): PendingImage[] {
  return markerNumbers(text).flatMap((n) => {
    const image = pending.get(n);
    return image ? [image] : [];
  });
}

/** Highest marker number in the user messages of a session branch, 0 when none. */
export function highestImageNumber(entries: readonly SessionEntry[]): number {
  let highest = 0;
  for (const entry of entries) {
    if (entry.type !== 'message' || entry.message.role !== 'user') continue;
    const { content } = entry.message;
    const texts =
      typeof content === 'string'
        ? [content]
        : content.flatMap((part) => (part.type === 'text' ? [part.text] : []));
    for (const text of texts) {
      for (const n of markerNumbers(text)) highest = Math.max(highest, n);
    }
  }
  return highest;
}

/** Next marker number: never reuses one from this run or from the session branch. */
export function nextImageNumber(
  counter: number,
  entries: readonly SessionEntry[],
): number {
  return Math.max(counter, highestImageNumber(entries) + 1);
}

/** Marker text to paste, with a separating space when the draft ends in a non-space. */
export function markerInsertion(editorText: string, n: number): string {
  const separator = editorText && !/\s$/.test(editorText) ? ' ' : '';
  return `${separator}${imageMarker(n)}`;
}

/** Error to show when the model cannot take the attached images, undefined when it can. */
export function visionBlockMessage(
  model: ExtensionContext['model'],
  images: readonly PendingImage[],
): string | undefined {
  if (model?.input.includes('image')) return undefined;
  const markers = images.map((image) => imageMarker(image.n)).join(', ');
  const reason = model
    ? `${model.id} cannot see images.`
    : 'No model selected.';
  return `${reason} Switch model or remove ${markers}`;
}

export function toImageContent(image: PendingImage): ImageContent {
  return { type: 'image', data: image.data, mimeType: image.mimeType };
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < BYTES_PER_MB) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / BYTES_PER_MB).toFixed(1)} MB`;
}

/** e.g. "png 1280x720 214 KB". */
export function describeImage(image: PendingImage): string {
  const format = image.mimeType.replace(/^image\//, '');
  const size =
    image.width !== undefined && image.height !== undefined
      ? ` ${image.width}x${image.height}`
      : '';
  return `${format}${size} ${formatSize(image.bytes)}`;
}
