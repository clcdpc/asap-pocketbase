// Browser-local calendar days intentionally differ from Analytics' configured
// business timezone. Construct each midnight independently for 23/25-hour days.
export function historyDateBounds(from, through, dateLabel, fromLabel, controls) {
  if (controls?.from.validity.badInput || controls?.through.validity.badInput) throw new Error(`Choose valid ${dateLabel} dates.`);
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
    local.setHours(0, 0, 0, 0);
    local.setFullYear(year, month - 1, day);
    if (local.getFullYear() !== year || local.getMonth() !== month - 1 || local.getDate() !== day) {
      throw new Error(`Choose valid ${dateLabel} dates.`);
    }
    if (next) {
      local.setDate(local.getDate() + 1);
      local.setHours(0, 0, 0, 0);
    }
    // A gap that straddles midnight can normalize 00:00 past the first real
    // instant of the day (Toronto, 1919-03-31 started at 00:30).
    if (local.getHours() || local.getMinutes() || local.getSeconds()) {
      const date = local.getDate();
      let high = local.getTime(), low = high - 86400000;
      while (high - low > 1) {
        const middle = low + Math.floor((high - low) / 2);
        if (new Date(middle).getDate() === date) high = middle;
        else low = middle;
      }
      local.setTime(high);
    }
    if (local.getUTCFullYear() < 1 || local.getUTCFullYear() > 9999) throw new Error(`Choose ${dateLabel} dates within the supported range.`);
    return local.toISOString();
  }
  if (from && through && from > through) throw new Error(`${fromLabel} must be on or before Through.`);
  const fromUtc = midnight(from), beforeUtc = midnight(through, true);
  if (fromUtc && beforeUtc && beforeUtc <= fromUtc) throw new Error(`${fromLabel} must be on or before Through.`);
  return { fromUtc, beforeUtc };
}

export function listenHistoryDate(control, onChange, signal) {
  let badInput = false;
  const changed = () => { badInput = control.validity.badInput; onChange(); };
  control.addEventListener('change', changed, { signal });
  // Editing an already empty native value can change validity without firing change.
  control.addEventListener('keyup', () => { if (badInput !== control.validity.badInput) changed(); }, { signal });
}
