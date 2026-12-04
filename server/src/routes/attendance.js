import { Router } from 'express';
import { C, oid } from '../db.js';
import { wrap } from '../utils/wrap.js';
import { getMonthMeta, summarize } from '../utils/calc.js';
import { usedMap, balancesFor } from '../utils/balance.js';
import { employeeJson, recordJson, isRealDate, monthEnd } from '../utils/mappers.js';
import { buildRecord, usageOf, labelOf, unitOf, isWeekOff, weekOffDays } from '../utils/rules.js';
import { loadHolidays } from '../utils/holidays.js';
import { loadWeekOffOverrides, loadWeekOffOverridesOn } from '../utils/weekoffs.js';
import { onRollFrom, isGone, countsBetween, canSaveOn, notSavableMessage, countedMeta } from '../utils/employment.js';

const router = Router();

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const BY_NAME = { collation: { locale: 'en', strength: 2 } };

// ---- One day, all employees -------------------------------------------------
router.get('/daily', wrap(async (req, res) => {
  const { date } = req.query;
  if (!isRealDate(date)) return res.status(400).json({ message: 'date must be YYYY-MM-DD' });
  const [employees, records, holiday, used, extraOff] = await Promise.all([
    C.employees.find(onRollFrom(date), BY_NAME).sort({ name: 1 }).toArray()
      .then((list) => list.filter((e) => !isGone(e, date))), // not on a day the employee was inactive
    C.attendance.find({ date }).toArray(),
    C.holidays.findOne({ date }),
    usedMap(),
    loadWeekOffOverridesOn(date),
  ]);
  const byEmp = new Map(records.map((r) => [String(r.employeeId), recordJson(r)]));
  res.json({
    date,
    holiday: holiday?.name || null,
    items: employees.map((e) => ({
      employee: employeeJson(e),
      record: byEmp.get(String(e._id)) || null,
      weekOff: !holiday && (extraOff.has(String(e._id)) ? extraOff.get(String(e._id)) : isWeekOff(e.shift, date)), // the admin's day type if set, else the employee's shift (a holiday takes precedence)
      balances: balancesFor(e.leaveAllowance, used.get(String(e._id))),
    })),
  });
}));

// Create/update (or clear, when status is empty) one employee's record for one day.
// All rules are enforced by buildRecord(); a broken rule comes back as a 400 with a readable message.
router.put('/daily', wrap(async (req, res) => {
  const { employee: employeeId, date, status, totalMinutes, reason, shortLeaveHours, half, relaxationMinutes } = req.body || {};
  if (!isRealDate(date)) return res.status(400).json({ message: 'date must be YYYY-MM-DD' });
  const id = oid(employeeId);
  const employee = id && (await C.employees.findOne({ _id: id }));
  if (!employee) return res.status(404).json({ message: 'Employee not found' });
  if (!canSaveOn(employee, date)) return res.status(400).json({ message: notSavableMessage(employee, date) });

  // Leave used on every OTHER day, so re-saving this day isn't counted against itself.
  const usedElsewhere = (await usedMap({ employee: id, excludeDate: date })).get(String(id)) || {};

  let record = null;
  if (!status) {
    await C.attendance.deleteOne({ employeeId: id, date });
  } else {
    const onHoliday = await C.holidays.findOne({ date }, { projection: { _id: 1 } });
    const dayType = await C.weekOffOverrides.findOne({ employeeId: id, date });
    const weekOff = !onHoliday && (dayType ? dayType.off !== false : isWeekOff(employee.shift, date));
    const result = buildRecord({ status, totalMinutes, reason, shortLeaveHours, half, relaxationMinutes }, { weekOff, eightHourPolicy: employee.eightHourPolicy !== false });
    if (result.error) return res.status(400).json({ message: result.error });
    const v = result.value;

    // The leave must fit inside what the employee has left.
    const usage = usageOf(v);
    if (usage) {
      const left = balancesFor(employee.leaveAllowance, usedElsewhere)[usage.reason].left;
      if (usage.amount > left) {
        return res.status(400).json({
          message: `${labelOf(usage.reason)}: only ${Math.max(left, 0)} ${unitOf(usage.reason)} left, but this entry needs ${usage.amount}.`,
        });
      }
    }
    const now = new Date();
    const saved = await C.attendance.findOneAndUpdate(
      { employeeId: id, date },
      {
        $set: { status: v.status, totalMinutes: v.totalMinutes, reason: v.reason, shortLeaveHours: v.shortLeaveHours, leaveDays: v.leaveDays, half: v.half, relaxationMinutes: v.relaxationMinutes, updatedAt: now },
        $setOnInsert: { createdAt: now },
      },
      { upsert: true, returnDocument: 'after' }
    );
    record = recordJson(saved);
  }

  const used = (await usedMap({ employee: id })).get(String(id));
  res.json({ record, balances: balancesFor(employee.leaveAllowance, used) });
}));

// ---- Whole month, all employees ---------------------------------------------
// Week offs depend on each employee's shift, so month totals and off days are worked out per row.
// `meta` (shared) only carries the calendar and company holidays.
router.get('/monthly', wrap(async (req, res) => {
  const month = String(req.query.month ?? '');
  if (!MONTH_RE.test(month)) return res.status(400).json({ message: 'month must be YYYY-MM' });
  const [holidays, employees, records, extraOffs] = await Promise.all([
    loadHolidays(month),
    C.employees.find(onRollFrom(`${month}-01`), BY_NAME).sort({ name: 1 }).toArray()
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
    meta: getMonthMeta(month, holidays),
    rows: employees.map((e) => {
      // Days the employee was inactive (after their last day, or between deactivating and activating again) don't count.
      const recs = (byEmp.get(String(e._id)) || []).filter((r) => !isGone(e, r.date));
      const own = countedMeta(getMonthMeta(month, holidays, weekOffDays(e.shift), extraOffs.get(String(e._id))), e);
      return {
        employee: employeeJson(e),
        shift: e.shift,
        month: { totalDays: own.totalDays, workingDays: own.workingDays, weekOffs: own.weekOffs, holidays: own.holidays },
        off: Object.fromEntries(own.days.filter((d) => d.off).map((d) => [d.date, { type: d.offType, name: d.off }])),
        summary: summarize(recs, own, { eightHourPolicy: e.eightHourPolicy !== false }),
        days: Object.fromEntries(recs.map((r) => [r.date, { status: r.status, reason: r.reason, leaveDays: r.leaveDays, shortLeaveHours: r.shortLeaveHours, totalMinutes: r.totalMinutes, half: r.half, relaxationMinutes: r.relaxationMinutes ?? null }])),
      };
    }),
  });
}));

// Admin sets one date as a week off or a working day for one employee. Setting it to what their shift already says
// removes the override. (A company holiday still takes precedence.)
router.put('/weekoff', wrap(async (req, res) => {
  const { employee: employeeId, date, weekOff } = req.body || {};
  if (!isRealDate(date)) return res.status(400).json({ message: 'date must be YYYY-MM-DD' });
  const id = oid(employeeId);
  const employee = id && (await C.employees.findOne({ _id: id }, { projection: { shift: 1, name: 1, active: 1, deactivatedOn: 1, inactivePeriods: 1 } }));
  if (!employee) return res.status(404).json({ message: 'Employee not found' });
  if (!canSaveOn(employee, date)) return res.status(400).json({ message: notSavableMessage(employee, date) });

  const off = !!weekOff;
  if (off === isWeekOff(employee.shift, date)) {
    await C.weekOffOverrides.deleteOne({ employeeId: id, date });
  } else {
    await C.weekOffOverrides.updateOne({ employeeId: id, date }, { $set: { off, updatedAt: new Date() }, $setOnInsert: { employeeId: id, date, createdAt: new Date() } }, { upsert: true });
  }
  res.json({ ok: true });
}));

export default router;
