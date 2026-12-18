'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  addDays,
  compareTimes,
  formatCampusWallClockZ,
  formatDisplayDate,
  getCampusToday,
  parseIsoDate,
  resolveTargetDates,
  validateTimeHHMM,
} = require('../src/dates');

test('getCampusToday handles UTC midnight boundary in IST (+330)', () => {
  // 2026-12-17T20:00:00Z is 2026-12-18 01:30:00 IST (Friday)
  const instant = new Date('2026-12-17T20:00:00Z');
  const today = getCampusToday(instant, 330);
  assert.equal(today.isoDate, '2026-12-18');
  assert.equal(today.year, 2026);
  assert.equal(today.month, 12);
  assert.equal(today.day, 18);
  assert.equal(today.weekdayIndex, 4); // Friday (0=Mon .. 6=Sun)
});

test('parseIsoDate rejects invalid calendar dates and addDays handles month/year rollover', () => {
  assert.throws(() => parseIsoDate('2026-02-30'), /Invalid calendar date/);
  assert.throws(() => parseIsoDate('19-12-2026'), /expected YYYY-MM-DD/);
  assert.equal(addDays('2026-12-30', 3), '2027-01-02');
  assert.equal(formatDisplayDate('2026-12-17'), 'Thu, 2026-12-17');
});

test('formatCampusWallClockZ writes literal campus wall-clock Z timestamp', () => {
  assert.equal(formatCampusWallClockZ('2026-12-19', '06:00'), '2026-12-19T06:00:00Z');
  assert.equal(validateTimeHHMM('21:00'), '21:00');
  assert.ok(compareTimes('06:00', '21:00') < 0);
  assert.throws(() => validateTimeHHMM('24:00'));
});

test('resolveTargetDates supports weekday ranges, abbreviations, single day, and invalid order', () => {
  // Thursday 2026-12-17 10:00 IST
  const now = new Date('2026-12-17T04:30:00Z');

  const thuSun = resolveTargetDates({ startDay: 'thursday', endDay: 'sunday' }, now);
  assert.deepEqual(thuSun.dates, ['2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20']);
  assert.deepEqual(thuSun.skippedPastDates, []);

  const shortSingle = resolveTargetDates({ startDay: 'sat' }, now);
  assert.deepEqual(shortSingle.dates, ['2026-12-19']);

  const shortRange = resolveTargetDates({ startDay: 'thu', endDay: 'sun' }, now);
  assert.deepEqual(shortRange.dates, ['2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20']);

  assert.throws(
    () => resolveTargetDates({ startDay: 'sunday', endDay: 'thursday' }, now),
    /must not come after/,
  );
});

test('resolveTargetDates skips past dates by default and supports --include-past, --next-week, --today, --tomorrow, --dates', () => {
  // Saturday 2026-12-19 10:00 IST
  const now = new Date('2026-12-19T04:30:00Z');

  const filtered = resolveTargetDates({ startDay: 'thursday', endDay: 'sunday' }, now);
  assert.deepEqual(filtered.dates, ['2026-12-19', '2026-12-20']);
  assert.deepEqual(filtered.skippedPastDates, ['2026-12-17', '2026-12-18']);

  const withPast = resolveTargetDates(
    { startDay: 'thursday', endDay: 'sunday', includePast: true },
    now,
  );
  assert.deepEqual(withPast.dates, ['2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20']);
  assert.deepEqual(withPast.skippedPastDates, []);

  const nextWeek = resolveTargetDates(
    { startDay: 'thursday', endDay: 'sunday', nextWeek: true },
    now,
  );
  assert.deepEqual(nextWeek.dates, ['2026-12-24', '2026-12-25', '2026-12-26', '2026-12-27']);

  const today = resolveTargetDates({ today: true }, now);
  assert.deepEqual(today.dates, ['2026-12-19']);

  const tomorrow = resolveTargetDates({ tomorrow: true }, now);
  assert.deepEqual(tomorrow.dates, ['2026-12-20']);

  const explicit = resolveTargetDates({ dates: '2026-12-15,2026-12-20,2026-12-15' }, now);
  assert.deepEqual(explicit.dates, ['2026-12-15', '2026-12-20']);
});

test('resolveTargetDates defaults to all 7 days (monday..sunday) when no range is passed', () => {
  // Thursday 2026-12-17 10:00 IST
  const now = new Date('2026-12-17T04:30:00Z');

  const currentWeek = resolveTargetDates({}, now);
  assert.deepEqual(currentWeek.skippedPastDates, ['2026-12-14', '2026-12-15', '2026-12-16']);
  assert.deepEqual(currentWeek.dates, ['2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20']);

  const allSevenWithPast = resolveTargetDates({ includePast: true }, now);
  assert.deepEqual(allSevenWithPast.skippedPastDates, []);
  assert.deepEqual(allSevenWithPast.dates, [
    '2026-12-14',
    '2026-12-15',
    '2026-12-16',
    '2026-12-17',
    '2026-12-18',
    '2026-12-19',
    '2026-12-20',
  ]);

  const nextWeekAllSeven = resolveTargetDates({ nextWeek: true }, now);
  assert.deepEqual(nextWeekAllSeven.skippedPastDates, []);
  assert.deepEqual(nextWeekAllSeven.dates, [
    '2026-12-21',
    '2026-12-22',
    '2026-12-23',
    '2026-12-24',
    '2026-12-25',
    '2026-12-26',
    '2026-12-27',
  ]);
});
