export const STOCKHOLM = "Europe/Stockholm";
const isoDate = value => value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
const parts = new Intl.DateTimeFormat("en-GB", { timeZone: STOCKHOLM, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

export function localClock(now = new Date()) {
  const fields = Object.fromEntries(parts.formatToParts(now).filter(x => x.type !== "literal").map(x => [x.type, Number(x.value)]));
  return { date: `${fields.year}-${String(fields.month).padStart(2, "0")}-${String(fields.day).padStart(2, "0")}`, minute: fields.hour * 60 + fields.minute };
}

export function addDays(date, count) {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + count);
  return d.toISOString().slice(0, 10);
}

export function isSalesOpen(settings, now = new Date()) {
  const { date, minute } = localClock(now);
  if ((settings.closed_dates ?? []).some(x => isoDate(x) === date)) return false;
  const weekday = String((new Date(`${date}T12:00:00Z`).getUTCDay() + 6) % 7 + 1);
  const hours = settings.weekly_hours?.[weekday];
  if (!hours) return false;
  const minutes = value => { const [h, m] = value.split(":").map(Number); return h * 60 + m; };
  return minute >= minutes(hours.open) && minute < minutes(hours.close);
}

export function isMonthEnd(date) { return addDays(date, 1).slice(0, 7) !== date.slice(0, 7); }
