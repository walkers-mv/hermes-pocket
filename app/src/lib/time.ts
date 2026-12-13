/** "now", "5m", "3h", "Tue", "Oct 4" from epoch seconds. */
export function relativeTime(epochSeconds: number | null, now = Date.now()): string {
  if (!epochSeconds) return '';
  const ms = epochSeconds * 1000;
  const diff = Math.max(0, now - ms) / 1000;
  if (diff < 60) return 'now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  const d = new Date(ms);
  if (diff < 6 * 86400) return d.toLocaleDateString(undefined, { weekday: 'short' });
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}
