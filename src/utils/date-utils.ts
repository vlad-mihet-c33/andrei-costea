import { DateTime } from "luxon";
import type { BlackoutWindow, OperatingHours } from "../reflow/types.js";

// All dates are handled in UTC throughout this module.

/**
 * Returns true if the given UTC DateTime falls within any of the channel's
 * operating hour windows for that day of week.
 *
 * Note: endHour is exclusive (e.g. startHour=8, endHour=16 means 08:00–16:00).
 */
export function isWithinOperatingHours(
  date: DateTime,
  operatingHours: OperatingHours[]
): boolean {
  const utc = date.toUTC();
  const dayOfWeek = utc.weekday % 7; // Luxon: Mon=1..Sun=7 → convert to 0=Sun..6=Sat
  const hour = utc.hour;
  const minute = utc.minute;

  return operatingHours.some(
    (w) =>
      w.dayOfWeek === dayOfWeek &&
      (hour > w.startHour || (hour === w.startHour && minute >= 0)) &&
      hour < w.endHour
  );
}

/**
 * Returns true if the given UTC DateTime falls inside a blackout window.
 */
export function isDuringBlackout(
  date: DateTime,
  blackoutWindows: BlackoutWindow[]
): boolean {
  const utc = date.toUTC();
  return blackoutWindows.some((bw) => {
    const start = DateTime.fromISO(bw.startDate, { zone: "utc" });
    const end = DateTime.fromISO(bw.endDate, { zone: "utc" });
    return utc >= start && utc < end;
  });
}

/**
 * Given a moment that is outside operating hours (or inside a blackout),
 * returns the next DateTime when processing can resume.
 *
 * Searches up to 14 days ahead — if nothing is found it throws, which
 * surfaces impossible-schedule situations early.
 */
export function nextOperatingWindowStart(
  date: DateTime,
  operatingHours: OperatingHours[],
  blackoutWindows: BlackoutWindow[] = []
): DateTime {
  // Step forward in 1-minute increments until we land in a valid slot.
  // @upgrade: replace minute-stepping with a smarter jump to the next
  //           window boundary for better performance on large schedules.
  let cursor = date.toUTC();
  const limit = cursor.plus({ days: 14 });

  while (cursor < limit) {
    if (
      isWithinOperatingHours(cursor, operatingHours) &&
      !isDuringBlackout(cursor, blackoutWindows)
    ) {
      return cursor;
    }
    cursor = cursor.plus({ minutes: 1 });
  }

  throw new Error(
    `No available operating window found within 14 days of ${date.toISO()}`
  );
}

/**
 * Core scheduling helper.
 *
 * Given a start date and a required duration (in minutes), calculates the
 * actual end DateTime by advancing the clock only during valid operating time —
 * pausing when outside operating hours or during blackout windows and resuming
 * at the next valid moment.
 *
 * Example: 120-min task, starts Mon 15:00, channel hours 08:00–16:00
 *   → processes 60 min Mon (15:00–16:00)
 *   → pauses overnight
 *   → resumes Tue 08:00, processes remaining 60 min
 *   → ends Tue 09:00
 */
export function calculateEndDate(
  startDate: string,
  durationMinutes: number,
  operatingHours: OperatingHours[],
  blackoutWindows: BlackoutWindow[] = []
): DateTime {
  let cursor = DateTime.fromISO(startDate, { zone: "utc" });
  let remainingMinutes = durationMinutes;

  // If we're not starting in a valid window, jump to the next one first.
  if (
    !isWithinOperatingHours(cursor, operatingHours) ||
    isDuringBlackout(cursor, blackoutWindows)
  ) {
    cursor = nextOperatingWindowStart(cursor, operatingHours, blackoutWindows);
  }

  // @upgrade: replace minute-stepping with interval arithmetic for O(windows)
  //           complexity instead of O(durationMinutes). Safe for now given
  //           typical settlement task durations (< 1 day).
  while (remainingMinutes > 0) {
    const next = cursor.plus({ minutes: 1 });

    if (
      isWithinOperatingHours(cursor, operatingHours) &&
      !isDuringBlackout(cursor, blackoutWindows)
    ) {
      remainingMinutes -= 1;
    }

    if (remainingMinutes > 0) {
      // If the next minute is invalid, jump straight to the next valid window
      // to avoid iterating through long off-hours gaps minute by minute.
      if (
        !isWithinOperatingHours(next, operatingHours) ||
        isDuringBlackout(next, blackoutWindows)
      ) {
        cursor = nextOperatingWindowStart(next, operatingHours, blackoutWindows);
      } else {
        cursor = next;
      }
    } else {
      cursor = next;
    }
  }

  return cursor.toUTC();
}

/** Convenience: parse an ISO string to a UTC DateTime */
export function parseUTC(iso: string): DateTime {
  return DateTime.fromISO(iso, { zone: "utc" });
}

/** Convenience: difference in minutes between two DateTimes (b - a) */
export function diffMinutes(a: DateTime, b: DateTime): number {
  return b.diff(a, "minutes").minutes;
}

/**
 * Counts how many minutes in [windowStart, windowEnd) are valid operating time
 * (inside operating hours and not inside a blackout window).
 *
 * Used for channel utilization calculations.
 */
export function operatingMinutesInWindow(
  windowStart: DateTime,
  windowEnd: DateTime,
  operatingHours: OperatingHours[],
  blackoutWindows: BlackoutWindow[] = []
): number {
  let count = 0;
  let cursor = windowStart.toUTC();
  const end = windowEnd.toUTC();

  while (cursor < end) {
    if (
      isWithinOperatingHours(cursor, operatingHours) &&
      !isDuringBlackout(cursor, blackoutWindows)
    ) {
      count++;
    }
    cursor = cursor.plus({ minutes: 1 });
  }
  return count;
}
