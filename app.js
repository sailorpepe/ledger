// Ledger — your hours, your record.
//
// Two halves. The log is yours and never leaves this device. The filings are
// public and belong to every member. Neither one asks you to sign in.

import * as store from './store.js'
import {
  CERT_TYPES, sortCerts, statusOf, typeOf, cardAlerts, nativeAlerts, cardDateProblem,
  isISODate, localISO, MIN_DATE, MAX_DATE,
} from './certs.js'
import { createDictation } from './dictation.js'
import { STR } from './i18n.js'
import { overtimeSource } from './overtime.js'
import { watchForUpdate, entryBusy, updateCheck } from './update.js'
import { linkHtml, backupShaped, readWaiting } from './guard.js'
import { appVersion } from './version.js'
import { OT_RULES, LUNCH_RULES, LUNCH_MIN, lunchMinOk, readRules, ownSplit, weekTotals, weekStart, weekDays, byWeek } from './week.js'
import { timesheet, hoursOf, csvLine } from './timesheet.js'
import { PLACES, PAY_HOW, LEAVE, checkPaycheck, problems, matches, asOf, daysFor, leaveByJob } from './payday.js'
// Every "today" and every clock time in the app is in the log's zone, Central
// unless the member picks another — see dates.js.
import {
  localDayKey as dayKey, calendarKey, isDayKey, atLocal, finishAfter, rolledDate, daysBetween, monthOf, stepMonth,
  distinctDays, setZone, zoneChoice, zoneId, zoneDiffers, deviceZone, ZONES, DEVICE, shortDate, recentDate, addDays } from './dates.js'
import { seal, chainHead, verifyChain, serial, oneSealPerTap } from './chain.js'
import { dayTypeFor, holidayInWeek } from './daytype.js'
import { judge, workedHours, punchHours, toHalfHour, lunchClaim, floorSplit, shortDayRecord, shortDayLine, inGrievanceWindow, WILL_GRUNDY } from './showup.js'
import { liveNotices } from './notices.js'
import { reportHead } from './report.js'
import { backupDue, reminderKeys } from './backupnag.js'

/* ============================ language ============================ */
// Spanish is not a feature bolted on for show — a large share of the members
// this app exists for speak it first. Auto-detected from the phone, switchable
// in Settings, and every date routes through LOC() so "August 2" becomes
// "2 de agosto" for free.
const LANG_KEY = 'ledger.lang.v1'
// Polish is here for the many Polish laborers in Chicagoland who read it
// first, offered only when its words ship with the app.
const LANGS = ['en', 'es', 'pl'].filter((l) => STR[l])
function phoneLang() {
  const l = (navigator.language || '').toLowerCase()
  return l.startsWith('es') ? 'es' : l.startsWith('pl') && LANGS.includes('pl') ? 'pl' : 'en'
}
// A phone that ran an earlier build (it saved its skin) and never picked a
// language keeps the one it was showing: an update must not switch a member
// to Polish, his dates, or the language his mic listens in. He can pick
// Polski in Settings.
if (localStorage.getItem(LANG_KEY) == null && localStorage.getItem('ledger.theme.v1') != null) {
  localStorage.setItem(LANG_KEY, (navigator.language || '').toLowerCase().startsWith('es') ? 'es' : 'en')
}
let LANG = LANGS.includes(localStorage.getItem(LANG_KEY)) ? localStorage.getItem(LANG_KEY) : phoneLang()
// Polish nouns take three forms after a number (1 godzina, 2 godziny, 5
// godzin). A Polish phrase can carry <key>_one, _few and _many variants: the
// first number among its {placeholders} picks one by Polish plural rules, and
// a fraction (7.5) keeps the phrase itself. English and Spanish have none.
const PL_PLURAL = new Intl.PluralRules('pl')
function plVariant(key, phrase, vars) {
  const pl = STR.pl ?? {}
  if (!(`${key}_one` in pl || `${key}_few` in pl || `${key}_many` in pl)) return phrase
  for (const m of phrase.matchAll(/\{(\w+)\}/g)) {
    const v = vars[m[1]]
    // a job's name is never the count, even when it is a number ("1040")
    if (v == null || v === '' || m[1] === 'job') continue
    const n = Number(String(v).replace(/\s/g, '').replace(',', '.'))
    if (Number.isFinite(n)) return pl[`${key}_${PL_PLURAL.select(n)}`] ?? phrase
  }
  return phrase
}
function t(key, vars) {
  let out = (STR[LANG] && STR[LANG][key]) ?? STR.en[key] ?? key
  if (vars && LANG === 'pl') out = plVariant(key, out, vars)
  if (vars) for (const k in vars) out = out.split('{' + k + '}').join(vars[k])
  return out
}
function LOC() { return LANG === 'es' ? 'es-MX' : LANG === 'pl' ? 'pl-PL' : 'en' + '-US' }
// The split literal above is armor: an earlier build did a global 'en-US' →
// LOC() replacement that rewrote this very function's fallback into calling
// itself — an infinite recursion for every English-language user that only
// Spanish testing could miss. Never make this string match that pattern.

/* ============================ who it is for ============================ */
// Ledger was built for union laborers; anyone who works by the hour can use
// it too. "Just my own hours" keeps the punch clock, the sealed record, the
// cards, the calendar and paydays, and leaves out what belongs to the union:
// the agreement's day types and overtime ladder, the lunch claim and show-up
// floors, the wage scale, the Fox Valley pension meter, and the Local,
// Pension and Radar tabs. Overtime follows the one rule he sets (week.js).
// A phone that ran the app before this choice existed is a union member's.
const MODE_KEY = 'ledger.mode.v1'
const RULES_KEY = 'ledger.rules.v1'
const MODE = localStorage.getItem(MODE_KEY) === 'own' ? 'own' : 'union'
const OWN = () => MODE === 'own'
const ownRules = () => readRules(localStorage.getItem(RULES_KEY))
const setOwnRules = (patch) => localStorage.setItem(RULES_KEY, JSON.stringify({ ...ownRules(), ...patch }))
// Where the work is: which minimum wage and which paid leave law the payday
// check and the leave counter go by (payday.js). Not set until he says.
const PLACE_KEY = 'ledger.place.v1'
const ownPlace = () => { const p = localStorage.getItem(PLACE_KEY); return PLACES.includes(p) ? p : null }
document.documentElement.dataset.mode = MODE

/* ============================ time zone ============================ */
// The work is in Chicagoland, so the log goes by Central time whatever zone
// the phone is set to; a member working out of state picks his own in
// Settings. Read before anything below works out a date: the calendar's month
// is set while this file loads.
const ZONE_KEY = 'ledger.zone.v1'
setZone(localStorage.getItem(ZONE_KEY))
const ZONE_TEXT = {
  'America/Chicago': ['tzCentral', 'tzCentralSub'],
  'America/New_York': ['tzEastern', 'tzEasternSub'],
  'America/Denver': ['tzMountain', 'tzMountainSub'],
  'America/Phoenix': ['tzArizona', 'tzArizonaSub'],
  'America/Los_Angeles': ['tzPacific', 'tzPacificSub'],
  'America/Anchorage': ['tzAlaska', 'tzAlaskaSub'],
  'Pacific/Honolulu': ['tzHawaii', 'tzHawaiiSub'],
}
// "Central time", or the zone's own name for one a later version offered.
function zoneName() {
  const c = zoneChoice()
  return c === DEVICE ? t('tzPhoneName') : ZONE_TEXT[c] ? t(ZONE_TEXT[c][0]) : c
}
// A moment drawn as a date or a clock time, in the log's zone.
const inZone = (opts = {}) => ({ ...opts, timeZone: zoneId() })

/* ============================ native bridge ============================ */
// Present only inside the iOS shell. Every call is optional — the web app is
// complete without it; the bridge adds what Safari can't do: local
// notifications and on-device dictation (a browser's speech API sends the
// audio to a server, so the web build has no mic).
const NATIVE = window.webkit?.messageHandlers?.native ?? null
// Launch decision: notifications are OFF. The permission dialog on first open
// reads as the app asking for something before it has given anything — it
// stays dormant until it can be introduced properly (a card in Settings the
// member turns on himself). Dictation is unaffected.
const NOTIFICATIONS_ENABLED = false
function nativePost(msg) { try { NATIVE?.postMessage(msg) } catch { /* shell absent */ } }

/* ============================ helpers ============================ */

// With the keyboard up, an iPhone slides the page, and what is fixed to the
// screen goes with it: the strip that keeps the words off the clock left the
// clock, and the tab bar stuck out over the keys, cut in half. The strip
// follows by as much as it slid; the tab bar waits until the typing is done.
// Safari's own bars change the height too: only a field with the cursor in it
// can send the tab bar away.
//
// A form in a sheet slides as well: --over is how much of it went past the top
// of the screen, and its title and × come down as far, to stay below the clock.
// An iPhone counts a box's place from the top of the screen, Chrome from the
// top of the page, so the sheet's place is measured against the sheet itself.
// A phone on its side has no room for a title over the keys.
const seen = window.visualViewport
if (seen) {
  const follow = () => {
    const root = document.documentElement
    const field = document.activeElement?.matches('input, textarea, [contenteditable]')
    root.style.setProperty('--slid', `${Math.max(0, Math.round(seen.offsetTop))}px`)
    const typing = !!field && root.clientHeight - seen.height * seen.scale > 40
    root.classList.toggle('typing', typing)
    const top = (s) => $(s).getBoundingClientRect().top
    const form = typing && !$('#sheet').hidden && seen.height * seen.scale > 300
    const over = form ? seen.offsetTop - (top('.sheet-panel') - top('#sheet')) : -999
    root.style.setProperty('--over', `${Math.round(over)}px`)
  }
  seen.addEventListener('resize', follow)
  seen.addEventListener('scroll', follow)
  document.addEventListener('focusout', () => setTimeout(follow, 400))
}

// Offline. The native build carries its files with it; on the web they have to
// be cached on purpose, or the app is a blank screen in the one place it is
// most needed — a basement with no bars, at the end of the shift. Registered
// quietly and never blocking: if it fails, the app still works with signal.
// After an update this page is still running the code it booted with, so the
// new version is offered, and only between entries (update.js).
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  const sw = navigator.serviceWorker
  const offerUpdate = watchForUpdate({ sw, isBusy: () => entryBusy(document), show: showUpdateBar })
  const later = () => setTimeout(offerUpdate, 0)
  for (const ev of ['focusout', 'click', 'ledger:logchanged']) document.addEventListener(ev, later)
  addEventListener('load', () => sw.register('./sw.js').then((reg) => {
    const check = updateCheck(reg)
    document.addEventListener('visibilitychange', () => { if (!document.hidden) check() })
  }).catch(() => {}))
}

function showUpdateBar() {
  if ($('#updateBar')) return
  const bar = el(`<button type="button" class="update-bar" id="updateBar">${esc(t('updateReady'))}</button>`)
  bar.addEventListener('click', () => location.reload())
  document.body.append(bar)
  announce(t('updateReady'))
}

const $ = (s, r = document) => r.querySelector(s)
const $$ = (s, r = document) => [...r.querySelectorAll(s)]
const el = (h) => { const t = document.createElement('template'); t.innerHTML = h.trim(); return t.content.firstElementChild }
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))

const usd = (n) => n == null ? '—' : '$' + Math.round(n).toLocaleString(LOC())
const usdK = (n) => {
  if (n == null) return '—'
  const a = Math.abs(n)
  // A billion stays in millions, with its comma: $6,140M, not $6140M. ("B"
  // reads as billón — a trillion — in Spanish.)
  if (a >= 1e7) return '$' + Math.round(n / 1e6).toLocaleString(LOC()) + 'M'
  if (a >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M'
  if (a >= 1e3) return '$' + Math.round(n / 1e3) + 'K'
  return '$' + Math.round(n)
}
const num = (n) => n == null ? '—' : n.toLocaleString(LOC())
const pct = (n) => n == null ? '—' : n + '%'
// 1st, 2nd, 3rd; in Spanish 1.º, 2.º, 3.º.
const ord = (n) => {
  if (LANG === 'es') return `${n}.º`
  // In Polish an ordinal is the number and a full stop: 10. z 13.
  if (LANG === 'pl') return `${n}.`
  const s = ['th', 'st', 'nd', 'rd'], v = n % 100
  return n + (s[(v - 20) % 10] || s[v] || s[0])
}
const hrs = (n) => Number.isInteger(n) ? String(n) : n.toFixed(1)
const cap = (s) => String(s).charAt(0).toUpperCase() + String(s).slice(1)

// Plain words loud, references quiet. A reference is the article and
// paragraph, the code section or the agreement's name and years that a
// sentence rests on. It stays on the screen, because it is what makes the
// sentence checkable, and it is drawn in the quiet ink so the eye lands on
// the words first. This only ever wraps text as it is PAINTED: a sealed
// note, its hash and a backup are read, never rewritten, so a day sealed
// before this existed greys the same way. It takes text already escaped.
const REF_RE = /\((?:Art\.|¶|29 CFR|77 Ill\.|ANSI)[^()]*(?:\([^()]*\)[^()]*)*\)\.?|(?:Art\. \d+(?: ¶\d+)?(?:(?:,| and| y) ¶\d+)*|¶\d+)(?: \((?:2021–2026 CAICA|CAICA 2021–2026)\))?|\((?:2021–2026 CAICA|CAICA 2021–2026)\)/g
const quiet = (escaped) => String(escaped ?? '').replace(REF_RE, '<span class="ref">$&</span>')

// A label that ends in its reference, "Funded percentage (Schedule MB line
// 4a)": the plain name, and the reference to draw quietly under it.
function splitRef(label) {
  const m = /^(.*\S)\s*\(([^()]+)\)$/.exec(String(label ?? ''))
  return m ? { plain: m[1], ref: m[2] } : { plain: String(label ?? ''), ref: '' }
}
// The first sentence of a line, and the rest of it.
function firstSentence(s) {
  const i = String(s).indexOf('. ')
  return i < 0 ? [String(s), ''] : [String(s).slice(0, i + 1), String(s).slice(i + 2)]
}

// The Fox Valley plan year runs June 1 – May 31. Hours are counted against it,
// so the log counts against it too, from today in the log's zone.
function planYearOf(today = dayKey()) {
  const [y, m] = today.split('-').map(Number)
  return m >= 6 ? y : y - 1
}
// Work dates are YYYY-MM-DD, so the plan year is a range of them.
const inPlanYear = (date, py) => typeof date === 'string' && date >= `${py}-06-01` && date <= `${py + 1}-05-31`

/* ============================ the log ============================ */
// Append-only and hash-chained. Every entry commits to the one before it, so a
// later edit breaks the chain and the export says so. That is the whole point:
// a record made the day it happened is worth far more than one reconstructed
// two years later by someone with a reason to remember it differently.

// The log lives in IndexedDB (see store.js). This array is a mirror kept in
// memory so every render stays synchronous; the database is written through on
// each append and is the thing that survives a reload.
let LOG = []
const readLog = () => LOG

async function loadLog() {
  const moved = await store.migrateLegacy()
  LOG = await store.readAll()
  return moved
}

// Things that turn out to matter months later, when you can't remember which
// Tuesday it was. Cheap to flag now, impossible to reconstruct later.
//
// A note is spoken or typed in his language, so each flag reads English and
// Spanish. The Spanish half is stems, held off only by a letter before them:
// a JavaScript \b counts an accented letter as a break, so "me caí" can't
// end on one. The character before a stem is matched rather than looked
// behind at: iOS 16.0 to 16.3 can't parse a lookbehind, and one regex it
// can't parse stops the whole app.
//
// The English half matches the hurt, not a bare word. "Cut", "burn",
// "fell" and "missing" are every day on a job (saw-cut the slab, rain fell,
// missing two guys), and a wrong Injury flag is sealed for good, so those
// count only next to a body, a person, what he fell off or the gear that
// went missing. "Got cut" on a job is mostly being sent home or laid off,
// so it counts only with the hurt after it: bad, deep, to the bone, or on,
// by, with or from the thing that did it, not the crew, the job or the day.
// A Spanish stem that is also an English word takes a Spanish ending:
// "80 grit" is sandpaper, "gritó" is the foreman.
const FLAGS = [
  { id: 'injury',  label: 'Injury',        re: /\b(hurts?|injur\w*|hospital|ambulance|first aid|(strain|sprain)(ed|s)?|back went|stitches|passed out|heat (stroke|exhaustion)|(i|he|she|we|they|someone|somebody|guy|worker|laborer|apprentice|foreman|operator|co-?worker|partner|buddy) (fell|tripped|slipped(?! (me|us|him|them)\b))(?! ((behind|short|asleep|through|apart|up|out|away)|(the |a )?(breakers?|gfc?is?|circuit))\b)|fell (off|from|down|into|through) ((a|an|the|my|his|her|their|that|this|some)|(ladder|scaffold\w*|roof|deck|trench|hole|stairs?|steps|platform|lift|truck|forms?|edge|wall|beam|floor|opening|skylight)s?)|fell \d+ ?(feet|foot|ft)|(slipped|tripped) (on|off|and|over|into|down)|(took|had) a (bad |hard )?fall|(got|gets|getting) (hurt|struck|cut( (on|by|with|from|off) ((a|an|the|my|his|her|their|that|this|some) )?((piece of|pieces of|sharp|flying|falling|hot|rusty|broken|loose|metal|steel) )?((rebar|saw|blade|grinder|knife|razor|box ?cutter|cutter|sheet ?metal|metal|tin|flashing|glass|wire|steel|pipe|nail|screw|edge|stud|debris|chisel|trowel|shears|snips|banding|strap)s?|(hand|finger|thumb|arm|leg|head|face|foot|feet|toe|knee|wrist|ankle|eye|lip|nose|rib|back|shoulder|neck|shin|chest|hip|elbow|palm|knuckle)s?)|( (pretty|real|really|so))? bad(ly)?| deep| open| to the bone)|burn(ed|t)? (on|by|with|from) ((a|an|the|my|his|her|their|that|this|some) )?((piece of|pieces of|sharp|flying|falling|hot|rusty|broken|loose|metal|steel) )?((torch|tar|exhaust|muffler|pipe|concrete|cement|lime|chemical|acid|steam|grease|asphalt|blacktop|fire|flame|welder|welding|slag|spark|sun|heater|salamander|kettle|wire|power line)s?|(hand|finger|thumb|arm|leg|head|face|foot|feet|toe|knee|wrist|ankle|eye|lip|nose|rib|back|shoulder|neck|shin|chest|hip|elbow|palm|knuckle)s?)|hit (by|in|on|with) ((a|an|the|my|his|her|their|that|this|some) )?((piece of|pieces of|sharp|flying|falling|hot|rusty|broken|loose|metal|steel) )?((rebar|pipe|beam|board|plank|2x4|block|brick|bucket|hammer|tool|form|chunk|rock|stone|concrete|slab|lumber|pallet|chain|cable|door|gate|load|bundle|bag|debris|forklift|truck|excavator|backhoe|bobcat|skid ?steer|loader|machine|crane|hook|boom|car|trailer|ladder|scaffold\w*|steel|metal|wrench|bar|sledge\w*|jackhammer|shovel|stud)s?|(hand|finger|thumb|arm|leg|head|face|foot|feet|toe|knee|wrist|ankle|eye|lip|nose|rib|back|shoulder|neck|shin|chest|hip|elbow|palm|knuckle)s?)|(smashed|crushed|pinned) (by|under|between|in) ((a|an|the|my|his|her|their|that|this|some) )?((piece of|pieces of|sharp|flying|falling|hot|rusty|broken|loose|metal|steel) )?((rebar|pipe|beam|board|plank|2x4|block|brick|bucket|hammer|tool|form|chunk|rock|stone|concrete|slab|lumber|pallet|chain|cable|door|gate|load|bundle|bag|debris|forklift|truck|excavator|backhoe|bobcat|skid ?steer|loader|machine|crane|hook|boom|car|trailer|ladder|scaffold\w*|steel|metal|wrench|bar|sledge\w*|jackhammer|shovel|stud)s?|(hand|finger|thumb|arm|leg|head|face|foot|feet|toe|knee|wrist|ankle|eye|lip|nose|rib|back|shoulder|neck|shin|chest|hip|elbow|palm|knuckle)s?|walls?|forms?|rollers?|wheels?|tracks?))|(fell|dropped|landed|came down) on (my|his|her|their|\w+'s) (hand|finger|thumb|arm|leg|head|face|foot|feet|toe|knee|wrist|ankle|eye|lip|nose|rib|back|shoulder|neck|shin|chest|hip|elbow|palm|knuckle)s?|(something|stuff|(rebar|pipe|beam|board|plank|2x4|block|brick|bucket|hammer|tool|form|chunk|rock|stone|concrete|slab|lumber|pallet|chain|cable|door|gate|load|bundle|bag|debris|forklift|truck|excavator|backhoe|bobcat|skid ?steer|loader|machine|crane|hook|boom|car|trailer|ladder|scaffold\w*|steel|metal|wrench|bar|sledge\w*|jackhammer|shovel|stud)s?) (fell|dropped|landed|came down) on (me|him|her|them|us|(?!(the|a|an|it|its|top|time|site|floor|ground|deck|slab|schedule|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b)\w+)|(cut|burn(ed|t)?|hit|smashed|crushed|broke|twisted|banged) (my|his|her|their) (hand|finger|thumb|arm|leg|head|face|foot|toe|knee|wrist|ankle|eye|lip|nose|rib)s?|(cut|burn(ed|t)?) (myself|himself|herself|themselves)|(cut|gash|burn)s? on (my|his|her|their)|(concrete|cement|chemical|lime) burns?)\b|(^|[^\p{L}])(lastim|herid|me ca[ií]|se cay[oó]|ambulancia|hospital|primeros auxilios|me torc[ií]|quemadura)|(^|[^\p{L}])((by[lł]|mia[lł]\p{L}*|mieli\p{L}*|mamy|zdarzy[lł] si[eę]|dosz[lł]o do|po|przy|o|zg[lł]osi\p{L}*|zg[lł]asza\p{L}*|raport\p{L}*|ci[eę][zż]ki|powa[zż]ny|gro[zź]ny|[sś]miertelny|tragiczny) wypad(ek|ku|kiem|ki|k[oó]w)(?!\p{L})(?! (drogow|samochodow|na (autostrad|highway|hajwej|tollway|drodze|i-?\d|\d)|w korku))|wypad(ek|ku|ki) (na|przy|w) (budow|prac|robo|site|sajc|job)|^wypad(ek|ku)(?!\p{L})(?! (nie|brak|zero|drogow|samochodow|na (autostrad|highway|hajwej|tollway|drodze|i-?\d|\d)|w korku))|wypad(ek|ku) (z|ze) (d[zź]wig|kopar|w[oó]zk|maszyn|udzia[lł]em|wysoko|rusztow|drabin|pi[lł]|bobcat|zwy[zż]k)|wypadkow(y|a|e|ego|ym)(?!\p{L})|uraz(u|y|em|ów|ow|ami)?(?!\p{L})|obra[zż]eni(a|ami|ach)(?!\p{L})|kontuzj\p{L}*|skalecz\p{L}*|pokalecz\p{L}*|porani\p{L}*|zrani\p{L}*|rann(y|ego|ych|emu|ym|i)(?!\p{L})(?! (ptasz|zmian|szycht|autobus|poci[aą]g|transport|dojazd|kurs))|ranna(?!\p{L})(?! (zmian|szycht|kaw|por|godz))|(rozci|przeci|zaci|przyci|rozbi|st[lł]uk|st[lł]uc|pot[lł]uk|pot[lł]uc|zmia[zż]d[zż]|przytrza[sś]?n|przygni[oe]t|przygniot|uderzy|waln|r[aą]bn|pierdoln|jebn|przypali|poparzy|oparzy|sparzy|przebi|z[lł]ama|skr[eę]c|pokalecz|skalecz|uszkodzi|zrani|porani|zwichn|wykr[eę]ci|przetr[aą]ci|uci[eęaą]|odci[eęaą]|p[eę]k[lł]|p[eę]kni[eę]t|pobit|wybi|przejecha|najecha|wci[aą]gn|wkr[eę]ci[lł]o|nadwyr[eę][zż]|naderwa|odmrozi|zdr[eę]twia|dr[eę]twiej)\p{L}* (si[eę] )?((sobie|mu|mi|jej|go|mnie|j[aą]|nam|nas|im|ich) )?(si[eę] )?(\p{L}+(em|ą|ami) )?((w|we|po|o|na|mi[eę]dzy|przez) )?(g[lł]ow(a|ę|e|y|ie|ą)|[lł]eb|[lł]ba|[lł]bie|nog(a|ę|e|i|ą|ami|ach)|nodze|r[eę]k(a|ę|e|i|ą|ami|ach|u)|r[eę]ce|palc(a|e|u|y|ami|ach|ów|ow)|palec|plec(y|ów|ow|ach|ami)|bark(u|i|iem)?|ok(a|u)|oczy|oczu|twarz(y)?|nos(a|ie)?|ucho|ucha|uszy|[zż]ebr(o|a|em|ach)|nadgarst(ek|ka|ku)|[lł]ok(ie[cć]|cia|ciu)|kr[eę]gos[lł]up(a|ie)?|krzy[zż](a|u)?|kark(u)?|szyj(a|ę|e|i)|szyi|biodr(o|a|ze)|kciuk(a|iem)?|paznok\p{L}*|d[lł]o[nń]|d[lł]oni|sk[oó]r(a|ę|y|ze)|brzuch(a|u)?|klatk(a|ę|i|ą) piersiow\p{L}*|obojczyk(a|u)?|ko[sś][cć]|ko[sś]ci|[lł]ydk(a|ę|i|ą)|udo|pi[eę]t(a|ę|y)|[sś]ci[eę]gn\p{L}*|mi[eę]sie[nń]|mi[eę][sś]ni(a|e)?)(?!\p{L})|(rozci|przeci|zaci|przyci|rozbi|st[lł]uk|st[lł]uc|pot[lł]uk|pot[lł]uc|zmia[zż]d[zż]|przytrza[sś]?n|przygni[oe]t|przygniot|uderzy|waln|r[aą]bn|pierdoln|jebn|przypali|poparzy|oparzy|sparzy|przebi|z[lł]ama|skr[eę]c|pokalecz|skalecz|uszkodzi|zrani|porani|zwichn|wykr[eę]ci|przetr[aą]ci|uci[eęaą]|odci[eęaą]|p[eę]k[lł]|p[eę]kni[eę]t|pobit|wybi|przejecha|najecha|wci[aą]gn|wkr[eę]ci[lł]o|nadwyr[eę][zż]|naderwa|odmrozi|zdr[eę]twia|dr[eę]twiej)\p{L}* (si[eę] (sobie|mu|mi|jej|go|mnie|j[aą]|nam|nas|im|ich)? ?|(sobie|mu|mi|jej|go|mnie|j[aą]|nam|nas|im|ich) (si[eę] )?)(\p{L}+(em|ą|ami) )?((w|we|po|o|na|mi[eę]dzy|przez) )?(oko|kolan(o|a|ie|em)|stop(a|ę|e|y|ą|ie)|kostk(a|ę|e|i|ą)|kostce|rami(ę|e|enia|eniu|ona))(?!\p{L})|(skr[eę]ci[lł](em|am|a|e[sś]|a[sś])?|skr[eę]con\p{L}*|zwichn\p{L}*|wykr[eę]ci[lł](em|am|a)?|st[lł]uk[lł]\p{L}*|st[lł]uc\p{L}*|pot[lł]uk[lł]\p{L}*|z[lł]ama[lł](em|am|a)?|z[lł]aman\p{L}*|nadwyr[eę][zż]\p{L}*|naderwa\p{L}*|zmia[zż]d[zż]\p{L}*|przygni[oe]t\p{L}*|przygniot\p{L}*|przytrza[sś]?n\p{L}*|poparzy\p{L}*|oparzy\p{L}*|skalecz\p{L}*|pokalecz\p{L}*|zrani\p{L}*|bol(i|[aą]|a[lł]\p{L}*|e[cć])|b[oó]l(u|e|em)?|spuch\p{L}*)(?!\p{L}) (si[eę] )?((sobie|mu|mi|jej|go|mnie|j[aą]|nam|nas|im|ich) )?(si[eę] )?(\p{L}+(em|ą|ami) )?((w|we|po|o|na|mi[eę]dzy|przez) )?(oko|kolan(o|a|ie|em)|stop(a|ę|e|y|ą|ie)|kostk(a|ę|e|i|ą)|kostce|rami(ę|e|enia|eniu|ona))(?!\p{L})|(dosta|pry[sś]n|chlapn|chlusn|gw[oó][zź]d\p{L}* (wbi|wszed|wesz[lł]|przebi|przeszed|utkwi))\p{L}* (si[eę] )?((sobie|mu|mi|jej|go|mnie|j[aą]|nam|nas|im|ich) )?(si[eę] )?(\p{L}+ ){0,2}(w|we|przez) ((g[lł]ow(a|ę|e|y|ie|ą)|[lł]eb|[lł]ba|[lł]bie|nog(a|ę|e|i|ą|ami|ach)|nodze|r[eę]k(a|ę|e|i|ą|ami|ach|u)|palc(a|e|u|y|ami|ach|ów|ow)|palec|plec(y|ów|ow|ach|ami)|bark(u|i|iem)?|ok(a|u)|oczy|oczu|twarz(y)?|nos(a|ie)?|ucho|ucha|uszy|[zż]ebr(o|a|em|ach)|nadgarst(ek|ka|ku)|[lł]ok(ie[cć]|cia|ciu)|kr[eę]gos[lł]up(a|ie)?|krzy[zż](a|u)?|kark(u)?|szyj(a|ę|e|i)|szyi|biodr(o|a|ze)|kciuk(a|iem)?|paznok\p{L}*|d[lł]o[nń]|d[lł]oni|sk[oó]r(a|ę|y|ze)|brzuch(a|u)?|klatk(a|ę|i|ą) piersiow\p{L}*|obojczyk(a|u)?|[lł]ydk(a|ę|i|ą)|udo|pi[eę]t(a|ę|y)|[sś]ci[eę]gn\p{L}*|mi[eę]sie[nń]|mi[eę][sś]ni(a|e)?)(?!\p{L})|(oko|kolan(o|a|ie|em)|stop(a|ę|e|y|ą|ie)|kostk(a|ę|e|i|ą)|kostce|rami(ę|e|enia|eniu|ona))(?!\p{L}))|(uderzy|waln|trafi|pierdoln|jebn|wbi)\p{L}* (si[eę] )?((sobie|mu|mi|jej|go|mnie|j[aą]|nam|nas|im|ich) )?(si[eę] )?(\p{L}+ ){0,2}(w|we|przez) (g[lł]ow(a|ę|e|y|ie|ą)|[lł]eb|[lł]ba|[lł]bie|nog(a|ę|e|i|ą|ami|ach)|nodze|r[eę]k(a|ę|e|i|ą|ami|ach|u)|palc(a|e|u|y|ami|ach|ów|ow)|palec|plec(y|ów|ow|ach|ami)|bark(u|i|iem)?|ok(a|u)|oczy|oczu|twarz(y)?|nos(a|ie)?|ucho|ucha|uszy|[zż]ebr(o|a|em|ach)|nadgarst(ek|ka|ku)|[lł]ok(ie[cć]|cia|ciu)|kr[eę]gos[lł]up(a|ie)?|krzy[zż](a|u)?|kark(u)?|szyj(a|ę|e|i)|szyi|biodr(o|a|ze)|kciuk(a|iem)?|paznok\p{L}*|d[lł]o[nń]|d[lł]oni|sk[oó]r(a|ę|y|ze)|brzuch(a|u)?|klatk(a|ę|i|ą) piersiow\p{L}*|obojczyk(a|u)?|[lł]ydk(a|ę|i|ą)|udo|pi[eę]t(a|ę|y)|[sś]ci[eę]gn\p{L}*|mi[eę]sie[nń]|mi[eę][sś]ni(a|e)?)(?!\p{L})|(uderzy|waln|trafi|pierdoln|jebn|wbi)\p{L}* (si[eę] (sobie|mu|mi|jej|go|mnie|j[aą]|nam|nas|im|ich)? ?|(sobie|mu|mi|jej|go|mnie|j[aą]|nam|nas|im|ich) (si[eę] )?)(\p{L}+ ){0,2}(w|we|przez) ((oko|kolan(o|a|ie|em)|stop(a|ę|e|y|ą|ie)|kostk(a|ę|e|i|ą)|kostce|rami(ę|e|enia|eniu|ona))(?!\p{L})|r[eę]ce(?!\p{L}))|(uderzy|trafi|potr[aą]ci|zahaczy|przejecha|najecha|przygni[oó]t)\p{L}* (mnie|go|j[aą]|nas|ich) (\p{L}+(em|ą|ami)|(co[sś]|belk\p{L}*|rur\p{L}*|ceg[lł]\p{L}*|bloczek|bloczk\p{L}*|pustak\p{L}*|desk\p{L}*|kawa[lł]\p{L}*|kamie\p{L}*|wiadr\p{L}*|m[lł]ot\p{L}*|narz[eę]dzi\p{L}*|szalun\p{L}*|p[lł]yt\p{L}*|pr[eę]t\p{L}*|zbrojeni\p{L}*|palet\p{L}*|worek|worki|blach\p{L}*|klucz\p{L}*|drabin\p{L}*|ci[eę][zż]ar\p{L}*|[lł]adun\p{L}*|kraw[eę][zż]nik\p{L}*|kostk\p{L}*)|w[oó]zek|d[zź]wig\p{L}*|kopark\p{L}*|bobcat\p{L}*|auto|samoch[oó]d|ci[eę][zż]ar[oó]wk\p{L}*|[lł]y[zż]k\p{L}*)(?!\p{L})|(uderzy|potr[aą]ci|zahaczy|przejecha|najecha|przygni[oó]t)\p{L}* (koleg|ch[lł]opak|robotnik|pracownik|operator|cz[lł]owiek|brygadzist|pomocnik|praktykant)\p{L}*|nadzia\p{L}* si[eę] na|si[eę] nadzia\p{L}* na|odmro[zż]eni\p{L}*|odmro[zż]on\p{L}*|ciemno przed oczami|zaci[aą][lł](em|am) si[eę]|zaci\p{L}* si[eę] (no[zż]em|nozem|no[zż]ykiem|ostrzem|pi[lł]ą|pilą|blachą|szk[lł]em|tapeciak\p{L}*|szlifierk[aą]|flex\p{L}*)|wypad\p{L}* (mu |mi |jej )(bark|staw\p{L}*)|krwawi\p{L}*|krwotok\p{L}*|(lecia|leci|ciek|pola|polecia|tryska|la[lł]a si[eę]|leje si[eę]|sika|sikn)\p{L}* (mu |mi |jej |im )?krew|krew (mu |mi |jej )?(lecia|leci|ciek|pola|polecia|tryska|si[eę] la|sika)|przygni(o|e)t\p{L}* (go|mnie|j[aą]|ich|nas)(?!\p{L})|zasypa\p{L}* (go|mnie|j[aą]|ich|nas)(?!\p{L})|(u|po)gryz\p{L}* (mnie|go|j[aą])(?!\p{L})|(g[lł]ow(a|ę|e|y|ie|ą)|[lł]eb|[lł]ba|[lł]bie|nog(a|ę|e|i|ą|ami|ach)|nodze|r[eę]k(a|ę|e|i|ą|ami|ach|u)|r[eę]ce|palc(a|e|u|y|ami|ach|ów|ow)|palec|plec(y|ów|ow|ach|ami)|bark(u|i|iem)?|ok(a|u)|oczy|oczu|twarz(y)?|nos(a|ie)?|ucho|ucha|uszy|[zż]ebr(o|a|em|ach)|nadgarst(ek|ka|ku)|[lł]ok(ie[cć]|cia|ciu)|kr[eę]gos[lł]up(a|ie)?|krzy[zż](a|u)?|kark(u)?|szyj(a|ę|e|i)|szyi|biodr(o|a|ze)|kciuk(a|iem)?|paznok\p{L}*|d[lł]o[nń]|d[lł]oni|sk[oó]r(a|ę|y|ze)|brzuch(a|u)?|klatk(a|ę|i|ą) piersiow\p{L}*|obojczyk(a|u)?|ko[sś][cć]|ko[sś]ci|[lł]ydk(a|ę|i|ą)|udo|pi[eę]t(a|ę|y)|[sś]ci[eę]gn\p{L}*|mi[eę]sie[nń]|mi[eę][sś]ni(a|e)?)(?!\p{L}) (mu |mi |jej |mam |ma |mnie |go |j[aą] )?(z[lł]aman|p[eę]kni[eę]t|zwichni[eę]t|rozci[eę]t|spuchni[eę]t|spuch(n|[lł])|pobit|krwawi|sin(y|a|e)(?!\p{L})|boli|bol[aą]|bola[lł]|zdr[eę]twia|dr[eę]twiej)|(oko|kolan(o|a|ie|em)|stop(a|ę|e|y|ą|ie)|kostk(a|ę|e|i|ą)|kostce|rami(ę|e|enia|eniu|ona))(?!\p{L}) (mu |mi |jej |mam |ma |mnie |go |j[aą] )?(z[lł]aman|zwichni[eę]t|spuchni[eę]t|spuch(n|[lł])|boli|bol[aą]|bola[lł])|(bol(i|[aą]|a[lł]\p{L}*|e[cć]|e[sś]n\p{L}*)|b[oó]l(u|e|em|ach)?)(?!\p{L}) (\p{L}+ )?(g[lł]ow(a|ę|e|y|ie|ą)|[lł]eb|[lł]ba|[lł]bie|nog(a|ę|e|i|ą|ami|ach)|nodze|r[eę]k(a|ę|e|i|ą|ami|ach|u)|r[eę]ce|palc(a|e|u|y|ami|ach|ów|ow)|palec|plec(y|ów|ow|ach|ami)|bark(u|i|iem)?|ok(a|u)|oczy|oczu|twarz(y)?|nos(a|ie)?|ucho|ucha|uszy|[zż]ebr(o|a|em|ach)|nadgarst(ek|ka|ku)|[lł]ok(ie[cć]|cia|ciu)|kr[eę]gos[lł]up(a|ie)?|krzy[zż](a|u)?|kark(u)?|szyj(a|ę|e|i)|szyi|biodr(o|a|ze)|kciuk(a|iem)?|paznok\p{L}*|d[lł]o[nń]|d[lł]oni|sk[oó]r(a|ę|y|ze)|brzuch(a|u)?|klatk(a|ę|i|ą) piersiow\p{L}*|obojczyk(a|u)?|ko[sś][cć]|ko[sś]ci|[lł]ydk(a|ę|i|ą)|udo|pi[eę]t(a|ę|y)|[sś]ci[eę]gn\p{L}*|mi[eę]sie[nń]|mi[eę][sś]ni(a|e)?|oko|kolan(o|a|ie|em)|stop(a|ę|e|y|ą|ie)|kostk(a|ę|e|i|ą)|kostce|rami(ę|e|enia|eniu|ona))(?!\p{L})|(r[eę]k\p{L}*|nog\p{L}*|nodze|palc\p{L}*|palec|nadgarst\p{L}*|stop[aęy]|kostk[aęi]) (\p{L}+ )?w gipsie|gips\p{L}* na (r[eę]ce|r[eę]k\p{L}*|nodze|nog\p{L}*|nadgarst\p{L}*|palc\p{L}*|stop\p{L}*)|(strzeli|strzyk|strzykn|chwyci|z[lł]apa|zablokowa|wysiad|rw)\p{L}* (mi |mnie |go |mu |jej |j[aą] )?(\p{L}+ )?(w |we )?(krzy[zż]\p{L}*|plec\p{L}*|kr[eę]gos[lł]up\p{L}*|korzon\p{L}*|l[eę]d[zź]wi\p{L}*|kark\p{L}*)|(krzy[zż]|plecy|kr[eę]gos[lł]up|korzonki?) (mi |mu |jej )?(wysiad|siad[lł]|strzeli|zablokowa|nawali|wysiad[lł])|zwichn\p{L}*|naderwa[lł](em|am|a)?(?!\p{L})|(naderwa|nadwyr[eę][zż]|zerwa)\p{L}* (sobie |mu |mi |jej )?(\p{L}+ )?(mi[eę][sś]\p{L}*|[sś]ci[eę]gn\p{L}*|wi[eę]zad\p{L}*|achilles\p{L}*)|nadwyr[eę][zż]\p{L}*|przepuklin\p{L}*|siniak\p{L}*|pot[lł]uk[lł](em|am|e[sś]|a[sś])? si[eę]|(nadepn|stan[aą]|stan[eę]|wszed|wesz)\p{L}* na gw[oó][zź]d|wpad\p{L}* (mi |mu |jej )?(\p{L}+ )?do (oka|oczu)|zrobi\p{L}* (sobie |mu |jej )krzywd|spad(ł|l)(em|am|e[sś]|a[sś]|i[sś]my|y[sś]my)(?!\p{L})|spad(ł|l|li)(?!\p{L}) (z|ze|do|przez) (wysoko[sś]ci|rusztowa\p{L}*|drabin\p{L}*|dach\p{L}*|strop\p{L}*|schod\p{L}*|platform\p{L}*|podno[sś]nik\p{L}*|zwy[zż]k\p{L}*|wykop\p{L}*|row(u|y)|dziur\p{L}*|otw[oó]r\p{L}*|otwor\p{L}*|szalun\p{L}*|[sś]cian\p{L}*|belk\p{L}*|ci[eę][zż]ar[oó]wk\p{L}*|auta|samochodu|paki|trak\p{L}*|truck\p{L}*|pomost\p{L}*|kosz(a|u)|kontener\p{L}*|szyb(u)?|pi[eę]tr(a|ze)|deck\p{L}*|\d+ ?(st[oó]p|stopy|ft|feet|metr\p{L}*))|spad(ł|l|[lł]a|[lł]o|[lł]y|li)(?!\p{L}) ((mu|mi|jej|im|nam) (\p{L}+ )?)?na (g[lł]ow(a|ę|e|y|ie|ą)|[lł]eb|[lł]ba|[lł]bie|nog(a|ę|e|i|ą|ami|ach)|nodze|r[eę]k(a|ę|e|i|ą|ami|ach|u)|r[eę]ce|palc(a|e|u|y|ami|ach|ów|ow)|palec|plec(y|ów|ow|ach|ami)|bark(u|i|iem)?|ok(a|u)|oczy|oczu|twarz(y)?|nos(a|ie)?|ucho|ucha|uszy|[zż]ebr(o|a|em|ach)|nadgarst(ek|ka|ku)|[lł]ok(ie[cć]|cia|ciu)|kr[eę]gos[lł]up(a|ie)?|krzy[zż](a|u)?|kark(u)?|szyj(a|ę|e|i)|szyi|biodr(o|a|ze)|kciuk(a|iem)?|paznok\p{L}*|d[lł]o[nń]|d[lł]oni|sk[oó]r(a|ę|y|ze)|brzuch(a|u)?|klatk(a|ę|i|ą) piersiow\p{L}*|obojczyk(a|u)?|ko[sś][cć]|ko[sś]ci|[lł]ydk(a|ę|i|ą)|udo|pi[eę]t(a|ę|y)|[sś]ci[eę]gn\p{L}*|mi[eę]sie[nń]|mi[eę][sś]ni(a|e)?)(?!\p{L})|spad(ł|l|[lł]a|[lł]o|[lł]y|li)(?!\p{L}) (mu|mi|jej|im|nam) (\p{L}+ )?na (oko|kolan(o|a|ie|em)|stop(a|ę|e|y|ą|ie)|kostk(a|ę|e|i|ą)|kostce|rami(ę|e|enia|eniu|ona))(?!\p{L})|spad(ł|l|[lł]a|[lł]o|[lł]y|li)(?!\p{L}) na (mnie|niego|ni[aą]|nich|nas) (co[sś]|belk\p{L}*|rur\p{L}*|ceg[lł]\p{L}*|bloczek|bloczk\p{L}*|pustak\p{L}*|desk\p{L}*|kawa[lł]\p{L}*|kamie\p{L}*|wiadr\p{L}*|m[lł]ot\p{L}*|narz[eę]dzi\p{L}*|szalun\p{L}*|p[lł]yt\p{L}*|pr[eę]t\p{L}*|zbrojeni\p{L}*|palet\p{L}*|worek|worki|blach\p{L}*|klucz\p{L}*|drabin\p{L}*|ci[eę][zż]ar\p{L}*|[lł]adun\p{L}*|kraw[eę][zż]nik\p{L}*|kostk\p{L}*)|(co[sś]|belk\p{L}*|rur\p{L}*|ceg[lł]\p{L}*|bloczek|bloczk\p{L}*|pustak\p{L}*|desk\p{L}*|kawa[lł]\p{L}*|kamie\p{L}*|wiadr\p{L}*|m[lł]ot\p{L}*|narz[eę]dzi\p{L}*|szalun\p{L}*|p[lł]yt\p{L}*|pr[eę]t\p{L}*|zbrojeni\p{L}*|palet\p{L}*|worek|worki|blach\p{L}*|klucz\p{L}*|drabin\p{L}*|ci[eę][zż]ar\p{L}*|[lł]adun\p{L}*|kraw[eę][zż]nik\p{L}*|kostk\p{L}*) spad(ł|l|[lł]a|[lł]o|[lł]y|li)(?!\p{L}) na (mnie|niego|ni[aą]|nich|nas)(?!\p{L})|upad(ł|l)(em|am|e[sś]|i|i[sś]my)?(?!\p{L})(?! (nam |mi )?(plan|projekt|pomys[lł]|temat|interes|biznes|kontrakt|przetarg))|upad[lł]a (na|ze?|do|przez|i (si[eę]|z[lł]ama|uderzy|st[lł]u|pot[lł]u))(?!\p{L})|(mia[lł]\p{L}*|by[lł]|po|zalicz\p{L}*) upad(ek|ku|kiem)(?!\p{L})(?! (firm|sp[oó][lł]k|kontraktor|projekt|inwestor|bank|dewelop|podwykonawc))|(przewr[oó]ci|wywr[oó]ci)(ł|l)(em|am|e[sś]|i|i[sś]my)? si[eę](?! (rusztow|drabin|d[zź]wig|podno|zwy[zż]|kopar|maszyn|[sś]cian|w[oó]z|auto|samoch|ci[eę][zż]ar|wywrot|palet|stos|kontener|wiadr|beton|ta[cć]zk|generator|agregat|system|p[lł]ot|s[lł]up|znak|pacho|barier|ogrodz|tablic|kibel|toi|toalet|panel|szalun|rur|beczk|silos|skrzyn|stojak|lamp|maszt|telefon|komputer|tablet|apk|aplikac|program|serwer|internet|skaner|drukark|ajfon|iphone|net))|si[eę] (przewr|wywr)[oó]ci(ł|l)(em|am)(?!\p{L})|(wywali|wyjeba|wypierdoli)(ł|l)(em|am|e[sś]|i|i[sś]my)? si[eę](?! (rusztow|drabin|d[zź]wig|podno|zwy[zż]|kopar|maszyn|[sś]cian|w[oó]z|auto|samoch|ci[eę][zż]ar|wywrot|palet|stos|kontener|wiadr|beton|ta[cć]zk|generator|agregat|system|p[lł]ot|s[lł]up|znak|pacho|barier|ogrodz|tablic|kibel|toi|toalet|panel|szalun|rur|beczk|silos|skrzyn|stojak|lamp|maszt|telefon|komputer|tablet|apk|aplikac|program|serwer|internet|skaner|drukark|ajfon|iphone|net))|po[sś]li[zź]g?n[aąęe]|potkn(ą|a|ę|e)(ł|l)|zemdl(a|e|o)\p{L}*|zas[lł]ab(ł|l|[lł]a|[lł]o|[lł]y|li|[lł]em|[lł]am)?(?!\p{L})|zas[lł]abni\p{L}*|straci\p{L}* przytomno\p{L}*|nieprzytomn\p{L}*|bez przytomno\p{L}*|udar(u)? (cieplny|cieplnego|s[lł]oneczn\p{L}*)|dosta\p{L}* udaru|wyczerpani\p{L}* cieplne\p{L}*|pora[zż]eni\p{L}* s[lł]oneczn|odwodni\p{L}*|zawrot\p{L}* g[lł]owy|zrobi\p{L}* (mu |mi |jej |im )?si[eę] (s[lł]abo|niedobrze)|(s[lł]abo|niedobrze) (mu |mi |jej |im )?si[eę] zrobi|wymiotowa\p{L}*|zwymiotowa\p{L}*|przegrza(ł|l)(em|am|i|i[sś]my)? si[eę](?! (silnik|kompres|agregat|generator|maszyn|pi[lł]|szlifier|motor))|pora[zż]\p{L}* pr[aą]d\p{L}*|pr[aą]d (\p{L}+ )?(kopn|porazi|pora[zż]|waln|trzepn|jebn)|(kopn|trzepn|pierdoln|jebn)\p{L}* (go |mnie |j[aą] |nas )?pr[aą]d|zatru(ci|[lł]|l|li|t)\p{L}*(?!\p{L})(?! pokarm)|zaczadzi\p{L}*|oparzeni\p{L}*|oparzy\p{L}*|oparzon\p{L}*|poparzy\p{L}*|poparzeni\p{L}*|poparzon\p{L}*|sparzy\p{L}*|u[zż][aą]dli\p{L}*|karetk\p{L}*|ambulans\p{L}*|pogotowi(e|a)(?!\p{L})(?! (gazow|energet|techniczn|wodoci|ciep[lł]own|drogow|hydraul|elektr|kanaliz|wodn|d[zź]wig|budowl|awaryjn|komunal|zimow|dachow|[sś]lusar))|na pogotowiu|(zabra|odwie[zź]|zawie[zź]|przewie[zź]|odwi[oó]z|zawi[oó]z|przewi[oó]z|trafi|wyl[aą]dowa|le[zż])\p{L}* (go |j[aą] |mnie |nas |ich )?(do|w|na) szpital\p{L}*|(jest|by[lł]|by[lł]a|by[lł]em|by[lł]am|le[zż]y|siedzi) (\p{L}+ )?w szpitalu|(wr[oó]ci|wypu[sś]ci|wypisa)\p{L}* (\p{L}+ )?ze? szpital\p{L}*|hospitalizow\p{L}*|(zabra|odwie[zź]|zawie[zź]|pojecha|by[lł]|by[lł]a|jest|trafi)\p{L}* (go |j[aą] |mnie |nas )?(na|do) (urgent ?care|emergency|sor(ze|-ze)?(?!\p{L})|ostr\p{L}* dy[zż]ur\p{L}*|izb\p{L}* przyj[eę][cć])|urgent ?care|(dzwoni|zadzwoni|wezwa|wzywa)\p{L}* (\p{L}+ )?(na |po |do )?911|(udziel|potrzeb|wymaga|wezwa)\p{L}* (\p{L}+ )?pierwsz\p{L}* pomoc|opatrun\p{L}*|opatrzy\p{L}*|banda[zż]\p{L}*|zabanda[zż]\p{L}*|(na |zrobi\p{L}* |mia[lł]\p{L}* )prze[sś]wietleni\p{L}*|rentgen\p{L}*|(\d+|za[lł]o[zż]\p{L}*|zak[lł]ada\p{L}*|dosta\p{L}*|mia[lł]\p{L}*|kilka|par[eę]) szw(y|[oó]w)(?!\p{L})(?! (dylatac|spaw|technolog|robocz|kurczliw|przeciwskurcz|pozorn|do (zalania|wype[lł]nienia|ci[eę]cia|naci[eę]cia)))|zszy(li|[lł]|l|wali|wa[lł]|wa[cć]|[cć]|c)(?!\p{L})|kompensacj\p{L}*|worker'?s'? ?comp|workm[ae]n'?s'? ?comp)/iu },
  { id: 'ot',      label: 'OT directed',   re: /\b(told (me|us)|made (me|us)|had to stay|kept (me|us)|mandatory|required us|no choice|stay(ed)? (late|till|until))\b|(^|[^\p{L}])(nos obligaron|me obligaron|quedarnos|quedarme|nos hicieron quedar|me hicieron quedar|obligatori)|(^|[^\p{L}])((kaza\p{L}*|ka[zż](e|[aą])(?!\p{L})|musi\p{L}*|zmusi\p{L}*|zmusza\p{L}*|nakaza\p{L}*|zarz[aą]dzi\p{L}*|wymaga\p{L}*|trzeba by[lł]o|trzeba b[eę]dzie) (\p{L}+ ){0,2}(zosta([cć]|[lł]\p{L}*|li|niemy|wa[cć])(?!\p{L})|nadgodzin\p{L}*|nadgodzi\p{L}*|overt\p{L}*|owert\p{L}*|po godzinach|(robi[cć]|pracowa[cć]) (d[lł]u[zż]ej|do (\d|p[oó][zź]n|nocy|wieczora|ciemn))|(siedzie[cć]|by[cć]) (d[lł]u[zż]ej|do (p[oó][zź]n|nocy|wieczora|ciemn))|(pracy|roboty|przyj[sś][cć]|przychodzi[cć]|przyje[zż]d[zż]a[cć]|przyjecha[cć]|wpa[sś][cć]|by[cć]|robi[cć]|pracowa[cć]|zosta[cć]|zostawa[cć]|wyj[sś][cć]|i[sś][cć]) (\p{L}+ )?(w|na) (sobot|niedziel|[sś]wi[eę]t|weekend))|(obowi[aą]zkow|obligatoryjn)\p{L}* (\p{L}+ )?(nadgodz|sobot|niedziel|weekend|overt|owert)|(nadgodzin|overtime|sobot|niedziel)\p{L}* (s[aą] |by[lł]y |b[eę]d[aą] |by[lł]a |jest )?(obowi[aą]zkow|obligatoryjn)|nie (by[lł]o|mieli\p{L}*|mia[lł]\p{L}*|mamy|mam|ma) wyboru|(nadgodzin|overtime|overtajm|sobot|niedziel)\p{L}* bez (pytania|zgody|uprzedzenia|wyboru)|jak nie zosta(n[eę]|niesz|niemy|niecie|n[aą])(?!\p{L})|nie (da[lł]o si[eę]|mo[zż]na by[lł]o|wolno by[lł]o|mog[lł]\p{L}*|mo[zż]na|da si[eę]) odm[oó]wi|zosta(li[sś]my|[lł]em|[lł]am|lem|lam|li|[lł]|l|wali\p{L}*|jemy|j[eę]|n[eę]|niemy|[cć])(?!\p{L}) (d[lł]u[zż]ej|po godz\p{L}*|do p[oó][zź]n\p{L}*|do nocy|do wieczora|do ciemn\p{L}*|do \d)|nie pu[sś]ci\p{L}* (nas |mnie |ludzi |nikogo |ekip\p{L}* |brygad\p{L}* )?do domu|trzyma(li|[lł]|l|j[aą]) (nas|mnie|ekip\p{L}*|brygad\p{L}*|ludzi) (do \d|d[lł]u[zż]ej|po godz)|przed[lł]u[zż]\p{L}* (nam |mi )?(dzie[nń]|zmian\p{L}*|szycht\p{L}*|dniówk\p{L}*))/iu },
  { id: 'offbook', label: 'Off the clock', re: /\b(off the (clock|books)|not on the ticket|didn'?t (write|put) (it|me) down|unpaid|cash)\b|(^|[^\p{L}])(efectivo|por fuera|no me pagaron|no nos pagaron|sin pago|no (me|nos|lo) (apuntaron|anotaron))|(^|[^\p{L}])((robot\p{L}*|robi[cć]|robimy|robi[aą]|robi[lł]\p{L}*|pracuj\p{L}*|pracowa\p{L}*|zatrudni\p{L}*) na czarno|(p[lł]ac[aąeęi]\p{L}*|zap[lł]ac\p{L}*|zaplac\p{L}*|wyp[lł]at\p{L}*|wyplat\p{L}*|kas[aęyąe]|pieni\p{L}*|godzin\p{L}*|zarabia\p{L}*|zarobi\p{L}*) (\p{L}+ )?na czarno|na czarno (p[lł]ac|plac|zap[lł]ac|zaplac|wyp[lł]a|wypla)|(p[lł]ac[aąeęi]\p{L}*|zap[lł]ac\p{L}*|zaplac\p{L}*|wyp[lł]at\p{L}*|wyplat\p{L}*|kas[aęyąe]|pieni\p{L}*|got[oó]wk\p{L}*|robot\p{L}*|prac[aeęy]|pracuj\p{L}*|godzin\p{L}*|da(li|[lł]|l|j[aą])) (\p{L}+ ){0,2}pod sto[lł]em|(p[lł]ac[aą]|placa|p[lł]acili|placili|p[lł]aci|zap[lł]acili|zaplacili|zap[lł]aci[lł]|zaplacil|zap[lł]ac[aą]|zaplaca|wyp[lł]acili|wyplacili|wyp[lł]aci[lł]|wyplacil|wyp[lł]at\p{L}*|wyplat\p{L}*|zap[lł]at\p{L}*|zaplat\p{L}*|dosta(li[sś]my|[lł]em|[lł]am|lem|lam|jemy|j[eę]|niemy)|da(li|j[aą]|dz[aą])|kas[aęyąe]|pieni[aą]dze|reszt\p{L}*)(?!\p{L}) ([\p{L}\d$.]+ ){0,3}(got[oó]wk\p{L}*|w got[oó]wce|w gotowce|cash\p{L}*|ke[sś]z\p{L}*)|(got[oó]wk\p{L}*|cash\p{L}*|ke[sś]z\p{L}*) (\p{L}+ )?(do r[eę]ki|bez (czek|pask|odcink|podatk|stub))|(p[lł]ac[aąeęi]\p{L}*|zap[lł]ac\p{L}*|zaplac\p{L}*|wyp[lł]at\p{L}*|wyplat\p{L}*) (\p{L}+ )?(do r[eę]ki|bez (czek|pask|odcink|podatk|stub))|(kas[aęyąe]|pieni[aą]dze|got[oó]wk\p{L}*|wyp[lł]at\p{L}*|wyplat\p{L}*|reszt\p{L}*|wszystko) do r[eę]ki|(robi\p{L}*|robot\p{L}*|prac\p{L}*|pracuj\p{L}*) (\p{L}+ )?za (got[oó]wk|cash|ke[sś]z)|nie (zap[lł]acili|zaplacili|zap[lł]aci[lł]a?|zaplacila?|zap[lł]ac[aą]|zaplaca|wyp[lł]acili|wyplacili|wyp[lł]aci[lł]a?|wyplacila?|wyp[lł]ac[aą]|wyplaca)(?!\p{L})|nie (p[lł]ac|plac)\p{L}* (mi|nam|nic|za (nadgodz|sobot|niedziel|t[eęa] godzin|tych|te|czekan|dojazd|przyj[sś]ci|ca[lł]y|dzie[nń])|nadgodzin|tych godzin|wszystkiego|ca[lł]o[sś]ci)|nie (dosta|otrzyma)\p{L}* (\p{L}+ )?(zap[lł]at|zaplat|wyp[lł]at|wyplat|pieni[eę]dzy|pieniedzy|kas[yę]|pensj|czeku|czek(?!\p{L})|got[oó]wk|ani centa|centa|dolara|grosza)|bez (zap[lł]aty|zaplaty|wyp[lł]aty|wyplaty|pieni[eę]dzy|pieniedzy|kasy|wynagrodzenia|p[lł]acy|placy)(?!\p{L})|(robi[cć]|robimy|robi[lł]\p{L}*|robot(a|ę|y|ą)|prac(a|ę|y)|pracuj\p{L}*|pracowa\p{L}*|godzin\p{L}*|nadgodzin\p{L}*|sprz[aą]ta\p{L}*|zosta(li[sś]my|[lł]em|[lł]am|lem|lam|li|[lł]|l|[cć]|wa[cć]|jemy)|kaza\p{L}*|przyj[sś][cć]|przysz[lł]\p{L}*|przychodzi\p{L}*|czeka\p{L}*)(?!\p{L}) ([\p{L}\d]+ ){0,3}(za darmo|za friko|za free|na free|bezp[lł]atnie|bezplatnie|za frajer|za nic|gratis)|(sobot|niedziel)\p{L}* (\p{L}+ )?(za darmo|za friko|za free|na free|bezp[lł]atnie|bezplatnie|za frajer|za nic|gratis)|darmow\p{L}* (godzin|nadgodzin|prac|robot|sobot)|(niezap[lł]acon|niezaplacon|nieop[lł]acon|nieoplacon|niep[lł]atn|nieplatn|bezp[lł]atn|bezplatn)\p{L}* (\p{L}+ )?(godzin|nadgodzin|prac|robot|sobot|niedziel|dzie[nń]|dni|czas)|(godzin|nadgodzin)\p{L}* (\p{L}+ )?(niezap[lł]acon|niezaplacon|nieop[lł]acon|nieoplacon|niep[lł]atn|nieplatn|bezp[lł]atn|bezplatn|nie ?zap[lł]acon|nie ?zaplacon)|zalega\p{L}* (\p{L}+ )?(z |ze )?(wyp[lł]at|wyplat|pensj|zap[lł]at|zaplat|pieni|kas)|czek(?!a)\p{L}* (si[eę] )?(odbi|bez pokryci|nie przesz|wr[oó]ci)|odbit\p{L}* czek|(p[lł]ac\p{L}*|licz[aąy]\p{L}*|wpisa\p{L}*|wpisuj\p{L}*|zapisa\p{L}*|zapisuj\p{L}*|policzy\p{L}*|zaliczy\p{L}*|na ti[ck]{1,2}e[tc]\p{L}*|na tykiec\p{L}*|na karcie|na li[sś]cie|na czeku|na pasku) (nam |mi )?(tylko|jedynie) (za )?\d+([.,]\d+)? ?(godz\p{L}*|h)?(?!\p{L}),? (a |chocia[zż] |cho[cć] |mimo [zż]e |mimo ze |zamiast )?(\p{L}+ )?(robi|pracuj|pracowa|by[lł]o \d|\d)|(wpisa|zapisa|policzy|zaliczy|p[lł]ac|licz|zap[lł]aci|zaplaci|daj|dali)\p{L}* (nam |mi )?\d+([.,]\d+)? ?(godz\p{L}*|h)(?!\p{L}) zamiast \d|(zmieni|przerobi|skre[sś]li|wymaza|zmniejszy|obni[zż]y|obci[aą]|obci[eę]|uci[aą]|uci[eę])\p{L}* (mi |nam )?(\p{L}+ )?godzin\p{L}* (na|w) (ti[ck]{1,2}e[tc]\p{L}*|tykiec\p{L}*|karc\p{L}*|kart\p{L}*|li[sś]c\p{L}*|apce|aplikacji|systemie)|na mniej godzin|mniej godzin\p{L}*,? ni[zż] (\p{L}+ )?(robi|pracowa|by[lł]o)|(dojazd|czekani|sprz[aą]tani|przejazd)\p{L}* (\p{L}+ )?(nie ?p[lł]atn|nie ?platn|nie ?op[lł]acan|nie ?oplacan|bezp[lł]atn|bezplatn|za darmo)|za (czekanie|dojazd|sprz[aą]tanie|przejazd) (\p{L}+ )?nie (p[lł]ac|plac)|(wyp[lł]at|wyplat|p[lł]ac|kas[aęy]|pieni|got[oó]wk)\p{L}* (\p{L}+ )?w kopercie|(na|jako|dostaj\p{L}*|dosta[lł]\p{L}*|daj[aą]|dali|formularz\p{L}*) 1099(?!\d)|1099 zamiast|(czek(?!a)\p{L}*|wyp[lł]at\p{L}*|wyplat\p{L}*|pask\p{L}*|pensj\p{L}*),? (\p{L}+ )?brak\p{L}* (mi |nam )?(\d+ )?(godzin|nadgodzin|dni|dnia|dni[oó]wk|pieni|kas|dolar|\$)|brak\p{L}* (mi |nam )?(\d+ )?(godzin\p{L}*|nadgodzin\p{L}*|dni|dnia|\$\d+|\d+ dolar\p{L}*) (na|w|z) (czeku|czek|wyp[lł]a|wypla|pasku|ti[ck]{1,2}e)|(wyp[lł]at|wyplat|kas[ayę]|pensj|czek(?!a)|zap[lł]at|zaplat)\p{L}* (\p{L}+ )?(nie by[lł]o|nie ma|nie przysz[lł]\p{L}*|si[eę] sp[oó][zź]ni\p{L}*|sp[oó][zź]nia\p{L}*)|(robi|robot|prac|pracuj|pracowa|zatrudni)\p{L}* (\p{L}+ )?bez (umowy|kontraktu)|(obci[eę]|obci[aą]|uci[eę]|uci[aą]|skr[oó]ci|zabra|odj[eę]|odci[aą]gn|potr[aą]ci)\p{L}* (mi |nam |mu )?([\p{L}\d$.]+ ){0,3}(z |ze )(ti[ck]{1,2}e[tc]\p{L}*|tykiet\p{L}*|kart\p{L}*|wyp[lł]at\p{L}*|wyplat\p{L}*|czek\p{L}*|listy|pask\p{L}*)|nie (wpisa|zapisa|zanotowa|policzy|doliczy|odnotowa|zaliczy|uwzgl[eę]dni)\p{L}* (mi |nam |nas |mnie |ich |go )?(\d+ )?(\p{L}+ )?(godzin|nadgodzin|czasu|sobot|niedziel|dojazd|czekani|dni(?!\p{L})|dnia|na (ti[ck]{1,2}e[tc]|kart|list)|do (ti[ck]{1,2}e[tc]|kart|list))|nie (ma|by[lł]o|maj[aą]) (mnie|nas|tego|tych godzin|godzin) na (ti[ck]{1,2}e[tc]\p{L}*|tykiet\p{L}*|kar(t|cie)|li[sś]cie|papier)|(godzin\p{L}*|nadgodzin\p{L}*|czas\p{L}*|dojazd\p{L}*|sprz[aą]tani\p{L}*|czekani\p{L}*) (\p{L}+ )?si[eę] nie licz|nie licz[aą] (mi |nam )?(\p{L}+ )?(godzin|czas|dojazd|czekan|sprz[aą]tan|nadgodzin)|bez odbi(cia|jania)|po odbici\p{L}* (wyj[sś]cia |karty |zegara )?([\p{L}\d$.]+ ){0,3}(jeszcze|dalej|kaza|ka[zż][aą]|musi|sprz[aą]ta|robi|pracowa)|przed odbici\p{L}* wej[sś]ci|(kaza\p{L}*|ka[zż](e|[aą])(?!\p{L})) (mi |nam )?(\p{L}+ ){0,2}odbi\p{L}* (\p{L}+ ){0,2}i (dalej|jeszcze|wr[oó]ci|robi|pracowa)|(kaza\p{L}*|ka[zż](e|[aą])(?!\p{L})) (mi |nam )?nie odbi|nie (pozwoli|dali)\p{L}* (\p{L}+ )?odbi|poza zegarem|poza ksi[eę]g\p{L}*|poza ksi[aą][zż]k\p{L}*|poza ewidencj\p{L}*|poza list[aą] p[lł]ac|(robot\p{L}*|fuch\p{L}*|p[lł]ac[aąeęi]\p{L}*|zap[lł]ac\p{L}*|zaplac\p{L}*|wyp[lł]at\p{L}*|wyplat\p{L}*|kas[aęyąe]|pieni\p{L}*|zarabia\p{L}*|zarobi\p{L}*|godzin\p{L}*|pracuj\p{L}*|pracowa\p{L}*) na lewo(?!\p{L})(?! (od|obok|stron|przy|w |i )))/iu },
  { id: 'safety',  label: 'Safety',        re: /\b(no (water|harness|rails?|mask|shoring|trench box|fall protection)|unsafe|missing (guard ?rails?|rails?|toe ?boards?|harness(es)?|hole covers?|covers?|barricades?|shoring|trench box|fall protection|tie[- ]?offs?)|(harness(es)?|rails?|covers?|barricades?|shoring|trench box|toe ?boards?) (was |were |is |are )?missing|ppe|guard( ?rails?)?|osha|near miss|exposed(?! aggregate)|fumes)\b|(^|[^\p{L}])(sin arn[eé]s|insegur|sin agua|sin barandal|sin casco|sin mascarilla|casi accidente|vapores)|(^|[^\p{L}])((bez|brak\p{L}*|zabrak\p{L}*|nie (by[lł]o|ma|mam|mamy|maj[aą]|mieli\p{L}*|mia[lł]\p{L}*|dali|da[lł]|dostali\p{L}*|dosta[lł]\p{L}*|dostaj\p{L}*|zalo[zż]\p{L}*|za[lł]o[zż]\p{L}*|postawi\p{L}*|zrobi\p{L}*)) (\p{L}+ )?(szelek|szelk(i|a)|uprz[eę][zż]y|uprz[aą][zż]|harnes\p{L}*|harness\p{L}*|asekuracj\p{L}*|zabezpiecze\p{L}*|barierek|barier\p{L}*|por[eę]czy|kask[uó]w|kasku|kaskow|okular\p{L}*|masek|maski|respirator\p{L}*|r[eę]kawic\p{L}*|wody|obudowy|rozp[oó]r|umocnie\p{L}*|trench ?box\p{L}*|box(a|u)|boksu|linki|lin|liny|siat(ki|ek) (ochronn|asekuracyjn|zabezpiecz)\p{L}*|os[lł]on\p{L}*|pokryw\p{L}*|przykry(ci|w)\p{L}*|zakry(ci|w)\p{L}*|wentylacj\p{L}*|o[sś]wietleni\p{L}*|ga[sś]nic\p{L}*|apteczk\p{L}*|ochronn\p{L}*|ochron(y|a|ie) (s[lł]uch|oczu|oczy|osobist|dr[oó]g|twarz|g[lł]ow|przed (upad|spad)|zbiorow|indywidualn|r[aą]k)\p{L}*|kamizel\p{L}*|ta[sś]m\p{L}* ostrzegawcz\p{L}*|toalet\p{L}*|toi ?toi\p{L}*|tojtoj\p{L}*|kibl\p{L}*|kapturk\p{L}*|grzybk\p{L}*|nasadek|nak[lł]adek|uziemieni\p{L}*|wyj[sś]cia awaryjn\p{L}*|zatyczek|stoper[oó]w|nauszni\p{L}*|ochronnik\p{L}*|gardre\p{L}*|gardrej\p{L}*|reling\p{L}*|rajling\p{L}*|cie[nń]i?a(?! w[aą]tpliw)|cieniu|desk(i|a|ę) (kraw[eę][zż]nikow|burtow|odbojow)\p{L}*|bortnic\p{L}*|sygna[lł]\p{L}* cofania|alarm\p{L}* cofania|sygnalizator\p{L}*|stop(ek|ki) (antypo[sś]lizg\p{L}*|gumow\p{L}*))(?!\p{L})|(bez|nie mia[lł]\p{L}*|nie ma(j[aą])?) (\p{L}+ )?(szkoleni\p{L}*|uprawnie[nń]|karty operatora|certyfikat\p{L}*)(?!\p{L})|(bez|brak\p{L}*|zabrak\p{L}*|nie (by[lł]o|ma|mam|mamy|maj[aą]|mieli\p{L}*|mia[lł]\p{L}*|dali|da[lł]|dostali\p{L}*|dosta[lł]\p{L}*|dostaj\p{L}*|zalo[zż]\p{L}*|za[lł]o[zż]\p{L}*|postawi\p{L}*|zrobi\p{L}*)) (\p{L}+ )?szalunk\p{L}* (w |do |na |dla )?(wykop|row)|wykop\p{L}* (\p{L}+ ){0,2}(bez|brak\p{L}*|zabrak\p{L}*|nie (by[lł]o|ma|mam|mamy|maj[aą]|mieli\p{L}*|mia[lł]\p{L}*|dali|da[lł]|dostali\p{L}*|dosta[lł]\p{L}*|dostaj\p{L}*|zalo[zż]\p{L}*|za[lł]o[zż]\p{L}*|postawi\p{L}*|zrobi\p{L}*)) (\p{L}+ )?(szalunk|umocni|obudow|rozp[oó]r|zabezpiecz|box|trench)|(wody|szelek|uprz[eę][zż]y|harnes\p{L}*|barierek|barier|por[eę]czy|kask[oó]w|kasku|masek|maski|okular\p{L}*|zabezpiecze\p{L}*|obudowy|rozp[oó]r|toalet\p{L}*|apteczk\p{L}*|cienia)(?!\p{L}) (\p{L}+ )?(nie by[lł]o|nie ma|brak\p{L}*|zabrak\p{L}*)|(barierk\p{L}*|barier\p{L}*|por[eę]cz\p{L}*|os[lł]on\p{L}*|przykryci\p{L}*|pokryw\p{L}*|zabezpieczeni\p{L}*|obudow\p{L}*|rozpor\p{L}*|trench ?box\p{L}*|gardre\p{L}*|reling\p{L}*) (\p{L}+ )?(zdj[eę]l\p{L}*|zdj[aą][lł]\p{L}*|zdj[eę]t\p{L}*|zdejm\p{L}*|usun[aąię]\p{L}*|wyrwa\p{L}*|brak\p{L}*|nie by[lł]o|nie ma)|(zdj[eę]l\p{L}*|zdj[aą][lł]\p{L}*|zdj[eę]t\p{L}*|zdejm\p{L}*|usun[aąię]\p{L}*|wyrwa\p{L}*|brak\p{L}*) (\p{L}+ )?(barierk\p{L}*|barier\p{L}*|por[eę]cz\p{L}*|os[lł]on\p{L}*|przykryci\p{L}*|pokryw\p{L}*|zabezpieczeni\p{L}*|obudow\p{L}*|rozpor\p{L}*|trench ?box\p{L}*|gardre\p{L}*|reling\p{L}*)|(szelk\p{L}*|uprz[aą][zż]|uprz[eę][zż]\p{L}*|harnes\p{L}*|kask\p{L}*|link(a|i|ę|e)(?!\p{L})|lin[ay]|drabin\p{L}*|rusztowani\p{L}*|przed[lł]u[zż]acz\p{L}*|kab(el|l\p{L}*)|gniazdk\p{L}*|przew[oó]d(?!ni)\p{L}*|hamul\p{L}*|alarm\p{L}* cofania|sygna[lł]\p{L}* cofania) (\p{L}+ )?(zepsu\p{L}*|uszkodz\p{L}*|po[lł]ama\p{L}*|p[eę]kni[eę]\p{L}*|p[eę]k[lł]\p{L}*|lu[zź]n\p{L}*|chwia\p{L}*|chwiej\p{L}*|chwieje|dziuraw\p{L}*|przetart\p{L}*|przerwan\p{L}*|nie ?przymocowan\p{L}*|nie ?przykr[eę]con\p{L}*|nie ?sprawdzon\p{L}*|nie ?zakotwion\p{L}*|nie dzia[lł]a\p{L}*|nie trzyma\p{L}*|bez (atest|przegl[aą]d|stop|kotw|kotew|zakotwie)\p{L}*|[sś]lisk\p{L}*|si[eę] [sś]lizga\p{L}*)|(zepsu\p{L}*|uszkodz\p{L}*|po[lł]ama\p{L}*|p[eę]kni[eę]\p{L}*|p[eę]k[lł]\p{L}*|lu[zź]n\p{L}*|chwia\p{L}*|chwiej\p{L}*|chwieje|dziuraw\p{L}*|przetart\p{L}*|przerwan\p{L}*|nie ?przymocowan\p{L}*|nie ?przykr[eę]con\p{L}*|nie ?sprawdzon\p{L}*|nie ?zakotwion\p{L}*|nie dzia[lł]a\p{L}*|nie trzyma\p{L}*|bez (atest|przegl[aą]d|stop|kotw|kotew|zakotwie)\p{L}*|[sś]lisk\p{L}*|si[eę] [sś]lizga\p{L}*) (\p{L}+ )?(szelk\p{L}*|uprz[aą][zż]|uprz[eę][zż]\p{L}*|harnes\p{L}*|kask\p{L}*|link(a|i|ę|e)(?!\p{L})|lin[ay]|drabin\p{L}*|rusztowani\p{L}*|przed[lł]u[zż]acz\p{L}*|kab(el|l\p{L}*)|gniazdk\p{L}*|przew[oó]d(?!ni)\p{L}*|hamul\p{L}*|alarm\p{L}* cofania|sygna[lł]\p{L}* cofania)|lu[zź]n\p{L}* (desk|pomost|stopni|barier|por[eę]cz)|(ga[sś]nic|apteczk)\p{L}* (\p{L}+ )?(pust|bez przegl[aą]d|przeterminowan|roz[lł]adowan|nie dzia[lł]a)|nie (ma|by[lł]o) (gdzie|do czego|czego) (si[eę] )?(przypi|wpi|zaczepi|zapi)|pod (wisz[aą]c\p{L}*|podniesion\p{L}*) (\p{L}+ )?([lł]adunk|ci[eę][zż]ar|belk|palet|blach|pr[eę]t)|([lł]adun\p{L}*|ci[eę][zż]ar\p{L}*|belk\p{L}*|palet\p{L}*) (\p{L}+ )?nad (nami|nimi|lud[zź]mi|g[lł]owami|ekip\p{L}*|ch[lł]opak\p{L}*|robotnik\p{L}*)|nad (nami|lud[zź]mi|g[lł]owami) (\p{L}+ )?([lł]adun|ci[eę][zż]ar|belk|palet)|([sś]cian\p{L}*|skarp\p{L}*|grunt\p{L}*|ziemi\p{L}*|wykop\p{L}*|piach\p{L}*|piasek) (\p{L}+ )?si[eę] (sypi|sypa|osypuj|obsypuj|osuwa|obsuwa|wal[aąi])|si[eę] (sypi[aą]|osypuj\p{L}*|obsypuj\p{L}*|osuwa\p{L}*|obsuwa\p{L}*) ([sś]cian|skarp|grunt|ziemi|wykop|piach|piasek)|(kabl\p{L}*|kabel|przew[oó]d(?!ni)\p{L}*|przed[lł]u[zż]acz\p{L}*|gniazdk\p{L}*|elektryka) (\p{L}+ )?(w wodzie|w ka[lł]u[zż]\p{L}*|na mokr\p{L}*|zamokn\p{L}*|zalan\p{L}*(?! beton)|iskrz\p{L}*)|iskrz\p{L}* (\p{L}+ )?(z |ze )?(gniazdk|kab|przew[oó]d|przed[lł]u[zż]|skrzynk|rozdzielni)|gaz\p{L}* (\p{L}+ )?si[eę] ulatnia|ulatnia\p{L}* si[eę] gaz|wyciek\p{L}* gazu|czu[cć] gaz|(zapach|smr[oó]d)\p{L}* gazu|(uszkodz|przeci|przerwa|zerwa|trafi|uderzy|rozwali|rozerwa)\p{L}* (\p{L}+ )?(gazoci[aą]g\p{L}*|rur\p{L}* gazow\p{L}*|lini\p{L}* gazow\p{L}*|lini\p{L}* energetyczn\p{L}*|gaz(?!\p{L}))|(brak|bez|nie (by[lł]o|dali|daj[aą]|pozwoli\p{L}*|pozwala\p{L}*|ma)) (\p{L}+ )?(\p{L}+ )?przerw\p{L}* na (wod|picie|cie[nń])|nie (pozwala|pozwoli|daj[aą]|dali)\p{L}* (\p{L}+ )?(pi[cć]|napi[cć] si[eę])(?!\p{L})|(zablokowan|zastawion|zamkni[eę]t|zagracon)\p{L}* (\p{L}+ )?(wyj[sś]ci\p{L}*|drog\p{L}*) (ewakuacyjn|awaryjn|uciecz)|(wyj[sś]ci\p{L}*|drog\p{L}*) (ewakuacyjn|awaryjn)\p{L}* (\p{L}+ )?(zablokowan|zastawion|zamkni[eę]t|zagracon)|niebezpiecz(?!n(e|ych|ymi|ego|ym|a|ą) (odpad|materia[lł]|substancj|chemikal|towar|[lł]adunk))\p{L}*|nie ?bezpieczn\p{L}*|nie (jest|by[lł]o|by[lł]a|by[lł]|s[aą]|by[lł]y|wydaje si[eę]) bezpieczn\p{L}*|nie ?zabezpiecz\p{L}*|nie ?(zakry|przykry)(li|[lł]|l|to)(?!\p{L})|nie ?zakryt\p{L}*|nie ?przykryt\p{L}*|nie ?os[lł]oni[eę]t\p{L}*|nie ?ogrodzon\p{L}*|nie ?oznakowan\p{L}*|nie ?(przypi[eę]t|wpi[eę]t)\p{L}*|nie (by[lł]\p{L}* |s[aą] |jest )(przypi[eę]t|wpi[eę]t)\p{L}*|nie przypina\p{L}*|bez przypi[eę]cia|(otwart|odkryt)\p{L}* (szyb|otw[oó]r|otwory|dziur|kraw[eę]d)|pod napi[eę]ciem|go[lł]\p{L}* (przew[oó]d|przewody|kabl|kabel|drut)|ods[lł]oni[eę]t\p{L}* (przew|kabl|kabel|drut|pr[eę]t|zbrojeni)|opar(y|[oó]w|ach|ami)(?!\p{L})|spalin\p{L}*|wyziew\p{L}*|zaczadz\p{L}*|tlen(ek|ku) w[eę]gla|czadem(?!\p{L})|(czujnik\p{L}*|alarm\p{L}*|detektor\p{L}*) (\p{L}+ )?czadu|(ci[eę]\p{L}*|ci[aą][cć]|ci[aą][lł]\p{L}*|szlifowa\p{L}*|kuli\p{L}*|kuj\p{L}*) (\p{L}+ )?na sucho|prawie (by[lł] |mia[lł]\p{L}* )?wypad|prawie (\p{L}+ )?(spad|zgin|uderzy|przygni|zabi(?!er)|trafi|wpad|przewr|pora[zż]|porazi|przejecha|potr[aą]ci|zmia[zż]d|przyci|przewal|zawal|run)|o ma[lł]o (co )?(nie )?(\p{L}+ )?(spad|zgin|uderzy|przygni|zabi(?!er)|trafi|wpad|przewr|pora[zż]|porazi|przejecha|potr[aą]ci|zmia[zż]d|przyci|przewal|zawal|run)|o w[lł]os(?!\p{L})|(ma[lł]o|niewiele) brakowa[lł]o|cudem (nikt|nic|unikn|nie|ocal|prze[zż]y)|zawali(ł|l)\p{L}* si[eę]|si[eę] zawali\p{L}*|osun[eę][lł]\p{L}* si[eę]|osun[aą][lł] si[eę]|si[eę] osun\p{L}*|obsun\p{L}* si[eę]|si[eę] obsun\p{L}*|osypa\p{L}* si[eę]|si[eę] osypa\p{L}*|run[eę][lł]\p{L}*|run[aą][lł]|przewr[oó]ci\p{L}* si[eę] (rusztow|drabin|d[zź]wig|podno[sś]nik|zwy[zż]k|kopar|maszyn|[sś]cian|wywrot|ci[eę][zż]ar|palet|stos|kontener|w[oó]zek|bobcat|skid)|(rusztow|drabin|d[zź]wig|podno[sś]nik|zwy[zż]k|kopar|maszyn|[sś]cian|wywrot|w[oó]zek|bobcat|skid)\p{L}* si[eę] przewr[oó]ci|(olewa|[lł]ami|[lł]ama|nie przestrzega|narusza|naruszy|omija)\p{L}* (\p{L}+ ){0,2}(bhp|bezpiecze\p{L}*)|(zero|[zż]adne\p{L}*|brak|bez) bhp|bhp (\p{L}+ )?(le[zż]y|zero|nie istnieje|nie ma|nie by[lł]o|[zż]adne))/iu },
  { id: 'treat',   label: 'Treatment',     re: /\b(yell(ed|ing|s)?|scream\w*|slurs?|harass\w*|threat\w*|discriminat\w*|singled out|wrote me up|racis[mt]\w*|retaliat\w*)\b|(^|[^\p{L}])(grit[aeoáéó]|amenaz|acoso|acos[aó]|insult|discrimin|represali|racist)|(^|[^\p{L}])(krzycz(?!a[lł](em|am)|eli[sś]my|ymy|[eę](?!\p{L}))\p{L}*|nakrzycz\p{L}*|krzyk(i|[oó]w|iem|ami)?(?!\p{L})|krzykn\p{L}* na (mnie|nas|niego|ni[aą]|ludzi|ch[lł]op|wszystk|ekip)|wrzeszcz\p{L}*|nawrzeszcz\p{L}*|wrzask\p{L}*|wydziera\p{L}* si[eę]|wydar(ł|l|li|[lł]a)\p{L}* si[eę]|dar(ł|l|li|[lł]a) si[eę] na|si[eę] na (mnie|nas|niego|ni[aą]|ludzi|wszystk\p{L}*|ch[lł]op\p{L}*|ekip\p{L}*) (wydar|wydziera|dar[lł]|drze|drz[aą]|wy[zż]y|uwzi)|drze si[eę] na|drze (mord|ryj|jap|g[eę]b)|drz[aą] si[eę] na|opierdol\p{L}*|opieprz\p{L}*|ochrzan\p{L}*|zjeba(ł|l|li|[lł]a)\p{L}* (mnie|nas|go|j[aą]|ich|ca[lł]|wszystk|ekip|brygad)|zjeb(ka|k[eęi]|ce)(?!\p{L})|objecha\p{L}* (mnie|nas|go|j[aą])|obsztorc\p{L}*|wyzywa\p{L}*|wyzwa(ł|l|li|[lł]a)\p{L}* (mnie|nas|go|j[aą]|od|ich)|wyzwisk\p{L}*|obelg\p{L}*|(obra[zż]a(ł|l|li|j[aą]|[lł]a|[cć]|c)?|obrazi(ł|l|li|[lł]a))(?!\p{L}) (mnie|nas|go|j[aą]|ich|ludzi|wszystk\p{L}*|ch[lł]op\p{L}*|polak\p{L}*|koleg\p{L}*|robotnik\p{L}*)(?!\p{L})|obra[zź]liw\p{L}*|poni[zż]a\p{L}*|poni[zż]y(ł|l|li|[lł]a|[cć])|poni[zż]eni\p{L}*|upokarza\p{L}*|upokorzy\p{L}*|upokorzeni\p{L}*|bluzga\p{L}* na|bluzg(i|ami|[oó]w)(?!\p{L})|(kl[aą][lł]|kl[eę][lł]a|kl[eę]li|klnie|kln[aą]|przeklina\p{L}*) na (mnie|nas|niego|ni[aą]|ludzi|ch[lł]op|wszystk|ekip|polak)|(s|wy)pierdala(j|[cć]|jcie)(?!\p{L})|(s|wy)pieprza(j|[cć]|jcie)(?!\p{L})|polaczk\p{L}*|polack\p{L}*|pollack\p{L}*|nazwa(ł|l|li|[lł]a)\p{L}* (mnie|nas|go|j[aą]) (\p{L}+ ){0,2}(idiot|debil|kretyn|psem|[sś]mie[cć]|g[oó]wn|ch[uó]j|pizd|cip|cwel|peda|brudas|ciul|baran|ma[lł]p|osio|leni|polaczk|polack|imigrant|nielegal)|rasist\p{L}*|rasizm\p{L}*|dyskrymin\p{L}*|faworyz\p{L}*|kumoterst\p{L}*|kolesiostw\p{L}*|tylko (swoi|swoich|swoim|jego|jej|meksyka\p{L}*|latynos\p{L}*|hiszpa\p{L}*|czarn\p{L}*|bia[lł]\p{L}*|kumpl\p{L}*|koled\p{L}*|koleg\p{L}*|rodzin\p{L}*|krewn\p{L}*) (\p{L}+ ){0,3}(nadgodzin|overtime|overtajm|lepsz|sobot)|zaczepia\p{L}* (dziewczyn|kobiet|lask|babk)\p{L}*|podrywa\p{L}* (dziewczyn|kobiet|lask|babk|mnie)|n[eę]ka\p{L}*|n[eę]kani\p{L}*|molest\p{L}*|mobbing\p{L}*|zastrasz\p{L}*|gn[eę]bi\p{L}*|szykan\p{L}*|zn[eę]ca\p{L}*|uwzi[aą](ł|l)\p{L}* si[eę]|uwzi[eę]li si[eę]|uwzi[eę][lł]a si[eę]|czepia\p{L}* si[eę] (mnie|nas|tylko|ci[aą]gle|o wszystko)|czepi(ł|l)\p{L}* si[eę] (mnie|nas)|wy[zż]y(wa|[lł]|l)\p{L}* si[eę] na (mnie|nas|nim|niej|ludziach|ch[lł]op|wszystk|ekip|polak|nowych)|haras\p{L}*|harrass\p{L}*|obmacywa\p{L}*|maca\p{L}* (mnie|j[aą]|nas|dziewczyn|kobiet)|seksualn\p{L}* (uwag|zaczep|propozy|moles|nap|aluzj|tekst)|(uwag|tekst|zaczep|propozycj|aluzj|[zż]art)\p{L}* (\p{L}+ )?seksualn|[sś]mi(a|ej)\p{L}* si[eę] z (mnie|nas|niego|niej|mojego|mojej|naszego|naszej|akcent|polak|polsk|angielsk|imigrant)|jaj(a|ca) (\p{L}+ )?z (mnie|nas|niego|niej|polak\p{L}*|polsk\p{L}*|akcent\p{L}*|imigrant\p{L}*)|nabija\p{L}* si[eę] z (mnie|nas|akcent|polak|polsk)|wy[sś]miewa\p{L}*|wy[sś]mia(ł|l|li|[lł]a)\p{L}*|grozi(li|[lł]|l|[lł]a)(?!\p{L})(?! (zawal|upad|wypad|run|spad|osun|przewr|niebezpie|pora[zż]|zalan|po[zż]ar|katastrof|palcem|deszcz|burz|opad|ulew|[sś]nieg|mr[oó]z|przymroz|wiatr|wichur|grad|kar[aąy] umown|op[oó][zź]nieni))|(grozi|gro[zż][aą]|gro[zż][aą]c\p{L}*)( (mi|nam|mu|jej|im|wszystkim|ludziom))?,? (zwolnieniem|zwolni[cć]|wyrzuceniem|wyrzuci[cć]|wywaleniem|wywali[cć]|[zż]e |ze |pobiciem|pobi[cć]|odes[lł]a|deport|imigrac|policj)|zagrozi(li|[lł]|l|[lł]a)(?!\p{L})(?! (zawal|upad|wypad|run|spad|osun|przewr|niebezpie|pora[zż]|zalan|po[zż]ar|katastrof|palcem|deszcz|burz|opad|ulew|[sś]nieg|mr[oó]z|przymroz|wiatr|wichur|grad|kar[aąy] umown|op[oó][zź]nieni))|pogrozi\p{L}*|gro[zź]b\p{L}*|strasz\p{L}* (nas|mnie|ich|ludzi|ch[lł]op\p{L}*|wszystk\p{L}*|go|j[aą]|zwoln\p{L}*|wyrzuc\p{L}*|policj\p{L}*|imigr\p{L}*)(?!\p{L})|strasz\p{L}*,? (że|ze) |(kaza|powiedzia|krzycza|wrzeszcza)\p{L}* (mi |nam |mu |jej )?(\p{L}+ )?(spada[cć]|spadaj|wynocha|wynosi[cć] si[eę]|won)(?!\p{L})|(że|ze|to|bo|albo|inaczej) (mnie|nas|go|j[aą]|ci[eę]|was) (\p{L}+ )?(zwolni[aąę]?|zwolnię|wyrzuci|wyrzuc[aąę]|wywal[aąię]|wypierdol[aąię]|wypieprz[aąy]|pobij[eę]|zabij[eę]|zgnoi|fajern\p{L}*)(?!\p{L})(?! (wcze[sś]niej|o \d|do domu|przed|po \d|na (obiad|lunch|przerw)))|jak (ci |wam )?si[eę] nie podoba|jak (ci |wam )?nie pasuje|zem[sś]ci\p{L}*|zemst\p{L}*|m[sś]ci\p{L}* si[eę]|m[sś]c[aą] si[eę]|odwet\p{L}*|w odwecie|za kar[eę](?!\p{L})|ukara\p{L}* (mnie|nas|go|j[aą]|ich|za)|za to,? (\p{L}+ )?(że|ze) (\p{L}+ ){0,2}(zg[lł]osi|zg[lł]asza|poskar[zż]|z[lł]o[zż]y|powiedzia|posz[lł]|poszed|dzwoni|zadzwoni|upomnia|zapyta|pyta)|za (skarg[eęi]|zg[lł]oszeni\p{L}*|t[eę] skarg)|(zwolni|wyrzuci|wywali|wypierdoli|odes[lł]a|przenie[sś]|zabra|obci[eę]|obci[aą]|nie daj|nie dost)\p{L}* (mnie|nas|go|j[aą]|ich|mi|nam)( [\p{L}\d]+){0,3},? (bo|po tym,? jak|jak tylko|odk[aą]d|od kiedy) (\p{L}+ ){0,3}(zg[lł]osi|zg[lł]asza|poskar[zż]|skar[zż]y|z[lł]o[zż]y|posz[lł]|poszed|zadzwoni|dzwoni|upomnia|zapyta|pyta|odm[oó]wi|zapisa|wst[aą]pi|zwi[aą]zk|steward|m[eę][zż]\p{L}* zaufania|osha|delegat|biznes ?agent|business ?agent)|(po tym,? jak|od kiedy|odk[aą]d|jak tylko) (\p{L}+ ){0,2}(zg[lł]osi|zg[lł]asza|poskar[zż]|skar[zż]y|z[lł]o[zż]y|posz[lł]|poszed|zadzwoni|dzwoni|upomnia|zapyta|pyta|odm[oó]wi|zapisa|wst[aą]pi|zwi[aą]zk|steward|m[eę][zż]\p{L}* zaufania|osha|delegat|biznes ?agent|business ?agent)\p{L}*( [\p{L}\d]+){0,4},? (\p{L}+ ){0,2}(dostaj\p{L}* (\p{L}+ )?(gorsz|najgorsz|mniej)|nie (daj|dost|bior|wezm)\p{L}*|przenie|zabra|obci|wywal|wyrzuc|zwolni|odes[lł]a|krzycz|czepia|gorzej|gorsz|najgorsz|mniej|traktuj|uwzi|szykan|daj[aą] (mi |nam )?(\p{L}+ )?(gorsz|najgorsz))|traktuj\p{L}* (nas |mnie |ich |polak\p{L}* |)?(gorzej|inaczej|jak (psa|psy|[sś]mie|g[oó]wn|niewolnik|byd|zwierz)|z g[oó]ry)|traktowa\p{L}* (nas |mnie |ich |)?(gorzej|inaczej|jak (psa|psy|[sś]mie|g[oó]wn|niewolnik|byd|zwierz))|gorzej (nas |mnie |ich )?traktuj|nagan\p{L}*|upomnieni\p{L}*|upomnia\p{L}* (mnie|nas|na pi[sś]mie)|write ?-?up\p{L}*|wrajtap\p{L}*|rajtap\p{L}*|wpisa\p{L}* (mi |mnie )?(nagan|upomn)|popchn\p{L}* (mnie|nas|go|j[aą]|koleg\p{L}*|ch[lł]opak\p{L}*)|popycha\p{L}* (mnie|nas|go|j[aą]|ludzi)|(szarpa|szarpn)\p{L}* (mnie|nas|go|j[aą])(?!\p{L})|uderzy(ł|l|li|[lł]a) (mnie|nas|go|j[aą]) (pi[eę][sś]ci|w twarz|w g[eę]b|w mord|r[eę]k)|pobi(ł|l|li|[lł]a|cie)(?!\p{L})(?! rekord)|rzuci(ł|l|li|[lł]a) (\p{L}+ )?(we mnie|w nas|w niego|w ni[aą]|w koleg\p{L}*|w ch[lł]opak\p{L}*|w robotnik\p{L}*)|spoliczkowa\p{L}*)/iu },
]
const detectFlags = (t) => FLAGS.filter((f) => f.re.test(t || '')).map((f) => ({ id: f.id, label: f.label }))
// A flag is sealed with its English label, the way the printed log reads it,
// and drawn in his language by its id. A flag from an older build with an id
// this one doesn't know keeps the label it was sealed with.
const FLAG_TEXT = {
  injury: 'flag_injury', ot: 'flag_ot', offbook: 'flag_offbook', safety: 'flag_safety', treat: 'flag_treat',
  lunch: 'flagLunch', short: 'flagShort',
}
const flagText = (f) => (FLAG_TEXT[f.id] ? t(FLAG_TEXT[f.id]) : f.label)

// Anything that depends on what is in the log listens for this, instead of
// every path that writes the log having to know about it.
const logChanged = () => document.dispatchEvent(new CustomEvent('ledger:logchanged'))

// Every write to the log goes through here, one at a time, so each seal reads
// the end of the chain only after the one before it has landed (see chain.js).
const chainWrite = serial()

function appendEntry(draft) {
  return chainWrite(() => sealEntry(draft))
}

// From the moment an entry is kept, nothing that goes wrong may make it look
// lost, or he seals the same day twice. While the database is out of reach
// (store.js) it goes on top of what the screen already has.
async function addToLog(entry) {
  const onTop = () => [entry, ...LOG].sort(store.newestFirst)
  LOG = (await store.put(entry)) ? await store.readAll().catch(onTop) : onTop()
}

async function sealEntry(draft) {
  // Chain onto the end of the chain, not the newest work date — you can log
  // Monday's hours on Wednesday, and the chain records the order things were
  // written, which is the thing being attested to. The end is found by the
  // links, never by seal time: a phone clock set back would otherwise send
  // the next seal onto an older entry and split the chain.
  const prev = chainHead(readLog())
  const body = {
    date: draft.date,
    contractor: draft.contractor,
    dayType: draft.dayType,
    st: draft.st,
    ot: draft.ot,
    dt: draft.dt,
    rate: draft.rate,
    gross: draft.gross,
    note: draft.note,
    punch: draft.punch ?? null,
    shortDay: draft.shortDay ?? null,
    flags: [
      ...detectFlags(draft.note),
      ...(draft.punch?.lunchWorked ? [{ id: 'lunch', label: t('flagLunch') }] : []),
      ...(draft.shortDay?.claim ? [{ id: 'short', label: t('flagShort') }] : []),
    ],
    loggedAt: new Date().toISOString(),
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
    // The zone the date was worked out in, beside the phone's own.
    zone: zoneId(),
    prev,
  }
  await addToLog(await seal(body))
  logChanged()
  return LOG
}

// Removing a mistake without breaking the seal. A hard delete would snap the
// hash chain — and the chain is the whole reason this log outweighs a memory.
// So a mistake is VOIDED: a new sealed entry that points at the old one. The
// totals, calendar and radar skip voided days; the export shows them struck
// through, which is exactly how a paper logbook handles a crossed-out line —
// and why a lawyer can still trust the rest of the page.
async function voidEntry(hash) {
  await chainWrite(async () => {
    if (readLog().some((e) => e.voids === hash)) return // crossed out already, in another tab
    const prev = chainHead(readLog())
    const body = {
      kind: 'void',
      voids: hash,
      date: dayKey(),
      loggedAt: new Date().toISOString(),
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
      zone: zoneId(),
      prev,
    }
    await addToLog(await seal(body))
  })
  logChanged()
  paintEntries()
}

// The log minus voided days and minus the void markers themselves — what every
// total, calendar cell and radar match is computed from.
function activeLog() {
  const log = readLog()
  const voided = new Set(log.filter((e) => e.voids).map((e) => e.voids))
  return log.filter((e) => !e.voids && !voided.has(e.hash))
}

/* ============================ log view ============================ */

let total = 8, dayType = 'weekday'
// What Log it last refused, and the timer that puts "Log it" back (refuse).
let refuseTimer = 0, refusedKey = null
// Whether the hours are still the form's own default, 8 or a four-10s 10.
// Hours from the punch clock, from + and − or from a show-up floor are his.
let hoursUntouched = true
// If dictation is live, save() kills it. Otherwise the mic keeps
// transcribing after Log it, refills the empty note with everything said so
// far, and the member seals the same day twice — seen in the field, day one.
let stopMic = () => {}
let CONTRACTOR_SUG = []
let paintSug = () => {}

// The overtime tiers come out of the agreement itself, not folklore. Almost
// everyone on a jobsite will tell you "double after 10" — that is the SATURDAY
// rule. On a weekday it is time and a half for four hours after the eighth, and
// double only after twelve. Getting this wrong costs money in both directions.
let CONTRACT = null
let PREVAILING = null

const CLASS_KEY = 'ledger.classification.v1'

// What you get paid depends on what you were doing, and the two authorities on
// that disagree about nothing: IDOL publishes the county scale, the agreement
// publishes the premiums that stack on top of it. Combining them means a member
// never has to remember whether jackhammer pays extra — it just does, by $0.25.
// The laborers' rows are the same in all nine counties the agreement covers.
function classificationRows(county = 'Cook') {
  const rows = []
  const sched = PREVAILING?.counties?.[county] ?? []
  const laborer = sched.find((r) => /^LABORER$/i.test(r.title))
  const base = laborer?.base ?? CONTRACT?.wages?.baseRate ?? 0
  if (!base) return rows

  rows.push({ id: 'laborer', label: t('scaleLaborer'), rate: base, sub: t('scaleCounty', { c: county }) })
  if (laborer?.foreman) {
    rows.push({ id: 'foreman', label: t('scaleForeman'), rate: laborer.foreman, sub: t('scaleCountyOnly') })
  }

  const prem = { ...(CONTRACT?.premiums?.building ?? {}), ...(CONTRACT?.premiums?.heavyHighway ?? {}) }
  for (const [name, add] of Object.entries(prem)) {
    if (!add) continue
    rows.push({
      id: `p:${name}`, label: name, rate: Number((base + add).toFixed(3)),
      sub: t('scalePlus', { a: add.toFixed(2), cite: CONTRACT.premiums.cite }),
    })
  }

  for (const r of sched) {
    if (/^LABORER$/i.test(r.title)) continue
    rows.push({ id: `s:${r.title}`, label: titleCase(r.title), rate: r.base, sub: t('scaleCounty', { c: county }) })
  }
  return rows.sort((a, b) => b.rate - a.rate)
}

const titleCase = (s) => s.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase())
  .replace(/\bAbt\b/, 'Abatement').replace(/\bGen\b/, 'General').replace(/\bIi\b/, 'II')

function splitHours(h, type) {
  const rule = overtimeSource(CONTRACT).overtime[type]
  if (!rule) return { st: h, ot: 0, dt: 0 }
  const out = { st: 0, ot: 0, dt: 0 }
  let floor = 0
  for (const tier of rule.tiers) {
    const ceil = tier.upto ?? Infinity
    const inTier = Math.max(0, Math.min(h, ceil) - floor)
    if (tier.mult === 1) out.st += inTier
    else if (tier.mult === 1.5) out.ot += inTier
    else out.dt += inTier
    floor = ceil
    if (h <= ceil) break
  }
  return out
}
const grossOf = ({ st, ot, dt }, rate) => rate > 0 ? st * rate + ot * rate * 1.5 + dt * rate * 2 : null

const RATE_KEY = 'ledger.rate.v1'

// One short sentence, spoken only to whoever is listening. Debounced because
// holding the minus button fires this a dozen times and a screen reader that
// reads every step is worse than one that reads none.
let sayTimer = null
// The last thing said about the hours, for a change that needs a reason first.
let hoursSaid = ''
function announce(msg) {
  clearTimeout(sayTimer)
  sayTimer = setTimeout(() => { const el = $('#liveSay'); if (el) el.textContent = msg }, 350)
}

// The tiers the day is paid by. Four 10s at straight time is allowed only in
// a week with an Art. 17 holiday (Art. 15 ¶1, Art. 17 ¶4). In any other week
// hours 9 and 10 are overtime like any weekday's, so the day is split as one,
// and the line under the day types says why. The day type sealed is still
// the one he picked: a four-10s week outside a holiday week is worth a record.
function payType() {
  return dayType === 'fourTens' && !holidayInWeek($('#fDate').value) ? 'weekday' : dayType
}

// The split the form shows and seals. At a show-up floor only the hours
// worked go by the day's tiers; the hours added to reach it are straight time
// (showup.js).
function daySplit() {
  // Just my own hours: his own rule (week.js), no day types, no floors.
  if (OWN()) return ownSplit(total, ownRules().ot)
  const type = payType()
  if (!SHORT?.used) return splitHours(total, type)
  return floorSplit(splitHours(SHORT.logged, type), total - SHORT.logged)
}

// The rate box, as a number. The box's own minimum does not stop a minus sign
// that is typed, and a day was sealed at -53 an hour.
const rateTyped = () => Math.max(0, Number($('#fRate').value) || 0)

function paintHours() {
  // What Log it refused is there now, however it got there: the + button,
  // Punch out, a short-day choice, the forgot-to-punch-out form.
  if (refusedKey === 'addHoursFirst' ? total > 0 : refusedKey === 'dateFirst' && isDayKey($('#fDate').value)) clearRefusal()
  // First: a floor that no longer applies hands the hours back here.
  paintShort()
  $('#outTotal').value = hrs(total)
  // How many characters the figure is: 10.5 is drawn to fit beside the + button.
  $('#outTotal').dataset.len = hrs(total).length
  const s = daySplit()
  const rate = rateTyped()
  $('#splitOut').innerHTML = (OWN() ? sumLines(s, rate) : [
    s.st ? `<span><em>${t('straight')}</em> <b>${hrs(s.st)}</b></span>` : '',
    s.ot ? `<span class="x-ot"><em>${t('timeHalf')}</em> <b>${hrs(s.ot)}</b></span>` : '',
    s.dt ? `<span class="x-dt"><em>${t('double')}</em> <b>${hrs(s.dt)}</b></span>` : '',
  ].filter(Boolean).join('')) || `<span>${t('noHours')}</span>`
  paintWhen()

  // No rate yet, as on a new install in own-hours mode: the box glows until
  // one is typed, since without it Ledger counts the hours but not the pay
  // (nor checks a paycheck). A union member's comes from the agreement, so
  // his never glows before that has loaded.
  $('#fRate').closest('.line').classList.toggle('need', !(rate > 0) && (OWN() || CONTRACT != null))
  const g = grossOf(s, rate)
  $('#grossOut').textContent = g == null ? '—' : usd(g)
  // Before he has typed a rate his form has nothing to add up: the number of
  // hours stands right above, and an empty dash only looks broken.
  $('#grossOut').hidden = OWN() && g == null
  $('.tally').hidden = OWN() && g == null && s.st > 0 && !s.ot

  const ot = overtimeSource(CONTRACT)
  const rule = ot.overtime[dayType]
  const dayKeyMap = { weekday: 'dayWeekday', saturday: 'daySaturday', sunday: 'daySunday', fourTens: 'dayFourTens' }
  const named = t(dayKeyMap[dayType])
  $('#ruleSum').textContent = rule ? t('howPaid', { day: /^(Sat|Sun)/.test(named) ? named : named.toLowerCase() }) : ''  // Saturday keeps its capital
  // Four 10s carries its whole condition in the app's own words, in his
  // language: the data's note for it once left out the holiday week.
  const note = dayType === 'fourTens' ? t('fourTensRule') : rule && pick(rule, 'note')
  $('#ruleLine').innerHTML = rule
    ? `${esc(note)} <cite>${esc(ot.name.split('—')[0].trim())} ${esc(rule.cite)}</cite>`
    : ''

  const parts = [
    total === 1 ? t('hourWorkedSay') : t('hoursWorkedSay', { h: hrs(total) }),
    s.ot ? t('otSay', { h: hrs(s.ot) }) : '',
    s.dt ? t('dtSay', { h: hrs(s.dt) }) : '',
    g == null ? '' : usd(g),
  ].filter(Boolean)
  hoursSaid = parts.join('. ')
  announce(hoursSaid)
}

// Just my own hours: where the pay comes from, as a sum he can check in his
// head. Overtime is written as the rate times 1.5, never as a rounded rate of
// its own, so the line always adds up to the pay beside it.
const sumLines = (s, rate) => {
  const by = rate > 0 ? ` \u00d7 ${usd2(rate)}` : ''
  return [
    s.st ? `<span class="sum">${hrs(s.st)} h${by}</span>` : '',
    s.ot ? `<span class="sum x-ot">${hrs(s.ot)} h${by} \u00d7 1.5</span>` : '',
  ].filter(Boolean).join('')
}

// Just my own hours: Today and Yesterday are one tap. Any other date is picked
// in the Date box, and then neither is lit.
function paintWhen() {
  const on = $('#fDate').value, today = dayKey()
  $('#dToday').setAttribute('aria-pressed', on === today)
  $('#dYesterday').setAttribute('aria-pressed', on === addDays(today, -1))
}

// A day to log, from the calendar, the week's bars or the two buttons.
function logDay(iso) {
  if (iso === dayKey()) setDefaultDate()
  else { $('#fDate').value = iso; dateUntouched = false }
  followDate()
}

// Once loading is over and contract.json still isn't here, the split comes
// from the tiers built into the app. It is still the right split, but the
// member is told so, and to look before he seals it.
function paintOvertimeWarning() {
  if (OWN() || CONTRACT?.overtime) return $('#otWarn')?.remove() // it came at the second try
  if ($('#otWarn')) return
  $('.tally')?.after(el(`<p class="ot-warn" id="otWarn" role="status">${esc(t('otBuiltIn'))}</p>`))
}

/* ---- sheet: one big readable list instead of a native dropdown ---- */

// A sheet is a dialog: focus goes into it when it opens, onto its title so a
// screen reader starts at the question, and back to whatever opened it when it
// closes, so a VoiceOver user is not dropped at the top of the page.
let sheetOpener = null
function showSheet() {
  const sheet = $('#sheet')
  if (sheet.hidden && !sheet.contains(document.activeElement)) sheetOpener = document.activeElement
  sheet.hidden = false
  dayAsk = false
  // From the top: a long sheet came back where the last one was left. It has
  // to be on the screen for that, a hidden one keeps its place.
  $('.sheet-panel').scrollTop = 0
  $('.sheet-cancel').hidden = false
  document.body.style.overflow = 'hidden'
  $('#sheetTitle').focus({ preventScroll: true })
}

// A row marked info is there to be read, not picked: it is not a button, so a
// tap on it doesn't close the sheet and VoiceOver doesn't offer it as one.
//
// A row with a head starts a block of rows that belong together (Settings); an
// empty head only sets the block apart. value is what is set now.
function openSheet(title, rows, onPick) {
  $('#sheetTitle').textContent = title
  const row = (r, i) => `<${r.info ? 'div' : 'button'} class="sheet-row${r.on ? ' on' : ''}${r.danger ? ' danger' : ''}${r.warn ? ' warn' : ''}${r.info ? ' info' : ''}"${r.info ? '' : ` data-i="${i}" type="button"`}${r.on && !r.info ? ' aria-current="true"' : ''}>
    ${r.swatch ? `<span class="swatch" style="background:${r.swatch}"></span>` : ''}
    ${r.icon ? `<i class="row-ic ${r.icon}" aria-hidden="true"></i>` : ''}
    <span class="lbl"${r.zoom ? ` style="font-size:${r.zoom}"` : ''}>${esc(r.label)}${r.sub ? `<span class="sub">${esc(r.sub)}</span>` : ''}</span>
    ${r.value ? `<span class="val">${esc(r.value)}</span>` : ''}
  </${r.info ? 'div' : 'button'}>`
  let block = false
  const head = (r) => {
    const html = `${block ? '</div>' : ''}${r.head ? `<h3 class="sheet-group">${esc(r.head)}</h3>` : ''}<div class="sheet-set">`
    block = true
    return html
  }
  $('#sheetBody').innerHTML = rows.map((r, i) => r.head != null ? head(r) : row(r, i)).join('') + (block ? '</div>' : '')
  showSheet()
  // A question brings its own Cancel: one way out at the bottom is enough.
  $('.sheet-cancel').hidden = rows.some((r) => r.act === 'no')
  $$('#sheetBody button.sheet-row').forEach((b) => b.addEventListener('click', () => {
    closeSheet(); onPick(rows[Number(b.dataset.i)])
  }))
}
// Same sheet, real inputs. prompt() was placeholder work — it can't do a date
// picker, it can't be styled, and Safari lets people switch it off entirely,
// which is exactly how a button ends up doing nothing at all.
//
// A field can also be a choice (type 'choice', options [{ v, label }]): a row
// of buttons, one pick. A field with `when: { id, test }` shows only while
// the other field's value passes the test (an answer about money taken out
// only once there is some). opts.submit names the button; opts.check gets
// the values and returns what is wrong, if anything, and the sheet stays.
function openForm(title, fields, onSubmit, opts = {}) {
  $('#sheetTitle').textContent = title
  const opt = (f) => f.required ? '' : ` <i>${t('fOptional')}</i>`
  const field = (f) => f.type === 'choice'
    ? `<fieldset class="sfield schoice" data-f="${esc(f.id)}">
      <legend>${esc(f.label)}</legend>
      <div class="schoice-opts">${f.options.map((o) => `<label><input type="radio" name="${esc(f.id)}" value="${esc(o.v)}"${o.v === f.value ? ' checked' : ''}><span>${esc(o.label)}</span></label>`).join('')}</div>
      ${f.hint ? `<small>${esc(f.hint)}</small>` : ''}
    </fieldset>`
    : `<label class="sfield" data-f="${esc(f.id)}">
      <span>${esc(f.label)}${opt(f)}</span>
      <input type="${f.type}" name="${esc(f.id)}" ${f.value ? `value="${esc(f.value)}"` : ''}
             ${f.min ? `min="${esc(f.min)}"` : ''} ${f.max ? `max="${esc(f.max)}"` : ''}
             ${f.step ? `step="${esc(f.step)}"` : ''} ${f.inputmode ? `inputmode="${esc(f.inputmode)}"` : ''}
             ${f.required ? 'required' : ''} ${f.type === 'text' ? 'autocomplete="off"' : ''}>
      ${f.err ? `<small class="err" role="alert">${esc(f.err)}</small>` : f.hint ? `<small>${esc(f.hint)}</small>` : ''}
    </label>`
  // What the form is for: a lead line, then a line per point ("• ..."),
  // drawn as a list so a point that wraps stays under its own bullet.
  const intro = (s) => {
    const [lead, ...pts] = String(s).split('\n')
    return `<div class="sform-intro"><p>${esc(lead)}</p>${pts.length ? `<ul>${pts.map((p) => `<li>${esc(p.replace(/^•\s*/, ''))}</li>`).join('')}</ul>` : ''}</div>`
  }
  $('#sheetBody').innerHTML = `<form id="sheetForm" class="sform">
    ${opts.intro ? intro(opts.intro) : ''}
    ${fields.map(field).join('')}
    <p class="sform-err" role="alert" hidden></p>
    <button type="submit" class="primary">${esc(opts.submit ?? t('saveWord'))}</button>
  </form>`
  const form = $('#sheetForm')
  // A field out of sight is switched off too: the browser then neither checks
  // it nor sends it, so a hidden answer is no answer.
  const shown = () => {
    for (const f of fields) {
      if (!f.when) continue
      const vals = Object.fromEntries(new FormData(form))
      const box = form.querySelector(`[data-f="${f.id}"]`)
      box.hidden = !(f.when.id in vals && f.when.test(vals[f.when.id]))
      box.querySelectorAll('input').forEach((i) => { i.disabled = box.hidden })
    }
  }
  if (fields.some((f) => f.when)) {
    shown()
    form.addEventListener('input', shown)
    form.addEventListener('change', shown)
  }
  showSheet()
  form.addEventListener('submit', (e) => {
    e.preventDefault()
    const vals = Object.fromEntries(new FormData(e.target))
    const wrong = opts.check?.(vals)
    if (wrong) {
      const p = form.querySelector('.sform-err')
      p.textContent = wrong; p.hidden = false
      return
    }
    closeSheet()
    onSubmit(vals)
  })
}

function closeSheet() {
  $('#sheet').hidden = true
  document.body.style.overflow = ''
  // A pick that opens the next sheet takes focus again at once.
  const back = sheetOpener
  sheetOpener = null
  if (back?.isConnected && typeof back.focus === 'function') back.focus({ preventScroll: true })
}

/* ---- dialogs that work everywhere ----
   WKWebView does not implement confirm() or prompt() unless the native side
   provides them, so on the phone both returned undefined and the erase flow
   died silently at its own safety check — the button genuinely did nothing.
   These are the app's own sheets: same guard rails, and they exist on every
   platform. */

function askConfirm(title, message, confirmLabel, danger = false) {
  // What there is to read stands above the two answers, not inside one.
  return ask(title, [
    { info: true, label: message },
    { act: 'yes', label: confirmLabel, danger },
    { act: 'no', label: t('cancelWord') },
  ])
}

function ask(title, rows) {
  return new Promise((resolve) => {
    let chose = false
    openSheet(title, rows, (r) => { chose = true; resolve(r.act === 'yes') })
    const sheet = $('#sheet')
    const watch = new MutationObserver(() => {
      if (sheet.hidden) { watch.disconnect(); if (!chose) resolve(false) }
    })
    watch.observe(sheet, { attributes: true, attributeFilter: ['hidden'] })
  })
}

// Typing the word is the second guard on erase. A gloved thumb finds a button
// by accident; it does not type BORRAR by accident.
function askWord(title, message, word) {
  return new Promise((resolve) => {
    let submitted = false
    openForm(title, [
      { id: 'word', label: message, type: 'text', required: true, hint: t('typeWordHint', { word }) },
    ], (vals) => { submitted = true; resolve((vals.word ?? '').trim().toUpperCase() === word) })
    const sheet = $('#sheet')
    const watch = new MutationObserver(() => {
      if (sheet.hidden) { watch.disconnect(); if (!submitted) resolve(false) }
    })
    watch.observe(sheet, { attributes: true, attributeFilter: ['hidden'] })
  })
}

function tell(title, message) {
  openSheet(title, [{ info: true, label: message }], () => {})
}

// A change that was kept nowhere (store.js) is always said, whichever one it
// was: a card, a payday, a day taken off. After the sheet that is open, never
// over it.
let notKeptDue = null
function sayNotKept() {
  clearTimeout(notKeptDue)
  notKeptDue = setTimeout(() => {
    if ($('#sheet').hidden) tell(t('notKept'), t('notKeptSub'))
    else sayNotKept()
  }, 400)
}
addEventListener('unhandledrejection', (e) => {
  if (!e.reason?.notKept) return
  e.preventDefault()
  sayNotKept()
})

$$('#sheet [data-close]').forEach((x) => x.addEventListener('click', closeSheet))
addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#sheet').hidden) closeSheet() })

// The handle at the top is there to be pulled: the sheet goes with the thumb,
// closes past a hand's width or at a flick, and springs back from less.
{
  const panel = $('.sheet-panel'), top = $('.sheet-top')
  let from = null, moved = 0, trail = []
  const settle = () => { panel.style.transition = panel.style.transform = '' }
  top.addEventListener('pointerdown', (e) => {
    if (!e.isPrimary || e.button || e.target.closest('button')) return
    from = e.clientY; moved = 0; trail = [[e.timeStamp, 0]]
    panel.style.transition = ''
    top.setPointerCapture(e.pointerId)
  })
  top.addEventListener('pointermove', (e) => {
    if (from == null || !e.isPrimary) return
    moved = Math.max(0, e.clientY - from)
    trail.push([e.timeStamp, moved])
    panel.style.transform = moved ? `translateY(${moved}px)` : ''
  })
  const drop = (e) => {
    if (from == null) return
    from = null
    // A flick is how fast it went in the last tenth of a second. A thumb that
    // rested before it let go did not flick.
    const [at, y] = trail.find(([ms]) => e.timeStamp - ms < 100) ?? [0, moved]
    const flick = (moved - y) / Math.max(1, e.timeStamp - at) > .4
    const away = e.type === 'pointerup' && (moved > 120 || (moved > 30 && flick))
    if (!moved) return
    if (away) { closeSheet(); return settle() }
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return settle()
    panel.style.transition = 'transform .18s ease-out'
    panel.style.transform = 'translateY(0)'
    setTimeout(() => { if (from == null) settle() }, 200)
  }
  top.addEventListener('pointerup', drop)
  top.addEventListener('pointercancel', drop)
}

/* ---- skins ---- */

const THEMES = [
  { id: '', label: 'Automatic', sub: 'Follows your phone', swatch: 'linear-gradient(135deg,#f4f2ef 50%,#14181f 50%)' },
  { id: 'america', label: 'America', sub: 'Old Glory blue, white and red', swatch: 'linear-gradient(135deg,#16204a 45%,#ffffff 45% 55%,#b22234 55%)' },
  { id: 'dark', label: 'Dark', sub: 'Easy at night and in the gang box', swatch: '#171b21' },
  { id: 'jobsite', label: 'Jobsite', sub: 'Navy and safety orange', swatch: 'linear-gradient(135deg,#0d1b30 50%,#f5821f 50%)' },
  { id: 'sun', label: 'Sunlight', sub: 'Hard contrast for a bright deck', swatch: '#ffffff' },
  // The logo as the punch clock, sign lettering, navy with red, white and
  // steel blue. The look a new install opens with since 1.0.2 (his pick,
  // November 16, 2026). A phone that already ran the app saved its skin on
  // first launch and keeps it.
  { id: 'shield', label: 'Shield', sub: 'The shield is the punch clock', swatch: 'radial-gradient(circle, #ffffff 0 16%, #0c2350 17% 28%, #4b7cbf 29% 42%, #0c2350 43% 52%, #ffffff 53% 66%, #0c2350 67% 76%, #d4162c 77%)' },
]
const THEME_KEY = 'ledger.theme.v1'
// The default skin was called 'liuna' before v1.0. The colors did not change —
// the name did, because LiUNA is somebody else's registered mark and this app
// is not theirs. Anyone already carrying the old value keeps their skin.
const migrateTheme = (v) => (v === 'liuna' ? 'jobsite' : v)
const NAME_KEY = 'ledger.title.v1'

// Tap the heading and type. Name it after yourself, your local, your kid, an
// emoji — it costs nothing and it makes the thing yours rather than something
// handed to you.
function initTitle() {
  const h = $('#appTitle')
  const saved = localStorage.getItem(NAME_KEY)
  h.textContent = saved || t('yourHours')

  const commit = () => {
    const v = h.textContent.replace(/\s+/g, ' ').trim().slice(0, 40)
    h.textContent = v || t('yourHours')
    if (v) localStorage.setItem(NAME_KEY, v); else localStorage.removeItem(NAME_KEY)
  }
  h.addEventListener('blur', commit)
  h.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); h.blur() }
    if (e.key === 'Escape') { h.textContent = localStorage.getItem(NAME_KEY) || t('yourHours'); h.blur() }
  })
  // Paste as text only, so a copied heading can't drag markup in with it.
  h.addEventListener('paste', (e) => {
    e.preventDefault()
    document.execCommand('insertText', false, (e.clipboardData || window.clipboardData).getData('text'))
  })
}

function applyTheme(id) {
  if (id) document.documentElement.dataset.theme = id
  else delete document.documentElement.dataset.theme
  localStorage.setItem(THEME_KEY, id ?? '')
  placePunch(id)
  // The phone draws its own clock and battery over the page: white on the
  // dark skins, black on Sunlight, and Automatic really follows the phone.
  nativePost({ type: 'look', value: id === 'sun' ? 'light' : id ? 'dark' : 'auto' })
}
const skinNow = () => migrateTheme(localStorage.getItem(THEME_KEY)) ?? 'shield'
function skinName(th) {
  const key = { '': 'skinNameAuto', america: 'skinNameAmerica', dark: 'skinNameDark', jobsite: 'skinNameJobsite', sun: 'skinNameSun', shield: 'skinNameShield' }
  return th ? t(key[th.id] ?? '') || th.label : ''
}

/* ---- text size ----
   For eyes that want bigger letters: everything on the page is measured in
   rem, so one number makes all of it larger, buttons too. */
const SIZE_KEY = 'ledger.size.v1'
const SIZES = [{ id: 'm', pct: 100, k: 'sizeM' }, { id: 'l', pct: 112.5, k: 'sizeL' }, { id: 'xl', pct: 125, k: 'sizeXL' }]
const sizeNow = () => SIZES.find((z) => z.id === localStorage.getItem(SIZE_KEY)) ?? SIZES[0]
function applySize(id) {
  localStorage.setItem(SIZE_KEY, id)
  paintSize()
}
function paintSize() {
  const { pct } = sizeNow()
  document.documentElement.style.fontSize = pct === 100 ? '' : `${pct}%`
}
paintSize()

// In the Shield skin the punch clock is a plate at the top of the Log tab.
// In every other skin it stays where it has always been, at the head of the
// day's form. A marker keeps its place so it can go back.
let punchHome = null
function placePunch(id) {
  const box = $('#punchBox'), head = $('#view-log .vhead')
  if (!box || !head) return
  if (!punchHome) { punchHome = document.createComment('punch clock'); box.before(punchHome) }
  if (id === 'shield') head.after(box)
  else punchHome.after(box)
  // The receipt a punch-out leaves ("... then log it") stays right under the
  // clock, wherever the clock is.
  const sum = $('#punchSummary')
  if (sum) box.after(sum)
}

// The date box starts on today. Whether it still holds that default — rather
// than a day the member picked or the punch clock filled in — decides whether
// it may follow the calendar to a new day on its own.
let dateUntouched = true, shownDay = ''
// When the member last typed or tapped in the day's form. A form in use when
// midnight passes is a shift being written up: it keeps the day it was
// started on, whether the screen stayed on or the app was left for a minute.
// A form left alone for hours is not, and follows the new day as it always has.
let formTouchedAt = 0
const formInUse = () => Date.now() - formTouchedAt < 3 * 3.6e6
function setDefaultDate() { $('#fDate').value = dayKey(); dateUntouched = true }
// When the phone is set to another zone than the log, the header says whose
// day it is showing: at 12:30 am in New York it is still last night in Chicago.
// Too long to share a line with the gear, it wraps after the dot, the zone's
// name whole on the second line.
function paintToday() {
  shownDay = dayKey()
  const d = new Date().toLocaleDateString(LOC(), inZone({ weekday: 'long', month: 'long', day: 'numeric' }))
  $('#todayLabel').textContent = zoneDiffers() ? `${d}\u00a0· ${zoneName().replace(/ /g, '\u00a0')}` : d
  // A new day while the app stood open: the date in the box may be yesterday now.
  paintWhen()
}

// The day type follows the date in the box (see daytype.js): a Saturday picks
// Saturday, a Sunday or an Art. 17 holiday picks Sunday / holiday. A type the
// member tapped himself is his call and stays put until the day is sealed —
// the date only says so, in one line, when it disagrees.
let dayTypeByHand = false
const DAY_LABEL = { weekday: 'dayWeekday', saturday: 'daySaturday', sunday: 'daySunday', fourTens: 'dayFourTens' }
const HOLIDAY_NAME = {
  newYear: 'holNewYear', memorial: 'holMemorial', independence: 'holIndependence',
  labor: 'holLabor', thanksgiving: 'holThanksgiving', christmas: 'holChristmas',
}

function setDayType(next) {
  const was = dayType
  dayType = next
  $$('.daytype button').forEach((x) => {
    x.classList.toggle('on', x.dataset.day === next)
    x.setAttribute('aria-pressed', String(x.dataset.day === next))
  })
  // A four-10s day is ten hours. Making someone tap + four times to say the
  // obvious thing is how an app earns a reputation for being annoying. Only
  // the form's own default moves: a punched 8 is 8 hours worked, not a normal
  // day to stretch to 10, and an 8 that is a show-up floor he took is the
  // floor; paintShort says whether the new day type still has it.
  const normal = { weekday: 8, saturday: 8, sunday: 8, fourTens: 10 }
  if (hoursUntouched && total === normal[was] && !SHORT?.used) total = normal[next]
}

function followDate() {
  const sug = dayTypeFor($('#fDate').value)
  const moved = !!sug && !dayTypeByHand && sug.type !== dayType
  if (moved) setDayType(sug.type)
  paintDayHint(sug)
  paintHours()
  if (punchMeta) paintPunchReceipt()
  // The pay just changed under him: say why before the new numbers.
  if (moved && !OWN()) announce(`${$('#dayHint').textContent} ${hoursSaid}`)
}

// The day a punch belongs to: "Monday, December 21".
const punchDay = (p) => atLocal(dayKey(new Date(p.inAt))).toLocaleDateString(LOC(), inZone({ weekday: 'long', month: 'long', day: 'numeric' }))
const notLogged = (p) => t('punchWaits', { d: punchDay(p) })

// What a punch-out left in the form, from the punch itself, so it reads the
// same when the app is opened again. A punch that rounds to no hours (a test,
// a slip held past the minute) says so, or Log it refuses a day that looks
// filled in. One from another day names it first: the date box alone is easily
// missed, and today's work would be sealed under yesterday.
function punchReceipt(p) {
  const rounded = toHalfHour(p.exact)
  return (dayKey(new Date(p.outAt)) === dayKey() ? '' : `<b>${esc(notLogged(p))}</b> `) +
    t(rounded > 0 ? 'punchPrefill' : 'punchPrefillZero', { a: fmtClock(p.inAt), b: fmtClock(p.outAt), exact: p.exact.toFixed(1), rounded: hrs(rounded) }) +
    (p.lunchWorked ? ` <b class="griev">${quiet(esc(t('grievClock')))}</b>` : '') +
    ` <button type="button" class="linky" id="punchClear">${esc(t('punchClear'))}</button>`
}

// The punch-out receipt is about the day the punch was made. On any other
// date its clock times and its Lunch worked flag are not sealed (punchFor),
// and the receipt says so instead of vanishing; back on that date, it is back.
function paintPunchReceipt() {
  const sum = $('#punchSummary')
  if (!sum || !punchMeta) return
  const own = !!punchFor()
  sum.hidden = false
  if (own) sum.innerHTML = punchReceipt(punchMeta)
  else {
    // A night shift belongs to the day it started and the day it ended.
    const a = dayKey(new Date(punchMeta.inAt)), b = dayKey(new Date(punchMeta.outAt))
    sum.innerHTML = esc(a === b ? t('punchOtherDay', { d: fmtFiled(a) }) : t('punchOtherDays', { d: fmtFiled(a), e: fmtFiled(b) })) +
      (punchMeta.lunchWorked ? ` ${esc(t('punchOtherLunch'))}` : '')
  }
  // The lunch line the punch-out wrote is a claim about the punch's own day:
  // it leaves the note on any other date, and comes back with the date.
  const n = $('#fNote')
  if (!punchNoteLine || !n) return
  if (!own && !punchNoteOff && n.value.includes(punchNoteLine)) {
    n.value = n.value.replace(punchNoteLine, '').replace(/\s{2,}/g, ' ').trim()
    punchNoteOff = true
  } else if (own && punchNoteOff) {
    if (!n.value.includes(punchNoteLine)) n.value = (n.value.trim() ? n.value.trim() + ' ' : '') + punchNoteLine
    punchNoteOff = false
  } else return
  paintFlags(detectFlags(n.value))
}

function paintDayHint(sug) {
  const hint = $('#dayHint')
  if (!hint) return
  if (OWN()) { hint.hidden = true; hint.textContent = ''; return }
  const lines = []
  if (sug?.why) {
    const d = atLocal($('#fDate').value).toLocaleDateString(LOC(), inZone({ month: 'long', day: 'numeric' }))
    const what = t({ saturday: 'dayIsSat', sunday: 'dayIsSun', holiday: 'dayIsHoliday', observed: 'dayIsObserved' }[sug.why],
      { d, h: sug.holiday ? t(HOLIDAY_NAME[sug.holiday]) : '' })
    lines.push(sug.type === dayType
      ? t(sug.type === 'saturday' ? 'dayAutoSat' : 'dayAutoDouble', { what })
      : t('dayHandOff', { what, sug: t(DAY_LABEL[sug.type]), type: t(DAY_LABEL[dayType]) }))
  }
  // Four 10s says whether the week has the holiday it needs.
  if (dayType === 'fourTens' && sug) {
    const hol = holidayInWeek($('#fDate').value)
    const line = hol ? t('fourTensHoliday', { h: t(HOLIDAY_NAME[hol.id]) }) : t('fourTensNoHoliday')
    lines.push(line.charAt(0).toUpperCase() + line.slice(1))
  }
  hint.textContent = lines.join(' ')
  hint.hidden = !lines.length
}

// A phone app is rarely closed; it waits in the background for days. Back in
// front on a new day, the header, the calendar and an untouched date box move
// to it, and a clock left running gets the missed-punch question that boot
// would have asked. A date the member chose is never moved.
// The header, the list and the card line always follow the day. The date box
// follows it only when moveDate says so: never under a form in use
// (formInUse), so a shift being written up at midnight keeps the day it was
// worked and the pay that day earns.
function rollDay(moveDate = true) {
  if (document.visibilityState !== 'visible') return
  const f = $('#fDate')
  const next = moveDate ? rolledDate(f.value, dateUntouched) : f.value
  if (next !== f.value) { f.value = next; followDate() }
  if (dayKey() !== shownDay) { paintToday(); paintEntries(); paintNotices(); paintCards(); paintPunchReceipt() }
}

async function onResume() {
  if (document.visibilityState !== 'visible') return
  // First what another tab did: a clock it has ended is not asked about.
  if (isBehind()) await catchUp()
  rollDay(!formInUse())
  if ($('#sheet').hidden) punchForgotCheck()
  store.settle()
}

// The log would not open. Said in the place of the day's form, which is put
// away: a form that looks ready and does nothing is how a day gets lost.
// Settings stays, with Restore and Erase in it.
function startFailed() {
  const skin = migrateTheme(localStorage.getItem(THEME_KEY)) ?? 'shield'
  if (skin) document.documentElement.dataset.theme = skin
  initTitle()
  paintToday()
  $('#btnAddCert').hidden = true
  for (const view of [$('#view-log'), $('#view-certs')]) {
    for (const x of view.children) if (!x.matches('.vhead')) x.hidden = true
    const box = el(`<div class="card pad start-failed" role="alert">
      <h2>${esc(t('startFailed'))}</h2>
      <p>${esc(t('startFailedSub'))}</p>
      <button type="button" class="primary">${esc(t('tryAgain'))}</button>
    </div>`)
    $('button', box).addEventListener('click', () => location.reload())
    view.append(box)
  }
}

async function initLog() {
  // Settings first, before anything is read from storage: it holds Restore
  // and Erase, the only way back from a store this app can't read.
  $('#btnSettings').addEventListener('click', openSettings)
  try { await initStorage() } catch (err) { console.warn('start', err); return startFailed() }
  setDefaultDate()
  paintToday()
  $('#fDate').addEventListener('input', () => { dateUntouched = false; followDate() })
  $('#fDate').addEventListener('change', () => { dateUntouched = false; followDate() })
  $('#dToday').addEventListener('click', () => logDay(dayKey()))
  $('#dYesterday').addEventListener('click', () => logDay(addDays(dayKey(), -1)))

  fillRate()
  $('#fRate').addEventListener('input', paintHours)

  $$('.daytype button').forEach((b) => b.addEventListener('click', () => {
    dayTypeByHand = true
    setDayType(b.dataset.day)
    paintDayHint(dayTypeFor($('#fDate').value))
    paintHours(); navigator.vibrate?.(8)
  }))

  $$('#hMinus, #hPlus').forEach((b) => b.addEventListener('click', () => {
    total = Math.max(0, Math.min(24, total + Number(b.dataset.step)))
    hoursUntouched = false
    SHORT = null
    paintHours(); navigator.vibrate?.(8)
  }))

  followDate()
  // Our own contractor suggestions. The native datalist popup anchors to the
  // window rather than the field in embedded browsers, and phones render it
  // inconsistently — these chips sit under the field, in the skin, everywhere.
  // While the field is empty the last three stand under it without a tap: most
  // days are for the same contractor as the day before, and one thumb is enough.
  const cIn = $('#fContractor'), cSug = $('#contractorSug')
  paintSug = () => {
    const q = cIn.value.trim().toLowerCase(), typing = document.activeElement === cIn
    const hits = typing || !q ? CONTRACTOR_SUG
      .filter((c) => c.toLowerCase() !== q && (!q || c.toLowerCase().includes(q)))
      .slice(0, typing ? 6 : 3) : []
    cSug.hidden = !hits.length
    cSug.classList.toggle('idle', !typing)
    cSug.innerHTML = hits.map((c) => `<button type="button">${esc(c)}</button>`).join('')
    $$('button', cSug).forEach((b) => {
      b.addEventListener('mousedown', (ev) => ev.preventDefault()) // the field keeps its focus until the pick is in
      b.addEventListener('click', () => {
        cIn.value = b.textContent
        // As if he had typed it: the form remembers it, and the chips go.
        cIn.dispatchEvent(new Event('input', { bubbles: true }))
        cIn.blur() // the name is whole, so the keyboard can go
      })
    })
  }
  cIn.addEventListener('focus', paintSug)
  cIn.addEventListener('input', paintSug)
  cIn.addEventListener('blur', () => setTimeout(paintSug, 150))

  $('#fNote').addEventListener('input', (e) => paintFlags(detectFlags(e.target.value)))
  syncNote()
  initTitle()
  // A new install asks once who the log is for. A phone that ran the app
  // before (it saved its skin on its first launch) or that holds a log is a
  // union member's, and is never asked.
  // Closing the question without an answer asks again next time.
  if (localStorage.getItem(MODE_KEY) == null && (localStorage.getItem(THEME_KEY) != null || readLog().length)) {
    localStorage.setItem(MODE_KEY, 'union')
  }
  const firstRun = localStorage.getItem(MODE_KEY) == null
  applyTheme(migrateTheme(localStorage.getItem(THEME_KEY)) ?? 'shield')

  $('#btnScale').addEventListener('click', () => {
    const rows = classificationRows()
    if (!rows.length) return
    const cur = localStorage.getItem(CLASS_KEY)
    openSheet(t('whatDoing'), rows.map((r) => ({
      label: r.label, sub: `$${r.rate.toFixed(2)} · ${r.sub}`, id: r.id, rate: r.rate,
      on: r.id === cur,
    })), (r) => {
      localStorage.setItem(CLASS_KEY, r.id)
      localStorage.setItem(RATE_KEY, String(r.rate))
      $('#fRate').value = r.rate.toFixed(2)
      paintHours()
    })
  })

  $('#btnSave').addEventListener('click', save)
  $('#btnPunch').addEventListener('click', () => {
    navigator.vibrate?.(10)
    // A day punched out and not logged yet stays in the form, receipt and all,
    // until he logs it or this shift is punched out.
    if (punchMeta) paintPunchReceipt()
    else $('#punchSummary').hidden = true
    clockForm = null
    const at = new Date().toISOString()
    // Said once it is true: when the punch is kept, or when it is not.
    setPunch({ inAt: at }).then(
      () => announce(t('punchedInSay', { t: fmtClock(at) })),
      () => tell(t('punchNotSaved'), t('punchNotSavedSub', { t: fmtClock(at) })))
  })
  $('#btnPunchOut').addEventListener('click', () => {
    // A second landing in the same instant, after the first already ended it.
    if (!PUNCH) return
    navigator.vibrate?.(10)
    // Sixteen hours or more is a missed punch-out, not a shift: ask for the
    // finish time instead of prefilling the whole span.
    if (punchForgotCheck(true)) return
    // Under a minute on the clock is a thumb that landed on Punch in, not a
    // shift: Punch out takes it back, with no lunch question and nothing left
    // behind to be sealed onto a day. A clock that was set back makes the span
    // negative, and that is never treated as a slip.
    const onFor = Date.now() - new Date(PUNCH.inAt)
    if (onFor >= 0 && onFor < 60000) {
      setPunch(null)
      const sum = $('#punchSummary')
      // A punch-out still waiting to be logged keeps its receipt, under the
      // line that says the slip was taken back.
      if (punchMeta) {
        paintPunchReceipt()
        sum.innerHTML = `${esc(t('punchUndone'))}<br>${sum.innerHTML}`
      } else sum.textContent = t('punchUndone')
      sum.hidden = false
      announce(t('punchUndone'))
      return
    }
    punchOutFlow(new Date().toISOString())
  })
  $('#punchSummary').addEventListener('click', (e) => { if (e.target.closest('#punchClear')) clearPunch() })
  clearInterval(punchTimer)
  if (PUNCH) punchTimer = setInterval(paintPunch, 1000)
  paintPunch()
  // The form as it was when the app closed, and the lunch question if that is
  // where it closed: the day ends when he tapped Punch out, not now.
  if (WAITING.length) showWaiting()
  else if (PUNCH && clockForm) fillForm(clockForm)
  if (PUNCH?.outAt) punchOutFlow(PUNCH.outAt)
  else punchForgotCheck()
  // Kept a moment after every change, and at once when the app goes out of
  // sight: from there a phone may close it without another word.
  for (const ev of ['input', 'change', 'click']) document.addEventListener(ev, () => { clearTimeout(keepDue); keepDue = setTimeout(keepForm, 400) })
  document.addEventListener('visibilitychange', () => { if (document.hidden) keepForm() })
  addEventListener('pagehide', keepForm)
  document.addEventListener('visibilitychange', onResume)
  addEventListener('pageshow', (e) => { if (e.persisted) onResume() })
  watchOtherTabs()
  // A screen left on across midnight never comes back from anywhere: once a
  // minute, the same check moves the date nobody touched to the new day,
  // unless the form is in use.
  setInterval(() => rollDay(!formInUse()), 60000)
  // Any typing or tapping in the day's form marks it in use.
  for (const ev of ['input', 'change', 'click']) $('.card.entry')?.addEventListener(ev, () => { formTouchedAt = Date.now() })
  // Typing or picking in the form is a change to the day; a bare tap is not.
  for (const ev of ['input', 'change']) $('.card.entry')?.addEventListener(ev, clearRefusal)
  // The note box is measured against its width: a new width measures it again.
  addEventListener('resize', syncNote)

  $('#calPrev').addEventListener('click', () => { calMonth = stepMonth(calMonth, -1); paintCalendar() })
  $('#calNext').addEventListener('click', () => { calMonth = stepMonth(calMonth, 1); paintCalendar() })
  initMic()
  paintNotices()
  // Cards on their own guard: whatever is stored there, the log still paints.
  try { await loadCerts() } catch (err) { CERTS = []; console.warn('cards', err) }
  try { syncNativeCertAlerts() } catch { /* dormant, and never worth a boot */ }
  $('#btnAddCert').addEventListener('click', addCertFlow)
  paintCards()
  // The countdown moves with the calendar, so it is redrawn when a phone left
  // open overnight comes back. The cards are re-read after every change to the
  // log, so an erase or a restore that touches them shows here too, and the
  // phone's warnings are rebuilt from what is now stored.
  document.addEventListener('visibilitychange', () => { if (!document.hidden) paintCards() })
  document.addEventListener('ledger:logchanged', () => loadCerts().catch(() => {}).then(() => {
    paintCards()
    try { syncNativeCertAlerts() } catch { /* dormant */ }
  }))
  paintEntries()
  if (firstRun) pickMode(true)
}

// The note box grows to fit what is in it, so nothing he typed and nothing
// the app wrote is ever cut off. When the note holds a reference (an article,
// the agreement's name), the same text is drawn behind the box with that
// reference grey, and the box's own letters go clear: one box, the words
// loud, the reference quiet. What is typed, sealed and backed up is the
// box's text, exactly as before.
function syncNote() {
  const n = $('#fNote')
  if (!n) return
  n.style.height = 'auto'
  n.style.height = n.scrollHeight + 2 + 'px'
  const g = $('#noteGhost')
  if (!g) return
  REF_RE.lastIndex = 0
  const has = REF_RE.test(n.value)
  REF_RE.lastIndex = 0
  g.parentElement.classList.toggle('ghosted', has)
  g.innerHTML = has ? quiet(esc(n.value)) + '\u200b' : ''
}

function paintFlags(flags) {
  syncNote()
  const strip = $('#flagStrip')
  strip.hidden = !flags.length
  strip.innerHTML = flags.map((f) => `<span class="chip">${esc(flagText(f))}</span>`).join('')
}

// The mic exists only inside the iPhone shell, where dictation runs on the
// phone (dictation.js says why). The button ships hidden, so a browser never
// shows it even for a frame.
function initMic() {
  const btn = $('#btnMic')
  const msg = $('#micMsg')
  const dict = createDictation({
    native: NATIVE,
    start: () => nativePost({ type: 'dictateStart', lang: LANG }),
    stop: () => nativePost({ type: 'dictateStop' }),
    readNote: () => $('#fNote').value,
    writeNote: (v) => { $('#fNote').value = v; paintFlags(detectFlags(v)) },
    setLive: (on) => {
      btn.classList.toggle('live', on)
      $('.mic-text', btn).textContent = t(on ? 'micLive' : 'micIdle')
    },
    showMessage: (key) => {
      msg.hidden = !key
      msg.textContent = key ? t(key) : ''
      if (key) announce(t(key))
    },
  })
  if (!dict) return
  btn.classList.remove('gone')
  window.__nativeDictation = dict.onText
  window.__nativeDictationError = dict.onError
  stopMic = dict.end
  // iOS asks for microphone and speech permission the first time only —
  // if the prompt returns every time, the audio session was never released,
  // so the shell tears it down on stop and reuses the granted status.
  btn.addEventListener('click', dict.toggle)
}

// Log it is locked from the tap until "Sealed" clears: through the write, and
// through the moment after it when the form has already reset to a fresh
// 8-hour day that a second, gloved landing would seal (see chain.js).
const save = oneSealPerTap(sealDay, {
  holdMs: 1600,
  lock: () => { $('#btnSave').disabled = true },
  unlock: () => {
    const btn = $('#btnSave')
    btn.disabled = false
    btn.classList.remove('done')
    // A refusal says why on the button for a moment (refuse); its timer puts
    // "Log it" back.
    if (!btn.classList.contains('refused')) btn.textContent = t('logIt')
  },
})

async function sealDay() {
  const btn = $('#btnSave')
  if (total <= 0) { refuse('addHoursFirst', 'needHoursBtn', $('.hero-hours')); return false }
  // One Backspace empties a date box. Asked for, not guessed: the member is
  // the only one who knows which day this was.
  const date = $('#fDate').value
  if (!isDayKey(date)) { refuse('dateFirst', 'needDateBtn'); $('#fDate').focus(); return false }

  // Past the checks: whatever was refused before is not, while this seals.
  clearRefusal()

  const s = daySplit()
  const rate = rateTyped()
  if (rate > 0) localStorage.setItem(RATE_KEY, String(rate))
  // The punch for this date: the one in the form, or another that waits for
  // this very day.
  const punch = punchFor(date) ?? WAITING.map((w) => w.punch).findLast((p) => punchFor(date, p)) ?? null

  try {
    await appendEntry({
      date,
      contractor: $('#fContractor').value.trim(),
      dayType,
      st: s.st, ot: s.ot, dt: s.dt,
      rate: rate || null,
      gross: grossOf(s, rate),
      note: $('#fNote').value.trim(),
      punch,
      shortDay: shortDayRecord(SHORT, dayType),
    })
  } catch {
    // The form is left exactly as it was, so trying again loses nothing.
    refuse('sealFailed', 'notSavedBtn')
    return false
  }
  // That punch waits no more. One from another day does, and what the form
  // held was not about its day: it is filled in from its punch again.
  const waited = PUNCH || WAITING.length
  for (const w of WAITING) if (w.punch === punchMeta) w.form = null
  WAITING = WAITING.filter((w) => w.punch.inAt !== punch?.inAt)
  clockForm = null
  punchMeta = null
  formTouchedAt = 0
  punchNoteLine = ''; punchNoteOff = false
  SHORT = null
  shortNoteLine = ''
  $('#punchSummary').hidden = true

  btn.textContent = t('sealedDone')
  btn.classList.add('done')
  navigator.vibrate?.([12, 40, 12])

  stopMic()
  $('#fNote').value = ''
  syncNote()
  // The date picked or prefilled was for the day just sealed. Carried over to
  // the next entry, it is how yesterday's date ends up sealed on today's work.
  // A day type tapped by hand was about that day too.
  setDefaultDate()
  dayTypeByHand = false
  total = 8; hoursUntouched = true; followDate(); paintFlags([])
  // The next one waiting takes the form, and says so where he is looking.
  showWaiting()
  const next = punchMeta ? notLogged(punchMeta) : ''
  $('#saveHint').textContent = next || t('sealedHint')
  // Not kept, it changes nothing: a day that is logged is not asked for again
  // (initStorage).
  if (waited) saveWaiting().catch(() => {})
  paintEntries()
  // Last, so the fresh day's hours don't talk over it.
  announce(t('sealedDone') + (next && `. ${next}`))
  return true
}

// Why Log it did nothing, on the screen and to a screen reader.
function say(key) {
  $('#saveHint').textContent = t(key)
  announce(t(key))
}

// Log it said no. A grey line under the button was all there was, and a
// member who tapped Log it after a short test punch (0 hours) saw nothing
// happen at all. So the reason goes where his eyes are: on the button for a
// moment, in the warning ink under it until the day is fixed, and on the
// hours box, when that is what is missing.
function refuse(key, btnKey, fix) {
  say(key)
  refusedKey = key
  const btn = $('#btnSave')
  $('#saveHint').classList.add('warn')
  btn.classList.add('refused')
  btn.textContent = t(btnKey)
  navigator.vibrate?.([30, 60, 30])
  clearTimeout(refuseTimer)
  refuseTimer = setTimeout(() => {
    btn.classList.remove('refused')
    if (!btn.classList.contains('done')) btn.textContent = t('logIt')
  }, 2400)
  if (!fix) return
  fix.classList.remove('needs')
  void fix.offsetWidth // restart the glow on a second refusal
  fix.classList.add('needs')
  // The page moves only when that costs nothing: the hours box is out of
  // sight above, and it, the button and the line under it all fit above the
  // tab bar together. Otherwise the button stays under his thumb saying why;
  // a scroll on a small phone carried the reason behind the tab bar, and a
  // second tap landed on whatever slid under it.
  const box = fix.getBoundingClientRect(), hint = $('#saveHint').getBoundingClientRect()
  const tabs = $('.tabs')?.getBoundingClientRect()
  const floor = tabs && tabs.top > 0 && tabs.top < innerHeight ? tabs.top : innerHeight
  const ceil = parseFloat(getComputedStyle(fix).scrollMarginTop) || 0
  if (box.top < ceil && hint.bottom - box.top <= floor - ceil) {
    window.scrollBy({ top: box.top - ceil, behavior: 'smooth' })
  }
}

// The warning comes down when the day is fixed (paintHours, for hours and
// date), when he edits anything in the form, and when a retry gets past the
// checks. A tap that changes nothing (the note, the rule box) leaves it up.
function clearRefusal() {
  refusedKey = null
  clearTimeout(refuseTimer)
  $('.hero-hours')?.classList.remove('needs')
  const btn = $('#btnSave'), hint = $('#saveHint')
  if (btn.classList.contains('refused')) {
    btn.classList.remove('refused')
    if (!btn.classList.contains('done')) btn.textContent = t('logIt')
  }
  if (!hint.classList.contains('warn')) return
  hint.classList.remove('warn')
  hint.textContent = t('sealedHint')
}

// The union top card: hours this plan year and the pension fund's floors.
function paintPlanYear() {
  const py = planYearOf()
  const inYear = activeLog().filter((e) => inPlanYear(e.date, py))
  const banked = inYear.reduce((s, e) => s + e.st + e.ot + (e.dt ?? 0), 0)
  const earned = inYear.reduce((s, e) => s + (e.gross ?? 0), 0)
  const daysIn = distinctDays(inYear)

  $('#bankedHours').textContent = hrs(banked)
  $('#bankedSub').innerHTML = t('bankedSub', { a: py, b: py + 1 }).replace(/\d+–\d+/, '<span class="whole">$&</span>') +
    (earned ? ` · <b>${usd(earned)}</b> ${t('gross')}` : '')

  // The Fox Valley pension plan (Locals 582 and 1035) counts a plan year
  // under 100 hours as a break in service, or under 500 for anyone who first
  // worked under it on or after June 1, 2004 (its SPD, "Breaks in Service").
  // The app doesn't know when he started, so the meter names both floors and
  // whose rule they are; the sheet behind it says the rest. It is held against
  // the log only once he has picked a local that plan covers: the other funds
  // have their own rule, which is not loaded here.
  $('#meterFill').style.width = Math.min(100, (banked / 1500) * 100) + '%'
  paintWeekPair()
  if (radarMine()?.family !== 'fox-valley') {
    $('#meterNote').innerHTML = !INDEX ? '' : radarMine() ? esc(t('meterAsk'))
      : `${esc(t('meterPick'))} <button type="button" class="linky" id="meterPickBtn">${esc(t('pickLocal'))}</button>`
    $('#meterPickBtn')?.addEventListener('click', () => pickLocal())
    return
  }
  $('#meterNote').innerHTML = (banked < 100
    ? t('meterUnder', { n: hrs(100 - banked), m: hrs(500 - banked) })
    : banked < 500 ? t('meterMid', { m: hrs(500 - banked) })
    : t('meterOver', { d: daysIn, s: daysIn === 1 ? '' : 's' }))
    + ` <button type="button" class="linky" id="bisWhat">${t('bisWhat')}</button>`
  $('#bisWhat').addEventListener('click', () => openSheet(t('bisTitle'), [
    { info: true, label: t('bis1'), sub: t('bis1Sub') },
    { info: true, label: t('bis2'), sub: t('bis2Sub') },
    { info: true, label: t('bis3'), sub: t('bis3Sub') },
  ], () => {}))
}

// A date on one line: "Dec 20 – Dec 26" breaks at its dash or not at all.
const oneLineDate = (k) => new Date(k + 'T12:00:00').toLocaleDateString(LOC(), { month: 'short', day: 'numeric' }).replace(/\s/g, '\u00a0')

// The union card counts the plan year. What a paycheck is held against is the
// week, so this week and the one before it stand under it, Sunday to Saturday.
function paintWeekPair() {
  const box = $('#weekPair'), log = activeLog()
  const now = weekTotals(log, dayKey(), 'none'), last = weekTotals(log, addDays(now.start, -7), 'none')
  box.hidden = !now.hours && !last.hours
  box.innerHTML = [[now, 'tsThisWeek'], [last, 'tsLastWeek']].map(([w, k]) => `<div><span class="wk-k">${esc(t(k))}</span>
    <b class="wk-v">${hrs(w.hours)}<i> h</i></b><span class="wk-d">${esc(t('weekSub', { a: oneLineDate(w.start), b: oneLineDate(w.end) }))}</span></div>`).join('')
}

// Just my own hours: the top card is this week, Sunday to Saturday: a bar for
// each day, the pay so far, and how far it is from overtime under his rule
// (week.js).
function paintWeek() {
  const rule = ownRules().ot, log = activeLog()
  const w = weekTotals(log, dayKey(), rule)
  $('#bankedHours').textContent = hrs(w.hours)
  $('#bankedSub').innerHTML = `<span class="wk-when">${esc(t('weekSub', { a: oneLineDate(w.start), b: oneLineDate(w.end) }))}</span>` +
    (w.pay ? ` <span class="wk-pay"><b>${usd(w.pay)}</b> ${t('gross')}</span>` : '')
  paintBars(weekDays(log, dayKey(), rule))
  // The line under the bars fills to 40 hours: it means something only to a
  // man whose overtime starts there.
  $('#meterFill').parentElement.hidden = rule !== 'week40' || !log.length
  $('#meterFill').style.width = Math.min(100, (w.hours / 40) * 100) + '%'
  const one = (n) => hrs(n) === '1'
  // Last week is the one a paycheck usually covers: its hours and overtime
  // stay in sight after Sunday turns the card over.
  const last = rule === 'week40' ? weekTotals(log, addDays(w.start, -7), rule) : null
  $('#meterNote').innerHTML = !log.length ? esc(t('ownStart')) : (rule === 'week40'
    ? (w.ot > 0
      ? t(w.extra == null ? (one(w.ot) ? 'weekOverNoRateOne' : 'weekOverNoRate') : (one(w.ot) ? 'weekOverOne' : 'weekOver'), { o: hrs(w.ot), p: w.extra == null ? '' : usd(w.extra) })
      : t(one(40 - w.hours) ? 'weekLeftOne' : 'weekLeft', { n: hrs(40 - w.hours) }))
    : t(rule === 'day8' ? 'weekDay8' : 'weekNone'))
    + (last?.hours ? `<span class="wk-last">${t(last.ot > 0 ? 'weekLastOt' : 'weekLast', { h: hrs(last.hours), o: hrs(last.ot) })}</span>` : '')
    + leaveLine()
  // What he can do with his weeks, once there is a day in them.
  const acts = $('#ownActs'), place = ownPlace()
  acts.hidden = !log.length
  acts.innerHTML = `
    <button type="button" id="tsWhat"><span class="act-c" aria-hidden="true"><i class="ic-send"></i></span><span>${esc(t('tsLink'))}</span></button>
    <button type="button" id="pcWhat"><span class="act-c" aria-hidden="true"><i class="ic-pay"></i></span><span>${esc(t('pcLink'))}</span></button>
    <button type="button" id="rulesWhat"><span class="act-c" aria-hidden="true"><i class="ic-ot"></i></span><span>${esc(t('otRow'))}</span></button>
    ${place === 'out' ? '' : `<button type="button" id="leaveWhat"${place ? '' : ' class="ask"'}><span class="act-c" aria-hidden="true"><i class="ic-leave"></i></span><span>${esc(t('leaveTitle'))}${place ? '' : `<span class="sr-only">. ${esc(t('placeSet'))}</span>`}</span></button>`}`
  $('#rulesWhat').addEventListener('click', pickOt)
  $('#tsWhat').addEventListener('click', sendTimesheet)
  $('#pcWhat').addEventListener('click', () => openPaycheck())
  $('#leaveWhat')?.addEventListener('click', showLeave)
}

// Seven bars that stay in place, so a day that was just logged grows in front
// of him. The tallest is his longest day, and never less than ten hours: eight
// hours always look like a day, and one short day does not fill the card.
function paintBars(days) {
  const box = $('#weekBars'), today = dayKey()
  if (box.children.length !== 7) {
    box.innerHTML = days.map(() => '<button type="button" class="wb"><span class="wb-n"></span><span class="wb-b"><i></i></span><span class="wb-d"></span></button>').join('')
    $$('.wb', box).forEach((b) => b.addEventListener('click', () => openDay(b.dataset.iso)))
  }
  const top = Math.max(10, ...days.map((d) => d.hours))
  days.forEach((d, i) => {
    const b = box.children[i], date = new Date(d.date + 'T12:00:00')
    b.dataset.iso = d.date
    b.className = `wb${d.hours ? ' has' : ''}${d.date === today ? ' today' : ''}${d.date > today ? ' next' : ''}`
    b.style.setProperty('--h', `${+(d.hours / top * 100).toFixed(2)}%`)
    b.style.setProperty('--o', `${d.hours ? +(d.ot / d.hours * 100).toFixed(2) : 0}%`)
    $('.wb-n', b).textContent = d.hours ? hrs(d.hours) : ''
    $('.wb-d', b).textContent = date.toLocaleDateString(LOC(), { weekday: 'narrow' })
    b.setAttribute('aria-label', `${date.toLocaleDateString(LOC(), { weekday: 'long', month: 'long', day: 'numeric' })}: ${!d.hours ? t('calNothing') : d.hours === 1 ? t('hourWorkedSay') : t('calHours', { h: hrs(d.hours) })}`)
  })
}

function paintEntries() {
  if (OWN()) paintWeek(); else paintPlanYear()

  CONTRACTOR_SUG = [...new Set(activeLog().map((e) => e.contractor).filter(Boolean))]
  paintSug()

  paintCalendar()
  paintBackupState()

  const list = $('#entryList')
  // His only day crossed out is an empty list too, not a blank one.
  if (!activeLog().length) {
    list.innerHTML = `<div class="empty"><p>${t('emptyLog')}</p></div>`
    return
  }
  // Each day is its own card, stacked so nothing shares a line with the
  // contractor's name and it is never cut off: the day, who it was for, the
  // hours and pay in words, his note, then the seal. A reference in a note
  // (an article, the agreement) is drawn grey; the stored note is only read.
  const dayCard = (e) => {
    // A day 1.0 sealed with a blank date says so, instead of NaN.
    const d = new Date(e.date + 'T12:00:00')
    const dated = !isNaN(d)
    const when = dated ? d.toLocaleDateString(LOC(), { weekday: 'short', month: 'short', day: 'numeric' }) : t('noDate')
    const part = (o) => (dated ? d.toLocaleDateString(LOC(), o).replace('.', '') : '')
    const worked = [
      e.st + e.ot + (e.dt ?? 0) === 1 ? t('hourWorkedSay') : t('hoursWorkedSay', { h: hrs(e.st + e.ot + (e.dt ?? 0)) }),
      e.ot ? `<span class="ot">${t('otSay', { h: hrs(e.ot) })}</span>` : '',
      e.dt ? `<span class="dt">${t('dtSay', { h: hrs(e.dt) })}</span>` : '',
    ].filter(Boolean).join('<span class="lh-dot"> · </span>')
    const sealed = new Date(e.loggedAt), year = sealed.getFullYear() === new Date().getFullYear() ? {} : { year: 'numeric' }
    return `<div class="log-day">
      <div class="log-when"><span class="lw-line">${esc(when)}</span><span class="lw-block" aria-hidden="true"><span class="ld-dow">${esc(part({ weekday: 'short' }))}</span><b class="ld-day">${dated ? d.getDate() : '?'}</b><span class="ld-mon">${esc(part({ month: 'short' }))}</span></span></div>
      <div class="log-co">${esc(e.contractor || t(OWN() ? 'ownNoJob' : 'noContractor'))}</div>
      <div class="log-hrs"><span class="lh-w">${worked}</span>${e.gross ? `<span class="gr">${usd(e.gross)}</span>` : ''}</div>
      ${e.note ? `<div class="log-note">${quiet(esc(e.note))}</div>` : ''}
      ${e.flags?.length ? `<div class="flags">${e.flags.map((f) => `<span class="chip">${esc(flagText(f))}</span>`).join('')}</div>` : ''}
      ${e.flags?.some((f) => f.id === 'short' || f.id === 'lunch') && inGrievanceWindow(e.date)
        ? `<p class="griev">${quiet(esc(t('grievClock')))}</p>` : ''}
      <div class="log-meta">${e.punch ? `<span class="lm-punch">${fmtClock(e.punch.inAt)}–${fmtClock(e.punch.outAt)}</span>` : ''}<span>${t('sealedAt')} ${sealed.toLocaleString(LOC(), inZone({ month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', ...year }))}</span><span class="lm-dot"> · </span><span class="lm-hash">${esc(String(e.hash).slice(0, 12))}</span></div>
      <button type="button" class="log-x" data-void="${esc(e.hash)}" aria-label="${t('voidTitle')}">&times;</button>
    </div>`
  }
  list.innerHTML = OWN() ? weekGroups(dayCard) : activeLog().slice(0, 30).map(dayCard).join('')

  // A void can't be taken back, so the × asks and only the red button removes:
  // a thumb that lands on the day to read it must not take it off his totals.
  $$('#entryList [data-void]').forEach((b) => b.addEventListener('click', async () => {
    const e = readLog().find((x) => x.hash === b.dataset.void)
    if (!e) return
    const d = new Date(e.date + 'T12:00:00')
    const when = isNaN(d) ? t('noDate') : d.toLocaleDateString(LOC(), { weekday: 'short', month: 'short', day: 'numeric' })
    const day = `${when} · ${e.contractor || t(OWN() ? 'ownNoJob' : 'noContractor')} · ${hrs(e.st + e.ot + (e.dt ?? 0))}h`
    if (await askConfirm(t('voidTitle'), `${day}. ${t('voidSub')}`, t('voidGo'), true)) await voidEntry(e.hash)
  }))
}

// Just my own hours: the days stand in the week a paycheck covers, under that
// week's hours and pay by his rule. The two newest have names, the rest dates.
function weekGroups(dayCard) {
  const log = activeLog(), rule = ownRules().ot, now = weekStart(dayKey())
  return byWeek(log).map(({ start, days }) => {
    if (!start) return `<section class="card wk"><header class="wk-top"><h3>${esc(t('noDate'))}</h3></header>${days.map(dayCard).join('')}</section>`
    const w = weekTotals(log, start, rule)
    const range = t('weekSub', { a: oneLineDate(w.start), b: oneLineDate(w.end) })
    const name = start === now ? t('tsThisWeek') : start === addDays(now, -7) ? t('tsLastWeek') : ''
    return `<section class="card wk"><header class="wk-top">
      <h3>${esc(name || range)}</h3>${name ? `<span class="wk-range">${esc(range)}</span>` : ''}
      <span class="wk-sum"><b>${hrs(w.hours)} h</b>${w.pay ? ` <b class="gr">${usd(w.pay)}</b>` : ''}</span>
      ${w.ot > 0 ? `<span class="wk-ot">${esc(t('otSay', { h: hrs(w.ot) }))}</span>` : ''}
    </header>${days.map(dayCard).join('')}</section>`
  }).join('')
}

/* ============================ short day ============================ */
// A laborer who gets rained out at 10 a.m. may be owed more than the hours on
// his watch, and the ladder that says how much is buried in Article 39 of a
// book almost nobody carries. Every day under 8 hours asks one question, then
// states the floor with the citation and the counties it is written for (see
// showup.js). It never changes the number by itself — it offers once, and the
// member decides. Wrong hours in a sealed log are worse than no log.
const SHORT_REASONS = [
  { id: 'rain',   k: 'shortRain',   sub: 'shortRainSub' },
  { id: 'sent',   k: 'shortSent',   sub: 'shortSentSub' },
  { id: 'nowork', k: 'shortNoWork', sub: 'shortNoWorkSub' },
  { id: 'wait',   k: 'shortWait',   sub: 'shortWaitSub' },
  { id: 'mine',   k: 'shortMine',   sub: 'shortMineSub' },
]
// What the note says happened, by the rule the day fell under.
const SHORT_NOTE = {
  rainout: 'shortNoteRain', calloff: 'shortNoteRainNone', reporting: 'shortNoteSent',
  callin: 'shortNoteNoWork', waiting: 'shortNoteWait',
}
// The condition a floor hangs on, said with it.
const SHORT_IF = { reporting: 'shortIfNotice', calloff: 'shortIfCallOff' }
// Days whose own hours pay a premium, where a floor's added straight-time
// hours need saying.
const PREMIUM_DAY = new Set(['saturday', 'sunday'])

// { id, worked, logged, used } once the member says why the day was short.
// worked is frozen at that moment and every floor comes from it; used marks
// that he took the floor. Changing the hours by hand drops it, since the
// frozen figure is no longer what he says he worked.
let SHORT = null
let shortNoteLine = ''
// A punched span shows to the hundredth: "you worked 4.0" beside the 8-hour
// floor for more than four hours would read as a mistake.
const hrsWorked = (n) => String(+Number(n).toFixed(2))
// The punch waiting to be logged belongs to the day it started or ended on.
// On any other date in the box it is not this day's punch: it is not sealed
// onto that day, and it does not decide that day's short-day floor.
const punchFor = (date, meta = punchMeta) => (meta && [dayKey(new Date(meta.inAt)), dayKey(new Date(meta.outAt))]
  .includes(date ?? $('#fDate').value) ? meta : null)

function paintShort() {
  const box = $('#shortBox')
  if (!box) return
  if (OWN()) { box.hidden = true; SHORT = null; return }
  const j = SHORT ? judge(SHORT.id, SHORT.worked, SHORT.logged, dayType) : null
  // The floor was taken and the day no longer sits on it: the day type
  // changed to one it doesn't cover (¶1 on a Saturday), or something has
  // moved the hours off it. Back to the hours logged, the reason kept, so the
  // floor is offered again or not at all. Never the moved hours with the
  // reason dropped: that sealed a 5-hour day as 10 with no record of why.
  if (SHORT?.used && total !== j.floor) { total = SHORT.logged; SHORT.used = false }
  if (total >= 8 && !SHORT?.used) { box.hidden = true; SHORT = null; return }
  box.hidden = false

  if (!SHORT) {
    box.innerHTML = `<p class="sd-lead">${t(total === 1 ? 'shortLeadOne' : 'shortLead', { h: hrs(total) })}</p>
      <button type="button" class="sd-ask" id="sdAsk">${esc(t('shortAsk'))}</button>`
    $('#sdAsk').addEventListener('click', askShort)
    return
  }

  const r = SHORT_REASONS.find((x) => x.id === SHORT.id)
  const w = esc(hrsWorked(SHORT.worked))
  const head = !j.rule ? esc(t(j.weekdayOnly ? 'shortWeekdayOnly' : 'shortNone'))
    : j.floor == null ? t('shortAddsNothing', { h: esc(hrs(SHORT.logged)) })
    : SHORT.used ? t('shortUsing', { n: esc(hrs(j.floor)), w })
    : t('shortOwed', { n: esc(hrs(j.floor)), w })
  const wg = j.scope === WILL_GRUNDY
  box.innerHTML = `${j.rule ? `<p class="sd-scope">${esc(t(wg ? 'shortScopeWG' : 'shortScopeAll'))}</p>` : ''}
    <div class="sd-owed">${head}
      ${j.cite ? `<i class="sd-cite">${esc(t(r.k))} · ${esc(j.cite)}</i>` : ''}
    </div>
    ${j.floor != null && SHORT_IF[j.rule] ? `<p class="sd-if">${esc(t(SHORT_IF[j.rule]))}</p>` : ''}
    ${j.floor != null && PREMIUM_DAY.has(dayType) ? `<p class="sd-if">${esc(t('shortRegularRate'))}</p>` : ''}
    ${wg ? `<p class="sd-where">${esc(t('shortWGNote'))}</p>` : ''}
    ${j.floor != null ? `<p class="griev">${esc(t('grievClock'))}</p>` : ''}
    <div class="sd-row">
      ${j.floor != null && !SHORT.used ? `<button type="button" class="sd-use" id="sdUse">${esc(t('shortUse', { n: hrs(j.floor) }))}</button>` : ''}
      <button type="button" class="sd-redo" id="sdRedo">${esc(t('shortAsk'))}</button>
    </div>`
  $('#sdRedo').addEventListener('click', askShort)
  const use = $('#sdUse')
  if (use) use.addEventListener('click', () => {
    // The note keeps saying what actually happened; the hours become the
    // floor, once. The record keeps both, worked and floor, so a payroll
    // clerk arguing the number can be shown the reason.
    total = j.floor
    hoursUntouched = false
    SHORT.used = true
    navigator.vibrate?.(8)
    paintHours()
  })
}

function askShort() {
  openSheet(t('shortQ'), SHORT_REASONS.map((r) => ({
    act: r.id, label: t(r.k), sub: t(r.sub), on: SHORT?.id === r.id,
  })), (pick) => {
    // A second answer keeps the hours frozen by the first, and starts again
    // from the hours logged, not from a floor the first answer put there.
    const prior = SHORT
    if (prior?.used) total = prior.logged
    const worked = prior ? prior.worked : workedHours(total, punchFor())
    SHORT = { id: pick.act, worked, logged: prior ? prior.logged : total, used: false }

    // The note says what happened once, in the words of the latest answer.
    const n = $('#fNote')
    if (shortNoteLine && n.value.includes(shortNoteLine)) {
      n.value = n.value.replace(shortNoteLine, '').replace(/\s{2,}/g, ' ').trim()
    }
    const j = judge(SHORT.id, worked, SHORT.logged, dayType)
    // Sent home on a Saturday is still what happened, floor or not.
    const key = j.weekdayOnly ? SHORT_NOTE.reporting : SHORT_NOTE[j.rule]
    shortNoteLine = key ? t(key === 'shortNoteRain' && hrsWorked(worked) === '1' ? 'shortNoteRainOne' : key, { h: hrsWorked(worked) }) : ''
    if (shortNoteLine && !n.value.includes(shortNoteLine)) {
      n.value = (n.value ? n.value.trim() + ' ' : '') + shortNoteLine
    }
    paintFlags(detectFlags(n.value))
    paintHours()
  })
}

/* ============================ punch clock ============================ */
// Tap when you start, tap when you stop, and the day fills itself in — but it
// NEVER seals itself. Punch-out prefills the normal entry (rounded to the half
// hour, exact span shown) and the member reviews, adjusts, and logs it. The
// clock is an assistant; the seal stays deliberate.
//
// Lunch is where this earns its keep. Per the agreement, working through lunch
// is paid time at the overtime rate — but crews trade it for leaving half an
// hour early and quietly eat the OT they're owed. "Worked through it" keeps the
// time in the day, writes the claim into the note, and flags the entry.

let PUNCH = null          // { inAt: ISO } while on the clock, and outAt while its lunch question is open
let punchTimer = null
let WAITING = []          // punched out and not logged yet, oldest first: { punch, form }
let punchMeta = null      // the one in the form, sealed with its day: { inAt, outAt, exact, lunchWorked }
let punchNoteLine = ''    // the lunch line that punch-out wrote into the note
let punchNoteOff = false  // that line was taken out of the note for another date
let clockForm = null      // the form while on the clock, when no punch-out waits in it
let keepDue = null
let dayAsk = false        // the sheet on the screen asks about the clock or the day in the form

const fmtClock = (iso) => new Date(iso).toLocaleTimeString(LOC(), inZone({ hour: 'numeric', minute: '2-digit' }))

function paintPunch() {
  const btn = $('#btnPunch'), live = $('#punchLive')
  if (!btn) return
  btn.hidden = !!PUNCH
  live.hidden = !PUNCH
  if (PUNCH) {
    // Seconds tick because a number that never moves looks like a frozen app,
    // and a man who thinks the clock stopped writes his hours down on a scrap
    // of cardboard instead.
    const el = Math.floor((Date.now() - new Date(PUNCH.inAt)) / 1000)
    const pad = (n) => String(n).padStart(2, '0')
    // Each digit in its own cell: in a skin whose numbers are not all one
    // width, the clock must not shiver as the seconds change.
    const clock = `${Math.floor(el / 3600)}:${pad(Math.floor(el / 60) % 60)}:${pad(el % 60)}`
    const out = $('#punchElapsed')
    if (out.dataset.t !== clock) {
      out.dataset.t = clock
      out.setAttribute('aria-label', clock)
      out.innerHTML = [...clock].map((c) => (c === ':' ? '<i class="c">:</i>' : `<i>${c}</i>`)).join('')
    }
    $('#punchSince').textContent = t('punchSince', { t: fmtClock(PUNCH.inAt).replace(/\s/g, '\u00a0') })  // 12:27 AM on one line
    // The Shield skin's red ring is the shift: empty at punch-in, closed at 8 hours.
    const arc = $('.shield.live .s-arc')
    if (arc) arc.setAttribute('stroke-dasharray', `${(Math.max(0, Math.min(1, el / (8 * 3600))) * 326.73).toFixed(1)} 326.73`)
  }
}

function showPunch(v) {
  PUNCH = v
  clearInterval(punchTimer)
  if (PUNCH) punchTimer = setInterval(paintPunch, 1000)
  paintPunch()
}

// On the screen with the tap, whatever the database is doing. A punch-in that
// could be kept nowhere is taken back: a clock that runs now and is gone
// tomorrow costs him the day.
async function setPunch(v) {
  showPunch(v)
  try { await store.setMeta('punch', v) } catch (err) {
    if (v && PUNCH === v) showPunch(null)
    throw err
  }
}

/* ---- until the day is logged ----
   A punch-out used to live only in the form. The phone closes an app that has
   been in his pocket for a while, and a day punched out at 3:30 and not logged
   by evening came back as the form's own 8 hours: his times were gone. So
   everything between the punch-out and Log it is kept beside the log, and
   closing the app changes nothing on the screen. */

const FRESH = { date: null, type: null, total: null, note: '', line: '', off: false, short: null, shortLine: '' }

// Your rate barely changes. Ask once, remember it, let it be corrected.
function fillRate() {
  const lastRate = localStorage.getItem(RATE_KEY)
  // In dollars and cents, as the scale prefills it: after the first day was
  // logged the field said "53" where it had said "53.00".
  if (lastRate) $('#fRate').value = Number(lastRate) > 0 ? Number(lastRate).toFixed(2) : lastRate
}

// null is the form's own default, which goes on following the calendar.
const readForm = () => ({
  date: dateUntouched ? null : $('#fDate').value,
  type: dayTypeByHand ? dayType : null,
  total: hoursUntouched ? null : total,
  who: $('#fContractor').value, rate: $('#fRate').value, note: $('#fNote').value,
  line: punchNoteLine, off: punchNoteOff, short: SHORT, shortLine: shortNoteLine,
})

function fillForm(f) {
  // Words still on their way from the mic belong to the form that leaves.
  stopMic()
  setDefaultDate()
  if (f.date != null) { $('#fDate').value = f.date; dateUntouched = false }
  hoursUntouched = f.total == null
  total = f.total ?? 8
  SHORT = null
  dayTypeByHand = f.type != null
  if (dayTypeByHand) setDayType(f.type)
  SHORT = f.short
  shortNoteLine = f.shortLine
  punchNoteLine = f.line; punchNoteOff = f.off
  if (f.who != null) $('#fContractor').value = f.who
  paintSug()
  if (f.rate) $('#fRate').value = f.rate
  $('#fNote').value = f.note
  followDate()
  paintFlags(detectFlags($('#fNote').value))
}

const saveWaiting = () => store.setMeta('waiting', { punches: WAITING, clock: PUNCH && { of: PUNCH.inAt, form: clockForm } })

// Said nowhere when it fails: what he sees is still on the screen, and the
// punch itself does say it (punchedOut).
function keepForm() {
  clearTimeout(keepDue)
  if (isBehind()) return // what another tab kept is newer
  const w = WAITING.find((x) => x.punch === punchMeta), form = readForm()
  if (!w && !PUNCH) return
  if (JSON.stringify(form) === JSON.stringify(w ? w.form : clockForm)) return
  if (w) w.form = form
  else clockForm = form
  saveWaiting().catch(() => {})
}

// The newest day not logged yet, back in the form as he left it.
function showWaiting() {
  const w = WAITING.at(-1)
  if (!w) return
  punchMeta = w.punch
  fillForm(w.form ?? punchedForm(w.punch))
}

// The way out of a punch he doesn't want: a test, a wrong tap. Asked first,
// because its times are written down nowhere else. The lines it wrote leave
// the note, his own words stay, and a day with words in it is not swapped for
// the next one waiting.
async function clearPunch() {
  const p = punchMeta
  const yes = askConfirm(t('punchClearQ'), t('punchClearSub', { d: punchDay(p), a: fmtClock(p.inAt), b: fmtClock(p.outAt) }), t('punchClearGo'), true)
  dayAsk = true
  if (!(await yes)) return
  let note = $('#fNote').value
  for (const line of [punchNoteLine, shortNoteLine]) if (line && note.includes(line)) note = note.replace(line, '').replace(/\s{2,}/g, ' ').trim()
  WAITING = WAITING.filter((w) => w.punch.inAt !== p.inAt)
  punchMeta = null
  $('#punchSummary').hidden = true
  fillForm({ ...FRESH, note })
  if (!note) showWaiting()
  await saveWaiting()
}

// The lunch question, asked again at the next start if the app was closed on
// it: the time of the tap is kept until it is answered. Closed by him without
// an answer, he is still on the clock.
function askLunch(outISO, title, rows, onPick) {
  const { inAt, outAt } = PUNCH, sheet = $('#sheet')
  store.setMeta('punch', { inAt, outAt: outISO }).catch(() => {})
  openSheet(title, outAt ? [{ info: true, label: t('punchOutAgain', { t: fmtClock(outAt) }) }, ...rows] : rows, onPick)
  dayAsk = true
  const watch = new MutationObserver(() => {
    if (!sheet.hidden) return
    watch.disconnect()
    if (PUNCH?.inAt !== inAt) return
    showPunch({ inAt })
    store.setMeta('punch', { inAt }).catch(() => {})
  })
  watch.observe(sheet, { attributes: true, attributeFilter: ['hidden'] })
}

// Just my own hours: lunch goes by his rule (Settings, Lunch), with no
// claim, no floor and no short-day question. The hours round to the half
// hour like the union's, and the punch is kept with the day the same way.
function ownPunchOut(inAt, outISO) {
  // lunch: the unpaid minutes that come off, 0 for none.
  const finish = (lunch) => {
    const span = Math.max(0, (new Date(outISO) - new Date(inAt)) / 3.6e6)
    const exact = +Math.max(0, span - lunch / 60).toFixed(2)
    return punchedOut({ inAt, outAt: outISO, exact, lunchWorked: false })
  }
  const { lunch: rule, lunchMin: mine } = ownRules()
  if (rule !== 'ask') return finish(rule === 'deduct' ? mine : 0)
  // Half an hour and an hour are the usual ones; a length he typed before is
  // offered again, and any other is typed in.
  askLunch(outISO, t('ownLunchQ'), [
    { act: 'took', m: 30, label: t('ownLunchTook'), sub: t('ownLunchTookSub') },
    { act: 'hour', m: 60, label: t('ownLunchHour'), sub: t('ownLunchHourSub') },
    ...(mine !== 30 && mine !== 60 ? [{ act: 'mine', m: mine, label: t('ownLunchMine', { m: mine }), sub: t('ownLunchMineSub', { m: mine }) }] : []),
    { act: 'other', label: t('ownLunchOther'), sub: t('ownLunchOtherSub') },
    { act: 'none', m: 0, label: t('ownLunchNone'), sub: t('ownLunchNoneSub') },
  ], (r) => {
    if (r.act !== 'other') return finish(r.m)
    // An empty box: 30 and his own length were just passed over.
    askLunchMinutes(t('ownLunchLenQ'), t('ownLunchGo'), (m) => { setOwnRules({ lunchMin: m }); finish(m) }, '')
    dayAsk = true
  })
}

// How many minutes his unpaid lunch was (or is, for the Settings rule). A
// text box with a number pad, like the paycheck's: the range is said by
// Ledger in his language, not by the browser in the phone's.
function askLunchMinutes(title, submit, then, prefill = ownRules().lunchMin) {
  openForm(title, [{
    id: 'm', label: t('ownLunchMinLabel'), type: 'text', inputmode: 'numeric',
    value: String(prefill), required: true, hint: t('ownLunchMinHint'),
  }], (v) => then(Number(v.m)), {
    submit,
    check: (v) => (lunchMinOk(Number(v.m)) ? null : t('ownLunchBad', { lo: LUNCH_MIN.min, hi: LUNCH_MIN.max })),
  })
}

function punchOutFlow(outISO) {
  const inAt = PUNCH.inAt
  if (OWN()) return ownPunchOut(inAt, outISO)
  askLunch(outISO, t('lunchQ'), [
    { act: 'took', label: t('lunchTook'), sub: t('lunchTookSub') },
    { act: 'worked', label: t('lunchWorkedL'), sub: t('lunchWorkedSub') },
  ], (r) => {
    const lunchWorked = r.act === 'worked'
    const span = (new Date(outISO) - new Date(inAt)) / 3.6e6
    // Art. 15 P7: a day worked through the eating period "shall nevertheless
    // work for at least 8.5 hours (inclusive of one half hour paid at time and
    // one half)". So a full day with no lunch does not lose the half hour — it
    // gains one, at premium. A short day is left alone; the floor is about a
    // full shift, and the short-day check below handles the rest. The hours
    // are what was worked, down to none (showup.js): a made-up half hour here
    // would be sealed as time worked and judged under the wrong paragraph.
    const { exact } = punchHours(span, lunchWorked)
    return punchedOut({ inAt, outAt: outISO, exact, lunchWorked })
  })
}

// The form a punch-out fills in.
function punchedForm(p) {
  let line = ''
  if (p.lunchWorked) {
    // The note says what the clock showed, and names the 8.5 floor only on
    // the day it lifted. The line is kept, so it can leave the note on a
    // date this punch does not belong to (paintPunchReceipt).
    const span = (new Date(p.outAt) - new Date(p.inAt)) / 3.6e6
    const c = lunchClaim(span)
    line = t(c.floor ? 'lunchNoteFloor' : 'lunchNote', { h: c.clock.toFixed(1) })
  }
  // The work date is the day the shift started in the log's zone, so a night
  // shift that punches in at 10 pm belongs to that evening, not the morning
  // after.
  return { ...FRESH, date: dayKey(new Date(p.inAt)), total: toHalfHour(p.exact), note: line, line }
}

// Both lunch questions end here. What he wrote and the day type he tapped
// while on the clock are this day's. An earlier day still in the form takes
// its own along, and comes back once this one is logged.
async function punchedOut(punch) {
  const early = WAITING.find((w) => w.punch === punchMeta)
  if (early) early.form = readForm()
  const mine = early ? FRESH : readForm()
  const f = punchedForm(punch), rounded = f.total
  punchMeta = punch
  fillForm({ ...f, type: mine.type, note: [mine.note.trim(), f.line].filter(Boolean).join(' ') })
  WAITING.push({ punch, form: readForm() })
  showPunch(null)
  if (rounded < 8 && !OWN()) { askShort(); dayAsk = true }
  announce(rounded === 1 ? t('punchedOutSayOne') : t('punchedOutSay', { h: hrs(rounded) }))
  // Kept as waiting first, and only then off the clock: closed in between, the
  // punch is there, not gone (initStorage).
  await saveWaiting()
  await store.setMeta('punch', null)
}

// Sixteen hours on the clock means a missed punch-out, not a 16-hour day.
// Ask instead of logging garbage. Boot and the Punch out button always ask;
// coming back to the app asks once per punch, so "Still working" sticks.
let forgotAsked = null
function punchForgotCheck(force = false) {
  if (!PUNCH) return false
  const h = (Date.now() - new Date(PUNCH.inAt)) / 3.6e6
  if (h < 16) return false
  if (!force && forgotAsked === PUNCH.inAt) return false
  forgotAsked = PUNCH.inAt
  openSheet(t('forgotTitle'), [
    { act: 'enter', label: t('forgotEnter'), sub: t('forgotMsg', { h: Math.round(h) }) },
    { act: 'keep', label: t('forgotKeep') },
  ], (r) => {
    if (r.act !== 'enter') return
    // The time typed is read in the log's zone, like the punch-in it follows;
    // a phone set elsewhere is told which one.
    openForm(t('forgotTitle'), [
      { id: 'fin', label: t('finishLabel'), type: 'time', value: '15:30', required: true,
        hint: zoneDiffers() ? t('finishZone', { z: zoneName() }) : '' },
    ], (v) => {
      const out = finishAfter(PUNCH.inAt, v.fin)
      if (out) punchOutFlow(out.toISOString())
    })
    dayAsk = true
  })
  dayAsk = true
  return true
}

// A month at a glance. Scrolling a list tells you what you did; a grid tells you
// what you didn't — the gaps, the stretch of Saturdays, the week you never got
// called. That's the view worth having when you're arguing about a season.
let calMonth = monthOf()
let PAYDAY = null // { weekday, everyOther, anchor } — set from a day's sheet
let PAYCHECKS = [] // paycheck checks he made, newest first (payday.js); not sealed

// Everyone's payday is different, so instead of asking, the member marks a day
// he got paid and the app works out the pattern from there.
function isPayday(date) {
  if (!PAYDAY) return false
  if (date.getDay() !== PAYDAY.weekday) return false
  if (!PAYDAY.everyOther) return true
  const anchor = new Date(PAYDAY.anchor + 'T12:00:00')
  const weeks = Math.round((date - anchor) / (7 * 86400000))
  return weeks % 2 === 0
}

function nextPayday(today = dayKey()) {
  if (!PAYDAY) return null
  const [y, m, day] = today.split('-').map(Number)
  const d = new Date(y, m - 1, day)
  for (let i = 0; i <= 21; i++) {
    if (isPayday(d)) return { date: new Date(d), inDays: i }
    d.setDate(d.getDate() + 1)
  }
  return null
}

function askPayday(iso) {
  const d = new Date(iso + 'T12:00:00')
  const wd = d.toLocaleDateString(LOC(), { weekday: 'long' })
  openSheet(t('paydayTitle', { d: d.toLocaleDateString(LOC(), { month: 'long', day: 'numeric' }) }), [
    { label: t('payWeekly', { wd }), sub: t('payWeeklySub'), mode: 'weekly' },
    { label: t('payBiweekly', { wd }), sub: t('payBiweeklySub'), mode: 'biweekly' },
    ...(PAYDAY ? [{ label: t('payClear'), sub: t('payClearSub'), mode: 'clear' }] : []),
  ], async (r) => {
    const was = PAYDAY
    PAYDAY = r.mode === 'clear' ? null
      : { weekday: d.getDay(), everyOther: r.mode === 'biweekly', anchor: iso }
    try { await store.setMeta('payday', PAYDAY) } catch (err) { PAYDAY = was; throw err }
    paintCalendar()
  })
}

// A tap on a day shows what was logged on it. Payday is a row in that sheet
// that says what it does: a man looking up a day's hours is not asked about
// his paycheck, and nothing about paydays changes unless he picks that row.
function openDay(iso) {
  const d = new Date(iso + 'T12:00:00')
  const title = d.toLocaleDateString(LOC(), { weekday: 'long', month: 'long', day: 'numeric' })
  const logged = activeLog().filter((e) => e.date === iso).map((e) => ({
    info: true,
    label: `${e.contractor || t(OWN() ? 'ownNoJob' : 'noContractor')} · ${hrs(e.st + e.ot + (e.dt ?? 0))}h${e.gross ? ` · ${usd(e.gross)}` : ''}`,
    // His list leaves the seal's number out: here it is whole enough to compare.
    sub: OWN() ? [e.note, `${t('sealedAt')} \u00b7 ${String(e.hash).slice(0, 12)}`].filter(Boolean).join('\n') : e.note,
  }))
  const pay = isPayday(d)
  openSheet(title.charAt(0).toUpperCase() + title.slice(1), [
    ...(logged.length ? logged : [{ info: true, label: t('calNothing') }]),
    // Just my own hours: a day he tapped, to log it. Not one that hasn't come.
    ...(OWN() && iso <= dayKey() ? [{ act: 'log', label: t(logged.length ? 'ownLogMore' : 'ownLogDay') }] : []),
    { act: 'pay', label: t(pay ? 'payChange' : 'payMark'), sub: t(pay ? 'payChangeSub' : 'payMarkSub') },
    // Just my own hours: a paycheck that came this day, set beside the log.
    ...(OWN() && iso <= dayKey() ? [{ act: 'check', label: t('pcRow'), sub: t('pcDaySub') }] : []),
  ], (r) => {
    if (r.act === 'pay') askPayday(iso)
    if (r.act === 'check') openPaycheck(iso)
    if (r.act === 'log') {
      logDay(iso)
      $('.form-top').scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
    }
  })
}

function paintCalendar() {
  const log = readLog()
  const y = calMonth.getFullYear(), m = calMonth.getMonth()
  const first = new Date(y, m, 1), days = new Date(y, m + 1, 0).getDate()
  const todayKey = dayKey()

  const byDay = new Map()
  for (const e of activeLog()) {
    const d = new Date(e.date + 'T12:00:00')
    if (d.getFullYear() !== y || d.getMonth() !== m) continue
    const k = d.getDate()
    const prev = byDay.get(k) ?? { h: 0, prem: false, gross: 0 }
    byDay.set(k, {
      h: prev.h + e.st + e.ot + (e.dt ?? 0),
      prem: prev.prem || e.ot > 0 || (e.dt ?? 0) > 0,
      gross: prev.gross + (e.gross ?? 0),
    })
  }

  $('#calTitle').textContent = calMonth.toLocaleDateString(LOC(), { month: 'long', year: 'numeric' })

  const cells = []
  for (let i = 0; i < first.getDay(); i++) cells.push('<div class="cal-cell pad"></div>')
  for (let d = 1; d <= days; d++) {
    const hit = byDay.get(d)
    const date = new Date(y, m, d)
    const iso = calendarKey(date)
    const intensity = hit ? Math.min(55, 14 + hit.h * 3.4) : 0
    const pay = isPayday(date)
    cells.push(`<button type="button" class="cal-cell${hit ? ' has' : ''}${hit?.prem ? ' prem' : ''}${iso === todayKey ? ' today' : ''}${pay ? ' pay' : ''}"
      style="--i:${intensity}%" data-iso="${iso}"
      title="${esc(date.toLocaleDateString(LOC(), { weekday: 'long', month: 'long', day: 'numeric' }))}${hit ? ` — ${esc(hit.h === 1 ? t('hourWorkedSay') : t('calHours', { h: hrs(hit.h) }))}` : ''}${pay ? ` — ${esc(t('calPayday'))}` : ''}">
      <span class="dn">${d}</span>
      ${hit ? `<span class="dh">${hrs(hit.h)}</span>` : ''}
    </button>`)
  }
  $('#calGrid').innerHTML = cells.join('')
  $$('#calGrid .cal-cell[data-iso]').forEach((c) => c.addEventListener('click', () => openDay(c.dataset.iso)))

  const key = $('#calKey'), marks = [
    [...byDay.values()].some((x) => x.prem) && `<span><i class="k-prem"></i>${esc(t('calKeyPrem'))}</span>`,
    $('#calGrid .pay') && `<span><i class="k-pay">★</i>${esc(t('calPayday'))}</span>`,
  ].filter(Boolean)
  key.hidden = !marks.length
  key.innerHTML = marks.join('')

  const next = nextPayday()
  const pd = $('#paydayLine')
  pd.innerHTML = next
    ? t('paydayNext', { d: next.date.toLocaleDateString(LOC(), { weekday: 'long', month: 'short', day: 'numeric' }) }) +
      (next.inDays === 0 ? t('payToday') : next.inDays === 1 ? t('payTomorrow') : t('payDays', { n: next.inDays }))
    : t('paydayTap')

  // byDay is keyed by the day of the month, so this counts days, not entries.
  const worked = [...byDay.values()]
  const tot = worked.reduce((s, x) => s + x.h, 0)
  const gross = worked.reduce((s, x) => s + x.gross, 0)
  $('#calFoot').innerHTML = worked.length
    ? `<span><b>${worked.length}</b> ${t(worked.length === 1 ? 'dayWorked' : 'daysWorked')}</span><span><b>${hrs(tot)}</b> ${t('hoursWord')}</span>` +
      (gross && !(OWN() && ownRules().ot === 'week40') ? `<span><b>${usd(gross)}</b> ${t('gross')}</span>` : '')
    : `<span>${t('nothingThisMonth')}</span>`
}

// Files out of the web version, the one that restores first: a browser may ask
// before it takes a second one. A phone's own share sheet says whether they
// went anywhere. A download says nothing at all. Answers true, false, or null
// for "no way to tell".
async function handOver(files) {
  const real = files.map(([name, body, type]) => new File([body], name, { type }))
  if (matchMedia('(pointer: coarse)').matches && navigator.canShare?.({ files: real })) {
    try { await navigator.share({ files: real }); return true } catch (err) {
      if (err?.name === 'AbortError') return false
    }
  }
  for (const [name, body, type] of files) {
    const a = document.createElement('a')
    a.href = URL.createObjectURL(new Blob([body], { type }))
    a.download = name
    a.click()
    // A phone asks him first and reads the file after he says yes.
    setTimeout(() => URL.revokeObjectURL(a.href), 60000)
    // Two at the same instant, and Safari takes only the last.
    await new Promise((r) => setTimeout(r, 400))
  }
  return null
}

async function exportLog() {
  const log = readLog()
  if (!log.length) return tell(t('saveBackup'), t('exportNothing'))
  const check = await verifyChain(log)
  const chron = [...log].reverse()
  const lines = reportHead(log, check, new Date().toISOString())
  const voidedSet = new Set(chron.filter((e) => e.voids).map((e) => e.voids))
  for (const e of chron) {
    if (e.voids) { lines.push(`${e.date}  VOID -> entry ${e.voids.slice(0, 12)}`, `  sealed ${e.loggedAt}`, `  hash ${e.hash}`, `  prev ${e.prev}`, ''); continue }
    lines.push(`${voidedSet.has(e.hash) ? '[VOIDED] ' : ''}${e.date || '(no date)'}  ${hrs(e.st)} straight${e.ot ? ` + ${hrs(e.ot)} @1.5x` : ''}${e.dt ? ` + ${hrs(e.dt)} @2x` : ''}` +
      `${e.rate ? `  @ $${e.rate.toFixed(2)}/hr = ${usd(e.gross)}` : ''}   ${e.contractor || '(no contractor)'}`)
    if (e.note) lines.push(`  "${e.note}"`)
    if (e.flags?.length) lines.push(`  FLAGS: ${e.flags.map((f) => f.label).join(', ')}`)
    const sd = shortDayLine(e.shortDay)
    if (sd) lines.push(`  ${sd}`)
    lines.push(`  sealed ${e.loggedAt} (${e.tz})`)
    if (e.zone && e.zone !== e.tz) lines.push(`  dated by ${e.zone} time`)
    lines.push(`  hash ${e.hash}`)
    lines.push(`  prev ${e.prev}`, '')
  }

  // Overtime after 40 a week belongs to the week, not to any sealed day: the
  // readable text adds each week's (add-only text; the sealed days and the
  // .json are untouched).
  if (OWN() && ownRules().ot === 'week40') {
    const dated = activeLog().filter((e) => isDayKey(e.date)).map((e) => e.date).sort()
    if (dated.length) {
      lines.push('Overtime by the week (this log\u2019s own rule: past 40 hours, Sunday to Saturday, at time and a half; worked out over each week, not part of any sealed day):')
      for (let w = weekStart(dated[0]); w <= dated.at(-1); w = addDays(w, 7)) {
        const wk = weekTotals(activeLog(), w, 'week40')
        if (wk.hours) lines.push(`  week ${wk.start} to ${wk.end}: ${hrs(wk.hours)} h, ${hrs(wk.ot)} over 40${wk.ot && wk.extra != null ? `, +$${wk.extra.toFixed(2)}` : ''}`)
      }
      lines.push('')
    }
  }
  const stamp = dayKey()
  // Two files on purpose: the .txt is what a human reads, the .json is what
  // restores. Exporting only the readable one is how people lose everything.
  const files = [
    [`work-log-${stamp}.txt`, lines.join('\n'), 'text/plain'],
    [`work-log-${stamp}.json`, JSON.stringify(log), 'application/json'],
  ]

  // "Backed up" is only recorded once the files verifiably left — and the app
  // says so out loud, with the filenames. A save with no confirmation is
  // indistinguishable from a broken button; that is not a guess, it shipped.
  const done = async () => {
    await backedUp(log.length).catch(() => {}) // the files are out either way
    paintBackupState()
    tell(t('saveBackup'), t(log.length === 1 ? 'backupDone1' : 'backupDone', { n: log.length, d: stamp }))
  }

  if (NATIVE) {
    // WKWebView ignores <a download> outright. On the phone the old path was a
    // silent no-op that then RECORDED the backup as taken — the app reassured
    // the member he was safe when nothing had been written anywhere. The files
    // go over the bridge to the iOS share sheet instead: the member picks
    // where they live, and success comes back only when the share completes.
    window.__shareDone = (completed) => { if (completed) done() }
    nativePost({ type: 'share', files: files.map(([name, body]) => ({ name, body })) })
    return
  }

  // On the web the same line held no better: it said "Saved" the moment it had
  // asked for two downloads, and a browser that dropped one never says so.
  // Where nothing can tell, he looks, and only his yes is written down. The
  // text is not part of the yes button here: a tap while reading is not a yes.
  const sent = await handOver([files[1], files[0]])
  if (sent ?? await ask(t('saveBackup'), [
    { info: true, label: t('backupAsk'), sub: t('backupLook', { d: stamp }) },
    { act: 'yes', label: t('backupThere') },
    { act: 'no', label: t('backupNotThere') },
  ])) await done()
}

/* ---- timesheet ----
   A week or two of days, to send to a boss or a client or to check a
   paycheck against: text to read and a spreadsheet file (timesheet.js). */

const usd2 = (n) => '$' + Number(n).toLocaleString(LOC(), { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const tsDay = (k) => new Date(k + 'T12:00:00').toLocaleDateString(LOC(), { weekday: 'short', month: 'short', day: 'numeric' })
const tsShort = (k) => new Date(k + 'T12:00:00').toLocaleDateString(LOC(), { month: 'short', day: 'numeric' })

function sendTimesheet() {
  const thisWeek = weekStart(dayKey())
  const ranges = [
    { id: 'this', k: 'tsThisWeek', start: thisWeek, end: addDays(thisWeek, 6) },
    { id: 'last', k: 'tsLastWeek', start: addDays(thisWeek, -7), end: addDays(thisWeek, -1) },
    { id: 'two', k: 'tsTwoWeeks', start: addDays(thisWeek, -7), end: addDays(thisWeek, 6) },
  ]
  openSheet(t('tsWhen'), ranges.map((r) => ({ id: r.id, label: t(r.k), sub: `${tsShort(r.start)} – ${tsShort(r.end)}` })), (pick) => {
    const range = ranges.find((r) => r.id === pick.id)
    const jobs = [...new Set(activeLog().filter((e) => typeof e.date === 'string' && e.date >= range.start && e.date <= range.end).map((e) => e.contractor || ''))]
    if (jobs.length < 2) return shareTimesheet(range, null)
    openSheet(t(OWN() ? 'tsWhichJob' : 'tsWhichCo'), [
      { id: 'all', label: t('tsAll') },
      ...jobs.map((j, i) => ({ id: `j${i}`, label: j || t(OWN() ? 'ownNoJob' : 'noContractor') })),
    ], (p) => shareTimesheet(range, p.id === 'all' ? null : jobs[Number(p.id.slice(1))]))
  })
}

function shareTimesheet(range, job) {
  const ts = timesheet(activeLog(), { ...range, job, rule: ownRules().ot, weekly: OWN() })
  if (!ts.days.length) return tell(t('tsTitle'), t('tsNone'))
  const who = t(OWN() ? 'ownJob' : 'contractor'), none = t(OWN() ? 'ownNoJob' : 'noContractor')
  const span = `${tsShort(range.start)} – ${tsShort(range.end)}`
  const clock = (e) => (e.punch ? `${fmtClock(e.punch.inAt)}–${fmtClock(e.punch.outAt)}` : '')
  const total = [
    t(hrs(ts.hours) === '1' ? 'tsTotalHoursOne' : 'tsTotalHours', { h: hrs(ts.hours) }),
    ts.ot ? t('tsTotalOt', { o: hrs(ts.ot) }) : '',
    ts.pay ? usd2(ts.pay) : '',
  ].filter(Boolean).join(' · ')
  const text = [
    `${t('tsTitle')} · ${span}`,
    job == null ? '' : `${who}: ${job || none}`,
    '',
    ...ts.days.map((e) => [tsDay(e.date), job == null ? (e.contractor || none) : '', clock(e), t(hrs(hoursOf(e)) === '1' ? 'tsHoursOne' : 'tsHours', { h: hrs(hoursOf(e)) }), e.gross ? usd2(e.gross) : '']
      .filter(Boolean).join(' · ') + (e.note ? `\n   ${e.note}` : '')),
    '',
    total,
    ts.byWeek && ts.ot ? t('tsByWeek') : '',
    '',
    t('tsFooter'),
  ].filter((l, i, a) => !(l === '' && (i === 0 || a[i - 1] === ''))).join('\n')
  const csv = [
    csvLine([t('csvDate'), who, t('csvIn'), t('csvOut'), t('csvHours'), t('csvRegular'), t('csvOvertime'), t('csvRate'), t('csvPay'), t('csvNote')]),
    ...ts.days.map((e) => csvLine([e.date, e.contractor || '', e.punch ? fmtClock(e.punch.inAt) : '', e.punch ? fmtClock(e.punch.outAt) : '',
      hrs(hoursOf(e)), hrs(e.st), hrs(e.ot + (e.dt ?? 0)), e.rate ? e.rate.toFixed(2) : '', e.gross != null ? e.gross.toFixed(2) : '', e.note || ''])),
    csvLine([t('csvTotal'), '', '', '', hrs(ts.hours), hrs(ts.hours - ts.ot), hrs(ts.ot), '', ts.pay ? ts.pay.toFixed(2) : '', '']),
  ].join('\r\n')
  const name = `timesheet-${range.start}-to-${range.end}`
  const files = [[`${name}.txt`, text, 'text/plain'], [`${name}.csv`, csv, 'text/csv']]
  if (NATIVE) {
    window.__shareDone = () => {}
    nativePost({ type: 'share', files: files.map(([n, body]) => ({ name: n, body })) })
    return
  }
  handOver(files)
}

/* ---- payday check ----
   Just my own hours: a paycheck set beside the sealed days it pays for, and
   the paid leave those days have earned (payday.js). The words never say the
   boss broke the law. They say what may be a problem and who to ask, and each
   check is kept on the phone, dated, beside the log. It is his own note about
   what came, not part of the sealed record. */

const PC_KEY = 'ledger.paycheck.v1' // the pay week used last time, to start the next one from
const PLACE_TEXT = {
  chicago: ['placeChicago', 'placeChicagoSub'], cook: ['placeCook', 'placeCookSub'],
  il: ['placeIl', 'placeIlSub'], out: ['placeOut', 'placeOutSub'],
}
const HOW_TEXT = { check: 'pcHowCheck', deposit: 'pcHowDeposit', cash: 'pcHowCash', card: 'pcHowCard', unpaid: 'pcHowUnpaid' }
const pcSpan = (a, b) => `${tsShort(a)} – ${tsShort(b)}`

// What he typed as money or hours: "$1,234.50", "1,250", "1 234,50", "1234".
// Commas between groups of 3 digits group thousands in every language (no one
// types pay to 3 decimals, and the app's own Spanish shows $1,250.00); a comma
// before the last 1 or 2 digits is a decimal comma (Polish). null for nothing
// typed, NaN for something that isn't a number.
function parseAmount(s) {
  let v = String(s ?? '').replace(/[\s $]/g, '').replace(/z[lł]$/i, '')
  if (!v) return null
  const c = v.lastIndexOf(','), d = v.lastIndexOf('.')
  if (c >= 0 && d >= 0) v = c > d ? v.replace(/\./g, '').replace(',', '.') : v.replace(/,/g, '')
  else if (c >= 0) v = /^\d{1,3}(,\d{3})+$/.test(v) ? v.replace(/,/g, '') : v.replace(',', '.')
  const n = /^\d*\.?\d+$/.test(v) ? Number(v) : NaN
  return Number.isFinite(n) ? n : NaN
}

function pickPlace(then) {
  const cur = ownPlace()
  openSheet(t('placeQ'), PLACES.map((id) => ({ id, label: t(PLACE_TEXT[id][0]), sub: t(PLACE_TEXT[id][1]), on: id === cur })), (r) => {
    localStorage.setItem(PLACE_KEY, r.id)
    // The week card is drawn again: VoiceOver goes back to the same link in
    // the new card, not to nowhere, before the next sheet takes it.
    const id = document.activeElement?.id
    paintEntries()
    if (id) document.getElementById(id)?.focus({ preventScroll: true })
    then?.()
  })
}

// The days a check pays for: his pay period as he set it last time, moved on
// by whole periods to the one this payday pays for (same length, paid the
// same number of days after it ends), or else last week, Sunday to Saturday,
// two weeks if he marked payday as every other week.
function paycheckRange(paidOn) {
  let last = {}
  try { last = JSON.parse(localStorage.getItem(PC_KEY) || '{}') || {} } catch { last = {} }
  if (Number.isInteger(last.lag) && Number.isInteger(last.len) && last.lag >= 0 && last.lag <= 31 && last.len >= 1 && last.len <= 31) {
    const latest = addDays(paidOn, -last.lag)
    let end = isDayKey(last.end) ? last.end : latest
    for (let i = 0; i < 600 && addDays(end, last.len) <= latest; i++) end = addDays(end, last.len)
    for (let i = 0; i < 600 && end > latest; i++) end = addDays(end, -last.len)
    return { start: addDays(end, -(last.len - 1)), end }
  }
  const end = addDays(weekStart(paidOn), -1)
  return { start: addDays(end, PAYDAY?.everyOther ? -13 : -6), end }
}

function openPaycheck(paidOn = dayKey()) {
  const today = dayKey()
  if (paidOn > today) paidOn = today
  const range = paycheckRange(paidOn)
  // The jobs from four months before the pay week up to today, the one with
  // the most hours in the pay week first.
  const weight = new Map()
  for (const e of activeLog()) {
    if (typeof e.date !== 'string' || e.date < addDays(range.start, -120) || e.date > today) continue
    const j = e.contractor || ''
    weight.set(j, (weight.get(j) ?? 0) + hoursOf(e) * (e.date >= range.start && e.date <= range.end ? 1000 : 1))
  }
  const jobs = [...weight].sort((a, b) => b[1] - a[1]).map(([j]) => j)
  const yesNo = [{ v: 'yes', label: t('pcYes') }, { v: 'no', label: t('pcNo') }]
  const paid = { id: 'how', test: (v) => v !== 'unpaid' }
  // Where he works decides the minimum wage and whether Illinois pay law is
  // said at all. Asked here the first time, so the first check is a whole
  // one: without it a $10 hour "looked fine".
  const place = ownPlace()
  openForm(t('pcTitle'), [
    ...(place ? [] : [{ id: 'place', label: t('placeQ'), type: 'choice', options: PLACES.map((id) => ({ v: id, label: t(PLACE_TEXT[id][0]) })), hint: t('pcPlaceHint') }]),
    { id: 'from', label: t('pcFrom'), type: 'date', value: range.start, max: today, required: true },
    { id: 'to', label: t('pcTo'), type: 'date', value: range.end, max: today, required: true, hint: t('pcDatesHint') },
    ...(jobs.length > 1 ? [{ id: 'job', label: t('tsWhichJob'), type: 'choice', value: '0', options: jobs.map((j, i) => ({ v: String(i), label: j || t('ownNoJob') })) }] : []),
    { id: 'how', label: t('pcHow'), type: 'choice', value: 'check', options: PAY_HOW.map((v) => ({ v, label: t(HOW_TEXT[v]) })) },
    { id: 'gross', label: t('pcGross'), type: 'text', inputmode: 'decimal', required: true, hint: t('pcGrossHint'), when: paid },
    { id: 'paidOn', label: t('pcPaidOn'), type: 'date', value: paidOn, max: today, required: true, when: paid },
    { id: 'stub', label: t('pcStub'), type: 'choice', options: yesNo, when: paid },
    { id: 'stubHours', label: t('pcStubHours'), type: 'text', inputmode: 'decimal', when: { id: 'stub', test: (v) => v === 'yes' } },
    { id: 'taken', label: t('pcTaken'), type: 'text', inputmode: 'decimal', hint: t('pcTakenHint'), when: paid },
    { id: 'agreed', label: t('pcAgreed'), type: 'choice', options: yesNo, when: { id: 'taken', test: (v) => parseAmount(v) > 0 } },
  ], (v) => {
    if (!place && PLACES.includes(v.place)) { localStorage.setItem(PLACE_KEY, v.place); paintEntries() }
    runPaycheck(v, jobs)
  }, {
    // What it is for, before anything is asked: the owner himself could not
    // tell from the name alone.
    intro: t(place === 'out' ? 'pcIntroOut' : 'pcIntro'),
    submit: t('pcGo'),
    check: (v) => {
      if (!place && !PLACES.includes(v.place)) return t('pcNeedPlace')
      if (!v.from || !v.to || v.to < v.from) return t('pcBadDates')
      if (daysBetween(v.from, v.to) > 31) return t('pcTooLong')
      // One boss's pay at a time: days moved to where two jobs meet, with no
      // job to pick, would mix two bosses' hours.
      if (jobs.length < 2 && new Set(daysFor(activeLog(), { start: v.from, end: v.to }).map((e) => e.contractor || '')).size > 1) return t('pcManyJobs')
      if (v.how === 'unpaid') return null
      const g = parseAmount(v.gross)
      if (g == null || Number.isNaN(g)) return t('pcNeedGross')
      if (v.paidOn < v.from) return t('pcPaidBefore')
      if (!v.stub) return t('pcNeedStub')
      if (Number.isNaN(parseAmount(v.stubHours)) || Number.isNaN(parseAmount(v.taken))) return t('pcBadNumber')
      if (parseAmount(v.taken) > 0 && !v.agreed) return t('pcNeedAgreed')
      return null
    },
  })
}

// The one job with days in a range, or null (none, so nothing to mix).
function onlyJob(start, end) {
  const js = [...new Set(daysFor(activeLog(), { start, end }).map((e) => e.contractor || ''))]
  return js.length === 1 ? js[0] : null
}

async function runPaycheck(v, jobs) {
  const unpaid = v.how === 'unpaid'
  const input = {
    start: v.from, end: v.to,
    job: jobs.length > 1 ? (jobs[Number(v.job)] ?? null) : onlyJob(v.from, v.to),
    how: v.how,
    gross: unpaid ? null : parseAmount(v.gross),
    paidOn: unpaid ? null : v.paidOn,
    stub: unpaid ? null : v.stub,
    stubHours: unpaid ? null : parseAmount(v.stubHours),
    taken: unpaid ? null : parseAmount(v.taken),
    agreed: v.agreed ?? null,
  }
  const rec = { id: new Date().toISOString(), on: dayKey(), input, rule: ownRules().ot, place: ownPlace() }
  rec.result = paycheckResult(input, rec)
  if (!unpaid && v.paidOn >= v.to) {
    try { localStorage.setItem(PC_KEY, JSON.stringify({ lag: daysBetween(v.to, v.paidOn), len: daysBetween(v.from, v.to) + 1, end: v.to })) } catch { /* only a convenience */ }
  }
  if (rec.result.days) await keepPaycheck(rec)
  showPaycheck(rec)
}

function paycheckResult(input, rec) {
  const r = checkPaycheck(activeLog(), input, { rule: rec.rule, place: rec.place, today: dayKey() })
  return { days: r.days, hours: r.hours, otHours: r.otHours, expected: r.expected, due: r.due, findings: r.findings }
}

async function keepPaycheck(rec) {
  PAYCHECKS = [rec, ...PAYCHECKS.filter((x) => x.id !== rec.id)].slice(0, 300)
  try { await store.setMeta('paychecks', PAYCHECKS) } catch { sayNotKept() } // the check still shows
}

// The check in words, for the sheet and for the text he sends himself.
function paycheckRows(rec) {
  const { input: inp } = rec
  // A kept "not paid yet" check is as of today: past its due date, it is late.
  const r = asOf(rec.result, dayKey())
  const rows = []
  const one = (n) => hrs(n) === '1'
  if (r.days) {
    const h = hrs(r.hours)
    rows.push({
      label: r.expected == null ? t(one(r.hours) ? 'pcLogHoursOne' : 'pcLogHours', { h }) : t(one(r.hours) ? 'pcLogPayOne' : 'pcLogPay', { h, p: usd2(r.expected) }),
      sub: `${t('pcLogRule', { r: t(OT_TEXT[rec.rule]?.[0] ?? 'otWeek40') })}\n${t('pcCheckedOn', { d: tsDay(rec.on) })}`,
    })
    if (inp.how !== 'unpaid') rows.push({ label: t('pcGot', { g: usd2(inp.gross), how: t(HOW_TEXT[inp.how]) }), sub: t('pcGotOn', { d: tsDay(inp.paidOn) }) })
  }
  const probs = problems(r)
  for (const f of r.findings) rows.push({ ...findingWords(f), warn: probs.includes(f) })
  if (matches(r) && inp.how !== 'unpaid') rows.push({ label: t('pcMatches'), sub: t('pcMatchesSub') })
  if (probs.length) {
    // The Illinois Department of Labor is for work in Illinois.
    const lines = [t('pcWhat1'), ...(rec.place === 'out' ? [] : [t('pcWhat2')])]
    if (probs.some((f) => f.id === 'minWage') && rec.place === 'chicago') lines.push(t('pcWhatChicago'))
    if (probs.some((f) => f.id === 'minWage') && rec.place === 'cook') lines.push(t('pcWhatCook'))
    lines.push(t('pcWhat3'))
    rows.push({ label: t('pcWhatTitle'), sub: lines.join('\n\n') })
  }
  return rows
}

function findingWords(f) {
  const day = (k) => tsDay(k)
  switch (f.id) {
    case 'short': return { label: t('pcShort', { d: usd2(f.d) }), sub: t('pcShortSub', { e: usd2(f.e), g: usd2(f.g) }) + (f.small ? ` ${t('pcShortSmall')}` : '') }
    case 'otWeek': return { label: t('pcOt'), sub: t(f.w === 1 ? 'pcOtSubOne' : 'pcOtSub', { w: f.w, o: hrs(f.o), l: usd2(f.l) }) + (f.straight ? ` ${t('pcOtStraight')}` : '') }
    case 'monthly': return { label: t('pcMonthly'), sub: t('pcMonthlySub') }
    case 'unpaidMonth': return { label: t('pcUnpaid'), sub: t('pcMonthlySub') }
    case 'minUnchecked': return { label: t('pcMinUnchecked'), sub: t('pcMinUncheckedSub') }
    case 'stubHours': return { label: t('pcStubShort'), sub: t('pcStubShortSub', { s: hrsWorked(f.s), h: hrs(f.h) }) }
    case 'minWage': return { label: t('pcMinWage'), sub: `${t({ chicago: 'pcMinWageChicago', cook: 'pcMinWageCook', il: 'pcMinWageIl' }[f.place], { r: usd2(f.r), m: usd2(f.m) })} ${t(f.place === 'chicago' ? 'pcMinWageNoteChicago' : 'pcMinWageNote')}` }
    case 'late': return { label: t(f.n === 1 ? 'pcLateOne' : 'pcLate', { n: f.n }), sub: t('pcLateSub', { due: day(f.due) }) }
    case 'unpaidDue': return { label: t('pcUnpaid'), sub: t('pcUnpaidDueSub', { due: day(f.due) }) }
    case 'unpaidLate': return { label: t(f.n === 1 ? 'pcUnpaidLateOne' : 'pcUnpaidLate', { n: f.n }), sub: t('pcUnpaidLateSub', { due: day(f.due) }) }
    case 'noStub': return { label: t('pcNoStub'), sub: t('pcNoStubSub') + (f.cash ? ` ${t('pcNoStubCash')}` : '') }
    case 'taken': return { label: t('pcTakenOut', { t: usd2(f.t) }), sub: t('pcTakenOutSub') }
    case 'unrated': return { label: t('pcUnrated'), sub: t('pcUnratedSub') }
    case 'more': return { label: t('pcMore', { d: usd2(f.d) }), sub: t('pcMoreSub') }
    case 'noDays': return { label: t('pcNoDays'), sub: t('pcNoDaysSub') }
  }
  return { label: f.id, sub: '' }
}

function showPaycheck(rec) {
  const kept = PAYCHECKS.some((x) => x.id === rec.id)
  const { input: inp } = rec
  const title = t('pcResult', { a: tsShort(inp.start), b: tsShort(inp.end) }) + (inp.job != null ? ` · ${inp.job || t('ownNoJob')}` : '')
  openSheet(title, [
    ...paycheckRows(rec).map((r) => ({ info: true, ...r })),
    // Where the work is decides the minimum wage: asked here, where it matters.
    ...(!rec.place && rec.result.days && inp.how !== 'unpaid' ? [{ act: 'place', label: t('pcSetPlace'), sub: t('pcSetPlaceSub') }] : []),
    ...(rec.result.days ? [{ act: 'send', label: t('pcSend'), sub: t('pcSendSub') }] : []),
    ...(kept ? [{ act: 'del', label: t('pcDelete') }] : []),
  ], (r) => ({
    // The check is worked out again with the place, from the log as it was:
    // if its days have since been voided, the kept result stays.
    place: () => pickPlace(async () => {
      rec.place = ownPlace()
      const again = paycheckResult(inp, rec)
      if (again.days) rec.result = again
      if (kept) {
        PAYCHECKS = PAYCHECKS.map((x) => (x.id === rec.id ? rec : x))
        try { await store.setMeta('paychecks', PAYCHECKS) } catch { sayNotKept() } // the check still shows
      }
      showPaycheck(rec)
    }),
    send: () => sharePaycheck(rec),
    del: async () => {
      if (!(await askConfirm(t('pcDelete'), t('pcDeleteSub'), t('pcDelete'), true))) return
      PAYCHECKS = PAYCHECKS.filter((x) => x.id !== rec.id)
      try { await store.setMeta('paychecks', PAYCHECKS) } catch { return sayNotKept() }
      tell(t('pcDelete'), t('pcDeleted'))
    },
  })[r.act]?.())
}

// To himself, by text or email: a dated copy that lives outside this phone.
function sharePaycheck(rec) {
  const { input: inp } = rec
  const text = [
    `${t('pcTitle')} · ${pcSpan(inp.start, inp.end)}`,
    inp.job != null ? `${t('ownJob')}: ${inp.job || t('ownNoJob')}` : '',
    '',
    ...paycheckRows(rec).flatMap((r) => [r.label, ...(r.sub ? [`   ${r.sub.replace(/\n+/g, '\n   ')}`] : []), '']),
    t('pcFooter', { d: tsDay(rec.on) }),
  ].filter((l, i, a) => !(l === '' && (i === 0 || a[i - 1] === ''))).join('\n')
  const name = `paycheck-${inp.start}-to-${inp.end}.txt`
  if (NATIVE) {
    window.__shareDone = () => {}
    nativePost({ type: 'share', files: [{ name, body: text }] })
    return
  }
  handOver([[name, text, 'text/plain']])
}

function listPaychecks() {
  if (!PAYCHECKS.length) return tell(t('pcListRow'), t('pcListNone'))
  const today = dayKey()
  openSheet(t('pcListRow'), PAYCHECKS.slice(0, 60).map((rec, i) => {
    const r = asOf(rec.result, today)
    const n = problems(r).length
    return {
      i,
      label: pcSpan(rec.input.start, rec.input.end) + (rec.input.gross != null ? ` · ${usd2(rec.input.gross)}` : ''),
      sub: n ? t(n === 1 ? 'pcListOne' : 'pcListN', { n }) : matches(r) ? t('pcListOk') : r.findings.length ? findingWords(r.findings[0]).label : t('pcUnpaid'),
    }
  }), (r) => showPaycheck(PAYCHECKS[r.i]))
}

// Paid leave by the log, job by job, under the law for where he works.
function showLeave() {
  const place = ownPlace()
  if (!place) return pickPlace(showLeave)
  const rows = []
  if (!LEAVE[place]) rows.push({ info: true, label: t('leaveOut') })
  else {
    const jobs = leaveByJob(activeLog(), place, dayKey())
    if (!jobs.length) rows.push({ info: true, label: t('leaveNone') })
    for (const j of jobs) {
      // Chicago's two banks each get their own sentence, so each count has its own words.
      const earned = t(j.earned === 1 ? 'leaveEarnedOne' : 'leaveEarned', { n: j.earned }) +
        (j.sick ? ` ${t(j.sick.earned === 1 ? 'leaveSickEarnedOne' : 'leaveSickEarned', { n: j.sick.earned })}` : '')
      rows.push({
        info: true,
        label: j.job || t('ownNoJob'),
        sub: [earned,
          t(hrs(j.hours) === '1' ? 'leaveWorkedOne' : 'leaveWorked', { h: hrs(j.hours), d: tsDay(j.since) }),
          place === 'chicago' ? t('leaveFromChicago', { s: tsDay(j.sick.from), p: tsDay(j.from) }) : t('leaveFrom', { d: tsDay(j.from) }),
          place === 'chicago' && !j.covered ? t('leaveNotYet') : '',
        ].filter(Boolean).join('\n'),
      })
    }
    rows.push({ info: true, label: t('leaveLawTitle'), sub: `${t({ il: 'leaveLawIl', cook: 'leaveLawCook', chicago: 'leaveLawChicago' }[place])}\n\n${t('leaveCount')}` })
  }
  rows.push({ act: 'place', label: t('placeRow'), sub: t(PLACE_TEXT[place][0]) })
  openSheet(t('leaveTitle'), rows, (r) => { if (r.act === 'place') pickPlace(showLeave) })
}

// One line on the week card: the leave earned at his job, or the question
// that turns the counter on.
function leaveLine() {
  const place = ownPlace()
  if (place === 'out') return ''   // no such law there: no line, and no button
  if (!place) return ''
  const jobs = leaveByJob(activeLog(), place, dayKey())
  if (!jobs.length) return ''
  const j = jobs[0]
  // Chicago covers him only after 80 hours for one boss within 120 days.
  const words = jobs.length > 1 ? t('weekLeaveJobs', { n: jobs.length })
    : place === 'chicago' && !j.covered ? t('weekLeaveNotYet')
    : t(j.earned === 1 ? 'weekLeaveOne' : 'weekLeave', { n: j.earned }) +
      (j.sick ? ` ${t(j.sick.earned === 1 ? 'weekLeaveSickOne' : 'weekLeaveSick', { n: j.sick.earned })}` : '')
  return `<span class="week-leave">${words}</span>`
}

/* ---- durability ----
   The log is on this device and nowhere else. That is the privacy guarantee and
   also the risk, so the app has to say so out loud and keep asking. */

// Whether the phone has marked the log's storage protected. Asked once at
// boot; until it answers, nothing is claimed either way.
let PERSISTED = true

async function paintBackupState() {
  try { await paintBackupRow() } finally { foldStatus() }
}

async function paintBackupRow() {
  const bar = $('#backupNag')
  const log = readLog()
  const last = await store.getMeta('lastBackup')
  paintStorageLine(last)

  // 1.0 kept only the count the x was tapped at. Its 30 days run from the
  // first look after the update.
  let snooze = await store.getMeta('nagSnoozedAt')
  if (typeof snooze === 'number') {
    snooze = { count: snooze, day: dayKey() }
    await store.setMeta('nagSnoozedAt', snooze)
  }

  // When to ask is backupnag.js's; this only says it.
  const due = backupDue(log, { last, snooze })
  bar.hidden = !due
  if (!due) { bar.innerHTML = ''; return }

  // A phone that hasn't protected the log's storage is said here, with the
  // ask, rather than under Log it every day. Back up and the +N go at the end
  // of the text, and the whole of it, a 3-digit count and a folded row
  // included, has to stay within 2 lines at 375 wide, or Punch in drops
  // under the tab bar. So the date carries no year; the line under Log it
  // keeps the full one.
  const n = due.since, d = recentDate(due.lastAt, LOC())
  const say = reminderKeys(n, { last, date: d, persisted: PERSISTED })
  bar.innerHTML = `<span class="nag-text">${t(say.head, { n, entries: t(say.entries), d: esc(d) })} ${say.why ? t(say.why) : ''}
    <button type="button" id="nagGo" class="nag-go">${t('backUp')}</button></span>
  <button type="button" id="nagX" class="nag-x" aria-label="${esc(t('ariaDismissReminder'))}">&times;</button>`
  $('#nagGo').addEventListener('click', exportLog)
  $('#nagX').addEventListener('click', async () => {
    bar.hidden = true
    await store.setMeta('nagSnoozedAt', { count: log.length, day: dayKey() })
    paintBackupState()
  })
}

// Under Log it, quietly: where the log is and when it last left the phone.
function paintStorageLine(last) {
  const line = $('#storageLine')
  if (!line) return
  const when = last?.at ? shortDate(last.at, LOC()) : ''
  line.textContent = when ? t('storageLine', { d: when }) : t('storageLineNone')
}

// A copy of every row now exists off the phone: the count starts over, and an
// x tapped before it no longer holds.
async function backedUp(count, at = new Date().toISOString()) {
  await store.setMeta('lastBackup', { at, count })
  await store.setMeta('nagSnoozedAt', null)
}

// What is kept beside the log: his payday and paychecks, the clock, and the
// days punched out and not logged yet.
async function readKept(log) {
  const payday = await store.getMeta('payday') ?? null
  const paychecks = (await store.getMeta('paychecks')) ?? []
  const punch = await store.getMeta('punch') ?? null
  const kept = readWaiting(await store.getMeta('waiting'))
  // The app can be closed between two writes. A punch in the log waits no
  // more, and one that waits or is logged is off the clock.
  const logged = new Set(log.map((e) => e.punch?.inAt))
  const waiting = kept.punches.filter((w) => !logged.has(w.punch.inAt))
  const over = !!punch && (logged.has(punch.inAt) || waiting.some((w) => w.punch.inAt === punch.inAt))
  const on = !!punch && !over
  return { payday, paychecks, waiting, over, punch: on ? punch : null, form: on && kept.clock.of === punch.inAt ? kept.clock.form : null }
}

function takeKept(k) {
  PAYDAY = k.payday
  PAYCHECKS = k.paychecks
  PUNCH = k.punch
  WAITING = k.waiting
  clockForm = k.form
}

/* ---- open twice ----
   Another tab has logged a day, started the clock or ended it (store.js).
   This one reads everything again, the way it does when it starts, before he
   can tap on something that is no longer so. */

let catching = null, gaveUp = null
// The iPhone app is one page and never open twice.
const isBehind = () => !NATIVE && store.behind() && store.mark() !== gaveUp
const catchUp = () => (catching ??= readAgain().finally(() => { catching = null }))

async function readAgain() {
  let mark, now
  // One tap over there can write twice: until nothing changed while reading.
  do {
    mark = store.mark()
    const read = async () => { await loadCerts().catch(() => {}); const log = await store.readAll(); return { log, kept: await readKept(log) } }
    now = await Promise.race([read(), new Promise((r) => setTimeout(r, 3000))]).catch(() => null)
  } while (now && mark !== store.mark())
  // The database doesn't answer: this tab goes on with what it has.
  if (!now) { gaveUp = mark; return }

  // Erased or restored over there: this tab starts over too, or what it showed
  // before, down to his name and his rate, stays on the screen.
  if (store.startedOver()) return location.reload()
  // Not one of its days is there any more, and he erased nothing: the browser
  // threw them out. This tab has the last copy and keeps it, to be backed up.
  if (LOG.length && !now.log.some((e) => LOG.some((x) => x.hash === e.hash))) { gaveUp = mark; return }

  // Words typed here for a day without a punch are kept nowhere else. They
  // stay, and a day that waits comes after them, as it does after Log it.
  // Anything else in the form is kept with its punch, and the newest shows.
  const clock = PUNCH?.inAt, day = punchMeta?.inAt, had = clock || day
  const his = !had && (formInUse() || !!$('#fNote').value.trim())
  store.caughtUp(mark)
  LOG = now.log
  takeKept(now.kept)
  showPunch(PUNCH)
  if (!his) {
    clearRefusal()
    fillRate()
    punchMeta = null
    $('#punchSummary').hidden = true
    if (WAITING.length) showWaiting()
    else if (clockForm || had) fillForm(clockForm ?? FRESH)
    else paintHours()
  }
  if (!refusedKey) $('#saveHint').textContent = his && WAITING.length ? notLogged(WAITING.at(-1).punch) : t('sealedHint')
  // A question about a clock or a day that is gone goes with it.
  if (dayAsk && !$('#sheet').hidden && (clock !== PUNCH?.inAt || day !== punchMeta?.inAt)) closeSheet()
  // Punched out over there with the lunch question still open: asked here too,
  // as it is at the start.
  if (PUNCH?.outAt && $('#sheet').hidden) punchOutFlow(PUNCH.outAt)
  paintEntries()
  logChanged()
  paintNotices()
}

function watchOtherTabs() {
  // At once when both are on the screen; otherwise when he comes back (onResume).
  const look = () => { if (isBehind()) catchUp() }
  addEventListener('storage', look)
  addEventListener('focus', look)
  // A tap that comes before that is done only brings this tab up to date.
  document.addEventListener('click', (e) => {
    if (!isBehind()) return
    e.preventDefault()
    e.stopImmediatePropagation()
    catchUp()
  }, true)
}

async function initStorage() {
  const moved = await loadLog()
  const kept = await readKept(readLog())
  takeKept(kept)
  if (kept.over) store.setMeta('punch', null).catch(() => {})
  const p = await store.requestPersistence()
  PERSISTED = p.persisted
  store.settle()
  if (moved) console.info(`migrated ${moved} entries out of localStorage`)
}

// The counterpart to export. Without it a backup is a souvenir, not a backup.
function importLog() {
  const input = document.createElement('input')
  input.type = 'file'
  input.accept = '.json,.txt'
  input.addEventListener('change', async () => {
    const file = input.files?.[0]
    if (!file) return
    let parsed, check
    try {
      parsed = JSON.parse(await file.text())
      // Every entry is checked before anything is written (guard.js): seal
      // codes are only the hex Ledger makes, a blank date from 1.0 gets in,
      // and a field the app draws holds what the app writes there.
      if (!backupShaped(parsed)) throw new Error('not a log file')
      check = await verifyChain(parsed)
    } catch (err) {
      tell(t('restoreBackup'), t('restoreBad', { err: err.message }))
      return
    }
    const entries = t(parsed.length === 1 ? 'entryOne' : 'entryMany')
    const msg = check.ok
      ? t('restoreOk', { n: parsed.length, entries })
      : t(check.fork ? 'restoreSplit' : 'restoreBroken', { n: parsed.length, entries, at: check.at })
    if (!(await askConfirm(t('restoreBackup'), msg, t('restoreGoOn'), !check.ok))) return
    try {
      await chainWrite(async () => {
        await store.replaceAll(parsed)
        LOG = await store.readAll().catch(() => [...parsed].sort(store.newestFirst))
      })
    } catch {
      tell(t('restoreBackup'), t('restoreFailed')) // nothing wrong with his file
      return
    }
    // The file he picked holds every row now on the phone, so it is his last
    // backup, dated by its newest seal: it was made then or after, never
    // before. Without this a phone restored from a backup said it had none.
    const newest = new Date(parsed.map((e) => String(e.loggedAt ?? '')).sort().pop())
    await backedUp(parsed.length, isNaN(newest) ? undefined : newest.toISOString()).catch(() => {})
    // Written. Whatever happens while repainting, the restore is done, and
    // the member is not told the file couldn't be read.
    logChanged()
    try { paintEntries() } catch (err) { console.warn('restore paint', err) }
  })
  input.click()
}

/* ============================ filings ============================ */

let INDEX, FUNDS, RADAR = null, DATA_VERSION = ''
const LOCAL_KEY = 'ledger.local.v1'
// What shows until he says which local is his: the district council, which
// every local here belongs to. No local is anybody's default.
const COUNCIL = 'district-council'
// The local picked on the Local tab, the moment it is picked (its file may
// still be loading), and how Erase puts it back to none.
let pickedSlug = null
// Its number. The district council has none, and no fund of its own.
const pickedDesig = () => INDEX?.locals?.find((l) => String(l.slug) === String(pickedSlug))?.desig
let resetLocalPick = async () => {}
// The list of locals, and the question that opens it by itself: the first time
// he opens Local, Pension or Radar, once per launch, until he has answered.
let pickLocal = () => {}
let askLocal = () => {}
let hasLocal = () => false

async function initFilings() {
  // index.json is small and always fetched fresh; its build timestamp then acts
  // as the cache key for everything else. Without this a phone happily serves
  // last week's copy, which would quietly break the notices channel — a notice
  // nobody receives is worse than no notice at all.
  INDEX = await fetch('./data/index.json', { cache: 'no-store' }).then((r) => r.json())
  const v = encodeURIComponent(INDEX.generated)
  const load = (name) => fetch(`./data/${name}.json?v=${v}`).then((r) => r.json()).catch(() => null)

  ;[FUNDS, CONTRACT, PREVAILING, RADAR] = await Promise.all([
    load('funds'), load('contract'), load('prevailing'), load('radar'),
  ])
  DATA_VERSION = v
  // The agreement already says what a laborer makes. Nobody should have to type
  // it in — prefill the scale rate and let anyone whose classification pays a
  // premium correct it once.
  const rateField = $('#fRate')
  if (!OWN() && !rateField.value && CONTRACT?.wages?.baseRate) {
    rateField.value = CONTRACT.wages.baseRate.toFixed(2)
    rateField.placeholder = CONTRACT.wages.baseRate.toFixed(2)
    rateField.dataset.numPh = '1' // a number, drawn in the number face
  }
  paintHours() // contract-driven overtime tiers are only known now

  const choices = INDEX.locals.filter((l) => l.role !== 'dissolved')
  // The local he picked: the Local, Pension and Radar tabs all follow it, on
  // every launch. A saved pick that is no longer offered counts as none.
  const saved = localStorage.getItem(LOCAL_KEY)
  let answered = choices.some((l) => String(l.slug) === saved)
  let asked = false
  let current = answered ? saved : COUNCIL
  const setLabel = () => {
    const c = answered && choices.find((l) => String(l.slug) === current)
    $('#localPickLabel').textContent = c ? c.label : t('pickLocal')
    if (!OWN()) paintPlanYear() // the hours card follows the pick too
  }
  hasLocal = () => answered
  pickLocal = () => {
    // A local that stopped filing says when, not a membership from 20 years ago.
    openSheet(t(answered ? 'whichLocal' : 'yourLocalQ'), choices.map((l) => ({
      label: l.label,
      sub: `${l.city ?? ''}${l.stale ? ` · ${t('lastFiled', { y: l.latestYear })}`
        : l.members ? ` · ${t('membersSuffix', { n: num(l.members) })}` : ''}`,
      slug: String(l.slug), on: answered && String(l.slug) === current,
    })), (r) => {
      current = r.slug
      answered = true
      // Remembered the moment he taps it, signal or not: he is asked once. The
      // district council is an answer too.
      try { localStorage.setItem(LOCAL_KEY, current) } catch {}
      followPick().catch(() => {})
    })
  }
  // The hours card, the fund and the radar follow the pick at once. Its figures
  // may have to wait: the ones he never opened are not on the phone without
  // signal, and then the Local tab says so and can be asked again.
  const followPick = async () => {
    const slug = pickedSlug = current
    setLabel()
    const figures = renderLocal(slug).catch(() => { if (pickedSlug === slug) localFailed(() => followPick().catch(() => {})) })
    if (!FUNDS) await figures // no fund can be drawn: the start says so and offers another try
    renderFund()
    if (!$('#view-radar').hidden) paintRadar()
    await figures
  }
  $('#localPick').onclick = () => pickLocal()
  askLocal = () => {
    if (answered || asked) return
    asked = true
    pickLocal()
  }
  // Erase everything forgets the pick on the screen too, not just in storage.
  resetLocalPick = async () => {
    current = COUNCIL
    answered = asked = false
    await followPick()
  }
  await followPick()
  // He was quicker than the filings: the tab is open, so the question is due.
  if (['local', 'fund', 'radar'].some((v) => !$(`#view-${v}`).hidden)) askLocal()
}

// A page of filings that did not arrive says so and can be asked for again. It
// used to say "Loading…" for as long as the app was open.
function localFailed(again) {
  const body = $('#localBody')
  body.innerHTML = `<p class="loading">${esc(t('localFailed'))} <button type="button" class="linky">${esc(t('tryAgain'))}</button></p>`
  $('button', body).addEventListener('click', () => { body.innerHTML = `<p class="loading">${esc(t('loading'))}</p>`; again() })
}

async function renderLocal(slug) {
  const body = $('#localBody')
  body.innerHTML = `<p class="loading">${esc(t('loading'))}</p>`
  const L = await fetch(`./data/locals/${slug}.json`).then((r) => r.json())
  if (slug !== pickedSlug) return // he picked another one while this was on its way
  const y = L.years[0]
  const peers = INDEX.peers
  const rank = (k) => {
    const me = peers.find((p) => p.desig === L.desig)
    if (!me || me[k] == null) return null
    const s = peers.filter((p) => p[k] != null).sort((a, b) => b[k] - a[k])
    return { at: s.findIndex((p) => p.desig === L.desig) + 1, of: s.length }
  }
  // Where this local stands among the others, in words and as a strip with
  // one tick per local, his own filled. Sorted high to low, as rank() is.
  const rk = (r) => r ? `${t('rankOf', { at: ord(r.at), of: r.of })}<span class="ticks" aria-hidden="true">${
    Array.from({ length: r.of }, (_, i) => `<i${i + 1 === r.at ? ' class="me"' : ''}></i>`).join('')}</span>` : ''
  // Stale: no filing in years (ingest's peers.mjs). Its figures are that
  // year's, and it is in no rank.
  const stale = L.stale === true
  // Each figure's inputs, so the source note's promise holds for the cards.
  // Behind a row named by the note's own first words.
  const [howK, howBody] = (() => {
    const s = t('statsNote', { dues: usd(y.spend?.dues), m: num(y.members), a: usd(y.assets), p: usd(y.payroll), o: usd(y.operatingSpend) })
    const i = s.indexOf(': ')
    return i < 0 ? ['', s] : [s.slice(0, i), cap(s.slice(i + 2))]
  })()
  const how = y.spend?.dues != null && y.operatingSpend != null && y.payroll != null
    ? `<details class="more"><summary>${howK}</summary><p>${howBody}</p></details>` : ''
  const fact = (k, v, r) => `<div class="fact"><div class="fact-k"><span class="k">${k}</span>${r ? `<span class="r">${r}</span>` : ''}</div><div class="fact-v">${v}</div></div>`

  body.innerHTML = ''
  body.append(el(`<section class="sec">
    <p class="lede">${hasLocal() ? '' : `${esc(t('councilFirst'))} `}${t(stale ? 'localLedeStale' : 'localLede', { city: esc(L.city ?? ''), n: num(y.members), y: y.year })}</p>
    <div class="card facts">
      ${fact(t('kMembers'), num(y.members), t('kYearsOnFile', { n: L.years.length }))}
      ${fact(t('kDuesIn'), usd(y.duesPerMember), rk(rank('duesPerMember')))}
      ${fact(t('kTreasury'), usd(y.assetsPerMember), rk(rank('assetsPerMember')))}
      ${fact(t('kPayrollShare'), pct(y.payrollShareOperating), t('kOfSpent'))}
    </div>
    ${how}
  </section>`))

  // The comparison with the other locals comes second: a figure means
  // nothing alone.
  if (peers.length > 1) { const sec = peerSection(L, peers); body.append(sec); wirePeers(sec) }
  if (y.spend) body.append(spendSection(L, y))
  if (L.people.length) body.append(peopleSection(L, y))
  // Reference material, not headline — it earns a place, at the bottom.
  if (CONTRACT?.scope) body.append(scopeSection())
  // The strongest thing this page can do is refuse to be the only source. Every
  // figure above comes from one filing, and the government publishes its own
  // view of that exact filing — so link straight to it and invite the check.
  body.append(el(`<div class="foot">
    ${linkHtml(`https://olmsapps.dol.gov/olpdr/visualization.jsp?rptId=${encodeURIComponent(y.rptId)}`, `
      <span class="verify-k">${t('checkYourself')}</span>
      <span class="verify-v">${t('dolCharts')}</span>`, 'verify')}
    <p>${t('sourceNote', { id: y.rptId, label: esc(L.label), y: y.year })}</p>
    <p>${t('generatedOn', { d: new Date(INDEX.generated).toLocaleDateString(LOC(), inZone()) })}</p>
  </div>`))
}

// Locals abbreviate titles differently year to year — "PRESIDENT/BUSINESS MGR"
// one year, "PRESIDENT/BUSINESS MANAGE" the next. Without this, every such year
// reads as a role change and the highlighting becomes meaningless.
const TITLE_ABBR = [
  [/\bMGR\b|\bMANAGE\b|\bMNGR\b/g, 'MANAGER'],
  [/\bSEC\b|\bSECY\b|\bSECR\b/g, 'SECRETARY'],
  [/\bTREAS\b|\bTRES\b/g, 'TREASURER'],
  [/\bVP\b/g, 'VICE PRESIDENT'],
  [/\bPRES\b/g, 'PRESIDENT'],
  [/\bREP\b|\bREPRESENTATIVE\b/g, 'REP'],
  [/\bEXEC\b/g, 'EXECUTIVE'],
  [/\bBD\b/g, 'BOARD'],
]
function normTitle(t) {
  let s = String(t ?? '').toUpperCase().replace(/[^A-Z ]+/g, ' ')
  for (const [re, to] of TITLE_ABBR) s = s.replace(re, to)
  return s.split(/\s+/).filter(Boolean).sort().join(' ')
}

// Pay without the expenses paid back for cars, travel and meals (the form's
// Column F). Data built before `pay` existed carries both parts of it.
const payOf = (p) => p.pay ?? p.total - (p.officialBusiness ?? 0)

// Describe the shape of a career instead of printing a year-over-year percentage.
// A jump from $7,573 to $134,450 is not a 1,675% raise — it is an unpaid officer
// seat becoming a full-time job, and the percentage actively hides that.
function arcOf(h) {
  if (h.length < 2) return t('arcOneYear')
  const chron = [...h].reverse()
  const now = chron.at(-1)
  const PAID = 25000 // below this it is a stipend for showing up to meetings

  const firstPaid = chron.find((r) => payOf(r) >= PAID)
  const volunteerYears = firstPaid ? chron.filter((r) => r.year < firstPaid.year) : chron
  const vMax = Math.max(0, ...volunteerYears.map(payOf))

  const bits = [t('arcYears', { n: chron.length, a: chron[0].year, b: now.year })]

  if (volunteerYears.length >= 2) {
    bits.push(t('arcVolunteer', {
      n: volunteerYears.length, a: volunteerYears[0].year, b: volunteerYears.at(-1).year,
      cap: vMax ? t('arcNeverAbove', { v: usd(vMax) }) : t('arcUnpaid'),
    }))
  }
  if (firstPaid) {
    bits.push(t('arcFirstPaid', { y: firstPaid.year, role: esc(firstPaid.roles.map((r) => r.title).filter(Boolean).join(' + ')) }))
    const since = now.year - firstPaid.year
    // Only while still on a salary: a staff job years ago and a stipend today
    // are not one pay path.
    if (since >= 1 && payOf(firstPaid) > 0 && payOf(now) >= PAID) {
      bits.push(t('arcSince', { from: usd(payOf(firstPaid)), to: usd(payOf(now)), n: since, s: since === 1 ? '' : 's' }))
    }
  }
  bits.push(t('arcWeigh'))
  return bits.join(' ')
}

// Pay, with each person's full history one tap away. A single year's salary is
// how people reach confident wrong conclusions; the trend is the real story.
function peopleSection(L, y) {
  const now = L.people.filter((p) => p.year === y.year).sort((a, b) => payOf(b) - payOf(a))
  const top = Math.max(...now.map(payOf), 1)
  const payroll = y.payroll ?? now.reduce((s, p) => s + payOf(p), 0)

  const historyFor = (key) => L.people.filter((p) => p.key === key).sort((a, b) => b.year - a.year)

  return el(`<section class="sec">
    <h2>${t('whoRuns')}</h2>
    <p class="lede q">${t('whoRunsLede')}</p>
    <div class="card">
      ${now.map((p) => {
        const h = historyFor(p.key)
        const first = h.at(-1), span = h.length
        const growth = first && first.total > 0 && span > 1
          ? Math.round(((p.total - first.total) / first.total) * 100) : null
        return `<details class="person">
          <summary>
            <div class="p-who">
              <div class="p-nm">${esc(p.name)}${p.dualRole ? `<span class="pill n">${t('bothTag')}</span>` : ''}</div>
              <div class="p-rl">${esc(p.roles.map((r) => r.title).filter(Boolean).join(' + ')).replaceAll('/', '/<wbr>')}</div>
              <div class="p-bar" style="width:${Math.max(3, (payOf(p) / top) * 100)}%"></div>
            </div>
            <div class="p-amt">${usd(payOf(p))}</div>
            <div class="p-chev"></div>
          </summary>
          <div class="p-detail">
            <table>
              <tbody>${h.map((row, i) => {
                const title = row.roles.map((r) => r.title).filter(Boolean).join(' + ') || '—'
                const prevTitle = h[i + 1]?.roles.map((r) => r.title).filter(Boolean).join(' + ')
                // The same job spelled another way ("MGR", "MANAGE") is not
                // a change of job.
                const changed = prevTitle && normTitle(prevTitle) !== normTitle(title)
                return `<tr${changed ? ' class="p-turn"' : ''}>
                  <td class="p-yr">${row.year}</td>
                  <td class="p-role">${esc(title).replaceAll('/', '/<wbr>')}</td>
                  <td class="n">${payOf(row) ? usd(payOf(row)) : '—'}</td>
                </tr>`
              }).join('')}</tbody>
            </table>
            ${h.some((row, i) => {
              const ti = row.roles.map((r) => r.title).filter(Boolean).join(' + ')
              const pt = h[i + 1]?.roles.map((r) => r.title).filter(Boolean).join(' + ')
              return pt && normTitle(pt) !== normTitle(ti)
            }) ? `<p class="p-key"><i></i>${t('turnKey')}</p>` : ''}
            <p class="p-sum">${arcOf(h)}</p>
            ${p.officialBusiness > 0 ? `<p class="p-sum">${t('payExpenses', { v: usd(p.officialBusiness), y: p.year })}</p>` : ''}
          </div>
        </details>`
      }).join('')}
    </div>
    <p class="note">${t('payrollTotal', { v: usd(payroll), pct: y.payrollShareOperating ?? '—', d: usd(y.operatingSpend), y: y.year })}
      ${y.staffUnder10k > 0 ? t('payrollSmall', { v: usd(y.staffUnder10k) }) : ''}
      ${y.expensesPaidBack > 0 ? t('payrollExpenses', { v: usd(y.expensesPaidBack) }) : ''}</p>
  </section>`)
}

// Jurisdiction gets argued on the ground by people who have not read the book.
// Naming the work the agreement actually covers is cheap to publish and hard to
// argue with once a laborer has it in his pocket.
function scopeSection() {
  const s = CONTRACT.scope
  return el(`<section class="sec">
    <h2>${t('ourWork')}</h2>
    <p class="lede q">${esc(pick(s, 'body'))}</p>
    <details class="card pad scope">
      <summary><span class="f-t">${esc(pick(s, 'title'))} <cite>${esc(CONTRACT.name.split('—')[0].trim())} ${esc(s.cite)}</cite></span></summary>
      <ul>${pick(s, 'covers').map((c) => `<li>${esc(c)}</li>`).join('')}</ul>
      <p class="note">${esc(pick(s, 'note'))}</p>
    </details>
  </section>`)
}

// "What am I paying for" — the question the headline totals never answer.
// Investment purchases are excluded: moving money between the local's own
// accounts is not spending, and leaving it in makes every other slice look tiny.
// So is money that only passes through. The rows are the categories ingest
// sums into operatingSpend (metrics.mjs), so they add up to it.
function spendSection(L, y) {
  const s = y.spend
  // Reports before 2004 had no categories by purpose, only lines like
  // professional fees; shown by those, they still add up. Their officer and
  // staff lines are take-home pay, so the taxes withheld from it get a line,
  // or those two fall short of the payroll in the section below.
  const old = y.oldForm ?? s.representational == null
  const rows = (old ? [
    [t('spOfficers'), s.to_officers, ''],
    [t('spStaff'), s.to_employees, ''],
    [t('spWithheld'), s.withheld, t('spWithheldSub')],
    [t('spOffice'), s.off_admin_expense, ''],
    [t('spProFees'), s.pro_fees, t('spProFeesSub')],
    [t('spEdu'), s.edu_pub_expense, ''],
    [t('spOther'), s.other_disbursements, ''],
  ] : [
    [t('spRep'), s.representational, t('spRepSub')],
    [t('spRunning'), s.union_administration, t('spRunningSub')],
    [t('spOverhead'), s.general_overhead, t('spOverheadSub')],
    [t('spPolitics'), s.political, ''],
  ]).concat([
    [t('spBenefits'), s.benefits, t('spBenefitsSub')],
    [t('spGifts'), s.contributions, t('spGiftsSub')],
    [t('spPerCapita'), s.per_capita_tax, t('spPerCapitaSub')],
    [t('spStrike'), s.strike_benefits, t('spStrikeSub')],
    [t('spFees'), s.fees_paid, t('spFeesSub')],
    [t('spSupplies'), s.supplies_bought, t('spSuppliesSub')],
    [t('spTaxes'), s.direct_taxes, ''],
  ]).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1])

  const operating = y.operatingSpend ?? rows.reduce((t, [, v]) => t + v, 0)
  const per = y.operatingPerWorking
  const w = y.working
  const rest = w && y.members > w ? t('moneyNoteRest', { o: num(y.members - w) }) : ''
  const appr = y.memberClasses?.apprentice ? t('moneyNoteAppr', { p: num(y.memberClasses.apprentice) }) : ''
  // Never "$0 per member" for a report that had no representation line.
  const rep = s.representational > 0
    ? w ? t('moneyRep', { v: usd(y.representationalPerWorking) }) : t('moneyRepAll', { v: usd(y.representationalPerMember) })
    : ''

  return el(`<section class="sec">
    <h2>${t('moneyGoes')}</h2>
    <p class="lede">${t('moneyLede', { y: y.year, total: usd(operating), per: per != null ? t('moneyPer', { v: usd(per) }) : '', inv: usd(s.investments) })}
      ${y.passedThrough > 0 ? t('moneyPass', { v: usd(y.passedThrough) }) : ''}</p>
    <div class="card">
      ${rows.map(([label, v, note]) => `<div class="spend-row">
        <div class="spend-top">
          <span class="spend-label">${esc(label)}</span>
          <span class="spend-amt">${usd(v)}</span>
          <span class="spend-pct">${(v / operating * 100).toFixed(1)}%</span>
        </div>
        <div class="spend-bar"><i style="width:${(v / rows[0][1] * 100).toFixed(1)}%"></i></div>
        ${note ? `<div class="spend-note">${esc(note)}</div>` : ''}
      </div>`).join('')}
    </div>
    <p class="note">${w ? t('moneyNote', { w: num(w), appr, m: num(y.members), rest }) : ''}
      ${rep}${old ? ` ${t('moneyOldForm')}` : ''}</p>
  </section>`)
}

function lineageSection(L) {
  return el(`<section class="sec">
    <h2>Where the leadership came from</h2>
    <p class="lede">People on this payroll who were first paid by a different local. After a
      merger the financials read as one continuous organization — this is the part they hide.</p>
    <div class="card scroll"><table>
      <thead><tr><th>Name</th><th>Now</th><th class="n">Started at</th><th class="n">Year</th></tr></thead>
      <tbody>${L.lineage.map((p) => `<tr>
        <td>${esc(p.name)}</td><td>${esc(p.currentTitle || '—')}</td>
        <td class="n">Local ${p.cameFrom}</td><td class="n">${p.firstPaidYear}</td>
      </tr>`).join('')}</tbody>
    </table></div>
    <p class="note">Matched on surname and first initial across every filing since 1999.
      Members who were never on a payroll don't appear — this is officers and staff only.</p>
  </section>`)
}

// One figure at a time, ranked, so the local's name and its number both fit a
// phone and nothing scrolls sideways. All four figures are drawn; the buttons
// choose which list shows. Every local's member count rides under its name.
function peerSection(L, peers) {
  const cols = [
    ['duesPerMember', t('tInPer'), usd],
    ['assetsPerMember', t('tTreasPer'), usd],
    ['topPayWithoutExpenses', t('tTopPaid'), usdK],
    ['payrollShareOperating', t('tPayroll'), pct],
  ]
  // The year most of the reports cover; a row from another year says so.
  const yrs = peers.map((p) => p.year)
  const common = yrs.reduce((best, y) => (yrs.filter((x) => x === y).length > yrs.filter((x) => x === best).length ? y : best), yrs[0])
  const list = ([k, , fmt], i) => {
    const rows = [...peers].sort((a, b) => (b[k] ?? 0) - (a[k] ?? 0))
    const top = Math.max(...rows.map((p) => p[k] ?? 0), 1)
    return `<div class="card rank-list" data-k="${k}"${i ? ' hidden' : ''}>${rows.map((p, n) => `<div class="rank-row${p.desig === L.desig ? ' me' : ''}" data-d="${p.desig}">
        <span class="rank-n">${n + 1}</span>
        <span class="rank-who"><span class="nm">${p.desig}${p.city ? ' · ' + esc(p.city) : ''}${p.year && p.year !== common ? ` <span class="ref">${esc(t('peerReportYear', { y: p.year }))}</span>` : ''}</span>
          <span class="rank-bar"><i style="width:${Math.max(2, ((p[k] ?? 0) / top) * 100).toFixed(1)}%"></i></span></span>
        <span class="rank-v">${fmt(p[k])}<span class="ref">${t('membersSuffix', { n: num(p.members) })}</span></span>
      </div>`).join('')}</div>`
  }
  return el(`<section class="sec peers">
    <h2>${t('againstCouncil')}</h2>
    <p class="lede q">${t('againstLede')}</p>
    <div class="seg" role="group">${cols.map(([k, label], i) =>
      `<button type="button" data-k="${k}" class="${i ? '' : 'on'}" aria-pressed="${!i}">${label}</button>`).join('')}</div>
    ${cols.map(list).join('')}
  </section>`)
}

// The buttons over the ranked lists: one list shows at a time.
function wirePeers(sec) {
  $$('.seg button', sec).forEach((b) => b.addEventListener('click', () => {
    $$('.seg button', sec).forEach((x) => {
      x.classList.toggle('on', x === b)
      x.setAttribute('aria-pressed', String(x === b))
    })
    $$('.rank-list', sec).forEach((l) => { l.hidden = l.dataset.k !== b.dataset.k })
  }))
}

function timelineSection(L) {
  const fmt = (d, ap) => {
    const dt = new Date(d + 'T00:00:00')
    const s = dt.toLocaleDateString(LOC(), { month: 'long', year: 'numeric', day: ap ? undefined : 'numeric' })
    return ap ? '~' + s : s
  }
  return el(`<section class="sec">
    <h2>What has actually happened here</h2>
    <p class="lede">Mergers, trusteeships, audits, elections. None of it is in the financial
      filings and none of it is on the local's website.</p>
    <div class="card pad"><ul class="tl">${L.events.map((e) => `<li>
      <div class="when">${fmt(e.date, e.approximate)}${e.unverified ? ' · <span class="pill n">unverified</span>' : ''}</div>
      <div class="what">${esc(e.title)}</div>
      <div class="body">${esc(e.body)}</div>
      ${linkHtml(e.source, 'Source document →')}
    </li>`).join('')}</ul></div>
  </section>`)
}

/* ============================ fund view ============================ */

// What a contractor pays into a fund for each hour worked, from the District
// Council's allocation letters as the agreement data carries them, dated from
// the day they took effect. funds.json has a rate typed in by hand, and it sat
// at the 2024 figure for a year after the letters moved it; it is used only
// when the agreement's is missing.
function contributionRate(fund) {
  const group = CONTRACT?.wages?.allocations?.[/fox valley/i.test(fund.name ?? '') ? 'fox-valley' : 'westchester']
  const rate = group?.[fund.type === 'multiemployer-db' ? 'pension' : 'welfare']
  if (typeof rate === 'number') return { rate, from: CONTRACT.wages.effective ?? null }
  return { rate: fund.contributionRatePerHour ?? 0, from: fund.contributionRateFrom ?? null }
}

// The day a plan year's assets were counted. Fox Valley's and Westchester's
// plan years run June 1 to May 31, so plan year 2025 ends May 31, 2026.
function planYearEnd(fund, y) {
  const ends = fund.planYearEnds ?? '05-31'
  return `${ends === '12-31' ? y : y + 1}-${ends}`
}

const planYearText = (y) => `<span class="whole">${t('planYearOf', { a: y, b: String(y + 1).slice(2) })}</span>`  // never split at the dash

// Fifteen June 1sts as two lines: the official figure lit, market value
// behind it. Every point is the notice's own number; the table under it
// still prints them all.
function fundedChart(hist) {
  if (!hist || hist.length < 3) return ''
  const W = 340, H = 170, L = 34, R = 42, T = 14, B = 26
  const vals = hist.flatMap((h) => [h.official, h.market])
  const lo = Math.floor((Math.min(...vals) - 3) / 10) * 10, hi = Math.ceil((Math.max(...vals) + 2) / 10) * 10
  const x = (i) => L + (i / (hist.length - 1)) * (W - L - R)
  const y = (v) => T + (1 - (v - lo) / (hi - lo)) * (H - T - B)
  const line = (k) => hist.map((h, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(h[k]).toFixed(1)}`).join(' ')
  const last = hist.at(-1), n = hist.length - 1
  // Two labels at the right edge never sit on top of each other.
  let yo = y(last.official), ym = y(last.market)
  if (Math.abs(yo - ym) < 15) { const mid = (yo + ym) / 2; const up = yo < ym ? -1 : 1; yo = mid + up * 7.5; ym = mid - up * 7.5 }
  const grid = []
  for (let v = lo; v <= hi; v += 10) grid.push(`<line class="fc-grid" x1="${L}" x2="${W - R}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}"/><text class="fc-ax" x="${L - 6}" y="${(y(v) + 4).toFixed(1)}" text-anchor="end">${v}%</text>`)
  const years = [0, Math.round(n / 2), n].map((i) => `<text class="fc-ax" x="${x(i).toFixed(1)}" y="${H - 6}" text-anchor="middle">${esc(hist[i].date.slice(0, 4))}</text>`)
  const lastYear = last.date.slice(0, 4), prelim = last.preliminary ? ` ${t('prelim')}` : ''
  return `<div class="card fchart"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(t('fundedYears'))}: ${esc(t('tOfficial'))} ${hist[0].official}% ${esc(hist[0].date.slice(0, 4))}, ${last.official}% ${esc(lastYear)}${esc(prelim)}">
    ${grid.join('')}${years.join('')}
    <path class="fc-market" d="${line('market')}"/>
    <path class="fc-official" d="${line('official')}"/>
    <circle class="fc-dot m" cx="${x(n).toFixed(1)}" cy="${y(last.market).toFixed(1)}" r="3.5"/>
    <circle class="fc-dot o" cx="${x(n).toFixed(1)}" cy="${y(last.official).toFixed(1)}" r="4"/>
    <text class="fc-end m" x="${(x(n) + 8).toFixed(1)}" y="${(ym + 4).toFixed(1)}">${last.market}%</text>
    <text class="fc-end o" x="${(x(n) + 8).toFixed(1)}" y="${(yo + 4).toFixed(1)}">${last.official}%</text>
  </svg>
  <p class="fc-key"><span class="o"><i></i>${esc(t('tOfficial'))}</span><span class="m"><i></i>${esc(t('tMarket'))}</span>${last.preliminary ? `<span class="pk">${esc(lastYear)} · ${esc(t('prelim'))}</span>` : ''}</p></div>`
}

function renderFund() {
  const body = $('#fundBody')
  const desig = pickedDesig()
  // No local yet, or the district council: there is no fund to show.
  if (desig == null) {
    const head = $('#view-fund .vhead')
    $('h1', head).textContent = t('pensionTitle')
    $('.eyebrow', head).textContent = t('pensionEyebrow')
    body.innerHTML = `<p class="lede">${esc(t('fundPick'))}</p>
      <button type="button" class="primary" id="fundPickBtn">${esc(t('pickLocal'))}</button>`
    $('#fundPickBtn').addEventListener('click', () => pickLocal())
    return
  }
  const fund = Object.values(FUNDS.funds).find((f) => f.servesLocals?.includes(desig))
  if (!fund) {
    const head = $('#view-fund .vhead')
    $('h1', head).textContent = t('pensionTitle')
    $('.eyebrow', head).textContent = `Local ${desig} · ${t('pensionEyebrow')}`
    body.innerHTML = `<p class="lede">${t('westchesterLede', { d: desig })}</p>
      <p class="note">${t('westchesterNote')}</p>`
    return
  }

  const a = fund.actuarial?.at(-1)
  const s = fund.series.at(-1)
  // The funding notice brings the funded percentage months before the Form
  // 5500 brings the Schedule MB detail, so the newest year can be missing the
  // cushion and the audit. Those cards show the newest year that has them,
  // and say which year — a number without its date is how the meeting-hall
  // version and the filed version end up arguing.
  const mb = fund.actuarial?.findLast((x) => x.creditBalance != null)
  const aud = fund.actuarial?.findLast((x) => x.auditorOpinion)
  const facts = fund.memberFacts ?? []

  // Name the fund in the heading rather than burying it in a paragraph. Fox
  // Valley covers 582 and 1035; every other local reports to Westchester, and
  // someone switching locals has to see which fund they are looking at.
  const head = $('#view-fund .vhead')
  $('h1', head).textContent = fund.name.replace('Fox Valley & Vicinity', 'Fox Valley')
  $('.eyebrow', head).textContent = `Local ${desig} · ${t('pensionEyebrow')}`

  // The answer first. "Is my pension OK?" is the zone, in plain words and
  // large, then what it rests on: each figure with its plain line under its
  // name and its date or source quiet after that. Green only for the green
  // zone; any other zone is said in the fund's own words, in the neutral ink.
  const green = a?.zoneCode === 'N'
  const fact = (k, v, r, ref, word = false) => `<div class="fact"><div class="fact-k"><span class="k">${k}</span>${r ? `<span class="r">${r}</span>` : ''}${ref ? `<span class="ref">${ref}</span>` : ''}</div><div class="fact-v${word ? ' word' : ''}">${v}</div></div>`
  body.innerHTML = ''
  body.append(el(`<section class="sec">
    ${fund.inferred ? `<p class="caveat">${t('inferredWarn', { d: desig })}</p>` : ''}
    <div class="card">
    <div class="verdict">
      ${a ? `<svg class="gauge" viewBox="0 0 120 120" role="img" aria-label="${esc(t('funded'))} ${a.fundedPercentage}%">
        <circle class="g-track" cx="60" cy="60" r="50"/>
        <circle class="g-arc${green ? ' g' : ''}" cx="60" cy="60" r="50" transform="rotate(-90 60 60)" stroke-dasharray="${(Math.max(0, Math.min(100, a.fundedPercentage)) / 100 * 314.16).toFixed(1)} 314.16"/>
        <text class="g-num" x="60" y="62" text-anchor="middle">${a.fundedPercentage}%</text>
        <text class="g-k" x="60" y="80" text-anchor="middle">${esc(t('funded'))}</text>
      </svg>` : ''}
      <div class="verdict-txt">
        <div class="verdict-v${green ? ' g' : ''}">${green ? '<i class="vk" aria-hidden="true"></i>' : ''}${green ? t('greenZone') : esc(a?.zoneLabel ?? '—')}</div>
        <p class="verdict-s">${t('funded')} <b>${a ? a.fundedPercentage + '%' : '—'}</b>
          <span class="ref">${a?.valuationDate ? esc(fmtFiled(a.valuationDate)) : ''}</span></p>
      </div>
    </div>
    <div class="facts">
      ${fact(t('fundAssets'), usdK(s.assets),
        t('forPeople', { n: num(s.participants), y: `<span class="ref">${esc(fmtFiled(planYearEnd(fund, s.planYear)))}${s.preliminary ? ` · ${t('prelim')}` : ''}</span>` }))}
      ${mb ? fact(t('cushion'), usdK(mb.creditBalance), t('noDeficiency'), planYearText(mb.planYear)) : ''}
      ${aud ? fact(t('auditK'), aud.auditorOpinion === 'unmodified' ? t('auditClean') : esc(aud.auditorOpinion), '',
        `${esc(fund.auditor ?? '')} · ${planYearText(aud.planYear)}`, true) : ''}
    </div>
    </div>
    <p class="note">${t(s.source === 'notice' ? 'pensionLedeNotice' : 'pensionLede', {
      name: esc(fund.name),
      serves: fund.confirmedLocals ? t('servesLocals', { a: fund.confirmedLocals[0], b: fund.confirmedLocals[1] }) : '',
    })}${s.source === 'notice' && (mb || aud) ? ` ${t('pensionLede5500')}` : ''}</p>
  </section>`))

  // What a member can do with it comes next: the questions worth asking,
  // pulled out where they can be found, then each fact as a row that opens.
  // The title is the answer; the paragraph behind it is the proof. Nothing is
  // left out, and each question still closes the fact it belongs to. The
  // first fact is open: its title alone alarms, and the sentence that calms
  // it is in its paragraph. Plain card ground: a fact is not a warning.
  const asks = facts.filter((f) => f.ask)
  if (facts.length) body.append(el(`<section class="sec">
    <h2>${t('meansForYou')}</h2>
    <p class="lede q">${t('meansLede')}</p>
    ${asks.length ? `<div class="card asks">
      <h3>${t('askOffice').replace(/<\/?b>/g, '')}</h3>
      <ol>${asks.map((f) => `<li>${esc(pick(f, 'ask'))}</li>`).join('')}</ol>
    </div>` : ''}
    <div class="card">${facts.map((f, i) => `<details class="fold"${i ? '' : ' open'}>
      <summary><span class="f-t">${esc(pick(f, 'title'))}</span></summary>
      <div class="fold-body">
        <p>${pick(f, 'body')}</p>
        ${f.ask ? `<p class="ask">${t('askOffice')} ${esc(pick(f, 'ask'))}</p>` : ''}
      </div>
    </details>`).join('')}</div>
  </section>`))

  // Where the fund stood every June 1, both ways, as its own notice prints
  // it. Someone will always quote a funded percentage from a podium; this is
  // what lets a member check which column and which year it came from. The
  // newest five show; the rest are one tap away.
  const hist = fund.fundedHistory?.years
  const SHOWN = 5
  if (hist?.length) {
    const sec = el(`<section class="sec">
    <h2>${t('fundedYears')}</h2>
    <p class="lede q">${t('fundedYearsLede', { n: hist.length })}</p>
    ${fundedChart(hist)}
    <div class="card"><table class="${hist.length > SHOWN ? 'closed' : ''}">
      <thead><tr><th>${t('tJune1')}</th><th class="n">${t('tOfficial')}</th><th class="n">${t('tMarket')}</th></tr></thead>
      <tbody>${hist.slice().reverse().map((h, i) => `<tr${i >= SHOWN ? ' class="extra"' : ''}>
        <td>${esc(h.date.slice(0, 4))}${h.preliminary ? ` <span class="pill n">${t('prelim')}</span>` : ''}</td>
        <td class="n">${h.official}%</td>
        <td class="n">${h.market}%</td>
      </tr>`).join('')}</tbody>
    </table>${hist.length > SHOWN ? `<button type="button" class="t-more">${esc(t('showAllYears', { n: hist.length }))}</button>` : ''}</div>
    <p class="note">${t('fundedYearsNote')}</p>
    ${linkHtml(fund.fundedHistory.source, t('readNotice'), 'line-btn')}
  </section>`)
    $('.t-more', sec)?.addEventListener('click', (e) => { $('table', sec).classList.remove('closed'); e.target.remove() })
    body.append(sec)
  }

  // The plain name of each number is the loud part. The schedule and line it
  // sits on in the filing is its reference: under the name, quiet.
  body.append(el(`<section class="sec">
    <h2>${t('alarmingTitle')}</h2>
    <p class="lede q">${t('alarmingLede')}</p>
    <div class="card">${Object.values(FUNDS.explainers).map((x) => {
      const { plain, ref } = splitRef(pick(x, 'label'))
      return `<details class="fold ex">
      <summary><span class="f-t">${esc(plain)}${ref ? `<span class="ref">${esc(ref)}</span>` : ''}
        ${x.lookScary ? `<span class="pill r">${t('looksScary')}</span>` : `<span class="pill g">${t('theRealOne')}</span>`}</span></summary>
      <div class="fold-body why"><p>${esc(pick(x, 'plain'))}</p>${x.proof ? `<p class="proof">${esc(pick(x, 'proof'))}</p>` : ''}</div>
    </details>`
    }).join('')}</div>
  </section>`))

  // Both district council pension funds are green zone, but they are not in the
  // same shape, and a member is entitled to see their own fund next to the one
  // covering everybody else — same rule as the officer pay table.
  const others = Object.values(FUNDS.funds)
    .filter((f) => f.type === 'multiemployer-db' && f !== fund && f.actuarial?.length)
  // Fund assets here are the same figure as the card above — what the assets
  // were worth at the end of the plan year. (This table used to show the
  // actuarial value under the same heading, so one fund had two "assets".)
  const pair = [fund, ...others]
  const sameDay = (list) => new Set(list).size === 1 ? esc(fmtFiled(list[0])) : t('eachLatest')
  const valued = sameDay(pair.map((f) => f.actuarial.at(-1).valuationDate))
  const worth = sameDay(pair.map((f) => planYearEnd(f, f.series.at(-1).planYear)))
  // Turned on its side, a fund to a column, so two funds fit a phone with
  // nothing off the edge. The plain sentence leads; the dates and the source
  // follow it, quiet.
  const [bothGreen, bothRest] = firstSentence(t('bothGreenNote', { d: valued, e: worth }))
  const mark = (fs) => fs.preliminary ? '<sup class="pm">*</sup>' : ''
  const anyPrelim = pair.some((f) => f.series.at(-1).preliminary)
  const side = (label, cell) => `<tr><td>${label}</td>${pair.map((f) => {
    const fa = f.actuarial.at(-1)
    const fs = f.series.at(-1)
    return `<td class="n${f === fund ? ' mine' : ''}">${cell(fa, fs)}</td>`
  }).join('')}</tr>`
  if (others.length) body.append(el(`<section class="sec">
    <h2>${t('nextToOther')}</h2>
    <p class="lede">${bothGreen}</p>
    <div class="card"><table class="side">
      <thead><tr><th>${t('tFund')}</th>${pair.map((f) => `<th class="n${f === fund ? ' mine' : ''}">${esc(f.city)}</th>`).join('')}</tr></thead>
      <tbody>
        ${side(t('funded'), (fa) => `${fa.fundedPercentage}%`)}
        ${side(t('fundAssets'), (fa, fs) => usdK(fs.assets) + mark(fs))}
        ${side(t('tParticipants'), (fa, fs) => num(fs.participants) + mark(fs))}
        ${side(t('tZone'), (fa) => (fa.zoneCode === 'N' ? t('zGreen') : esc(fa.zoneLabel)))}
      </tbody>
    </table></div>
    <p class="note">${bothRest}${anyPrelim ? ` ${t('prelimMark')}` : ''}</p>
  </section>`))

  // Two columns that fit: the name wraps, the amount is never cut.
  const rate = contributionRate(fund)
  // The totals are one plan year's, paid at that year's rate: say which.
  const topYear = fund.topContributorsYear
  if (fund.topContributors2024?.length && topYear) body.append(el(`<section class="sec">
    <h2>${t('whoPaysIn')}</h2>
    <p class="lede q">${t('whoPaysLede', { r: rate.rate.toFixed(2), since: rate.from ? esc(t('rateSince', { d: fmtFiled(rate.from) })) : '', n: fund.topContributors2024.length,
      a: esc(fmtFiled(topYear.from)), b: esc(fmtFiled(topYear.to)), y: topYear.ratePerHour.toFixed(2) })}</p>
    <div class="card"><table>
      <thead><tr><th>${t('tContractor')}</th><th class="n">${t('tContributed')}</th></tr></thead>
      <tbody>${fund.topContributors2024.map((c) => `<tr>
        <td>${esc(c.name)}</td><td class="n">${usd(c.amount)}</td></tr>`).join('')}</tbody>
    </table></div>
    <p class="note">${t('whoPaysSource', { py: topYear.planYear })}</p>
  </section>`))
}

/* ============================ settings ============================ */

const APP_VERSION = appVersion(window)

function openSettings() {
  const n = readLog().length
  const rules = ownRules()
  const skin = THEMES.find((th) => th.id === skinNow())
  openSheet(t('settings'), [
    { head: t('setWork') },
    { act: 'mode', label: t('modeRow'), sub: t(OWN() ? 'modeOwn' : 'modeUnion') },
    ...(OWN() ? [
      { act: 'ot', label: t('otRow'), sub: t(OT_TEXT[rules.ot][0]) },
      { act: 'lunch', label: t('lunchRow'), sub: t(LUNCH_TEXT[rules.lunch][0], { m: rules.lunchMin }) },
      { act: 'place', label: t('placeRow'), sub: ownPlace() ? t(PLACE_TEXT[ownPlace()][0]) : t('placeNone') },
      { head: t('setPay') },
      { act: 'paycheck', label: t('pcRow'), sub: t('pcRowSub') },
      ...(PAYCHECKS.length ? [{ act: 'paychecks', label: t('pcListRow'), sub: t(PAYCHECKS.length === 1 ? 'pcListSubOne' : 'pcListSub', { n: PAYCHECKS.length }) }] : []),
      { act: 'leave', label: t('leaveTitle'), sub: t('leaveRowSub') },
    ] : []),
    { head: t('setRecords') },
    { act: 'backup', label: t('saveBackup'), sub: n ? t('saveBackupSub', { n, entries: t(n === 1 ? 'entryOne' : 'entryMany') }) : t('saveBackupSubNone') },
    { act: 'timesheet', label: t('tsRow'), sub: t('tsRowSub') },
    { act: 'restore', label: t('restoreBackup'), sub: t('restoreSub') },
    { head: t('setApp') },
    { act: 'skin', label: t('skin'), value: skinName(skin), swatch: skin?.swatch },
    { act: 'size', label: t('textSize'), value: t(sizeNow().k) },
    { act: 'lang', label: t('language'), sub: ['English', 'Español', 'Polski'].filter((_, i) => LANGS.includes(['en', 'es', 'pl'][i])).join(' · ') },
    { act: 'zone', label: t('timeZone'), sub: t('timeZoneSub', { z: zoneName() }) },
    { head: t('setHelp') },
    { act: 'notices', label: t('noticesAgain'), sub: t('noticesAgainSub') },
    { act: 'report', label: t('report'), sub: t('reportSub') },
    { act: 'about', label: t('about'), sub: `Ledger ${APP_VERSION}` },
    { head: '' },
    { act: 'reset', label: t('erase'), sub: t('eraseSub'), danger: true },
  ], (r) => ({
    mode: () => pickMode(),
    ot: pickOt,
    lunch: pickLunch,
    place: () => pickPlace(),
    paycheck: () => openPaycheck(),
    paychecks: listPaychecks,
    leave: showLeave,
    skin: pickSkin,
    size: pickSize,
    lang: pickLang,
    zone: pickZone,
    backup: exportLog,
    timesheet: sendTimesheet,
    restore: importLog,
    notices: async () => {
      await store.setMeta('noticesSeen', [])
      // notices.json is legitimately empty most of the time — the button still
      // has to answer, or it reads as broken. (It did.) The count is what was
      // put back on this screen: a notice for the other build, or one past
      // its last day, is in the file but never shows here.
      const count = await paintNotices()
      tell(t('noticesAgain'), count ? t(count === 1 ? 'noticesBackOne' : 'noticesBack', { n: count }) : t('noticesEmpty'))
    },
    report: reportProblem,
    about: showAbout,
    reset: resetEverything,
  })[r.act]?.())
}

function pickLang() {
  openSheet(t('language'), [
    { id: 'en', label: 'English', on: LANG === 'en' },
    { id: 'es', label: 'Español', on: LANG === 'es' },
    { id: 'pl', label: 'Polski', on: LANG === 'pl' },
  ].filter((r) => LANGS.includes(r.id)), (r) => { localStorage.setItem(LANG_KEY, r.id); location.reload() })
}

// Who the log is for. Asked once on a new install, changeable here any time;
// the page starts again in the other mode.
function pickMode(first = false) {
  openSheet(t('modeQ'), [
    { id: 'union', icon: 'ic-hat', label: t('modeUnion'), sub: t('modeUnionSub'), on: !first && MODE === 'union' },
    { id: 'own', icon: 'ic-me', label: t('modeOwn'), sub: t('modeOwnSub'), on: !first && MODE === 'own' },
    ...(first ? [{ info: true, label: t('modeLater') }] : []),
  ], (r) => {
    // Switching starts the page again with other rules: what he typed would be
    // lost, and a day punched out under the old ones is logged under them.
    if (r.id !== MODE && (WAITING.length || $('#fNote').value.trim() || $('#fContractor').value.trim())) {
      return tell(t('modeRow'), t('modeBusy'))
    }
    localStorage.setItem(MODE_KEY, r.id)
    if (r.id !== MODE) location.reload()
  })
}

const OT_TEXT = { week40: ['otWeek40', 'otWeek40Sub'], day8: ['otDay8', 'otDay8Sub'], none: ['otNone', 'otNoneSub'] }
const LUNCH_TEXT = { ask: ['lunchAsk', 'lunchAskSub'], deduct: ['lunchDeduct', 'lunchDeductSub'], never: ['lunchNever', 'lunchNeverSub'] }
function pickOt() {
  const cur = ownRules().ot
  openSheet(t('otQ'), OT_RULES.map((id) => ({ id, label: t(OT_TEXT[id][0]), sub: t(OT_TEXT[id][1]), on: id === cur })),
    (r) => { setOwnRules({ ot: r.id }); paintHours(); paintEntries() })
}
function pickLunch() {
  const { lunch: cur, lunchMin: m } = ownRules()
  openSheet(t('lunchRuleQ'), LUNCH_RULES.map((id) => ({ id, label: t(LUNCH_TEXT[id][0], { m }), sub: t(LUNCH_TEXT[id][1]), on: id === cur })),
    // Always taking lunch off asks how long it is: his, not a guessed 30.
    (r) => (r.id === 'deduct'
      ? askLunchMinutes(t('ownLunchRuleLenQ'), t('saveWord'), (min) => setOwnRules({ lunch: 'deduct', lunchMin: min }))
      : setOwnRules({ lunch: r.id })))
}

// Central for everyone until he says otherwise, whatever the phone is set to.
function pickZone() {
  const cur = zoneChoice()
  openSheet(t('timeZone'), ZONES.map((id) => ({
    id,
    label: t(id === DEVICE ? 'tzPhone' : ZONE_TEXT[id][0]),
    sub: id === DEVICE ? t('tzPhoneSub', { z: deviceZone() ?? '—' }) : t(ZONE_TEXT[id][1]),
    on: id === cur,
  })), (r) => {
    localStorage.setItem(ZONE_KEY, r.id)
    setZone(r.id)
    zoneMoved()
  })
}

// Another zone can make it another day or another hour: everything that
// reads today or a clock is drawn again. A date the member chose stays.
function zoneMoved() {
  if (dateUntouched) { setDefaultDate(); followDate() }
  calMonth = monthOf()
  paintToday()
  paintPunch()
  paintEntries()
  paintCards()
  paintNotices()
}

function pickSkin() {
  const cur = skinNow()
  const subKey = { '': 'skinAuto', america: 'skinAmerica', dark: 'skinDark', jobsite: 'skinJobsite', sun: 'skinSun', shield: 'skinShield' }
  openSheet(t('skin'), THEMES.map((th) => ({ ...th, label: skinName(th), sub: t(subKey[th.id] ?? ''), on: th.id === cur })),
    (r) => applyTheme(r.id))
}

// Each size is written in its own size, whatever is set now.
function pickSize() {
  const cur = sizeNow()
  openSheet(t('textSize'), SIZES.map((z) => ({ ...z, label: t(z.k), zoom: `${1.05 * z.pct / cur.pct}rem`, on: z === cur })), (r) => applySize(r.id))
}

function showAbout() {
  // Just my own hours: no union, no agreement, no Radar, and his overtime
  // and lunch are his own settings, said so.
  const own = OWN()
  openSheet(t('aboutTitle'), [
    { info: true, label: `Ledger ${APP_VERSION}`, sub: t(own ? 'aboutFreeOwn' : 'aboutFree') },
    { info: true, label: t('aboutIndependent'), sub: t('aboutIndependentSub') },
    { info: true, label: t('aboutDevice'), sub: t('aboutDeviceSub') },
    { info: true, label: t('aboutAdvice'), sub: t(own ? 'aboutAdviceSubOwn' : 'aboutAdviceSub') },
    ...(own ? [] : [
      { info: true, label: t('aboutClaims'), sub: t('aboutClaimsSub') },
      { info: true, label: t('aboutSources'), sub: t('aboutSourcesSub') },
    ]),
  ], () => {})
}

// mailto rather than a form, because a form needs a server and a server would
// mean this app suddenly collects things. The body is prefilled with version
// and device details only — never with anything the member logged.
function reportProblem() {
  const subject = encodeURIComponent(t('reportSubject', { v: APP_VERSION }))
  const body = encodeURIComponent(t('reportBody', { v: APP_VERSION, ua: navigator.userAgent, n: readLog().length }))
  // The address is the one on the privacy policy and the App Store listing.
  // It was missing entirely — the draft opened addressed to nobody, and a
  // member with a real bug got a dead end dressed as a feature.
  location.href = `mailto:ledger@the-undesirables.com?subject=${subject}&body=${body}`
}

// Two deliberate obstacles: a backup check, and typing a word. A thumb in a
// glove finds a confirm button by accident; it does not type ERASE by accident.
//
// Everything means everything this phone keeps for him: a member erasing
// before he sells or hands on a phone must not leave his card numbers, his
// pay pattern, his rate or the radar's matches against his contractors
// behind. What stays is how the app looks, what language it speaks and what
// time zone it keeps.
const ERASE_KEEPS = new Set([LANG_KEY, THEME_KEY, ZONE_KEY, MODE_KEY, RULES_KEY, SIZE_KEY, PLACE_KEY])
const erasableKeys = () => store.erasableKeys(localStorage, ERASE_KEEPS)

async function resetEverything() {
  try {
    const n = readLog().length
    const held = n || erasableKeys().length || (await store.metaKeys()).length
    if (!held) { tell(t('erase'), t('eraseNothing')); return }

    const last = n ? await store.getMeta('lastBackup') : null
    const warn = !n ? ''
      : last
        ? t('eraseLastBackup', { date: new Date(last.at).toLocaleDateString(LOC(), inZone()), n: last.count, entries: t(last.count === 1 ? 'entryOne' : 'entryMany'), m: n })
        : t('eraseNoBackup')

    const ok = await askConfirm(
      t('erase'),
      t(OWN() ? 'eraseConfirmOwn' : 'eraseConfirm', { n, entries: t(n === 1 ? 'entryOne' : 'entryMany'), warn }).replace(/\n{3,}/g, '\n\n'),
      t('eraseGoOn'), true,
    )
    if (!ok) return

    const word = t('eraseWord')
    if (!(await askWord(t('erase'), t('eraseTypeWord', { word }), word))) {
      tell(t('erase'), t('eraseAborted'))
      return
    }

    await chainWrite(async () => {
      await store.eraseAll()
      LOG = await store.readAll().catch(() => [])
    })
  } catch {
    // Nothing is gone: the erase is all or nothing. It used to stop here without
    // a word, and he may be about to hand on the phone.
    tell(t('erase'), t('eraseFailed'))
    return
  }
  for (const k of erasableKeys()) localStorage.removeItem(k)

  // What the screen still holds from before.
  // The local he picked is forgotten on all three tabs.
  try { await resetLocalPick() } catch {}
  if (!$('#view-radar').hidden) paintRadar()
  CERTS = []
  PAYDAY = null
  PAYCHECKS = []
  PUNCH = null
  WAITING = []
  clockForm = null
  punchMeta = null
  punchNoteLine = ''; punchNoteOff = false
  clearInterval(punchTimer)
  $('#punchSummary').hidden = true
  paintPunch()
  $('#appTitle').textContent = t('yourHours')
  $('#fRate').value = !OWN() && CONTRACT?.wages?.baseRate ? CONTRACT.wages.baseRate.toFixed(2) : ''
  paintHours()
  // The log-changed listeners re-read the cards (none now) and rebuild the
  // phone's card warnings from that, and take down any radar match.
  logChanged()
  paintEntries()
  paintNotices()
  tell(t('erase'), t(OWN() ? 'eraseDoneOwn' : 'eraseDone'))
}

/* ============================ notices ============================ */
// The only part of the app that is somebody talking rather than a record being
// shown, so it is styled and attributed differently on purpose. Dismissals live
// on the device; nobody learns who read what, because there is nowhere to send
// that and no reason to want it. Answers how many it put on the screen.

// The list of what he put away grows by what he just put away: read again at
// the tap, one tap at a time. Two quick taps each wrote the list as it was
// before either, and the first notice came back.
const putAway = serial()
const alsoSeen = (k, ids) => putAway(async () =>
  store.setMeta(k, [...new Set([...((await store.getMeta(k)) ?? []), ...ids])]))

async function paintNotices() {
  try { return await paintNoticeRows() } finally { foldStatus() }
}

// Minimal markdown: **bold** only. Anything richer invites pasted HTML into a
// file that renders on every member's phone.
const noticeText = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>')

// One line on the Log tab: who it is from and the title. The body, which can
// run to a dozen lines, opens in the sheet when he asks for it, in his
// language, with its link.
let noticeLook = 0
async function paintNoticeRows() {
  const look = ++noticeLook
  const board = $('#noticeBoard')
  const notices = await fetch('./data/notices.json').then((r) => r.json()).catch(() => [])
  const seen = new Set((await store.getMeta('noticesSeen')) ?? [])
  const live = liveNotices(notices, { platform: NATIVE ? 'ios' : 'web', today: dayKey(), seen })
  if (look !== noticeLook) return live.length // a later look draws it
  if (!live.length) { board.innerHTML = ''; return 0 }

  board.innerHTML = live.map((n, i) => `<article class="notice notice-row">
    <span class="nag-text"><span class="notice-from">${esc(n.from)}</span> ${esc(pick(n, 'title'))}</span>
    <button type="button" class="nag-go" data-read="${i}">${esc(t('noticeRead'))}</button>
    <button class="notice-x" type="button" data-seen="${esc(n.id)}" aria-label="${esc(t('ariaDismissNotice'))}">&times;</button>
  </article>`).join('')

  $$('#noticeBoard [data-read]').forEach((b) => b.addEventListener('click', () => openNotice(live[Number(b.dataset.read)])))
  $$('#noticeBoard [data-seen]').forEach((b) => b.addEventListener('click', async () => {
    await alsoSeen('noticesSeen', [b.dataset.seen])
    paintNotices()
  }))
  return live.length
}

function openNotice(n) {
  const when = new Date(n.date + 'T12:00:00').toLocaleDateString(LOC(), { month: 'long', day: 'numeric' })
  $('#sheetTitle').textContent = pick(n, 'title')
  $('#sheetBody').innerHTML = `<div class="notice-read">
    <div class="notice-from">${esc(n.from)} · ${esc(when)}</div>
    ${String(pick(n, 'body') ?? '').split(/\n{2,}/).map((p) => `<p>${noticeText(p)}</p>`).join('')}
    ${n.link ? linkHtml(n.link.url, `${esc(pick(n.link, 'label'))} →`) : ''}
  </div>`
  showSheet()
}

// The reminders that can need him — a lapsing card, a backup due, a notice —
// share one row on the Log tab, so Punch in stays on the first screen of a
// small phone however many are due. The most urgent shows: a card that has
// lapsed or is inside 30 days, then a backup due, then a card missing its
// date, then notices. The rest fold behind a +N that opens them in place.
// Each row still paints itself; this only orders and folds them.
let statusOpen = false
function foldStatus() {
  const card = $('#cardNag'), backup = $('#backupNag'), board = $('#noticeBoard')
  if (!card || !backup || !board) return
  const cardFirst = !card.hidden && card.dataset.kind !== 'nodate'
  card.style.order = cardFirst ? '0' : '2'
  backup.style.order = '1'
  board.style.order = '3'
  const rows = [
    ...(cardFirst ? [card] : []),
    ...(backup.hidden ? [] : [backup]),
    ...(!card.hidden && !cardFirst ? [card] : []),
    ...$$('.notice', board),
  ]
  $('#statusMore')?.remove()
  for (const r of [card, backup, ...$$('.notice', board)]) r.classList.remove('folded')
  rows.forEach((r, i) => r.classList.toggle('folded', !statusOpen && i > 0))
  if (rows.length < 2) { statusOpen = false; return }
  const more = rows.length - 1
  const btn = el(`<button type="button" class="status-more" id="statusMore" aria-expanded="${statusOpen}">${statusOpen ? '−' : '+' + more}</button>`)
  btn.setAttribute('aria-label', t(statusOpen ? 'statusFewer' : 'statusMoreSay', { n: more }))
  btn.addEventListener('click', () => { statusOpen = !statusOpen; foldStatus() })
  const text = $('.nag-text', rows[0])
  if (text) text.append(' ', btn); else rows[0].append(btn)
}

/* ============================ cards ============================ */

let CERTS = []

// Only things shaped like cards get in. The card list paints before the log,
// and a bad record in it must never be what keeps the log from showing.
async function loadCerts() {
  const saved = await store.getMeta('certs')
  CERTS = Array.isArray(saved) ? saved.filter((c) => c && typeof c === 'object') : []
}
// What the list shows afterwards is what is really kept.
async function saveCerts() { try { await store.setMeta('certs', CERTS) } finally { await loadCerts().catch(() => {}); paintCards(); syncNativeCertAlerts() } }

// Both places a card shows, each on its own guard.
function paintCards() {
  try { paintCerts() } catch (err) { console.warn('cards', err) }
  try { paintCardNag() } catch (err) { console.warn('card line', err) }
  try { foldStatus() } catch (err) { console.warn('status row', err) }
}

const certName = (type) => t(`cert_${typeOf(type).id}`)
const certNote = (type) => (STR.en[`certNote_${typeOf(type).id}`] ? t(`certNote_${typeOf(type).id}`) : '')
// Built from the parts: new Date('2026-03-05') is UTC midnight, which is the
// evening before in Chicago.
const fmtCardDate = (iso) => {
  if (!isISODate(iso)) return String(iso ?? '—')
  const [y, m, d] = iso.split('-').map(Number)
  return new Date(y, m - 1, d).toLocaleDateString(LOC(), { year: 'numeric', month: 'short', day: 'numeric' })
}

// Hand the shell everything it needs to warn the member at 90/30/7 days —
// rebuilt in full on every change so a deleted card never fires a ghost alert.
// The shell has no words of its own: the name and each warning's text go in
// his language, and a language switch reloads the page, which re-sends.
// expires is a plain calendar date, the day printed on the card.
function syncNativeCertAlerts() {
  if (!NATIVE || !NOTIFICATIONS_ENABLED) return
  nativePost({
    type: 'syncCertAlerts',
    alerts: nativeAlerts(CERTS, {
      label: certName,
      body: (expires, n) => t('certAlertBody', { d: fmtCardDate(expires), n }),
    }),
  })
}

function addCertFlow() {
  openSheet(t('certKind'), CERT_TYPES.map((ct) => ({ label: certName(ct.id), sub: certNote(ct.id), id: ct.id })),
    (pick) => cardForm(typeOf(pick.id)))
}

const CARD_ERR = {
  badDate: 'certErrBadDate', issuedFuture: 'certErrIssuedFuture',
  expiresBefore: 'certErrExpiresBefore', expiresNeeded: 'certErrExpiresNeeded',
}

// Training centers usually print the expiry right on the card. When they have,
// use theirs — a computed date that disagrees with the card in a member's hand
// is worse than no date at all. Where the period varies card to card, the
// printed date is the only one asked for. A date that can't be read is sent
// back to the form with what was typed, never saved.
function cardForm(ct, prev = {}, problem = null) {
  const today = localISO()
  const period = ct.months >= 12
    ? `${ct.months / 12} ${t(ct.months > 12 ? 'yearManyLong' : 'yearOneLong')}`
    : `${ct.months} ${t('monthsLong')}`
  const hint = ct.printed ? t(ct.id === 'other' ? 'hintManual' : 'hintPrinted') : t('hintAuto', { p: period })
  const errAt = !problem ? null
    : problem === 'issuedFuture' || !isISODate(prev.issued) ? 'issued' : 'expires'
  const err = (field) => (errAt === field ? t(CARD_ERR[problem]) : null)
  openForm(t('cardFormTitle', { card: certName(ct.id) }), [
    { id: 'issued', label: t('fIssued'), type: 'date', value: prev.issued ?? today, required: true,
      min: MIN_DATE, max: today, err: err('issued') },
    { id: 'expires', label: t('fExpires'), type: 'date', value: prev.expires, required: !!ct.printed,
      min: MIN_DATE, max: MAX_DATE, hint, err: err('expires') },
    { id: 'number', label: t('fCardNum'), type: 'text', value: prev.number, hint: t('hintCardNum') },
  ], (vals) => {
    const why = cardDateProblem(ct.id, vals, today)
    if (why) { cardForm(ct, vals, why); return }
    CERTS.push({
      id: crypto.randomUUID(),
      type: ct.id,
      issued: vals.issued,
      expires: vals.expires || null,
      number: vals.number || null,
      added: new Date().toISOString(),
    })
    saveCerts()
  })
}

// Cards saved before the printed date was asked for carry none. Asking for it
// beats guessing one that can outlast the card.
function addPrintedDate(c, problem = null) {
  openForm(t('cardDateTitle', { card: certName(c.type) }), [
    { id: 'expires', label: t('fExpires'), type: 'date', required: true,
      min: isISODate(c.issued) ? c.issued : MIN_DATE, max: MAX_DATE,
      hint: t('hintPrinted'), err: problem ? t(CARD_ERR[problem]) : null },
  ], (vals) => {
    const why = !isISODate(vals.expires) ? 'badDate' : vals.expires < c.issued ? 'expiresBefore' : null
    if (why) { addPrintedDate(c, why); return }
    CERTS = CERTS.map((x) => (x.id === c.id ? { ...x, expires: vals.expires } : x))
    saveCerts()
  })
}

function certPeriod(c, ct) {
  if (c.expires) return ` · ${t('fromCard')}`
  if (!ct.months) return ''
  const p = ct.months % 12 ? t('perMonths', { n: ct.months })
    : ct.months === 12 ? t('perYear') : t('perYears', { n: ct.months / 12 })
  return ` · ${t(ct.basis === 'custom' ? 'refreshEvery' : ct.refresher ? 'refresherEvery' : 'renewsEvery', { p })}`
}

function certStatusLabel(st, ct) {
  const d = st.days
  switch (st.state) {
    case 'bad': return t('certBadDate')
    case 'nodate': return t('certNoDate')
    case 'none': return t('noExpiry')
    case 'refresh': return t('certRefresh')
    case 'superseded':
      return t(typeOf(st.by.type).id === ct.id ? 'certReplaced' : 'certKeptBy', { d: fmtCardDate(st.by.issued) })
    case 'expired': return d === -1 ? t('expiredYesterday') : t('expiredAgo', { n: -d })
  }
  if (d === 0) return t('expToday')
  if (d === 1) return t('expTomorrow')
  if (d <= 90) return t('daysLeft', { n: d })
  if (d < 730) return t('monthsLeft', { n: Math.round(d / 30.44) })
  return t('yearsLeft', { n: Math.floor(d / 365) })
}

function paintCerts() {
  const body = $('#certBody')
  if (!CERTS.length) {
    body.innerHTML = `<div class="card pad">
      <p class="lede" style="margin:0 0 .6rem">${t('certEmptyLede')}</p>
      <p class="note" style="margin:0">${t('certEmptyBody')}</p>
      <p class="note" style="margin:.65rem 0 0">${t('certEmptyBody2')}</p>
      <button type="button" class="primary" id="btnFirstCert">${t('certFirst')}</button>
    </div>`
    $('#btnFirstCert').addEventListener('click', addCertFlow)
    return
  }

  const now = new Date()
  const rows = sortCerts(CERTS, now).map((c) => ({ c, ct: typeOf(c.type), st: statusOf(c, now, CERTS) }))
  // Only real expiries count here. A suggested refresh is not a lapse.
  const bad = rows.filter((r) => r.st.state === 'expired').length
  const soon = rows.filter((r) => r.st.state === 'soon' && !r.st.suggested).length

  body.innerHTML = `
    ${bad || soon ? `<div class="nag" style="margin-bottom:.9rem"><span class="nag-text">${
      bad ? t('certExpiredN', { n: bad, cardHas: t(bad === 1 ? 'cardHasOne' : 'cardHasMany') }) + ' ' : ''
    }${soon ? t('certSoonN', { lead: bad ? '' : '<b>', n: soon, tail: bad ? '' : '</b>', expire: t(soon === 1 ? 'expireOne' : 'expireMany') }) : ''}
      </span></div>` : ''}
    ${rows.map(({ c, ct, st }) => {
      const note = certNote(ct.id)
      return `<div class="cert ${st.state}">
        <div class="cert-main">
          <div class="cert-name">${esc(certName(ct.id)).replace(/\d+-\p{L}+/gu, '<span class="whole">$&</span>')}</div>
          <div class="cert-meta">${t('issued')} ${esc(fmtCardDate(c.issued))}${certPeriod(c, ct)}</div>
          ${c.number ? `<div class="cert-num">${esc(c.number)}</div>` : ''}
          ${st.state === 'nodate' ? `<button type="button" class="cert-fix" data-date="${esc(c.id)}">${t('certAddDate')}</button>` : ''}
        </div>
        <div class="cert-status">
          <div class="cert-days">${esc(certStatusLabel(st, ct))}</div>
          <div class="cert-exp">${st.exp && st.state !== 'superseded' ? esc(fmtCardDate(st.exp)) : '—'}</div>
        </div>
        <button class="cert-del" type="button" data-del="${esc(c.id)}" aria-label="${esc(t('removeCardLabel'))}">&times;</button>
        ${note ? `<p class="cert-note">${esc(note)}</p>` : ''}
      </div>`
    }).join('')}
    <p class="note">${t('certNote')}</p>`

  // The × sits next to the card's status, where a gloved thumb lands by
  // accident, and a removed card takes its number with it.
  $$('#certBody [data-del]').forEach((b) => b.addEventListener('click', async () => {
    const c = CERTS.find((x) => String(x.id) === b.dataset.del)
    if (!c) return
    const what = [certName(c.type), c.number].filter(Boolean).join(' · ')
    if (!(await askConfirm(t('removeCardQ'), t('removeCardSub', { card: what }), t('removeCard'), true))) return
    CERTS = CERTS.filter((x) => x.id !== c.id)
    saveCerts()
  }))
  $$('#certBody [data-date]').forEach((b) => b.addEventListener('click', () => {
    const c = CERTS.find((x) => String(x.id) === b.dataset.date)
    if (c) addPrintedDate(c)
  }))
}

// The Log tab is the screen a member opens every day; the Cards tab is the one
// he opens when he remembers to. A card that has lapsed, is inside 30 days or
// is missing its printed date gets one line there: the most urgent one, and a
// count of the rest. Not announced — it is there every time he looks.
function paintCardNag() {
  const bar = $('#cardNag')
  if (!bar) return
  const due = cardAlerts(CERTS)
  bar.hidden = !due.length
  if (!due.length) { bar.innerHTML = ''; return }
  const { cert, kind, days } = due[0]
  bar.dataset.kind = kind
  const key = kind === 'expired' ? 'cardNagExpired' : kind === 'nodate' ? 'cardNagNoDate'
    : days === 0 ? 'cardNagToday' : days === 1 ? 'cardNagTomorrow' : 'cardNagDays'
  const more = due.length - 1
  bar.innerHTML = `<span class="nag-text">${t(key, { card: esc(certName(cert.type)), n: days })}${more
    ? ` <span class="nag-more" aria-hidden="true">${t('cardNagMore', { n: more })}</span><span class="sr-only">${t('cardNagMoreSay', { n: more })}</span>`
    : ''}</span>
    <button type="button" class="nag-go" id="cardNagGo">${t('cardNagSee')}</button>`
  $('#cardNagGo').addEventListener('click', () =>
    $$('.tabs button').find((b) => b.dataset.go === 'certs')?.click())
}


/* ============================ radar ============================ */
// The contractor trouble radar. The feed (radar.json) is public docket facts —
// suits filed by laborers' benefit funds in the Northern District of Illinois.
// The matching against YOUR contractors happens right here, on this device,
// against the names in your own log. The feed never learns who you work for.
//
// normName/radarNamesMatch mirror normalizeName/namesMatch in
// packages/data/src/radar.mjs — keep them in step.

const RADAR_SUFFIX = /\b(INC|LLC|L\.?L\.?C|CORP|CORPORATION|CO|LTD|COMPANY|INCORPORATED)\b\.?/g
function normName(s) {
  return String(s ?? '').toUpperCase()
    .replace(/D\/B\/A.*$/, '').replace(RADAR_SUFFIX, '')
    .replace(/[^A-Z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim()
}
function radarNamesMatch(a, b) {
  const na = normName(a), nb = normName(b)
  if (!na || !nb) return false
  if (na === nb) return true
  const ta = na.split(' '), tb = nb.split(' ')
  return ta.length >= 2 && tb.length >= 2 && ta[0] === tb[0] && ta[1] === tb[1]
}

function radarMatches() {
  if (!RADAR?.events?.length) return []
  const contractors = [...new Set(activeLog().map((e) => e.contractor).filter(Boolean))]
  const out = []
  for (const ev of RADAR.events) {
    const hit = contractors.find((c) => radarNamesMatch(ev.defendant, c))
    if (hit) out.push({ ...ev, matched: hit })
  }
  return out
}

// Data-file prose can carry Spanish alongside English: { body, body_es }.
// Falls back to English rather than showing nothing.
const pick = (obj, key) => (LANG !== 'en' && obj[`${key}_${LANG}`]) || obj[key]

const fmtFiled = (d) => d
  ? new Date(d + 'T12:00:00').toLocaleDateString(LOC(), { month: 'long', day: 'numeric', year: 'numeric' })
  : '—'

// The day the suit list was last fetched in full. The iPhone reads the copy in
// its own bundle, and a failed fetch ships the last good list again, so the
// list can be weeks old; every screen that says what the radar found says as
// of when. A file from before asOf existed is dated by when it was built.
// Past 30 days the member is told suits filed since are not on it.
const RADAR_STALE_DAYS = 30
function radarAsOf() {
  const d = isDayKey(RADAR?.asOf) ? RADAR.asOf
    : RADAR?.generated && !isNaN(new Date(RADAR.generated)) ? dayKey(new Date(RADAR.generated)) : null
  if (!d) return null
  const days = daysBetween(d, dayKey())
  const short = atLocal(d).toLocaleDateString(LOC(), inZone({
    month: 'short', day: 'numeric', year: d.slice(0, 4) === dayKey().slice(0, 4) ? undefined : 'numeric',
  }))
  return { d, text: fmtFiled(d), short, days, stale: days > RADAR_STALE_DAYS }
}
function radarAsOfLine() {
  const a = radarAsOf()
  if (!a) return ''
  return t('radarAsOf', { d: a.text }) + (a.stale ? ' ' + t('radarStale', { n: a.days }) : '')
}

// A suit by a laborers' fund that is not the member's district's (the
// downstate Central Laborers fund) says so. No fundScope is a file from before
// it existed, and reads as the district's, as it always did.
const otherFund = (e) => e.fundScope === 'other'

// Which family of district funds a suit's plaintiff is: Fox Valley's (Locals
// 582 and 1035) or the Westchester funds' (the other district council
// locals). The second pattern is the captions radar.mjs files as 'district'.
const RADAR_FAMILY = [
  ['fox-valley', /fox\s+valley/i],
  ['westchester', /chicago\s*(&|and)\s*vicinity|district\s+council\s+of\s+chicago|westchester|^\s*laborers['’]?\s+(pension|welfare)\s+fund\b/i],
]
const radarFamily = (e) => (otherFund(e) ? null : RADAR_FAMILY.find(([, re]) => re.test(e.plaintiff))?.[0] ?? null)

// The local picked on the Local tab (none until he picks one) and the
// family of funds it pays into, read from the same servesLocals the Pension
// tab uses. The Westchester list is a deduction (inferred), and says so.
function radarMine() {
  // Before he has picked, and for the district council, nothing leads.
  const desig = pickedDesig()
  if (desig == null) return null
  const hit = Object.entries(FUNDS?.funds ?? {}).find(([, f]) => f.servesLocals?.includes(desig))
  return hit ? { desig, family: hit[0].replace(/-(pension|hw)$/, ''), inferred: !!hit[1].inferred } : null
}

// The spidey-sense: a banner on the Log tab, only when a fund sues a contractor
// that appears in this member's own log, and only until dismissed.
async function paintRadarBanner() {
  const nag = $('#radarNag')
  if (!nag || !RADAR) return
  if (OWN()) { nag.hidden = true; return }
  const matches = radarMatches()
  const seen = new Set((await store.getMeta('radarSeen')) ?? [])
  const fresh = matches.filter((m) => m.docketNumber && !seen.has(m.docketNumber))
  nag.hidden = !fresh.length
  if (!fresh.length) return

  const m = fresh[0]
  nag.className = 'nag alert'
  // A name match, said as one: the name in the court papers beside his own
  // spelling, never his spelling after "filed suit against". The matcher
  // compares the first two words, and different firms share them.
  // Two lines at most, so it never pushes Punch in off a small screen: his
  // spelling first, the court's name last, where the cut falls on a long
  // one. The whole name, the fund, the date filed and the docket are on the
  // Radar tab, one tap away.
  const asOf = radarAsOf()
  const more = fresh.length > 1 ? `${t('andMore', { n: fresh.length - 1 })} ` : ''
  nag.innerHTML = `<span class="nag-text">${t(otherFund(m) ? 'radarBannerOther' : 'radarBanner', { def: esc(m.defendant.replace(/\.+$/, '')), c: esc(m.matched) })}</span>
    <span class="radar-foot">
      <small class="nag-sub${asOf?.stale ? ' stale' : ''}">${more}${asOf ? esc(t('radarAsOfShort', { d: asOf.short })) : ''}</small>
      <button type="button" class="nag-go" id="radarGo">${t('radarCheck')}</button>
    </span>
    <button type="button" class="nag-x" id="radarX" aria-label="${esc(t('ariaDismissRadar'))}">&times;</button>`
  if (NATIVE && NOTIFICATIONS_ENABLED) {
    const notified = new Set((await store.getMeta('radarNotified')) ?? [])
    const unseen = fresh.filter((m) => !notified.has(m.docketNumber))
    if (unseen.length) {
      nativePost({
        type: 'radarAlert',
        title: t('radarKicker'),
        body: `${unseen[0].plaintiff} v. ${unseen[0].defendant}`,
      })
      await alsoSeen('radarNotified', unseen.map((m) => m.docketNumber))
    }
  }
  $('#radarGo').addEventListener('click', () =>
    $$('.tabs button').find((b) => b.dataset.go === 'radar')?.click())
  $('#radarX').addEventListener('click', async () => {
    nag.hidden = true
    await alsoSeen('radarSeen', fresh.map((f) => f.docketNumber))
  })
}

// The banner and the Radar tab are matched against the log, so they follow
// it: a day logged for a contractor a fund is suing raises the banner then,
// not on the next launch, and a voided, restored or erased day takes its
// match with it.
document.addEventListener('ledger:logchanged', () => {
  paintRadarBanner().catch(() => {})
  if (!$('#view-radar').hidden) paintRadar()
})

function paintRadar() {
  const body = $('#radarBody')
  if (!RADAR?.events) {
    body.innerHTML = `<p class="loading">${t('radarNotLoaded')}</p>`
    return
  }
  const matches = radarMatches()
  const hasLog = readLog().some((e) => e.contractor)

  // The answer first: a match, or the all-clear. How the radar works comes
  // after it, behind a row he can open, word for word.
  const asOf = radarAsOf()
  const asOfLine = asOf ? `<span class="ref radar-asof${asOf.stale ? ' stale' : ''}">${esc(radarAsOfLine())}</span>` : ''
  const shortFiled = (d) => isDayKey(d)
    ? new Date(d + 'T12:00:00').toLocaleDateString(LOC(), { month: 'short', day: 'numeric', year: 'numeric' }) : '—'
  const [clear, holds] = firstSentence(hasLog
    ? t('radarNoMatch', { n: RADAR.events.length, m: Math.round((RADAR.lookbackDays ?? 365) / 30), d: esc(asOf ? asOf.text : '—') })
    : t('radarLogFirst'))
  // One header per fund instead of the same plaintiff on every row.
  // Apostrophe variants ("Laborers" / "Laborers'") are the same fund.
  const groups = new Map()
  for (const e of RADAR.events) {
    const k = e.plaintiff.replace(/[’']/g, '').replace(/\s+/g, ' ').trim().toUpperCase()
    if (!groups.has(k)) groups.set(k, { name: e.plaintiff, events: [], family: radarFamily(e) })
    groups.get(k).events.push(e)
  }
  // The chosen local's own fund first, then the rest of the district's, then
  // a different laborers' fund; newest first within each.
  const mine = radarMine()
  const place = (g) => (mine && g.family === mine.family ? 0 : otherFund(g.events[0]) ? 2 : 1)
  const ordered = [...groups.values()].sort((a, b) => place(a) - place(b)
    || String(b.events[0].dateFiled).localeCompare(String(a.events[0].dateFiled)))
  const minesFirst = mine && ordered.some((g) => place(g) === 0)
  const mineTag = mine ? t(mine.inferred ? 'radarLikelyFund' : 'radarYourFund', { d: mine.desig }) : ''

  // The as-of date leads the tab: the note under the list says "the date at
  // the top of this tab", and that has to be literally true.
  body.innerHTML = `
    ${matches.length && asOfLine ? `<p class="radar-find top">${asOfLine}</p>` : ''}
    ${matches.length ? matches.map((m) => `<article class="radar-hit${otherFund(m) ? ' other' : ''}">
      <div class="rh-k">${t('radarKicker')}</div>
      <h3>${t(otherFund(m) ? 'radarBannerOther' : 'radarBanner', { def: esc(m.defendant.replace(/\.+$/, '')), c: esc(m.matched) })} ${esc(t('radarNameCheck'))}</h3>
      <p class="todo">${t(otherFund(m) ? 'whatToDoOther' : 'whatToDo')}</p>
      <p class="ref rh-ref">${esc(m.plaintiff)} v. ${esc(m.defendant)} · ${t('filed')} ${fmtFiled(m.dateFiled)} · ${t('docketWord')} ${esc(m.docketNumber ?? '—')} · ${esc(m.court)}</p>
      ${m.url ? linkHtml(m.url, t('viewDocket'), 'line-btn') : ''}
    </article>`).join('')
    : `<div class="card radar-clear">${hasLog ? '<i class="vk" aria-hidden="true"></i>' : ''}
        <p>${clear}${holds ? ` <span class="ref">${holds}</span>` : ''}${asOfLine}</p>
      </div>`}
    <details class="more radar-how">
      <summary>${esc(t('radarHow'))}</summary>
      <p>${t('radarLede')}</p>
    </details>

    <section class="sec">
      <h2>${t('allRecent')}</h2>
      <p class="lede q">${t('feedLede')}${minesFirst ? ` ${t(mine.inferred ? 'radarLikelyFirst' : 'radarFundFirst', { d: mine.desig })}` : ''}</p>
      <div class="card">${(() => {
        // The whole row is the way to the court file: the name, then when it
        // was filed, in his own date format, as the quiet line under it.
        return ordered
          .map((g) => `<div class="radar-fund${place(g) === 0 ? ' mine' : ''}"><span class="nm">${esc(g.name)}</span>
              <span class="ref">${g.events.length === 1 ? t('suitOne') : t('suitsN', { n: g.events.length })}${place(g) === 0 ? ` · <b>${esc(mineTag)}</b>` : ''}${otherFund(g.events[0]) ? ` · ${esc(t('radarOtherFund'))}` : ''}</span></div>
            ${g.events.map((e) => linkHtml(e.url, `<span class="rr-body"><span class="rr-def">${esc(e.defendant)}</span>
                <span class="ref">${t('filed')} ${esc(shortFiled(e.dateFiled))}${e.url ? ` · ${t('docketLink')}` : ''}</span></span>
              ${e.url ? '<i class="sr-go" aria-hidden="true"></i>' : ''}`, 'radar-row')).join('')}`).join('')
      })()}</div>
      <p class="note">${t('claimsNote')}</p>
    </section>`
}

/* ============================ router ============================ */

$$('.tabs button').forEach((b) => b.addEventListener('click', () => {
  const go = b.dataset.go
  $$('.tabs button').forEach((x) => { x.classList.toggle('on', x === b); x.setAttribute('aria-current', x === b ? 'page' : 'false') })
  $$('.view').forEach((v) => { v.hidden = v.dataset.view !== go })
  // A note written while another tab was showing could not be measured then.
  if (go === 'log') syncNote()
  if (go === 'fund') renderFund()
  if (go === 'certs') paintCards()
  if (go === 'radar') paintRadar()
  window.scrollTo({ top: 0 })
  if (go === 'local' || go === 'fund' || go === 'radar') askLocal()
}))

// Rewrite the HTML's built-in English once per boot, before anything paints.
function applyStatic() {
  const tabT = { log: 'tabLog', certs: 'tabCards', local: 'tabLocal', fund: 'tabPension', radar: 'tabRadar' }
  $$('.tabs button').forEach((b) => { const sp = $('span', b); if (sp) sp.textContent = t(tabT[b.dataset.go] ?? '') })
  const spans = $$('.entry .line > span')
  if (spans.length >= 3) { spans[0].textContent = t('date'); spans[1].textContent = t('rate'); spans[2].textContent = t(OWN() ? 'ownJob' : 'contractor') }
  const scaleBtn = $('#btnScale'); if (scaleBtn) scaleBtn.textContent = t('scale')
  const dayT = { weekday: 'dayWeekday', saturday: 'daySaturday', sunday: 'daySunday', fourTens: 'dayFourTens' }
  $$('.daytype button').forEach((b) => { b.textContent = t(dayT[b.dataset.day] ?? '') })
  const unit = $('.hh-unit'); if (unit) unit.textContent = t('hoursWorked')
  $('#formTitle').textContent = t('ownForm')
  $('#dToday').textContent = t('ownToday')
  $('#dYesterday').textContent = t('ownYesterday')
  $('#btnSave').textContent = t('logIt')
  $('#saveHint').textContent = t('sealedHint')
  $('#fContractor').placeholder = t(OWN() ? 'ownJobPh' : 'contractorPh')
  $('#fNote').placeholder = t(OWN() ? 'ownNotePh' : 'notePh')
  $('#fRate').placeholder = t('ratePh')
  $('#fNoteLabel').textContent = t('noteLabel')
  const mic = $('.mic-text'); if (mic) mic.textContent = t('micIdle')
  const bankedK = $('.banked-k'); if (bankedK) bankedK.textContent = t(OWN() ? 'weekK' : 'bankedK')
  const grossOut = $('#grossOut'); if (grossOut) grossOut.dataset.k = t('gross')
  $$('.recent > h2').forEach((h) => { h.textContent = t('recent') })
  const certHead = $('#view-certs .vhead')
  if (certHead) { $('.eyebrow', certHead).textContent = t('certEyebrow'); $('h1', certHead).textContent = t('cards') }
  const addBtn = $('#btnAddCert'); if (addBtn) addBtn.textContent = t('add')
  const localHead = $('#view-local .vhead')
  if (localHead) { $('.eyebrow', localHead).textContent = t('localEyebrow'); $('h1', localHead).textContent = t('localTitle'); $('#localPickLabel').textContent = t('pickLocal') }
  const radarHead = $('#view-radar .vhead')
  if (radarHead) { $('.eyebrow', radarHead).textContent = t('radarEyebrow') }
  const cancel = $('.sheet-cancel'); if (cancel) cancel.textContent = t('close')
  const punchBtn = $('#punchLabel'); if (punchBtn) punchBtn.textContent = t('punchIn')
  const punchOutBtn = $('#btnPunchOut'); if (punchOutBtn) punchOutBtn.textContent = t('punchOut')
  const spTag = $('#spTag'); if (spTag) spTag.textContent = t('splashTag')
  // What a screen reader says for each control, in his language.
  const aria = {
    '#appTitle': 'ariaTitle', '#btnSettings': 'settings', '#btnScale': 'ariaScale', '.daytype': 'ariaDayType',
    '#hMinus': 'ariaFewer', '#hPlus': 'ariaMore', '#calPrev': 'ariaPrevMonth', '#calNext': 'ariaNextMonth', '.sheet-x': 'close',
  }
  for (const [sel, key] of Object.entries(aria)) $(sel)?.setAttribute('aria-label', t(key))
  // The calendar's weekday letters, Sunday first, from the phone's own
  // calendar names: S M T W T F S, or D L M M J V S. Nov 1, 2026 is a Sunday.
  const dow = $('.cal-dow')
  if (dow) dow.innerHTML = [0, 1, 2, 3, 4, 5, 6].map((i) =>
    `<span>${esc(new Date(2026, 10, 1 + i).toLocaleDateString(LOC(), { weekday: 'narrow' }))}</span>`).join('')
  document.documentElement.lang = LANG
}
applyStatic()

/* ---- splash ---- */
// Shown from the first paint; leaves when boot finishes but never before 900ms
// (a flash of eagle is worse than none) and never later than 4s (nobody gets
// trapped behind it if a fetch hangs).
const SPLASH_HTML = document.getElementById('splash')?.outerHTML ?? ''
const SPLASH_MIN = new Promise((r) => setTimeout(r, 900))
function hideSplash() {
  const sp = $('#splash')
  if (!sp) return
  sp.classList.add('sp-hide')
  setTimeout(() => sp.remove(), 500)
}
setTimeout(hideSplash, 4000)
// Re-run the splash on demand — for showing it off and for App Store shots.
window.__splashDemo = () => {
  if ($('#splash')) return
  document.body.insertAdjacentHTML('afterbegin', SPLASH_HTML)
  const tag = $('#spTag'); if (tag) tag.textContent = t('splashTag')
  setTimeout(hideSplash, 2400)
}

const bootLog = initLog()
const bootFilings = () => initFilings()
  .catch((err) => { console.warn('filings', err); localFailed(bootFilings) })
  .then(paintOvertimeWarning)
  .then(() => bootLog)
  .then(() => paintRadarBanner())
  .catch(() => {})
bootFilings()
  .then(() => SPLASH_MIN)
  .then(hideSplash)
