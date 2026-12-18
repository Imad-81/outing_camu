'use strict';

const DAY_NAMES = [
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
];

const SHORT_DAY_LABELS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

const DAY_INDEX = {
  monday: 0, mon: 0,
  tuesday: 1, tue: 1, tues: 1,
  wednesday: 2, wed: 2,
  thursday: 3, thu: 3, thur: 3, thurs: 3,
  friday: 4, fri: 4,
  saturday: 5, sat: 5,
  sunday: 6, sun: 6,
};

function pad2(n) {
  return String(n).padStart(2, '0');
}

/**
 * Parse and validate an ISO calendar date string (YYYY-MM-DD).
 */
function parseIsoDate(str) {
  if (typeof str !== 'string') {
    throw new Error(`Invalid date "${str}": expected YYYY-MM-DD`);
  }
  const match = str.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) {
    throw new Error(`Invalid date "${str}": expected YYYY-MM-DD`);
  }
  const year = Number.parseInt(match[1], 10);
  const month = Number.parseInt(match[2], 10);
  const day = Number.parseInt(match[3], 10);

  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() + 1 !== month ||
    probe.getUTCDate() !== day
  ) {
    throw new Error(`Invalid calendar date "${str}"`);
  }

  return {
    year,
    month,
    day,
    isoDate: `${year}-${pad2(month)}-${pad2(day)}`,
  };
}

/**
 * Add deltaDays to an ISO date (YYYY-MM-DD) using UTC calendar arithmetic.
 */
function addDays(isoDate, deltaDays) {
  const { year, month, day } = parseIsoDate(isoDate);
  const shifted = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())}`;
}

/**
 * Compute today's date in the campus timezone (independent of host OS timezone).
 * weekdayIndex uses Monday=0 .. Sunday=6.
 */
function getCampusToday(now = new Date(), offsetMinutes = 330) {
  const instant = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(instant.getTime())) {
    throw new Error('Invalid reference date');
  }
  const shifted = new Date(instant.getTime() + offsetMinutes * 60_000);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  const weekdayIndex = (shifted.getUTCDay() + 6) % 7;

  return {
    year,
    month,
    day,
    isoDate: `${year}-${pad2(month)}-${pad2(day)}`,
    weekdayIndex,
  };
}

/**
 * Resolve a weekday name or 3-letter abbreviation to 0 (Mon) .. 6 (Sun).
 */
function parseWeekday(name) {
  if (typeof name !== 'string') {
    throw new Error(`Invalid weekday "${name}"`);
  }
  const idx = DAY_INDEX[name.trim().toLowerCase()];
  if (idx === undefined) {
    throw new Error(
      `Unknown weekday "${name}". Valid days: ${DAY_NAMES.join(', ')}`,
    );
  }
  return idx;
}

/**
 * Validate a 24-hour HH:MM time string.
 */
function validateTimeHHMM(str) {
  if (typeof str !== 'string') {
    throw new Error(`Invalid time "${str}": expected HH:MM`);
  }
  const match = str.trim().match(/^(\d{2}):(\d{2})$/);
  if (!match) {
    throw new Error(`Invalid time "${str}": expected HH:MM (24-hour)`);
  }
  const hours = Number.parseInt(match[1], 10);
  const minutes = Number.parseInt(match[2], 10);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
    throw new Error(`Invalid time "${str}": hours must be 00-23 and minutes 00-59`);
  }
  return `${pad2(hours)}:${pad2(minutes)}`;
}

/**
 * Compare two HH:MM strings. Returns negative if a < b, 0 if equal, positive if a > b.
 */
function compareTimes(a, b) {
  const normA = validateTimeHHMM(a);
  const normB = validateTimeHHMM(b);
  if (normA < normB) return -1;
  if (normA > normB) return 1;
  return 0;
}

/**
 * Format campus wall-clock time literally with trailing 'Z', matching Camu's gate pass API.
 */
function formatCampusWallClockZ(isoDate, timeHHMM) {
  const { isoDate: cleanDate } = parseIsoDate(isoDate);
  const cleanTime = validateTimeHHMM(timeHHMM);
  return `${cleanDate}T${cleanTime}:00Z`;
}

/**
 * Format an ISO date for display (e.g. "Thu, 2026-12-17").
 */
function formatDisplayDate(isoDate) {
  const { year, month, day, isoDate: cleanDate } = parseIsoDate(isoDate);
  const utcDay = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const weekdayIndex = (utcDay + 6) % 7;
  return `${SHORT_DAY_LABELS[weekdayIndex]}, ${cleanDate}`;
}

/**
 * Resolve target outing dates from CLI/service options in campus timezone.
 * Returns { dates: string[], skippedPastDates: string[] }.
 */
function resolveTargetDates(options = {}, now = new Date()) {
  const offsetMinutes = options.timezoneOffset ?? 330;
  const campusToday = getCampusToday(now, offsetMinutes);

  if (options.dates !== undefined && options.dates !== null) {
    const rawList = Array.isArray(options.dates)
      ? options.dates
      : String(options.dates).split(',');
    const seen = new Set();
    const dates = [];
    for (const entry of rawList) {
      const trimmed = String(entry).trim();
      if (!trimmed) continue;
      const { isoDate } = parseIsoDate(trimmed);
      if (!seen.has(isoDate)) {
        seen.add(isoDate);
        dates.push(isoDate);
      }
    }
    if (dates.length === 0) {
      throw new Error('No valid dates provided');
    }
    return { dates, skippedPastDates: [] };
  }

  if (options.today && options.tomorrow) {
    throw new Error('Cannot combine --today and --tomorrow');
  }

  if (options.today) {
    return { dates: [campusToday.isoDate], skippedPastDates: [] };
  }

  if (options.tomorrow) {
    return { dates: [addDays(campusToday.isoDate, 1)], skippedPastDates: [] };
  }

  const startDay = options.startDay || options.defaultStartDay || 'monday';
  const endDay = options.endDay || (options.startDay ? options.startDay : (options.defaultEndDay || 'sunday'));

  const startIdx = parseWeekday(startDay);
  const endIdx = parseWeekday(endDay);
  if (startIdx > endIdx) {
    throw new Error(
      `Start day "${DAY_NAMES[startIdx]}" must not come after end day "${DAY_NAMES[endIdx]}"`,
    );
  }

  const mondayIso = addDays(campusToday.isoDate, -campusToday.weekdayIndex + (options.nextWeek ? 7 : 0));
  const dates = [];
  const skippedPastDates = [];

  for (let i = startIdx; i <= endIdx; i++) {
    const candidate = addDays(mondayIso, i);
    if (!options.includePast && candidate < campusToday.isoDate) {
      skippedPastDates.push(candidate);
    } else {
      dates.push(candidate);
    }
  }

  return { dates, skippedPastDates };
}

module.exports = {
  DAY_NAMES,
  DAY_INDEX,
  addDays,
  compareTimes,
  formatCampusWallClockZ,
  formatDisplayDate,
  getCampusToday,
  parseIsoDate,
  parseWeekday,
  resolveTargetDates,
  validateTimeHHMM,
};
