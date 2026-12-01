export function parseInterviewDate(value) {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
  const text = String(value ?? '').trim();
  const parts = /^(\d{1,2})[/-](\d{1,2})[/-](\d{2}|\d{4})$/.exec(text);
  let iso = text;
  if (parts) {
    const [, day, month, year] = parts;
    iso = [year.length === 2 ? '20' + year : year, month.padStart(2,'0'), day.padStart(2,'0')].join('-');
  }
  if (!/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(iso)) return null;
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0,10) === iso.slice(0,10) ? date : null;
}

export function sheetDate(value) {
  return parseInterviewDate(value)?.toISOString().slice(0,10).split('-').reverse().join('/') || '';
}
