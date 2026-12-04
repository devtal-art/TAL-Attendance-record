// The Employees module is open to everyone, so it gets its own small routes that return only what that page shows.
// Everything else (daily entry, monthly salary summary, admin, allowances) is behind sign-in.
import { Router } from 'express';
import { C, oid } from '../db.js';
import { wrap } from '../utils/wrap.js';
import { getMonthMeta, summarize, isHolidayLeave } from '../utils/calc.js';
import { recordJson, monthEnd } from '../utils/mappers.js';
import { loadHolidays } from '../utils/holidays.js';
import { weekOffDays } from '../utils/rules.js';
import { loadWeekOffOverrides } from '../utils/weekoffs.js';
import { onRollFrom, lastDayOf, isGone, countsBetween, countedMeta } from '../utils/employment.js';

const router = Router();
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

const publicEmployee = (e) => ({ _id: String(e._id), name: e.name, employeeId: e.employeeCode || undefined });
const publicRecord = (r) => ({
  status: r.status, reason: r.reason, leaveDays: r.leaveDays, shortLeaveHours: r.shortLeaveHours, totalMinutes: r.totalMinutes, half: r.half, relaxationMinutes: r.relaxationMinutes,
});

// All active employees with the few numbers shown in the collapsed accordion row.
router.get('/employees', wrap(async (req, res) => {
  const month = String(req.query.month ?? '');
  if (!MONTH_RE.test(month)) return res.status(400).json({ message: 'month must be YYYY-MM' });
  const [holidays, employees, records, extraOffs] = await Promise.all([
    loadHolidays(month),
    C.employees.find(onRollFrom(`${month}-01`), { collation: { locale: 'en', strength: 2 } }).sort({ name: 1 }).toArray()
      .then((list) => list.filter((e) => countsBetween(e, `${month}-01`, monthEnd(month)))), // not in a month they were inactive all of
    C.attendance.find({ date: { $gte: `${month}-01`, $lte: monthEnd(month) } }).toArray(),
    loadWeekOffOverrides(month),
  ]);
  const byEmp = new Map();
  for (const r of records) {
    const k = String(r.employeeId);
    if (!byEmp.has(k)) byEmp.set(k, []);
    byEmp.get(k).push(recordJson(r));
  }
  res.json({
    rows: employees.map((e) => {
      // Days the employee was inactive don't count.
      const recs = (byEmp.get(String(e._id)) || []).filter((r) => !isGone(e, r.date));
      const summary = summarize(recs, countedMeta(getMonthMeta(month, holidays, weekOffDays(e.shift), extraOffs.get(String(e._id))), e), { eightHourPolicy: e.eightHourPolicy !== false });
      return {
        employee: publicEmployee(e),
        shift: e.shift,
        department: e.department || undefined,
        summary: { daysWorked: summary.daysWorked, payableDays: summary.payableDays, overtimeMinutes: summary.overtimeMinutes },
        leavesTaken: recs.reduce((sum, r) => sum + (isHolidayLeave(r) ? 0 : r.leaveDays), 0), // full + half-day leaves (not hourly short leave, not Holiday)
      };
    }),
  });
}));

// One employee's day-wise register for the month.
router.get('/employees/:id/register', wrap(async (req, res) => {
  const month = String(req.query.month ?? '');
  if (!MONTH_RE.test(month)) return res.status(400).json({ message: 'month must be YYYY-MM' });
  const id = oid(req.params.id);
  const employee = id && (await C.employees.findOne({ _id: id, ...onRollFrom(`${month}-01`) }));
  if (!employee || !countsBetween(employee, `${month}-01`, monthEnd(month))) return res.status(404).json({ message: 'Employee not found' });
  const last = lastDayOf(employee);

  const [holidays, rows, extraOffs] = await Promise.all([
    loadHolidays(month),
    C.attendance.find({ employeeId: id, date: { $gte: `${month}-01`, $lte: monthEnd(month) } }).toArray(),
    loadWeekOffOverrides(month),
  ]);
  const byDate = new Map(rows.map((r) => [r.date, recordJson(r)]));
  const own = getMonthMeta(month, holidays, weekOffDays(employee.shift), extraOffs.get(String(id)));
  res.json({
    employee: { ...publicEmployee(employee), shift: employee.shift, eightHourPolicy: employee.eightHourPolicy !== false, deactivatedOn: last || undefined },
    // Days the employee was inactive come back as `gone`, with no record.
    days: own.days.map((d) => (isGone(employee, d.date)
      ? { date: d.date, day: d.day, dow: d.dow, off: null, record: null, gone: true }
      : {
        date: d.date, day: d.day, dow: d.dow,
        off: d.off ? { type: d.offType, name: d.off } : null,
        record: byDate.has(d.date) ? publicRecord(byDate.get(d.date)) : null,
      })),
  });
}));

export default router;
