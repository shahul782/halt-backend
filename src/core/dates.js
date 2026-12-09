/** Calendar helpers. Bookings are whole days: [startDate, endDate), end exclusive. */
const DAY = 86_400_000;

export const toUtcMs = (d) => Date.parse(`${d}T00:00:00Z`);
export const daysBetween = (start, end) => Math.round((toUtcMs(end) - toUtcMs(start)) / DAY);

export function addDays(d, n) {
  return new Date(toUtcMs(d) + n * DAY).toISOString().slice(0, 10);
}

/** Every date in [start, end). */
export function eachDay(start, end) {
  const out = [];
  for (let d = start; d < end; d = addDays(d, 1)) out.push(d);
  return out;
}

/** 0 = Sunday ... 6 = Saturday, for a calendar date. */
export const weekday = (d) => new Date(`${d}T00:00:00Z`).getUTCDay();

/** Today in Asia/Kolkata as YYYY-MM-DD. */
export const todayIST = (now = new Date()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
