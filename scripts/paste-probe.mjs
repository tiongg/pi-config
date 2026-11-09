#!/usr/bin/env node
// paste-probe - show the raw bytes a terminal sends when you press your paste key.
//
// Usage: copy an IMAGE to the clipboard, run `node scripts/paste-probe.mjs [seconds]`,
// then press ctrl+v (or cmd+v) once. Run it from the file, not by pasting a command,
// or that paste replaces the image on the clipboard.
//
// Reading the output:
//   "\x16"                          raw ctrl+v reached the app
//   "\x1b[118;5u"                   ctrl+v as a CSI-u (kitty keyboard) sequence
//   "\x1b[200~\x1b[201~"            empty bracketed paste (terminal pasted "nothing")
//   "\x1b[200~...\x1b[201~"         terminal pasted clipboard text (e.g. a file path)
//   (no bytes)                      terminal/IDE swallowed the key entirely

const seconds = Number(process.argv[2] ?? 5);

if (!process.stdin.isTTY) {
  console.error('paste-probe: stdin must be a terminal');
  process.exit(1);
}

const chunks = [];
const finish = () => {
  process.stdout.write('\x1b[?2004l');
  process.stdin.setRawMode(false);
  const data = Buffer.concat(chunks);
  console.log(
    data.length === 0 ? '(no bytes)' : JSON.stringify(data.toString('latin1')),
  );
  console.log(`${data.length} bytes`);
  process.exit(0);
};

console.log(`Press ctrl+v within ${seconds}s...`);
process.stdout.write('\x1b[?2004h');
process.stdin.setRawMode(true);
process.stdin.on('data', (chunk) => {
  chunks.push(chunk);
  if (chunk.includes(0x03)) finish();
});
setTimeout(finish, seconds * 1000);
