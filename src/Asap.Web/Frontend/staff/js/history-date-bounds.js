// Browser-local calendar days intentionally differ from Analytics' configured
// business timezone. Construct each midnight independently for 23/25-hour days.
export function historyDateBounds(from, through, dateLabel, fromLabel) {
  function midnight(value, next = false) {
    if (!value) return null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error(`Choose valid ${dateLabel} dates.`);
    const [year, month, day] = value.split('-').map(Number);
    const check = new Date(0);
    check.setUTCFullYear(year, month - 1, day);
    if (year < 1 || check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
      throw new Error(`Choose valid ${dateLabel} dates.`);
    }
    const local = new Date(0);
    local.setFullYear(year, month - 1, day + (next ? 1 : 0));
    local.setHours(0, 0, 0, 0);
    if (local.getUTCFullYear() < 1 || local.getUTCFullYear() > 9999) throw new Error(`Choose ${dateLabel} dates within the supported range.`);
    return local.toISOString();
  }
  if (from && through && from > through) throw new Error(`${fromLabel} must be on or before Through.`);
  return { fromUtc: midnight(from), beforeUtc: midnight(through, true) };
}
