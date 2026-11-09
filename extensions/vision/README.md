# vision

Paste clipboard images into the prompt. `ctrl+v` reads an image from the
clipboard and inserts an `[Image #n]` marker. On submit, every pending
image whose marker is still in the prompt is attached to the message, in
the order the markers appear. The markers stay in the text so the model can
tell the images apart.

- `index.ts` - wiring: the `ctrl+v` shortcut, the `input` handler, session reset.
- `attachments.ts` - pure marker, numbering and blocking logic (tested in `tests/vision.test.ts`).
- `widget.ts` - the pending-images widget above the editor.

## ctrl+v

| Clipboard  | Result                                                                                                                     |
| ---------- | -------------------------------------------------------------------------------------------------------------------------- |
| image      | pastes `[Image #n]` into the draft, preceded by a space when the draft ends in a non-space (pi exposes no cursor position) |
| no image   | info notice "No image in clipboard"                                                                                        |
| unreadable | warning with the reason, e.g. a missing `xclip`                                                                            |

Text paste is handled by your terminal and never reaches the extension:
the terminal pastes clipboard text itself and only sends pi a raw `ctrl+v`
when it has nothing it can paste, such as an image. In terminals where
`ctrl+v` is not the paste key (e.g. GNOME Terminal, or kitty on Linux),
`ctrl+v` always reaches pi, so use the terminal's paste key
(`ctrl+shift+v`) for text there.

Image numbers are unique per session: they continue after the highest
`[Image #n]` already in the session branch, so a resumed session does not
reuse a number. Deleting a marker from the draft drops that image from the
message; images whose marker is not sent stay pending until the session
ends.

While a draft holds markers, a widget above the editor lists them as
`[Image #1] png 1280x720 214 KB`. When the terminal supports inline images
(kitty or iTerm2 protocol), the last two also get a small thumbnail.

`keybindings.json` at the agent-dir root sets `app.clipboard.pasteImage` to
`[]`, so pi's built-in clipboard paste (`ctrl+v`, or `alt+v` on Windows and
WSL) no longer competes with this extension for the key. That has two
costs:

- On macOS, a file copied in Finder no longer pastes its path with
  `ctrl+v`; the built-in paste did that, this extension does not.
- Native Windows hosts are unsupported: the reader has no Windows backend,
  and the shared `keybindings.json` disables the built-in paste there too.

## Non-vision models

If the current model does not list `image` as an input, submitting a prompt
with a pending marker is refused with an error such as
`glm-4.6 cannot see images. Switch model or remove [Image #1]`, and the
draft is put back in the editor unless you have typed a new one since
(e.g. a submit queued during compaction). Switch model or delete the
marker and submit again.

Submitting while the agent is working (steer or follow-up) attaches images
the same way.

## Platform requirements

The clipboard is read on the machine that owns it
(`extensions/lib/clipboard/clipboard-reader.ts`):

- **macOS**: nothing to install (`osascript`).
- **WSL**: `powershell.exe` from Windows, reachable on `PATH`.
- **Linux**: `wl-clipboard` on Wayland, `xclip` on X11.

## Docker sandbox

The container has no clipboard. `pid` runs a host-side bridge for the
lifetime of the run and sets `PI_CLIPBOARD_BRIDGE`, so `ctrl+v` inside the
container reads the host clipboard. Requirements and opt-out are in
[container-setup/README.md](../../container-setup/README.md#clipboard-bridge-pasting-images).

## Debugging the paste key

Many terminals and IDEs bind `ctrl+v` themselves and send the clipboard
text (or nothing) instead of the key. To see what reaches pi, copy an
image, then run on the same machine:

```bash
node scripts/paste-probe.mjs
```

and press your paste key once. `"\x16"` or `"\x1b[118;5u"` means pi gets
`ctrl+v`; a `"\x1b[200~...\x1b[201~"` bracketed paste means the terminal
handled the key itself, so unbind it there. For example, Zed's terminal on
WSL sends the raw `\x16` and works.
