// Transcribed regression cases from the 20–21 Dec probes of date-fns fork d463236df.
// Keep the inputs and observed results, not the original probes' environment and file writes.
const isoWhen = 'Only when the local clock skips midnight at the start of an ISO week (Norfolk, 1 Jan 1951)';

export const dateFnsBugs = [
  {
    name: 'formatDistanceStrict', decision: 'bug',
    inputs: 'formatDistanceStrict(NY 2024-03-10T16:00Z, SG 2024-03-09T17:00Z, { unit: "day", roundingMethod: "floor" })',
    actual: '0 days', expected: '1 day', promise: 'taking the first object argument ... as the reference',
    when: 'Only when the dates have different zones, the first is later, and the zones disagree on the day or month boundary',
    reason: 'The current code swaps the arguments and calculates in Singapore instead of New York',
  },
  {
    name: 'eachDayOfInterval', decision: 'bug',
    inputs: 'eachDayOfInterval({ start: endpoint, end: endpoint }, { in: tz("America/St_Johns") }) at 2009-11-01T03:00Z',
    actual: '["Sat Oct 31 2009 00:00:00 GMT-0230 (Newfoundland Daylight Time)","Sun Nov 01 2009 00:00:00 GMT-0230 (Newfoundland Daylight Time)"]',
    expected: '["Sat Oct 31 2009 00:00:00 GMT-0230 (Newfoundland Daylight Time)"]',
    promise: 'starts of days from the day of the interval start to the day of the interval end',
    when: 'Only when clocks roll back across midnight and the endpoint falls in the repeated hour',
    reason: 'The bug is in the current code: a one-day interval returns two days',
  },
  {
    name: 'eachHourOfInterval', decision: 'known-upstream',
    inputs: 'eachHourOfInterval({ start: endpoint, end: endpoint }) at 2020-03-07T17:30:00Z in Antarctica/Casey',
    actual: '["2020-03-07T14:00:00.000Z","2020-03-07T15:00:00.000Z"]', expected: '["2020-03-07T17:00:00.000Z"]',
    upstream: 'https://github.com/date-fns/date-fns/issues/4452', reason: 'Section C6 already reports incorrect starts in a repeated hour',
  },
  {
    name: 'eachMinuteOfInterval', decision: 'known-upstream',
    inputs: 'eachMinuteOfInterval({ start: new Date("2024-11-03T01:30:33-05:00"), end: new Date("2024-11-03T01:30:00-04:00") }).length in America/New_York',
    actual: '1', expected: '61', upstream: 'https://github.com/date-fns/date-fns/pull/4496',
    reason: 'The open fix covers the repeated-hour case that collapses a backwards interval',
  },
  {
    name: 'addBusinessDays', decision: 'known-upstream',
    inputs: 'addBusinessDays(new UTCDate(2024, 0, 2), NaN).constructor.name',
    actual: 'Date', expected: 'UTCDate', upstream: 'https://github.com/date-fns/date-fns/pull/4349',
    reason: 'The open fix preserves the date subclass for an invalid amount',
  },
  {
    name: 'endOfISOWeekYear', decision: 'bug', inputs: 'endOfISOWeekYear(1950-07-02) in Pacific/Norfolk',
    actual: '1950-12-30T23:59:59.999+11:12', expected: '1950-12-31T23:59:59.999+11:12',
    promise: 'Return the end of an ISO week-numbering year', when: isoWhen, reason: 'The shared skipped-midnight bug moves the end a day early',
  },
  {
    name: 'startOfISOWeekYear', decision: 'bug', inputs: 'startOfISOWeekYear(1951-07-01) in Pacific/Norfolk',
    actual: '1950-12-31T00:00:00.000+11:12', expected: '1951-01-01T00:18:00.000+11:30',
    promise: 'Return the start of an ISO week-numbering year', when: isoWhen, reason: 'The shared skipped-midnight bug moves the start back to December',
  },
  {
    name: 'getISOWeekYear', decision: 'bug', inputs: 'getISOWeekYear(1950-12-31T00:00Z) in Pacific/Norfolk',
    actual: '1951', expected: '1950', promise: 'Get the ISO week-numbering year of the given date', when: isoWhen,
    reason: 'The shared skipped-midnight bug puts December 31 in the following ISO year',
  },
] as const;
