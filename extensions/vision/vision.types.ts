/** A clipboard image pasted as an `[Image #n]` marker, waiting to be sent. */
export type PendingImage = {
  n: number;
  /** Base64 image bytes. */
  data: string;
  mimeType: string;
  width?: number;
  height?: number;
  bytes: number;
};
