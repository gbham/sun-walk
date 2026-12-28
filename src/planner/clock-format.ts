export const DEFAULT_CITY_TIME_ZONE = 'Europe/Lisbon';

const CLOCK_TIME_FORMATTER = new Intl.DateTimeFormat('en-GB', {
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
  timeZone: DEFAULT_CITY_TIME_ZONE,
});

export function formatClockTime(timestampMs: number): string {
  return CLOCK_TIME_FORMATTER.format(new Date(timestampMs));
}
