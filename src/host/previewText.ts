/** Detects provider/protocol error dumps that should never be shown as conversation previews. */
export function isErrorPreviewNoise(text: string): boolean {
  const trimmed = text.trim()
  return /^(?:Request Error\b|Error:\s|All compatible model protocols failed|HTTP [45]\d\d\b)/i.test(trimmed)
}

/**
 * Cleans `<think>` blocks, fenced code, markdown bold/headers, and table pipes
 * into a calm, single-line plain-text preview.
 */
export function cleanPreviewSnippet(raw: string, maxChars = 240): string {
  if (!raw) return ''
  const stripped = raw
    .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, ' ')
    .replace(/<think(?:ing)?>[\s\S]*$/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' [code] ')
    .replace(/^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*(?::?-{2,}:?\s*\|?)?\s*$/gm, ' ')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__|~~)/g, '')
    .replace(/^[#>*\-\s]+/gm, '')
    .replace(/\s*\|\s*/g, ' · ')
    .replace(/(?:·\s*){2,}/g, '· ')
    .replace(/^\s*·\s*|\s*·\s*$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!stripped || isErrorPreviewNoise(stripped)) return ''
  return stripped.length > maxChars ? `${stripped.slice(0, maxChars - 1)}…` : stripped
}
