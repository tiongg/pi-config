import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  resetCapabilitiesCache,
  setCapabilities,
} from '@earendil-works/pi-tui';
import { serveClipboard } from '../extensions/lib/clipboard/clipboard-bridge.ts';
import type { ClipboardContent } from '../extensions/lib/clipboard/clipboard.types.ts';
import {
  describeImage,
  highestImageNumber,
  markerInsertion,
  markerNumbers,
  nextImageNumber,
  referencedImages,
  visionBlockMessage,
} from '../extensions/vision/attachments.ts';
import visionExtension from '../extensions/vision/index.ts';
import type { PendingImage } from '../extensions/vision/vision.types.ts';
import { PendingImagesWidget } from '../extensions/vision/widget.ts';
import { createPiStub, plainTheme } from './helpers.ts';

const ONE_PIXEL_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

const image = (n: number): PendingImage => ({
  n,
  data: `data-${n}`,
  mimeType: 'image/png',
  bytes: 10,
});
const pendingOf = (...numbers: number[]) =>
  new Map(numbers.map((n) => [n, image(n)]));

const userEntry = (content: unknown) =>
  ({ type: 'message', message: { role: 'user', content } }) as any;
const assistantEntry = (text: string) =>
  ({
    type: 'message',
    message: { role: 'assistant', content: [{ type: 'text', text }] },
  }) as any;

const visionModel = { id: 'vision-model', input: ['text', 'image'] } as any;
const textModel = { id: 'text-model', input: ['text'] } as any;

describe('markerNumbers', () => {
  it('returns numbers in order of first appearance without duplicates', () => {
    assert.deepEqual(
      markerNumbers(
        '[Image #3] then [Image #1] and [Image #3] again [Image #12]',
      ),
      [3, 1, 12],
    );
  });

  it('ignores malformed markers', () => {
    assert.deepEqual(
      markerNumbers('[Image #] [image #1] [Image 2] Image #4 [Image #x]'),
      [],
    );
  });
});

describe('referencedImages', () => {
  it('orders attachments by marker appearance, not paste order', () => {
    const attached = referencedImages(
      'compare [Image #2] with [Image #1]',
      pendingOf(1, 2),
    );
    assert.deepEqual(
      attached.map((i) => i.n),
      [2, 1],
    );
  });

  it('drops pending images whose marker was deleted', () => {
    const attached = referencedImages('only [Image #2]', pendingOf(1, 2, 3));
    assert.deepEqual(
      attached.map((i) => i.n),
      [2],
    );
  });

  it('ignores markers with no pending image', () => {
    assert.deepEqual(
      referencedImages('[Image #9] [Image #1]', pendingOf(1)).map((i) => i.n),
      [1],
    );
  });
});

describe('image numbering', () => {
  const branch = [
    { type: 'model_change' },
    userEntry('first [Image #2]'),
    userEntry([
      { type: 'text', text: 'see [Image #5]' },
      { type: 'image', data: 'x', mimeType: 'image/png' },
    ]),
    assistantEntry('I cannot find [Image #40]'),
  ] as any;

  it('finds the highest marker in user messages only', () => {
    assert.equal(highestImageNumber(branch), 5);
    assert.equal(highestImageNumber([]), 0);
  });

  it('continues after the branch history so resumed sessions do not collide', () => {
    assert.equal(nextImageNumber(1, branch), 6);
    assert.equal(nextImageNumber(8, branch), 8);
    assert.equal(nextImageNumber(1, []), 1);
  });
});

describe('markerInsertion', () => {
  it('adds a separating space only after a non-space', () => {
    assert.equal(markerInsertion('', 1), '[Image #1]');
    assert.equal(markerInsertion('look at', 1), ' [Image #1]');
    assert.equal(markerInsertion('[Image #1]', 2), ' [Image #2]');
    assert.equal(markerInsertion('look at ', 1), '[Image #1]');
    assert.equal(markerInsertion('line\n', 1), '[Image #1]');
  });
});

describe('visionBlockMessage', () => {
  it('allows models that take image input', () => {
    assert.equal(visionBlockMessage(visionModel, [image(1)]), undefined);
  });

  it('blocks text-only models and names the markers', () => {
    assert.equal(
      visionBlockMessage(textModel, [image(2), image(1)]),
      'text-model cannot see images. Switch model or remove [Image #2], [Image #1]',
    );
  });

  it('blocks when no model is selected', () => {
    assert.equal(
      visionBlockMessage(undefined, [image(1)]),
      'No model selected. Switch model or remove [Image #1]',
    );
  });
});

describe('describeImage', () => {
  it('shows format, dimensions and size', () => {
    assert.equal(
      describeImage({
        n: 1,
        data: '',
        mimeType: 'image/png',
        width: 1280,
        height: 720,
        bytes: 219_136,
      }),
      'png 1280x720 214 KB',
    );
    assert.equal(
      describeImage({ n: 1, data: '', mimeType: 'image/jpeg', bytes: 512 }),
      'jpeg 512 B',
    );
    assert.equal(
      describeImage({
        n: 1,
        data: '',
        mimeType: 'image/gif',
        bytes: 3 * 1024 * 1024,
      }),
      'gif 3.0 MB',
    );
  });
});

describe('PendingImagesWidget', () => {
  after(() => resetCapabilitiesCache());

  const pending = new Map<number, PendingImage>([
    [
      1,
      {
        n: 1,
        data: ONE_PIXEL_PNG,
        mimeType: 'image/png',
        width: 1,
        height: 1,
        bytes: 70,
      },
    ],
    [
      2,
      {
        n: 2,
        data: ONE_PIXEL_PNG,
        mimeType: 'image/png',
        width: 1,
        height: 1,
        bytes: 70,
      },
    ],
  ]);

  it('lists only images whose marker is in the draft, and nothing otherwise', () => {
    setCapabilities({ images: null, trueColor: false, hyperlinks: false });
    let draft = '';
    const widget = new PendingImagesWidget(() => draft, pending, plainTheme);
    assert.deepEqual(widget.render(80), []);
    draft = '[Image #2] vs [Image #1]';
    assert.deepEqual(widget.render(80), [
      ' [Image #2] png 1x1 70 B',
      ' [Image #1] png 1x1 70 B',
    ]);
  });

  it('adds a thumbnail when the terminal shows images, reusing the rendered lines', () => {
    setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: false });
    const widget = new PendingImagesWidget(
      () => '[Image #1]',
      pending,
      plainTheme,
    );
    const first = widget.render(80);
    assert.equal(first[0], ' [Image #1] png 1x1 70 B');
    assert.ok(first.length > 1 && first.length <= 6);
    assert.ok(first[1].startsWith('\x1b_G'));
    assert.deepEqual(widget.render(80), first);
  });
});

describe('vision extension', () => {
  const clipboard: ClipboardContent[] = [];
  let server: { close(): void };
  let previousBridge: string | undefined;

  before(() => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-vision-'));
    server = serveClipboard(
      dir,
      async () => clipboard.shift() ?? { kind: 'empty' },
      () => {},
    );
    previousBridge = process.env.PI_CLIPBOARD_BRIDGE;
    process.env.PI_CLIPBOARD_BRIDGE = dir;
  });

  after(() => {
    server.close();
    resetCapabilitiesCache();
    if (previousBridge === undefined) delete process.env.PI_CLIPBOARD_BRIDGE;
    else process.env.PI_CLIPBOARD_BRIDGE = previousBridge;
  });

  function setup(model: unknown, branch: unknown[] = [], mode = 'rpc') {
    const stub = createPiStub();
    visionExtension(stub.pi);
    const state = {
      editor: '',
      notes: [] as Array<[string, string]>,
      widget: undefined as PendingImagesWidget | undefined,
      renders: 0,
    };
    const tui = { requestRender: () => void state.renders++ };
    const ctx = {
      hasUI: true,
      mode,
      model,
      sessionManager: { getBranch: () => branch },
      ui: {
        pasteToEditor: (text: string) => void (state.editor += text),
        getEditorText: () => state.editor,
        setEditorText: (text: string) => void (state.editor = text),
        notify: (message: string, type: string) =>
          void state.notes.push([type, message]),
        setWidget: (_key: string, factory: any) =>
          void (state.widget = factory?.(tui, plainTheme)),
      },
    };
    const paste = (content: ClipboardContent) => {
      clipboard.push(content);
      return stub.shortcuts.get('ctrl+v').handler(ctx);
    };
    const submit = async (text: string, images?: unknown[]) => {
      const [result] = await stub.dispatch(
        'input',
        { type: 'input', text, images, source: 'interactive' },
        ctx,
      );
      return result;
    };
    return { stub, ctx, state, paste, submit };
  }

  const pngClipboard = (): ClipboardContent => ({
    kind: 'image',
    data: Buffer.from(ONE_PIXEL_PNG, 'base64'),
    mimeType: 'image/png',
  });

  it('pastes an image marker numbered after the session history and attaches it on submit', async () => {
    const { state, paste, submit } = setup(visionModel, [
      userEntry('old [Image #3]'),
    ]);
    state.editor = 'look at';
    await paste(pngClipboard());
    assert.equal(state.editor, 'look at [Image #4]');

    const existing = {
      type: 'image',
      data: 'dropped-file',
      mimeType: 'image/jpeg',
    };
    const result = await submit(state.editor, [existing]);
    assert.deepEqual(result, {
      action: 'transform',
      text: 'look at [Image #4]',
      images: [
        existing,
        { type: 'image', data: ONE_PIXEL_PNG, mimeType: 'image/png' },
      ],
    });
    assert.deepEqual(await submit('again [Image #4]'), { action: 'continue' });
  });

  it('notifies when the clipboard holds no image or is unreadable', async () => {
    const { state, paste } = setup(visionModel);
    await paste({ kind: 'empty' });
    await paste({
      kind: 'unavailable',
      reason: 'install xclip or wl-clipboard',
    });
    assert.equal(state.editor, '');
    assert.deepEqual(state.notes, [
      ['info', 'No image in clipboard'],
      ['warning', 'install xclip or wl-clipboard'],
    ]);
  });

  it('blocks non-vision models, restores the draft and keeps the image pending', async () => {
    const { ctx, state, paste, submit } = setup(textModel);
    await paste(pngClipboard());
    const draft = state.editor;
    state.editor = '';

    assert.deepEqual(await submit(draft), { action: 'handled' });
    assert.equal(state.editor, draft);
    assert.deepEqual(state.notes, [
      [
        'error',
        'text-model cannot see images. Switch model or remove [Image #1]',
      ],
    ]);

    ctx.model = visionModel;
    const result = await submit(draft);
    assert.equal(result.action, 'transform');
    assert.equal(result.images.length, 1);
  });

  it('does not overwrite a newer draft when blocking a queued submit', async () => {
    const { state, paste, submit } = setup(textModel);
    await paste(pngClipboard());
    const queued = state.editor;
    state.editor = 'typed since';

    assert.deepEqual(await submit(queued), { action: 'handled' });
    assert.equal(state.editor, 'typed since');
    assert.deepEqual(state.notes, [
      [
        'error',
        'text-model cannot see images. Switch model or remove [Image #1]',
      ],
    ]);
  });

  it('renders the pending-images widget in tui mode, with thumbnails for the last two only', async () => {
    setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: false });
    const { stub, ctx, state, paste } = setup(visionModel, [], 'tui');
    await stub.dispatch('session_start', { type: 'session_start' }, ctx);
    const widget = state.widget;
    assert.ok(widget);
    assert.deepEqual(widget.render(80), []);

    await paste(pngClipboard());
    await paste(pngClipboard());
    await paste(pngClipboard());
    assert.equal(state.editor, '[Image #1] [Image #2] [Image #3]');
    assert.equal(state.renders, 3);

    const lines = widget.render(80);
    const rows = lines.filter((line) => line.startsWith(' [Image #'));
    assert.deepEqual(rows, [
      ' [Image #1] png 1x1 70 B',
      ' [Image #2] png 1x1 70 B',
      ' [Image #3] png 1x1 70 B',
    ]);
    assert.deepEqual(lines.slice(0, 2), rows.slice(0, 2));
    assert.equal(lines.filter((line) => line.startsWith('\x1b_G')).length, 2);

    await stub.dispatch('session_shutdown', { type: 'session_shutdown' }, ctx);
    assert.equal(state.widget, undefined);
  });

  it('forgets pending images on session start', async () => {
    const { stub, ctx, paste, submit } = setup(visionModel);
    await paste(pngClipboard());
    await stub.dispatch('session_start', { type: 'session_start' }, ctx);
    assert.deepEqual(await submit('[Image #1]'), { action: 'continue' });
  });
});
