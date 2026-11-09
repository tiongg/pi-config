import type { Theme } from '@earendil-works/pi-coding-agent';
import {
  type Component,
  getCapabilities,
  Image,
  truncateToWidth,
} from '@earendil-works/pi-tui';
import { describeImage, imageMarker, referencedImages } from './attachments.ts';
import type { PendingImage } from './vision.types.ts';

const THUMBNAIL_MAX_ROWS = 5;
const THUMBNAIL_MAX_COLUMNS = 40;
const MAX_THUMBNAILS = 2;

/**
 * One row per pending image still in the draft, plus a thumbnail for the last
 * MAX_THUMBNAILS of them when the terminal supports images.
 */
export class PendingImagesWidget implements Component {
  private readonly getEditorText: () => string;
  private readonly pending: ReadonlyMap<number, PendingImage>;
  private readonly theme: Theme;
  /** Image components keep their own render cache, so each image is decoded once. */
  private readonly thumbnails = new Map<number, Image>();

  constructor(
    getEditorText: () => string,
    pending: ReadonlyMap<number, PendingImage>,
    theme: Theme,
  ) {
    this.getEditorText = getEditorText;
    this.pending = pending;
    this.theme = theme;
  }

  render(width: number): string[] {
    for (const n of this.thumbnails.keys()) {
      if (!this.pending.has(n)) this.thumbnails.delete(n);
    }
    const visible = referencedImages(this.getEditorText(), this.pending);
    const showThumbnails = getCapabilities().images !== null;
    const firstThumbnail = visible.length - MAX_THUMBNAILS;
    const lines: string[] = [];
    visible.forEach((image, i) => {
      const row = ` ${this.theme.fg('accent', imageMarker(image.n))} ${this.theme.fg('dim', describeImage(image))}`;
      lines.push(truncateToWidth(row, width));
      if (showThumbnails && i >= firstThumbnail)
        lines.push(...this.thumbnail(image).render(width));
    });
    return lines;
  }

  invalidate(): void {
    for (const thumbnail of this.thumbnails.values()) thumbnail.invalidate();
  }

  private thumbnail(image: PendingImage): Image {
    let thumbnail = this.thumbnails.get(image.n);
    if (!thumbnail) {
      const dimensions =
        image.width !== undefined && image.height !== undefined
          ? { widthPx: image.width, heightPx: image.height }
          : undefined;
      thumbnail = new Image(
        image.data,
        image.mimeType,
        { fallbackColor: (text) => this.theme.fg('dim', text) },
        {
          maxWidthCells: THUMBNAIL_MAX_COLUMNS,
          maxHeightCells: THUMBNAIL_MAX_ROWS,
        },
        dimensions,
      );
      this.thumbnails.set(image.n, thumbnail);
    }
    return thumbnail;
  }
}
