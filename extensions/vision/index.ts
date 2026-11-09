/**
 * vision - paste clipboard images with ctrl+v as `[Image #n]` markers and attach
 * them to the prompt on submit. Text paste is left to the terminal: pi only
 * sees a raw ctrl+v when the terminal could not paste.
 *
 * Inside the pid sandbox the clipboard is read through the host bridge
 * (PI_CLIPBOARD_BRIDGE); see container-setup/README.md.
 */

import type {
  ExtensionAPI,
  ExtensionContext,
} from '@earendil-works/pi-coding-agent';
import { getImageDimensions, type TUI } from '@earendil-works/pi-tui';
import { readClipboardContent } from '../lib/clipboard/clipboard.ts';
import {
  markerInsertion,
  nextImageNumber,
  referencedImages,
  toImageContent,
  visionBlockMessage,
} from './attachments.ts';
import type { PendingImage } from './vision.types.ts';
import { PendingImagesWidget } from './widget.ts';

const WIDGET_KEY = 'vision';

export default function visionExtension(pi: ExtensionAPI) {
  const pending = new Map<number, PendingImage>();
  let counter = 1;
  /** Captured from the widget factory: ctx.ui.pasteToEditor does not trigger a render. */
  let tui: TUI | undefined;

  const reset = (ctx: ExtensionContext, showWidget: boolean) => {
    pending.clear();
    counter = 1;
    tui = undefined;
    if (ctx.mode !== 'tui') return;
    if (!showWidget) {
      ctx.ui.setWidget(WIDGET_KEY, undefined);
      return;
    }
    const ui = ctx.ui;
    ui.setWidget(
      WIDGET_KEY,
      (widgetTui, theme) => {
        tui = widgetTui;
        return new PendingImagesWidget(
          () => ui.getEditorText(),
          pending,
          theme,
        );
      },
      { placement: 'aboveEditor' },
    );
  };

  pi.on('session_start', (_event, ctx) => reset(ctx, true));
  pi.on('session_shutdown', (_event, ctx) => reset(ctx, false));

  pi.registerShortcut('ctrl+v', {
    description: 'Paste a clipboard image as [Image #n]',
    handler: async (ctx) => {
      if (!ctx.hasUI) return;
      const content = await readClipboardContent();
      switch (content.kind) {
        case 'image': {
          const n = nextImageNumber(counter, ctx.sessionManager.getBranch());
          counter = n + 1;
          const data = content.data.toString('base64');
          const dimensions = getImageDimensions(data, content.mimeType);
          pending.set(n, {
            n,
            data,
            mimeType: content.mimeType,
            width: dimensions?.widthPx,
            height: dimensions?.heightPx,
            bytes: content.data.length,
          });
          ctx.ui.pasteToEditor(markerInsertion(ctx.ui.getEditorText(), n));
          break;
        }
        case 'empty':
          ctx.ui.notify('No image in clipboard', 'info');
          break;
        case 'unavailable':
          ctx.ui.notify(content.reason, 'warning');
          break;
      }
      tui?.requestRender();
    },
  });

  pi.on('input', (event, ctx) => {
    const attached = referencedImages(event.text, pending);
    if (attached.length === 0) return { action: 'continue' };

    const blocked = visionBlockMessage(ctx.model, attached);
    if (blocked) {
      ctx.ui.notify(blocked, 'error');
      if (event.source === 'interactive' && ctx.ui.getEditorText() === '') {
        ctx.ui.setEditorText(event.text);
      }
      return { action: 'handled' };
    }

    for (const image of attached) pending.delete(image.n);
    return {
      action: 'transform',
      text: event.text,
      images: [...(event.images ?? []), ...attached.map(toImageContent)],
    };
  });
}
