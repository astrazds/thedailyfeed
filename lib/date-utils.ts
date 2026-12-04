const DEFAULT_TIMEZONE = 'UTC';

const MAX_DAY_FORMATTERS = 128;
const dayKeyFormatters = new Map<string, Intl.DateTimeFormat>();
const dayFormatOptions = {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
} as const;
const utcFormatter = new Intl.DateTimeFormat('en-US', { ...dayFormatOptions, timeZone: DEFAULT_TIMEZONE });

function getDatePart(parts: Intl.DateTimeFormatPart[], type: 'year' | 'month' | 'day'): string {
  return parts.find((part) => part.type === type)?.value || '';
}

function dayFormatter(timeZone?: string): Intl.DateTimeFormat {
  if (!timeZone || timeZone === DEFAULT_TIMEZONE) return utcFormatter;
  const cached = dayKeyFormatters.get(timeZone.toLowerCase());
  if (cached) return cached;
  try {
    const formatter = new Intl.DateTimeFormat('en-US', { ...dayFormatOptions, timeZone });
    const key = formatter.resolvedOptions().timeZone.toLowerCase();
    const canonical = dayKeyFormatters.get(key);
    if (canonical) return canonical;
    if (dayKeyFormatters.size >= MAX_DAY_FORMATTERS) {
      const oldest = dayKeyFormatters.keys().next();
      if (!oldest.done) dayKeyFormatters.delete(oldest.value);
    }
    dayKeyFormatters.set(key, formatter);
    return formatter;
  } catch {
    return utcFormatter;
  }
}

export function normalizeTimeZone(timeZone?: string): string {
  return dayFormatter(timeZone).resolvedOptions().timeZone;
}

export function getDayKeyForTimeZone(date: Date, timeZone?: string): string {
  const parts = dayFormatter(timeZone).formatToParts(date);
  const year = getDatePart(parts, 'year');
  const month = getDatePart(parts, 'month');
  const day = getDatePart(parts, 'day');
  return `${year}-${month}-${day}`;
}
