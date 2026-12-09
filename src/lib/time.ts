/**
 * Business-timezone day/week/month boundaries (v1.1.3).
 *
 * Records store epoch milliseconds. "Today", "this week" and "this month" must
 * follow the workshop's configured timezone (Settings → Business profile), not
 * the browser's clock, otherwise an evening sale in Karachi could land in
 * yesterday's report on a device set to UTC.
 *
 * The helpers compute the offset with Intl for the specific instant, then
 * re-check once so daylight-saving transitions resolve to the correct midnight.
 */
const DAY_MS = 86_400_000;

function safeZone(timeZone?: string): string {
  if (!timeZone) return 'UTC';
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone }).format(0);
    return timeZone;
  } catch {
    return 'UTC';
  }
}

interface ZonedParts { year: number; month: number; day: number; hour: number; minute: number; second: number }

export function zonedParts(ts: number, timeZone?: string): ZonedParts {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: safeZone(timeZone),
    hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  }).formatToParts(new Date(ts));
  const get = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour') === 24 ? 0 : get('hour'),
    minute: get('minute'),
    second: get('second')
  };
}

/** Offset (ms) between the zone wall clock and UTC at that instant. */
export function zoneOffset(ts: number, timeZone?: string): number {
  const p = zonedParts(ts, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ts / 1000) * 1000;
}

/** First millisecond of the wall-clock day containing `ts`. */
export function zonedStartOfDay(ts: number, timeZone?: string): number {
  const first = zoneOffset(ts, timeZone);
  let candidate = Math.floor((ts + first) / DAY_MS) * DAY_MS - first;
  const second = zoneOffset(candidate, timeZone);
  if (second !== first) candidate = Math.floor((ts + second) / DAY_MS) * DAY_MS - second;
  return candidate;
}

export function zonedEndOfDay(ts: number, timeZone?: string): number {
  return zonedStartOfDay(ts, timeZone) + DAY_MS - 1;
}

/** First millisecond of the calendar day, counting back `days`. */
export function zonedAddDays(ts: number, days: number, timeZone?: string): number {
  return zonedStartOfDay(ts + days * DAY_MS, timeZone);
}

/** Monday 00:00 of the week containing `ts` (consistent with analytics buckets). */
export function zonedStartOfWeek(ts: number, timeZone?: string): number {
  const dayStart = zonedStartOfDay(ts, timeZone);
  const weekday = new Date(dayStart + zoneOffset(dayStart, timeZone)).getUTCDay(); // 0 Sun
  const back = (weekday + 6) % 7;
  return zonedStartOfDay(dayStart - back * DAY_MS + 1000, timeZone);
}

export function zonedStartOfMonth(ts: number, timeZone?: string): number {
  const p = zonedParts(ts, timeZone);
  // Rebuild the wall-clock month start, then convert back to an instant.
  const fakeUtc = Date.UTC(p.year, p.month - 1, 1, 0, 0, 0);
  const offset = zoneOffset(ts, timeZone);
  const guess = fakeUtc - offset;
  const second = zoneOffset(guess, timeZone);
  return second === offset ? guess : fakeUtc - second;
}

export function zonedPreviousMonthStart(ts: number, timeZone?: string): number {
  const p = zonedParts(ts, timeZone);
  const fakeUtc = Date.UTC(p.year, p.month - 2, 1, 0, 0, 0);
  const offset = zoneOffset(ts, timeZone);
  const guess = fakeUtc - offset;
  const second = zoneOffset(guess, timeZone);
  return second === offset ? guess : fakeUtc - second;
}

/** Inclusive epoch bounds for a YYYY-MM-DD range in the business timezone. */
export function zonedDayRange(fromISO: string, toISO: string, timeZone?: string): { from: number; to: number } {
  const [fy, fm, fd] = fromISO.split('-').map(Number);
  const [ty, tm, td] = toISO.split('-').map(Number);
  const fromUtc = Date.UTC(fy, (fm || 1) - 1, fd || 1);
  const toUtc = Date.UTC(ty, (tm || 1) - 1, td || 1);
  const fromOffset = zoneOffset(fromUtc, timeZone);
  const start = fromUtc - fromOffset;
  const endOffset = zoneOffset(toUtc, timeZone);
  const endStart = toUtc - endOffset;
  const correctedEndOffset = zoneOffset(endStart, timeZone);
  const finalEndStart = toUtc - correctedEndOffset;
  return { from: zonedStartOfDay(start, timeZone), to: zonedStartOfDay(finalEndStart, timeZone) + DAY_MS - 1 };
}

export interface PeriodBounds { from: number; to: number }

/** The three dashboard windows, all in the business timezone. */
export function dashboardPeriods(now: number, timeZone?: string) {
  const todayStart = zonedStartOfDay(now, timeZone);
  const todayEnd = todayStart + DAY_MS - 1;
  const weekStart = zonedStartOfWeek(now, timeZone);
  const monthStart = zonedStartOfMonth(now, timeZone);
  return {
    today: { from: todayStart, to: todayEnd } as PeriodBounds,
    week: { from: weekStart, to: todayEnd } as PeriodBounds,
    month: { from: monthStart, to: todayEnd } as PeriodBounds,
    previousMonth: { from: zonedPreviousMonthStart(now, timeZone), to: monthStart - 1 } as PeriodBounds
  };
}

/** ISO date (YYYY-MM-DD) of an instant in the business timezone. */
export function zonedISODate(ts: number, timeZone?: string): string {
  const p = zonedParts(ts, timeZone);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}
