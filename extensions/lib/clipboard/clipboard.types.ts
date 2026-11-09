export type ClipboardContent =
  | { kind: 'image'; data: Buffer; mimeType: string }
  | { kind: 'empty' }
  | { kind: 'unavailable'; reason: string };

/** Resolves with stdout; rejects with execFile's error (code "ENOENT" when missing, killed on timeout). */
export type CommandRunner = (
  command: string,
  args: string[],
) => Promise<Buffer>;

/** Filesystem checks behind WSL detection. */
export type WslProbe = { procVersion(): string; inDocker(): boolean };
