export type ClipboardContent =
  | { kind: "image"; data: Buffer; mimeType: string }
  | { kind: "empty" }
  | { kind: "unavailable"; reason: string };
