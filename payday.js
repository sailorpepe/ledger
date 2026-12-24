// The payday check: what a paycheck should come to by the sealed log, set
// next to what came, and the paid leave the log has earned. Just my own hours.
//
// It never says the boss broke the law. It says what may be a problem and
// who to ask (app.js draws the words). Every number below was checked at its
// source on 2026-11-30: docs/research/2026-11-illinois-nonunion.json holds
// each one with the law it comes from. Laws and local rates change, so a
// number past its good-through date is not used at all: the check then says
// nothing about it rather than state an old figure as the rule.
//
// Nothing here is sealed. A day in the log is the record; a paycheck check is
// the member's own notes about what came, kept beside it.

import { addDays } from './dates.js'
import { weekStart } from './week.js'

export const PLACES = ['chicago', 'cook', 'il', 'out']
export const PAY_HOW = ['check', 'deposit', 'cash', 'card', 'unpaid']

// Minimum wage where the work was, by the day it took effect. Only rates
// read in the law or the agency's own page are here: Chicago's $16.60 for
// 2025-26 was worked out, not read, so a Chicago day before July 1, 2026 has
// no minimum to compare and the check leaves the minimum out.
//   il: 820 ILCS 105/4(a)(1), $15.00 since 1-1-2025, no raise scheduled after.
//   cook: Cook County Commission on Human Rights, MWO FAQ (July 1, 2026).
//   chicago: Chicago Municipal Code 6-105-020; City of Chicago BACP page.
// Chicago and Cook change every July 1, so nothing past June 30, 2027 is used.
export const MIN_WAGE = {
  il: [{ from: '2025-01-01', rate: 15.00 }],
  cook: [{ from: '2026-07-01', rate: 15.40 }],
  chicago: [{ from: '2026-07-01', rate: 17.05 }],
}
export const MIN_WAGE_GOOD_THROUGH = '2027-06-30'

export function minWageOn(place, date) {
  if (typeof date !== 'string' || date > MIN_WAGE_GOOD_THROUGH) return null
  let rate = null
  for (const s of MIN_WAGE[place] ?? []) if (date >= s.from) rate = s.rate
  return rate
}

// Paid leave earned by working, where the work is:
//   il: Paid Leave for All Workers Act, 820 ILCS 192/15: 1 hour per 40
//       worked, at least 40 a year, usable after 90 days.
//   cook: Cook County Paid Leave Ordinance (Code 42-3): 1 per 40, 40 a year,
//       usable after 90 days.
//   chicago: Chicago Municipal Code 6-130-030: 1 hour of paid leave AND 1 of
//       paid sick leave per 35 hours worked in the city, whole hours, 40 of
//       each a year; sick leave usable at day 30, paid leave at day 90.
// since: the day each law began (PLAWA 1-1-2024; Cook 12-31-2023; Chicago's
// accrual 7-1-2024); hours before it earn nothing here.
export const LEAVE = {
  il: { per: 40, cap: 40, after: 90, since: '2024-01-01' },
  cook: { per: 40, cap: 40, after: 90, since: '2023-12-31' },
  chicago: { per: 35, cap: 40, after: 90, since: '2024-07-01', sick: { per: 35, cap: 40, after: 30 } },
}
// Chicago covers a worker once they work 80 hours for one boss in the city
// within any 120 days (MCC 6-130-010), and the leave then counts from day one.
export const CHICAGO_COVER = { hours: 80, days: 120 }

// When pay is due (820 ILCS 115/4): daily pay within 24 hours, so by the
// next day; 7 days after a weekly pay period ends; 13 days after a two-week
// or half-month one. A period longer than half a month has no due date here:
// the law says pay comes at least twice a month (the 'monthly' finding).
export function payDue(start, end) {
  const len = daysBetween(start, end) + 1
  if (len === 1) return addDays(end, 1)
  if (len <= 7) return addDays(end, 7)
  if (len <= 16) return addDays(end, 13)
  return null
}

const hoursOf = (e) => e.st + e.ot + (e.dt ?? 0)
const ms = (k) => { const [y, m, d] = String(k).split('-').map(Number); return Date.UTC(y, m - 1, d) }
export const daysBetween = (a, b) => Math.round((ms(b) - ms(a)) / 86400000)
const cents = (n) => Math.round(n * 100) / 100

// One job's days in a range. job: null for every job, '' for days with no job.
export function daysFor(entries, { start, end, job = null }) {
  return entries.filter((e) => typeof e.date === 'string' && e.date >= start && e.date <= end &&
    (job == null || (e.contractor || '') === job))
}

// input: { start, end, job, how, gross, stubHours, stub: 'yes'|'no',
//          taken, agreed: 'yes'|'no', paidOn }   (amounts as numbers or null)
// opts:  { rule: his overtime rule, place, today }
// Returns the log's side (hours, pay under his rule, pay with overtime after
// 40 a week) and a list of findings, each { id, ...numbers }, problems first.
export function checkPaycheck(entries, input, { rule = 'week40', place = null, today }) {
  const days = daysFor(entries, input)
  const hours = days.reduce((s, e) => s + hoursOf(e), 0)
  const rated = days.length > 0 && days.every((e) => e.rate > 0)
  const straight = rated ? days.reduce((s, e) => s + hoursOf(e) * e.rate, 0) : null

  // Overtime after 40 a week, each week on its own: the week's straight pay
  // divided by its hours is its regular rate, and each hour past 40 adds half
  // of it (29 CFR 778.109, 778.115; 820 ILCS 105/4a). The week is the boss's:
  // a range of whole weeks (7, 14, 21 or 28 days) is taken as his pay weeks,
  // split from its first day (a workweek can start on any day, 29 CFR
  // 778.105); any other range goes Sunday to Saturday. Only the days in the
  // range count, so a range that cuts a real week in two can show less
  // overtime than that week had.
  const len = daysBetween(input.start, input.end) + 1
  const weekOf = len % 7 === 0 ? (k) => addDays(input.start, 7 * Math.floor(daysBetween(input.start, k) / 7)) : weekStart
  const weeks = new Map()
  for (const e of days) {
    const w = weekOf(e.date)
    const k = weeks.get(w) ?? { hours: 0, pay: 0 }
    k.hours += hoursOf(e); k.pay += hoursOf(e) * (e.rate || 0)
    weeks.set(w, k)
  }
  const over = [...weeks.values()].filter((w) => w.hours > 40)
  const otHours = over.reduce((s, w) => s + (w.hours - 40), 0)
  const premium = rated ? over.reduce((s, w) => s + (w.hours - 40) * (w.pay / w.hours) * 0.5, 0) : null
  const withOt = rated ? straight + premium : null
  // Under his own rule: by the week as above, or the split each day was sealed with.
  const expected = !rated ? null : rule === 'week40' ? withOt : days.reduce((s, e) => s + (e.gross ?? 0), 0)

  const due = payDue(input.start, input.end)
  const out = { days: days.length, hours, otHours, straight, withOt, expected, due, findings: [] }
  const add = (id, vars = {}) => out.findings.push({ id, ...vars })
  if (!days.length) { add('noDays'); return out }
  // When, stubs and deductions are Illinois law (820 ILCS 115/4, 9, 10): not
  // said to someone who works outside Illinois. Overtime after 40 is federal
  // too, and the log comparison is his own.
  const il = place !== 'out'

  if (input.how === 'unpaid') {
    if (!il) return out
    if (due == null) add('unpaidMonth')
    else if (today > due) add('unpaidLate', { due, n: daysBetween(due, today) })
    else add('unpaidDue', { due })
    return out
  }

  const gross = Number(input.gross) || 0
  const avgRate = rated && hours ? straight / hours : 0
  const paidStraight = straight != null && Math.abs(gross - straight) <= 1
  // A log keeps half hours and a boss may pay to the minute: a quarter hour a
  // day either way is rounding, not a short check, and the words say so. Not
  // when the gap is the overtime premium itself.
  const rounding = 0.25 * avgRate * days.length
  const tol = 1

  if (expected != null && gross < expected - tol) {
    add('short', { e: cents(expected), g: cents(gross), d: cents(expected - gross), small: expected - gross <= rounding && !(over.length && paidStraight) })
  }
  if (over.length && withOt != null && gross < withOt - tol && (rule !== 'week40' || paidStraight)) {
    add('otWeek', { w: over.length, o: otHours, l: cents(withOt), straight: paidStraight })
  }
  if (input.stubHours != null && input.stubHours !== '' && Number(input.stubHours) < hours - 0.25) {
    add('stubHours', { s: Number(input.stubHours), h: hours })
  }
  // The minimum wage: paid less than the minimum for the hours at straight
  // time, or a rate in the log under it. Overtime pay on top never makes up
  // for a low rate (an overtime premium doesn't count toward the minimum,
  // 29 U.S.C. 207(h)), so a rate under the floor is said even when the check
  // matches the log.
  const floors = days.map((e) => minWageOn(place, e.date))
  if (gross > 0 && floors.every((f) => f != null)) {
    const floorPay = days.reduce((s, e, i) => s + hoursOf(e) * floors[i], 0)
    const low = rated ? days.reduce((m, e, i) => (e.rate < floors[i] - 0.005 ? Math.min(m, e.rate) : m), Infinity) : Infinity
    if (gross < floorPay - tol || low < Infinity) add('minWage', { r: cents(Math.min(low, gross / hours)), m: Math.max(...floors), place })
  } else if (gross > 0 && place && place !== 'out') add('minUnchecked')
  const paidOn = input.paidOn || today
  if (il && due != null && paidOn > due) add('late', { due, n: daysBetween(due, paidOn) })
  if (il && due == null) add('monthly')
  if (il && input.stub === 'no') add('noStub', { cash: input.how === 'cash' })
  const taken = Number(input.taken) || 0
  if (il && taken > 0 && input.agreed !== 'yes') add('taken', { t: cents(taken) })

  // Not problems: what the member should know about the comparison itself.
  // More than the log is not "more" when it is overtime the law gives and
  // his own rule left out.
  if (!rated) add('unrated')
  else if (gross > Math.max(expected, withOt) + tol) add('more', { d: cents(gross - Math.max(expected, withOt)) })
  return out
}

export const PROBLEMS = new Set(['short', 'otWeek', 'stubHours', 'minWage', 'late', 'monthly', 'noStub', 'taken', 'unpaidLate'])
export const problems = (r) => r.findings.filter((f) => PROBLEMS.has(f.id))
// Whether a check found nothing to look at: no problem, and nothing that
// stopped it comparing (no rate, no days) or that he should look at himself.
export const matches = (r) => r.days > 0 && !r.findings.some((f) => PROBLEMS.has(f.id) || ['unrated', 'more', 'noDays'].includes(f.id))

// A kept "not paid yet" check, as of today: past its due date it is late,
// and the days late keep counting.
export function asOf(result, today) {
  return {
    ...result,
    findings: result.findings.map((f) => (f.id === 'unpaidDue' && today > f.due) || f.id === 'unpaidLate'
      ? { id: 'unpaidLate', due: f.due, n: daysBetween(f.due, today) } : f),
  }
}

// The same day a year on (February 29 becomes March 1).
const nextYear = (k) => {
  const [y, m, d] = k.split('-').map(Number)
  return m === 2 && d === 29 ? `${y + 1}-03-01` : `${y + 1}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

// Paid leave by the log, job by job, for where the work is: the hours worked
// for that boss in the current 12 months, counted from the first day in the
// log for the job (the log can't know the boss's own 12-month year), and the
// leave they earn, up to the yearly cap. Leave carried over from earlier
// years and leave already used aren't in the log: the count can come out
// low, never high.
export function leaveByJob(entries, place, today) {
  const law = LEAVE[place]
  if (!law) return []
  const jobs = new Map()
  for (const e of entries) {
    if (typeof e.date !== 'string' || e.date > today || e.date < law.since) continue
    const j = e.contractor || ''
    const k = jobs.get(j) ?? { job: j, first: e.date, days: [] }
    k.days.push(e)
    if (e.date < k.first) k.first = e.date
    jobs.set(j, k)
  }
  return [...jobs.values()].map((k) => {
    let since = k.first
    while (nextYear(since) <= today) since = nextYear(since)
    const hours = k.days.reduce((s, e) => s + (e.date >= since ? hoursOf(e) : 0), 0)
    const earn = (rule) => Math.min(rule.cap, Math.floor(hours / rule.per))
    const row = { job: k.job, hours, since, first: k.first, earned: earn(law), from: addDays(k.first, law.after) }
    if (law.sick) row.sick = { earned: earn(law.sick), from: addDays(k.first, law.sick.after) }
    if (place === 'chicago') row.covered = covered(k.days)
    return row
  }).sort((a, b) => b.hours - a.hours)
}

// Any 120 days in a row with 80 hours or more for this boss.
function covered(days) {
  const s = [...days].sort((a, b) => a.date.localeCompare(b.date))
  let sum = 0, i = 0
  for (let j = 0; j < s.length; j++) {
    sum += hoursOf(s[j])
    while (daysBetween(s[i].date, s[j].date) >= CHICAGO_COVER.days) sum -= hoursOf(s[i++])
    if (sum >= CHICAGO_COVER.hours) return true
  }
  return false
}
