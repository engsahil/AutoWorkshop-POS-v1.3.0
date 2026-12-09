import { describe, it, expect } from 'vitest';
import {
  dashboardPeriods, zoneOffset, zonedAddDays, zonedDayRange, zonedEndOfDay, zonedISODate,
  zonedParts, zonedPreviousMonthStart, zonedStartOfDay, zonedStartOfMonth, zonedStartOfWeek
} from '../time';

const UTC_TS = Date.UTC(2026, 0, 15, 20, 30); // Thursday 15 Jan 2026, 20:30 UTC
const KARACHI = 'Asia/Karachi';
const PKT_EVENING = Date.UTC(2026, 0, 15, 20, 30); // 01:30 on 16 Jan in Karachi

describe('timezone boundaries', () => {
  it('finds local midnight and the end of the day in UTC', () => {
    expect(zonedStartOfDay(UTC_TS, 'UTC')).toBe(Date.UTC(2026, 0, 15));
    expect(zonedEndOfDay(UTC_TS, 'UTC')).toBe(Date.UTC(2026, 0, 16) - 1);
    expect(zonedStartOfDay(UTC_TS, '')).toBe(Date.UTC(2026, 0, 15));
  });

  it('uses the workshop timezone, not the browser clock', () => {
    expect(zonedStartOfDay(UTC_TS, KARACHI)).toBe(Date.UTC(2026, 0, 15, 19));
    expect(zonedISODate(UTC_TS, KARACHI)).toBe('2026-01-16');
    expect(zonedISODate(UTC_TS, 'UTC')).toBe('2026-01-15');
    expect(zonedParts(UTC_TS, KARACHI)).toMatchObject({ year: 2026, month: 1, day: 16, hour: 1, minute: 30 });
  });

  it('starts weeks on Monday', () => {
    expect(zonedStartOfWeek(UTC_TS, 'UTC')).toBe(Date.UTC(2026, 0, 12)); // Mon 12 Jan
    expect(zonedStartOfWeek(UTC_TS, KARACHI)).toBe(Date.UTC(2026, 0, 11, 19)); // Mon 12 Jan 00:00 PKT
    const sunday = Date.UTC(2026, 0, 18, 12);
    expect(zonedStartOfWeek(sunday, 'UTC')).toBe(Date.UTC(2026, 0, 12));
  });

  it('starts months and finds the previous month', () => {
    expect(zonedStartOfMonth(UTC_TS, 'UTC')).toBe(Date.UTC(2026, 0, 1));
    expect(zonedStartOfMonth(UTC_TS, KARACHI)).toBe(Date.UTC(2025, 11, 31, 19));
    expect(zonedPreviousMonthStart(UTC_TS, 'UTC')).toBe(Date.UTC(2025, 11, 1));
    expect(zonedPreviousMonthStart(UTC_TS, KARACHI)).toBe(Date.UTC(2025, 10, 30, 19));
    expect(zonedAddDays(UTC_TS, -5, 'UTC')).toBe(Date.UTC(2026, 0, 10));
  });

  it('resolves daylight-saving changes to the real local midnight', () => {
    // 8 March 2026, New York switches from EST to EDT at 02:00.
    const noon = Date.UTC(2026, 2, 8, 12);
    expect(zoneOffset(noon, 'America/New_York')).toBe(-4 * 3_600_000);
    expect(zonedStartOfDay(noon, 'America/New_York')).toBe(Date.UTC(2026, 2, 8, 5));
    expect(zonedStartOfDay(Date.UTC(2026, 2, 9, 12), 'America/New_York')).toBe(Date.UTC(2026, 2, 9, 4));
  });

  it('builds inclusive day ranges from ISO dates', () => {
    const range = zonedDayRange('2026-01-15', '2026-01-16', KARACHI);
    expect(range.from).toBe(Date.UTC(2026, 0, 14, 19));
    expect(range.to).toBe(Date.UTC(2026, 0, 16, 18, 59, 59, 999));
    expect(range.to - range.from).toBe(2 * 86_400_000 - 1);
  });

  it('returns the dashboard periods in zone order', () => {
    const p = dashboardPeriods(UTC_TS, KARACHI);
    expect(p.today.from).toBe(Date.UTC(2026, 0, 15, 19));
    expect(p.week.from).toBe(Date.UTC(2026, 0, 11, 19));
    expect(p.month.from).toBe(Date.UTC(2025, 11, 31, 19));
    expect(p.previousMonth.to).toBe(p.month.from - 1);
    expect(p.today.to).toBe(p.today.from + 86_400_000 - 1);
  });

  it('falls back to UTC for an unknown timezone instead of throwing', () => {
    expect(zonedStartOfDay(UTC_TS, 'Mars/Olympus')).toBe(Date.UTC(2026, 0, 15));
    expect(zonedParts(UTC_TS, 'not/a-zone').day).toBe(15);
  });
});
