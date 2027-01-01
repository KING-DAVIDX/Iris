/**
 * Convert common Markdown (as LLMs emit it) to WhatsApp formatting.
 * WhatsApp: *bold* _italic_ ~strike~ ```mono``` — no **, no headings.
 * Code blocks/spans are preserved verbatim.
 */
export function toWhatsApp(text: string): string {
  const protectedParts: string[] = []
  const protect = (s: string): string => {
    protectedParts.push(s)
    return `\u0000${protectedParts.length - 1}\u0000`
  }
  let out = text
    // fenced code blocks (keep triple backticks + content untouched)
    .replace(/```[\s\S]*?(?:```|$)/g, (m) => protect(m))
    // inline code
    .replace(/`[^`\n]+`/g, (m) => protect(m))

  out = out
    // headings -> bold line
    .replace(/^#{1,6}\s+(.+?)\s*#*\s*$/gm, '*$1*')
    // links [label](url) -> label url (bare url if label is the url)
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) =>
      label.trim() === url ? url : `${label} ${url}`)
    // bold+italic ***x*** / ___x___
    .replace(/\*\*\*(.+?)\*\*\*/g, '*_$1_*')
    .replace(/___(.+?)___/g, '*_$1_*')
    // bold **x** / __x__ -> *x*
    .replace(/\*\*(.+?)\*\*/g, '*$1*')
    .replace(/__(.+?)__/g, '*$1*')
    // strikethrough ~~x~~ -> ~x~
    .replace(/~~(.+?)~~/g, '~$1~')

  return out.replace(/\u0000(\d+)\u0000/g, (_m, i: string) => protectedParts[Number(i)] ?? '')
}
