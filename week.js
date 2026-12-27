// "Just my own hours": the week, Sunday to Saturday, and the overtime in it.
//
// Someone who is not under the union agreement sets one simple overtime rule
// (Settings, Overtime). "After 40 hours a week" can only be worked out over
// the whole week, so each day is sealed as the hours worked at the straight
// rate, and the week's hours past 40 are added here, at half the week's
// regular rate on top of the straight pay already counted: the straight pay
// for every hour divided by the hours that had a rate (the federal "regular
// rate", 29 CFR 778.109). "After 8 a day" is split on the day itself and
// sealed that way, so the week only adds it up.

import { addDays, isDayKey } from './dates.js'

export const OT_RULES = ['week40', 'day8', 'none']
export const LUNCH_RULES = ['ask', 'deduct', 'never']
// How long his unpaid lunch is, in whole minutes: 30 unless he says (an hour
// is common, and taking 30 off an hour's lunch puts half an hour a day in the
// log he never worked).
export const LUNCH_MIN = { min: 5, max: 180, def: 30 }
export const lunchMinOk = (m) => Number.isInteger(m) && m >= LUNCH_MIN.min && m <= LUNCH_MIN.max

// What is stored, made safe: anything unknown falls back to the defaults.
export function readRules(raw) {
  let r = {}
  try { r = JSON.parse(raw || '{}') || {} } catch { r = {} }
  return {
    ot: OT_RULES.includes(r.ot) ? r.ot : 'week40',
    lunch: LUNCH_RULES.includes(r.lunch) ? r.lunch : 'ask',
    lunchMin: lunchMinOk(r.lunchMin) ? r.lunchMin : LUNCH_MIN.def,
  }
}

const weekday = (key) => {
  const [y, m, d] = String(key).split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay()
}
export const weekStart = (key) => addDays(key, -weekday(key))
const hoursOf = (e) => e.st + e.ot + (e.dt ?? 0)

// One day's split under the rule, for the form and the seal.
export function ownSplit(hours, rule) {
  if (rule === 'day8') return { st: Math.min(hours, 8), ot: Math.max(0, hours - 8), dt: 0 }
  return { st: hours, ot: 0, dt: 0 }
}

// entries: the active log (voided days already left out). today: YYYY-MM-DD.
export function weekTotals(entries, today, rule) {
  const start = weekStart(today), end = addDays(start, 6)
  const days = entries.filter((e) => typeof e.date === 'string' && e.date >= start && e.date <= end)
  const hours = days.reduce((s, e) => s + hoursOf(e), 0)
  if (rule !== 'week40') {
    return {
      start, end, hours, extra: 0,
      ot: days.reduce((s, e) => s + e.ot + (e.dt ?? 0), 0),
      pay: days.reduce((s, e) => s + (e.gross ?? 0), 0),
    }
  }
  const rated = days.filter((e) => e.rate > 0)
  const ratedHours = rated.reduce((s, e) => s + hoursOf(e), 0)
  const straight = rated.reduce((s, e) => s + hoursOf(e) * e.rate, 0)
  const ot = Math.max(0, hours - 40)
  // A week with any hours that have no rate has no pay to show: a premium
  // on an average of some of its days would be a number made up.
  if (ratedHours < hours) return { start, end, hours, ot, extra: null, pay: null }
  const extra = hours ? ot * (straight / hours) * 0.5 : 0
  return { start, end, hours, ot, extra, pay: straight + extra }
}

// The seven days of the week that holds `today`, Sunday first, for the bars on
// the week card: the hours on each, and how many of them are overtime under
// his rule. Past 40 a week that is whatever comes after the fortieth hour, so
// it depends on the days before it; after 8 a day it was split on the day.
export function weekDays(entries, today, rule) {
  const start = weekStart(today)
  let sum = 0
  return [0, 1, 2, 3, 4, 5, 6].map((i) => {
    const date = addDays(start, i)
    const on = entries.filter((e) => e.date === date)
    const hours = on.reduce((s, e) => s + hoursOf(e), 0)
    const ot = rule === 'week40'
      ? Math.max(0, sum + hours - 40) - Math.max(0, sum - 40)
      : on.reduce((s, e) => s + e.ot + (e.dt ?? 0), 0)
    sum += hours
    return { date, hours, ot }
  })
}

// The log the way a paycheck covers it: week by week, the newest first, each
// week with its days, the newest first. Two jobs on one day keep the order
// they were logged in. Whole weeks only, as many as it takes to show `min`
// days, so a week's total never stands over half its days. A day a phone
// sealed without a date comes last, in a group of its own (start null).
export function byWeek(entries, min = 30) {
  const dated = entries.filter((e) => isDayKey(e.date))
  const weeks = new Map()
  for (const e of [...dated].sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))) {
    const k = weekStart(e.date)
    if (!weeks.has(k)) weeks.set(k, [])
    weeks.get(k).push(e)
  }
  const out = []
  let shown = 0
  for (const [start, days] of weeks) {
    if (shown >= min) break
    out.push({ start, days })
    shown += days.length
  }
  const undated = entries.filter((e) => !isDayKey(e.date))
  if (undated.length && shown < min) out.push({ start: null, days: undated })
  return out
}
