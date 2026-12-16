/**
 * Monday boards are limited to 10,000 items (subitems included), so only recent
 * donations are kept there as subitems. Older ones stay in `transactions` and in
 * Total Donated. The archive-old-subitems job archives what leaves the window.
 */
const DISPLAY_MONTHS = Number(process.env.MONDAY_DISPLAY_MONTHS) || 18;

/** First donation date (YYYY-MM-DD) shown on Monday: the 1st of the month, 18 months back. */
export function displayCutoff(now: Date = new Date()): string {
  const [y, m] = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' }).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 - DISPLAY_MONTHS, 1)).toISOString().slice(0, 10);
}
