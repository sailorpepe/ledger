// Where the log actually lives.
//
// localStorage was wrong for this. It is capped around 5MB, it is synchronous,
// and browsers evict it under storage pressure without asking. For a record
// whose entire value is that it existed on the day it was written, "the browser
// quietly threw it away" is not an acceptable failure mode.
//
// IndexedDB instead, with a persistence request. Nothing leaves the device —
// there is no server here and nothing to subpoena from us. The trade is that
// the member is now responsible for backups, so the app has to nag about them.

import { serial } from './chain.js'

const DB_NAME = 'ledger'
const STORE = 'entries'
const META = 'meta'
const VERSION = 1
const LEGACY_KEY = 'ledger.entries.v1'
const SPARE_KEY = 'ledger.spare.v1'

/* ---- the connection ----
   An iPhone short of memory shuts down the part of itself that keeps the
   database while the app sits in a pocket. The app comes back looking alive
   with a dead connection, and Ledger used to hold on to it: Punch in did
   nothing and said nothing, and Log it said to tap again, which could not work
   until the app was closed and reopened. So a connection that failed once is
   never used again, and whatever failed on it is tried once more on a new one,
   which is WebKit's own advice (bugs.webkit.org 277615). */

let dbPromise = null

function openDB() {
  if (dbPromise) return dbPromise
  const opening = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(STORE)) {
        // hash is the natural key: it is unique by construction and an entry
        // can never legitimately be rewritten under the same one.
        const s = db.createObjectStore(STORE, { keyPath: 'hash' })
        s.createIndex('date', 'date')
      }
      if (!db.objectStoreNames.contains(META)) db.createObjectStore(META)
    }
    req.onsuccess = () => {
      req.result.onclose = () => forget(opening)
      resolve(req.result)
    }
    req.onerror = () => reject(req.error)
  })
  dbPromise = opening
  return opening
}

function forget(opening) {
  if (dbPromise === opening) dbPromise = null
  opening.then((db) => db.close(), () => {})
}

// How long the database may take before it counts as not answering, in ms. A
// slow start is no reason to say the log can't be opened, and a whole log
// going in or out takes longer than one day.
const TO_WRITE = 4000, TO_READ = 10000, WHOLE_LOG = 30000

// Runs one transaction, the one `begin` starts and hands back. Out of time, it
// is called off, so nothing lands after the member was told it didn't.
function attempt(begin, patience) {
  const opening = openDB()
  let timer
  return new Promise((resolve, reject) => {
    let t = null, late = false
    timer = setTimeout(() => {
      late = true
      try { t?.abort() } catch { /* it ended in that same moment */ }
      reject(Object.assign(new Error('the database did not answer'), { late }))
    }, patience)
    opening.then((db) => {
      if (late) return
      t = begin(db)
      t.oncomplete = resolve
      t.onerror = (ev) => reject(ev.target.error)
      t.onabort = () => reject(t.error)
    }).catch(reject)
  })
    .catch((err) => { forget(opening); throw err })
    .finally(() => clearTimeout(timer))
}

// Trying again is safe: every write here can land twice and read the same.
const connected = (begin, patience) => attempt(begin, patience).catch(() => attempt(begin, patience))

function tx(store, mode, fn, patience = mode === 'readonly' ? TO_READ : TO_WRITE) {
  let out
  return connected((db) => {
    const t = db.transaction(store, mode)
    out = fn(t.objectStore(store))
    return t
  }, patience).then(() => {
    // Unwrap an IDBRequest by identity, not by truthiness. `out?.result ?? out`
    // looks equivalent and is not: a request whose result is undefined falls
    // through to the request object itself, so "nothing stored" comes back as
    // a truthy value and every `if (value)` downstream reads it as a hit.
    return out instanceof IDBRequest ? out.result : out
  })
}

/* ---- the spare page ----
   Before iOS 26.4 the new connection failed too, for as long as the app stayed
   open (bugs.webkit.org 309386), and plenty of phones run those versions.
   localStorage does come back by itself. So whatever Ledger writes is jotted
   down there first, in the same instant as the tap, and struck out once the
   database has it. What is still on the page at the next start is moved in
   then (settle). Nothing stays on it for longer than a moment unless the
   database is out of reach, and what is on it is always the newest. */

function spare() {
  try {
    const s = JSON.parse(localStorage.getItem(SPARE_KEY))
    return { rows: s.rows.filter((r) => typeof r?.hash === 'string'), meta: { ...s.meta } }
  } catch { return { rows: [], meta: {} } }
}

// Answers whether it could write.
function jot(edit) {
  try {
    const s = spare()
    edit(s)
    if (s.rows.length || Object.keys(s.meta).length) localStorage.setItem(SPARE_KEY, JSON.stringify(s))
    else localStorage.removeItem(SPARE_KEY)
    return true
  } catch { return false }
}

/* ---- open twice ----
   On the web Ledger can be open in two tabs, and each one holds the log, the
   clock and the days that wait in its own memory. A tab left open since Monday
   still showed Monday: Punch in there wrote over the clock that was running,
   and a day logged there was sealed onto an entry that was no longer the last.
   So every change leaves a mark where both can see it: a random word, and how
   often everything was erased or restored. It says nothing else about him. A
   tab that finds a mark it didn't leave is behind, and reads everything again
   before it does anything else (app.js, catchUp).
   A lock between the tabs would not do: a phone stops a tab in the background,
   and one stopped while it holds the lock keeps the other from saving at all. */

const MARK_KEY = 'ledger.mark.v1'
// The records the page holds a copy of, beside the log. The others are read
// again each time, so a change to them leaves no mark.
const HELD = new Set(['punch', 'waiting', 'payday', 'paychecks', 'certs'])
let seen = null // the last change this tab knows of
export const mark = () => { try { return localStorage.getItem(MARK_KEY) } catch { return seen } }
seen = mark()
// No mark at all is not another tab's doing: the browser cleared the page's
// storage, and what this tab holds may be the last copy.
export const behind = () => { const m = mark(); return m !== null && m !== seen }
// m is the mark from before the reading began, so a change made during it still counts.
export const caughtUp = (m) => { seen = m }
const startsOf = (m) => Number(m?.split('.')[0]) || 0
export const startedOver = () => startsOf(mark()) > startsOf(seen)

// A tab that was behind stays behind: it still hasn't seen the other's change.
function changed(over = false) {
  const inStep = !behind(), m = `${startsOf(mark()) + (over ? 1 : 0)}.${Math.random().toString(36).slice(2)}`
  try { localStorage.setItem(MARK_KEY, m) } catch { return } // no room: the other tab sees it when it is opened again
  if (inStep) seen = m
}

// Cut off, as opposed to turned down. Only then is the page enough: a phone
// with no room left turns the database down, and has no room for localStorage
// either, but that one never says so.
const cutOff = (err) => err?.late || err?.name === 'InvalidStateError' || /Database server/.test(err?.message)

// One write at a time, in the order he made them, so one that is tried again
// can't land on top of a newer one.
const inTurn = serial()

// Answers true once the database has it, false while it waits on the page.
// Kept in neither, it is an error the app has to say.
async function keep({ note, write, strike, undo, held = true }) {
  const jotted = jot(note)
  try { await inTurn(write) } catch (cause) {
    if (jotted && cutOff(cause)) { if (held) changed(); return false }
    if (jotted) jot(undo)
    throw Object.assign(new Error('kept nowhere', { cause }), { notKept: true })
  }
  jot(strike)
  if (held) changed()
  return true
}

// Which change to a record is the newest: only that one may touch its line on
// the page afterwards.
const newest = new Map()

// Whatever waits on the page goes into the database, all of it or nothing.
// Read when its turn comes, because he may have punched out in between.
export const settle = () => inTurn(async () => {
  const { rows, meta } = spare(), asOf = new Map(newest)
  if (!rows.length && !Object.keys(meta).length) return
  await connected((db) => {
    const t = db.transaction([STORE, META], 'readwrite')
    for (const r of rows) t.objectStore(STORE).put(r)
    for (const k in meta) t.objectStore(META).put(meta[k], k)
    return t
  }, TO_WRITE)
  for (const k in meta) remember(k, meta[k])
  const moved = new Set(rows.map((r) => r.hash))
  jot((s) => {
    s.rows = s.rows.filter((r) => !moved.has(r.hash))
    for (const k in meta) if (newest.get(k) === asOf.get(k)) delete s.meta[k]
  })
}).catch(() => { /* it stays on the page */ })

// Newest work date first. The order must come out whatever a stored row
// holds: this runs before anything paints on every launch, and a row it
// threw on would leave the app with no way into Settings to restore or erase.
const text = (v) => String(v ?? '')
export const newestFirst = (a, b) =>
  text(b.date).localeCompare(text(a.date)) || text(b.loggedAt).localeCompare(text(a.loggedAt))
export const readAll = () => tx(STORE, 'readonly', (s) => s.getAll()).then((rows) => {
  const have = new Set(rows.map((r) => r.hash))
  return [...rows, ...spare().rows.filter((r) => !have.has(r.hash))].sort(newestFirst)
})

export function put(entry) {
  const off = (s) => { s.rows = s.rows.filter((r) => r.hash !== entry.hash) }
  return keep({
    note: (s) => { off(s); s.rows.push(entry) },
    write: () => tx(STORE, 'readwrite', (s) => s.put(entry)),
    strike: off,
    undo: off,
  })
}

export const replaceAll = (entries) => inTurn(() => tx(STORE, 'readwrite', (s) => {
  s.clear()
  for (const e of entries) s.put(e)
}, WHOLE_LOG)).then(() => { jot((s) => { s.rows = [] }); changed(true) })

// What each record last was, for as long as the database can't be asked. A
// copy both ways, because the app changes its own in place.
const last = new Map()
const remember = (k, v) => { last.set(k, structuredClone(v)) }

export async function getMeta(k) {
  const { meta } = spare()
  if (k in meta) return meta[k]
  try {
    const v = await tx(META, 'readonly', (s) => s.get(k))
    remember(k, v)
    return v
  } catch (err) {
    if (!last.has(k)) throw err
    return structuredClone(last.get(k))
  }
}

export function setMeta(k, v) {
  const me = {}, before = spare().meta
  newest.set(k, me)
  const mine = (edit) => (s) => { if (newest.get(k) === me) edit(s.meta) }
  return keep({
    note: (s) => { s.meta[k] = v },
    write: () => tx(META, 'readwrite', (s) => s.put(v, k)).then(() => { remember(k, v) }),
    strike: mine((m) => { delete m[k] }),
    undo: mine((m) => { if (k in before) m[k] = before[k]; else delete m[k] }),
    held: HELD.has(k),
  })
}

export const metaKeys = () => tx(META, 'readonly', (s) => s.getAllKeys())
  .then((keys) => [...new Set([...keys, ...Object.keys(spare().meta)])])

// The localStorage keys Erase removes: every one of Ledger's ('ledger.') but
// those it is told to keep. Other pages on a shared web address keep theirs.
// Includes the pre-release copy of the log the old build left behind. The mark
// stays: it is how another open tab learns that everything is gone.
export function erasableKeys(storage, keep) {
  const out = []
  for (let i = 0; i < storage.length; i++) {
    const k = storage.key(i)
    if (typeof k === 'string' && k.startsWith('ledger.') && k !== MARK_KEY && !keep.has(k)) out.push(k)
  }
  return out
}

// Everything the database holds for the member, gone in one transaction: the
// log and every record kept beside it — cards and their numbers, paydays, a
// running punch and the days punched out but not logged, backup and notice
// state, the radar's matches against his contractors. All or nothing, so an
// erase that fails halfway leaves nothing half-erased. Language, skin and time
// zone are in localStorage and not touched here.
export const eraseAll = () => inTurn(() => connected((db) => {
  const t = db.transaction([STORE, META], 'readwrite')
  t.objectStore(STORE).clear()
  t.objectStore(META).clear()
  return t
}, WHOLE_LOG)).then(() => { last.clear(); jot((s) => { s.rows = []; s.meta = {} }); changed(true) })

// One-time lift of anything written by the old localStorage build. Left in
// place rather than deleted, so a failed migration doesn't lose the only copy.
export async function migrateLegacy() {
  const raw = localStorage.getItem(LEGACY_KEY)
  if (!raw) return 0
  let rows
  try { rows = JSON.parse(raw) } catch { return 0 }
  if (!Array.isArray(rows) || !rows.length) return 0

  const existing = await readAll()
  const known = new Set(existing.map((e) => e.hash))
  const fresh = rows.filter((e) => e?.hash && !known.has(e.hash))
  for (const e of fresh) await put(e)

  localStorage.setItem(LEGACY_KEY + '.migrated', raw)
  localStorage.removeItem(LEGACY_KEY)
  return fresh.length
}

// Ask the browser to exempt us from automatic eviction. Chrome grants it based
// on engagement, Safari on being added to the home screen. It can be refused,
// which is exactly why the answer to durability is backups, not this call.
export async function requestPersistence() {
  const out = { supported: false, persisted: false, usage: 0, quota: 0 }
  if (!navigator.storage) return out
  out.supported = true
  try {
    out.persisted = await navigator.storage.persisted?.() ?? false
    if (!out.persisted) out.persisted = await navigator.storage.persist?.() ?? false
    const est = await navigator.storage.estimate?.()
    out.usage = est?.usage ?? 0
    out.quota = est?.quota ?? 0
  } catch { /* not fatal — the log still works, it is just evictable */ }
  return out
}
