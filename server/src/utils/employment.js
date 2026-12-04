// Deactivated employees.
// Deactivating stores `deactivatedOn` ('YYYY-MM-DD'): their last counted day. Activating again on a later day records the
// days in between as an inactive period in `inactivePeriods` ([{ from, to }], both days included) and removes
// `deactivatedOn`; attendance counts again from the activation day.
// Days after `deactivatedOn` (while inactive) and days inside an inactive period are "gone": they don't count anywhere,
// can't be edited and are crossed out on the registers. A month (or day) that is entirely gone doesn't list the employee.
// An employee deactivated before this date was stored has no `deactivatedOn` and stays hidden everywhere, as before.

const pad = (n) => String(n).padStart(2, '0');
const END = '9999-12-31';

/** Today on the server, as 'YYYY-MM-DD' (local time). */
export const todayLocal = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

/** 'YYYY-MM-DD' moved by n days. */
export const shiftDay = (date, n) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/** Employees query for anyone who may be on the roll on `date` or later: active, or deactivated on/after `date`. */
export const onRollFrom = (date) => ({ $or: [{ active: true }, { active: false, deactivatedOn: { $gte: date } }] });

/** The last counted day of an inactive employee (null for one deactivated before dates were stored; undefined while active). */
export const lastDayOf = (employee) => (employee.active === false ? employee.deactivatedOn || null : undefined);

/** [from, to] date ranges (both included) that don't count for this employee. */
export function goneRanges(employee) {
  const ranges = (employee.inactivePeriods || []).filter((p) => p?.from && p?.to).map((p) => [p.from, p.to]);
  const last = lastDayOf(employee);
  if (last === null) ranges.push(['0000-01-01', END]); // inactive with no stored day: nothing counts (as before)
  else if (last) ranges.push([shiftDay(last, 1), END]);
  return ranges;
}

/** Is `date` a day that doesn't count for this employee? */
export const isGone = (employee, date) => goneRanges(employee).some(([f, t]) => date >= f && date <= t);

/** Does the employee have at least one counted day between `start` and `end`? (Gone ranges never overlap or touch.) */
export const countsBetween = (employee, start, end) => !goneRanges(employee).some(([f, t]) => f <= start && t >= end);

/** Can attendance / day type be saved for this employee on `date`? */
export const canSaveOn = (employee, date) => !isGone(employee, date);

export const notSavableMessage = (employee, date) => {
  const last = lastDayOf(employee);
  if (last === null) return `${employee.name} is inactive.`;
  if (last && date > last) return `${employee.name} was deactivated; attendance can only be saved up to ${last}.`;
  return `${employee.name} was inactive on ${date}; attendance isn't counted for that day.`;
};

/** A month described by getMonthMeta(), keeping only the days that count for this employee (unchanged when all count). */
export function countedMeta(meta, employee) {
  const ranges = goneRanges(employee);
  if (!ranges.length) return meta;
  const days = meta.days.filter((d) => !ranges.some(([f, t]) => d.date >= f && d.date <= t));
  if (days.length === meta.days.length) return meta;
  const weekOffs = days.filter((d) => d.offType === 'week_off').length;
  const holidays = days.filter((d) => d.offType === 'holiday').length;
  return { ...meta, totalDays: days.length, weekOffs, holidays, workingDays: days.length - weekOffs - holidays, days };
}
