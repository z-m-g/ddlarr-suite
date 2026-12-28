/**
 * Parse a comma separated tag list (qBittorrent API format): trimmed, without blanks or duplicates
 */
export function parseTags(value: string | null | undefined): string[] {
  return [...new Set((value || '').split(',').map(t => t.trim()).filter(t => t))];
}
