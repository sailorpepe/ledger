// A timesheet: the days logged in a week or two, for a boss, a client or a
// paycheck check. It is read from the sealed log and seals nothing new.
//
// Overtime: with "after 40 a week" (Just my own hours, all jobs together)
// each whole week is added up the way the week card does it (week.js); every
// other way the overtime is the split each day was sealed with. One job on
// its own carries its own hours and pay only: overtime by the week belongs to
// all the hours worked for one employer, not to a slice of them.

import { addDays } from './dates.js'
import { weekStart, weekTotals } from './week.js'

export const hoursOf = (e) => e.st + e.ot + (e.dt ?? 0)

// range: whole weeks, { start, end } as YYYY-MM-DD. job: null for every job,
// '' for days with no job written. entries: the active log.
export function timesheet(entries, { start, end, job = null, rule = 'none', weekly = false }) {
  const inRange = (e) => typeof e.date === 'string' && e.date >= start && e.date <= end
  const days = entries.filter((e) => inRange(e) && (job == null || (e.contractor || '') === job))
    .sort((a, b) => a.date.localeCompare(b.date) || String(a.loggedAt).localeCompare(String(b.loggedAt)))
  const hours = days.reduce((s, e) => s + hoursOf(e), 0)
  if (weekly && rule === 'week40' && job == null) {
    let ot = 0, pay = 0
    for (let w = weekStart(start); w <= end; w = addDays(w, 7)) {
      const wk = weekTotals(entries, w, 'week40')
      ot += wk.ot
      // a week with unrated hours has no pay, so neither does the total
      pay = pay == null || wk.pay == null ? null : pay + wk.pay
    }
    return { days, hours, ot, pay, byWeek: true }
  }
  return {
    days, hours,
    ot: days.reduce((s, e) => s + e.ot + (e.dt ?? 0), 0),
    pay: days.reduce((s, e) => s + (e.gross ?? 0), 0),
    byWeek: false,
  }
}

// One CSV field: quoted, quotes doubled, never a formula a spreadsheet would
// run (a job name starting with = + - @ is written as text).
export function csvField(v) {
  let s = v == null ? '' : String(v)
  if (/^[=+\-@]/.test(s)) s = `'${s}`
  return `"${s.replace(/"/g, '""')}"`
}
export const csvLine = (fields) => fields.map(csvField).join(',')
