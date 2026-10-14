/**
 * Markdown-lite rendering for Telegram HTML: fenced code blocks, inline
 * code, bold, headings, and links; everything else passes through escaped.
 * `markdownChunks()` returns tag-balanced pieces, each within `max` chars,
 * so long agent replies survive the Telegram message-length limit.
 */

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Split an HTML message into chunks of at most `max` chars, preferring
 * newline boundaries. Hard cuts back off over HTML entities and tags so a
 * chunk never ends with a half-written `&amp;` or `<blockquote`.
 */
export function splitHtml(html: string, max: number): string[] {
  if (html.length <= max) return [html];
  const chunks: string[] = [];
  let rest = html;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut < max / 2) cut = max;
    const entityStart = rest.lastIndexOf("&", cut);
    if (
      entityStart !== -1 &&
      cut - entityStart <= 10 &&
      !rest.slice(entityStart, cut).includes(";")
    ) {
      cut = entityStart;
    } else {
      const tagStart = rest.lastIndexOf("<", cut);
      if (
        tagStart !== -1 &&
        cut - tagStart <= 64 &&
        !rest.slice(tagStart, cut).includes(">")
      ) {
        cut = tagStart;
      }
    }
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, "");
  }
  if (rest) chunks.push(rest);
  return chunks;
}

const CODE_PLACEHOLDER = "\x00";

/** Inline markdown (code/bold/headings/links) over raw markdown text. */
function renderInline(md: string): string {
  const codes: string[] = [];
  let text = escapeHtml(md);
  text = text.replace(/`([^`\n]+)`/g, (_match, code: string) => {
    codes.push(`<code>${code}</code>`);
    return `${CODE_PLACEHOLDER}${codes.length - 1}${CODE_PLACEHOLDER}`;
  });
  text = text
    .replace(/^#{1,6} +([^\n]+)/gm, "<b>$1</b>")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>')
    .replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>");
  return text.replace(
    /\x00(\d+)\x00/g,
    (_match, index: string) => codes[Number(index)] ?? "",
  );
}

type Block = { kind: "pre"; content: string } | { kind: "text"; html: string };

/** Fence-aware split: odd segments (between ``` pairs) are code blocks. */
function parseBlocks(md: string): Block[] {
  const blocks: Block[] = [];
  const parts = md.split("```");
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (i % 2 === 1) {
      const newline = part.indexOf("\n");
      const firstLine = newline === -1 ? part : part.slice(0, newline);
      const body =
        newline !== -1 && /^\w+$/.test(firstLine.trim())
          ? part.slice(newline + 1)
          : part;
      if (body.trim()) {
        blocks.push({
          kind: "pre",
          content: escapeHtml(body.replace(/\n$/, "")),
        });
      }
    } else if (part.trim()) {
      blocks.push({ kind: "text", html: renderInline(part.trim()) });
    }
  }
  return blocks;
}

const PRE_OVERHEAD = "<pre><code>".length + "</code></pre>".length;

function renderPre(content: string): string {
  return `<pre><code>${content}</code></pre>`;
}

/**
 * Render markdown as tag-balanced HTML chunks of at most `max` chars.
 * Oversized code fences split across multiple <pre> blocks instead of
 * producing unbalanced tags Telegram would reject.
 */
export function markdownChunks(md: string, max: number): string[] {
  const chunks: string[] = [];
  let current = "";
  const pushPiece = (html: string): void => {
    if (!html) return;
    if (!current) current = html;
    else if (current.length + 1 + html.length <= max) current += `\n${html}`;
    else {
      chunks.push(current);
      current = html;
    }
  };

  for (const block of parseBlocks(md)) {
    if (block.kind === "text") {
      for (const piece of splitHtml(block.html, max)) pushPiece(piece);
      continue;
    }
    if (renderPre(block.content).length <= max) {
      pushPiece(renderPre(block.content));
      continue;
    }
    const limit = max - PRE_OVERHEAD;
    let carried = "";
    for (const line of block.content.split("\n")) {
      for (const segment of splitHtml(line, limit)) {
        if (carried && carried.length + 1 + segment.length > limit) {
          pushPiece(renderPre(carried));
          carried = "";
        }
        carried = carried ? `${carried}\n${segment}` : segment;
      }
    }
    pushPiece(renderPre(carried));
  }
  if (current) chunks.push(current);
  return chunks;
}
