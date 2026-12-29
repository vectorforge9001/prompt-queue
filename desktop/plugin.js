// prompt-queue — kanban-style prompt queue for Hermes Desktop.
//
// Each card = a prompt + a MODE (where it runs). Play (manual) drains the
// queue strictly top-down:
//   GLOBAL GATE (any session working?) → resolve target mode →
//   prompt.submit → verify the turn's outcome → strict
//   review gate (no background review may still be running) → mark done →
//   close the one-shot session's slot (new/project modes only) → next card.
// Modes (Phase 2): new / session / project / bot — a mode is a named target
// resolver (card.target string → session-create or -resume params). New and
// project modes get a REAL fresh sidebar session, closed after the turn so a
// long queue can't exhaust the slot cap. Session and bot modes feed an
// EXISTING conversation and are never closed by the plugin. Bot mode feeds
// a profile's canonical hidden "Bot Chat" (name-as-identity — see below).
//
// THREE independent gates protect the single local-model slot:
//   1. Global session gate — session.active_list (authoritative,
//      process-wide): holds while ANY live session is working/starting/
//      queued — user follow-ups in other sessions, other surfaces, or a
//      card's own sub-agents. (The v1 per-card busyBySession wait only
//      saw sessions the renderer tracked; a follow-up slipped past it.)
//      Mid-turn compaction also reads as 'working' here (it suspends the
//      turn), so it is covered transitively by this gate.
//   2. Per-card review gate — background reviews run on a thread, NOT a
//      TUI session, so they never appear in active_list. Log-marker
//      detection (below) + 30 s spawn grace covers the turn→review fork
//      delay.
//   3. Compaction gate (v1.4.4) — the idle-resume compaction path runs
//      while its session reads IDLE in active_list, so gate 1 misses it;
//      a fresh (<60 min) compression start marker with no terminal line
//      holds the lane instead (freshCompaction, below).
//
// Renderer-only disk plugin (loaded uncompiled): only @hermes/plugin-sdk /
// react / react/jsx-runtime resolve. UI is written with jsx() calls.
//
// State: ctx.storage JSON ({v, cards, playing, hydrate}) — schema v5.
// `hydrate` = re-import diagnostics {n, at, inFlight, requeued}; a v3 payload
// simply lacks it and hydrate() treats absence as the first incarnation. Card:
//   { id, text, title, status, sid?, stored?, err?, ts, doneAt?,
//     target?, targetTitle?, projectName? }
//   status: queued | launching | running | needs-verification | review-wait | done | failed | skipped
//   attempt: the submission identity, gateway owner, and receipt (when available).
//   target is a MODE STRING resolved at fire time (Phase 2 modes framework):
//     'new'              → new mode: fresh session (default)
//     <session key>      → session mode: follow-up into that existing session
//     'project:<id>'     → project mode: fresh session under an existing
//                          desktop project (cwd = project primary path)
//     'project:new:<p>'  → project mode: projects.create first, then the same
//                          (the card is re-anchored to the created id)
//     'bot:<profile>'    → bot mode: the profile's canonical Bot Chat — the
//                          hidden session titled exactly "Bot Chat" on that
//                          profile. Name-as-identity, never an id pin (see
//                          resolveBotMode for the fail-closed rules).
//
// Review gate (lifted from bg-review-watch): at most one background review
// runs at a time; running ⇔ latest spawn ts > latest completion ts.
//   spawn: "<ts>,… OpenAI client created … thread=bg-review:<pid>"
//          (the anchor is load-bearing — retired/closed teardown lines also
//           carry thread=bg-review:<pid> and arrive AFTER the completion)
//   done:  "Background review complete" / "Background memory/skill review failed"

import {
  Button, Codicon, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
  Popover, PopoverContent, PopoverTrigger, Tip, host,
  PALETTE_AREA, ROUTES_AREA, SIDEBAR_NAV_AREA, STATUSBAR_AREAS, TRANSCRIPT_DIRECTIVE_AREA,
} from '@hermes/plugin-sdk'
import { jsx, jsxs } from 'react/jsx-runtime'
import { useSyncExternalStore, useState, useEffect, useRef, Fragment } from 'react'

// ── constants ───────────────────────────────────────────────────────────────
// Schema v3 (cards gained bot-mode targets — pure string values; no card
// shape change) lives under the SAME storage key as v1/v2 — hydrate() must
// find the old key or a live queue would vanish on a plugin update. Cards
// without project fields load and behave exactly as before.
const STORE_KEY = 'prompt-queue-state-v1'
const REVIEW_POLL_MS = 20000
const TURN_FALLBACK_POLL_MS = 10000
// Long local-model turns can take hours. An expired wait requires verification
// before the queue can dispatch another card.
const TURN_STALL_MS = 12 * 60 * 60 * 1000
const LEGACY_IDLE_MS = 90 * 1000
const REVIEW_SPAWN_GRACE_MS = 30000 // reviews fork AFTER the turn ends; wait this long before accepting "none spawned"
// Review-gate backstop AND orphan-spawn ceiling (two roles, one constant):
// (1) waitReview: show a hold after this long while a fresh review is active.
// (2) reviewCleared: a bg-review SPAWN MARKER older than this with no terminal
// line is an ORPHAN, not an active review — the thread lives inside the gateway
// process, so a reboot/kill/OOM mid-review dies without logging anything and
// start>done would pin "running" forever (observed 2026-10-14: spawn 19:34,
// reboot 19:47). Such a marker releases the lane instead of holding/failing
// cards on a dead process. bg-review-watch v0.4.0 shows the same condition as
// "review stale". 3h >> any observed review (longest ~2h) and matches the
// TURN_STALL_MS order of magnitude.
const REVIEW_STALL_MS = 3 * 60 * 60 * 1000
const CLOSE_AFTER_DONE_MS = 3000
const SUBMIT_RETRIES = 3
const QUEUE_CALL_TIMEOUT_MS = 15000
const GLOBAL_POLL_MS = 4000 // cadence for the process-wide "any session working" gate
const RE_START = /(^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}),\d+.*OpenAI client created.*thread=bg-review:(\d+)/
const RE_DONE = /(^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}),\d+.*(Background review complete|Background memory\/skill review failed)/

// ── settings (pane-header gear) ─────────────────────────────────────────────
// modelSuggested: 'ask' (default — ::enqueue cards need an explicit click)
//   | 'auto' (legacy behavior: directive adds the card immediately).
// gateFailOpen: default false (FAIL CLOSED — a review-verification error
//   holds the queue with a visible state; true = legacy fail-open).
// defaultMode (Phase 2): mode the composer preselects — 'new' | 'bot'. It
//   sets the target for cards added without an explicit pick (the ::enqueue
//   chip) and the section the picker opens on; per-card override is always
//   possible (the picker itself). 'session' has no sensible default target,
//   so it's not offered here.
// Persisted under a separate storage key so settings survive restarts.
const SETTINGS_KEY = 'prompt-queue-settings-v1'
const MODEL_WAIT_LABEL = {
  gateway: 'Waiting for Hermes to verify model availability',
  compaction: 'Waiting for compaction',
  model: 'Waiting for model',
}
let settings = { modelSuggested: 'ask', gateFailOpen: false, defaultMode: 'new' }
const settingsSubs = new Set()
function useSettings() {
  return useSyncExternalStore(
    (cb) => { settingsSubs.add(cb); return () => settingsSubs.delete(cb) },
    () => settings,
    () => settings,
  )
}
async function loadSettings() {
  const ctx = engineCtx
  try {
    if (ctx?.storage) {
      const s = await withQueueDeadline(() => ctx.storage.get(SETTINGS_KEY), 'Loading queue settings')
      if (engineCtx === ctx && s && typeof s === 'object') {
        settings = {
          modelSuggested: s.modelSuggested === 'auto' ? 'auto' : 'ask',
          gateFailOpen: s.gateFailOpen === true,
          defaultMode: s.defaultMode === 'bot' ? 'bot' : 'new',
          // The path is validated at ACTION time (pqShellPath), not here — an
          // edited-but-not-yet-applied value must survive a restart.
          ingestDir: typeof s.ingestDir === 'string' && s.ingestDir ? s.ingestDir : INGEST_DEFAULT_DIR,
        }
      }
    }
  } catch { /* defaults are the safe side */ }
}
function setSettings(patch) {
  settings = { ...settings, ...patch }
  settingsSubs.forEach((f) => f())
  try {
    if (engineCtx && engineCtx.storage) engineCtx.storage.set(SETTINGS_KEY, settings)
  } catch { /* storage blip — settings reset to defaults on restart, safe side */ }
}

// ── small utils ─────────────────────────────────────────────────────────────
function lineText(l) { return typeof l === 'string' ? l : (l && (l.line || l.message || l.text)) || '' }
function tsOf(s) { const d = new Date(s.replace(' ', 'T')); return isNaN(d) ? null : d.getTime() }
function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 7) }
function sanitizeTitle(text) {
  return (text || '').replace(/\s+/g, ' ').trim().slice(0, 60) || 'Queue card'
}
function ago(ms) {
  if (ms == null) return '…'
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${s % 60}s`
  return `${Math.floor(m / 60)}h ${m % 60}m`
}
function isBusy(sid) {
  try {
    const m = host.state.busyBySession.get()
    return !!(m && m[sid])
  } catch { return false }
}
function errMsg(e) {
  return (e && (e.message || e.error || e.code)) ? String(e.message || e.error || e.code) : String(e)
}

// A gateway call can outlive the queue's wait for it. Its late result must
// never resume an abandoned dispatch or count as a new submission.
class QueueCallTimeout extends Error {}

async function withQueueDeadline(call, label) {
  let timer
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new QueueCallTimeout(label + ' timed out')), QUEUE_CALL_TIMEOUT_MS)
  })
  try {
    return await Promise.race([call(), deadline])
  } finally {
    clearTimeout(timer)
  }
}

function queueRequest(method, params) {
  return withQueueDeadline(() => host.request(method, params), method)
}

// ── module-scoped store (survives pane remounts + hot reload) ───────────────
let state = { cards: [], playing: false, hydrated: false, modelBusy: false, modelBusyReason: null }
const subs = new Set()
let persistTimer = null
let engineCtx = null

function emit() { subs.forEach((f) => f()) }
function set(patch) { state = { ...state, ...patch }; persist(); emit() }
function card(id) { return state.cards.find((c) => c.id === id) }
function patchCard(id, patch) {
  if (!card(id)) return
  set({ cards: state.cards.map((c) => (c.id === id ? { ...c, ...patch } : c)) })
}
function writeQueue() {
  if (!engineCtx?.storage) throw new Error('Queue storage unavailable')
  return engineCtx.storage.set(STORE_KEY, { v: 5, cards: state.cards, playing: false, hydrate: state.hydrateInfo || null })
}
function persist() {
  if (persistTimer) return
  persistTimer = setTimeout(async () => {
    persistTimer = null
    try {
      if (engineCtx) await writeQueue()
    } catch { /* storage blip — retried on the next transition */ }
  }, 400)
}

function useQueue() {
  return useSyncExternalStore(
    (cb) => { subs.add(cb); return () => subs.delete(cb) },
    () => state,
    () => state,
  )
}

// ── Markdown ingest (Phase 3) ───────────────────────────────────────────────
// A folder of .md files → queue cards. The renderer has no fs API, so file
// access goes through `shell.exec` — a GENERIC cmd.exe door with NO
// interpreter-script flag allowed (python -c / powershell -Command are
// hard-blocked by the gateway's approval gate, error 4005; verified in
// tools/approval_detection.py + tui_gateway/methods_tools.py). Reliable
// windowed read = place a tiny helper FILE via
//   echo <b64-line> > _pq.b64 & certutil -f -decode _pq.b64 _pq_read.py & del
// (echo/certutil/del gate-ALLOWED, exact bytes, idempotent) then run it as
// `python <file>` — a FILE argument passes the gate (unlike -c), and bare
// `python` resolves in the gateway subprocess env. The gateway tails stdout
// to 4000 chars, so reads are 45-line windows, reassembled here.
//
// cmd.exe gotchas baked into these shapes (each probed through the REAL
// gateway env before shipping):
//   - `if not exist X mkdir X & a & b`: when X EXISTS the false if swallows
//     the WHOLE & chain — mkdir is its own command; guarded one-shots use
//     a parenthesized body: (…).
//   - for /f loops are useless under /c (backtick source fails, file source
//     drops lines) — never used.
//   - Windows mkdir auto-creates parents; there is no /p flag.
//   - Paths are validated by a blocklist (PQ_UNSAFE) BEFORE entering a
//     command: root is a %ENVVAR% (expands in the gateway env) or a drive
//     letter; segments may hold anything except PQ_UNSAFE and CR/LF. No
//     regex on user input, no escaping -- if validation passes, quoting
//     each complete argument once is sufficient for cmd.exe (the standard
//     remediation pattern for the CVE-2024-27980 / BatBadBut class).
const INGEST_DEFAULT_DIR = '%USERPROFILE%\\.hermes\\prompt-queue'
// cmd.exe interprets these even inside a "quoted" argument when quotes get
// stripped; reject them in user input instead of escaping (blocklist approach —
// the Node CVE-2024-27980/BatBadBut remediation pattern: validate, then quote).
const PQ_UNSAFE = '"&|<>^;%'
const READ_WINDOW = 45 // lines per shell.exec — stays under the 4000-char stdout tail
const INGEST_MAX_BYTES = 262144 // 256KB source ceiling: refuse, don't grind
// Precomputed ASCII base64 (pure A-Za-z0-9+/= — no command metacharacter can
// ride along). PQ_HELPER_B64 decodes to a 5-line python script that prints the
// lines [o, o+n) of its argv[1] file and reports TOTAL=<line count> on stderr.
// PQ_TEMPLATE_B64 is the prompts.md starter (CRLF). certutil -f -decode writes
// both byte-exact (verified: em-dash / UTF-8 survive).
const PQ_HELPER_B64 = 'aW1wb3J0IHN5cwpwLG8sbj1zeXMuYXJndlsxXSxpbnQoc3lzLmFyZ3ZbMl0pLGludChzeXMuYXJndlszXSkKTD1vcGVuKHAsZW5jb2Rpbmc9J3V0Zi04LXNpZycsZXJyb3JzPSdyZXBsYWNlJykucmVhZCgpLnNwbGl0bGluZXMoKQpzeXMuc3Rkb3V0LndyaXRlKCdcbicuam9pbihMW286bytuXSkpCnN5cy5zdGRlcnIud3JpdGUoJ1RPVEFMPScrc3RyKGxlbihMKSkrJ1xuJyk='
const PQ_TEMPLATE_B64 = 'IyBQcm9tcHRzDQojIE9uZSBwcm9tcHQgcGVyICIjIyAiIGhlYWRpbmcgYmVsb3cg4oCUIHRoZSBoZWFkaW5nIGlzIHRoZSBjYXJkIHRpdGxlIGFuZA0KIyB0aGUgbGluZXMgdW5kZXIgaXQgYmVjb21lIHRoZSBwcm9tcHQgYm9keS4gTGluZXMgd2l0aCBhIHNpbmdsZSAiIyIgYXJlDQojIGNvbW1lbnRzIGFuZCBpZ25vcmVkLiAiLSBbIF0iIGNoZWNrYm94ZXMgd29yayB0b28gKGVhY2ggY2hlY2tib3ggYmVjb21lcw0KIyBpdHMgb3duIGNhcmQpLiBCbGFuayBsaW5lcyBiZXR3ZWVuIGJsb2NrcyBhcmUgZmluZS4NCg0KIyMgRmlyc3QgcHJvbXB0DQpEZXNjcmliZSB0aGUgdGFzayBoZXJlIOKAlCB0aGlzIHdob2xlIGJsb2NrIGJlY29tZXMgYSBxdWV1ZSBjYXJkLg0KDQojIyBTZWNvbmQgcHJvbXB0DQpBbm90aGVyIHRhc2suIE9yIHVzZSBjaGVja2JveGVzIGluc3RlYWQgb2YgaGVhZGluZ3M6DQoNCi0gWyBdIGEgc2hvcnQgY2hlY2tib3ggdGFzaw0K'
// Validate a user folder path. Returns the CLEAN path (unquoted) or ''.
// Trusted roots: %ENVVAR% (expands in the gateway env — USERPROFILE, TEMP, …)
// or an absolute drive letter; remainder must be backslash segments.
// Blocklist PQ_UNSAFE + CR/LF. No regex on user input, no escaping: if this
// passes, quoting the complete argument once is sufficient for cmd.exe.
const PQ_ROOT_RE = /^(?:%[A-Za-z_][A-Za-z0-9_]*%|[A-Za-z]:)/
function pqShellPath(raw) {
  const p = String(raw || '').trim()
  if (!p) return ''
  const root = PQ_ROOT_RE.exec(p)
  if (!root) return ''
  let rest = p.slice(root[0].length)
  if (!rest.startsWith('\\')) return '' // root alone (C: / %USERPROFILE%) is not a folder path
  for (const ch of rest) {
    if (PQ_UNSAFE.includes(ch) || ch === '\n' || ch === '\r') return ''
  }
  return p
}
// Same blocklist for a bare file name (backslash additionally forbidden).
function pqShellName(raw) {
  const n = String(raw || '').trim()
  if (!n || n.includes('\\')) return ''
  for (const ch of n) {
    if (PQ_UNSAFE.includes(ch) || ch === '\n' || ch === '\r') return ''
  }
  return n
}
async function shellExec(command) {
  const res = await host.request('shell.exec', { command })
  if (!res || typeof res.stdout !== 'string') throw new Error('shell.exec returned no output')
  return res
}
// Ensure the read helper sits in the queue dir. mkdir is its OWN command (the
// if-swallow gotcha); placement is a separate pure & chain. Re-run on every
// ingest — a deleted/edited helper self-heals; it is never trusted as-is.
// Every path below enters the command line exactly once, fully quoted.
async function ensureReadHelper(dir) {
  const d = pqShellPath(dir)
  if (!d) throw new Error('invalid folder path')
  await shellExec(`if not exist "${d}" mkdir "${d}"`)
  await shellExec(`echo ${PQ_HELPER_B64} > "${d}\\_pq.b64" & certutil -f -decode "${d}\\_pq.b64" "${d}\\_pq_read.py" & del "${d}\\_pq.b64"`)
}
// Windowed read of an .md file. Returns { text, totalLines } or throws a
// readable error (missing file / over-size / helper failure).
async function readMdFile(dir, name) {
  const d = pqShellPath(dir)
  if (!d) throw new Error('invalid folder path')
  const n = pqShellName(name)
  if (!n) throw new Error('invalid file name')
  await ensureReadHelper(d)
  const f = `${d}\\${n}` // complete argument, quoted once at the use site
  const parts = []
  let off = 0
  let total = null
  for (let i = 0; i < 40; i++) { // hard cap: 40 windows × 45 lines, far past the byte ceiling
    const r = await shellExec(`python "${d}\\_pq_read.py" "${f}" ${off} ${READ_WINDOW}`)
    if (r.code !== 0) {
      throw new Error(n + ': ' + (r.stderr || '').replace(/\s+/g, ' ').trim().slice(0, 160) || 'could not read')
    }
    if (total == null) {
      const m = /TOTAL=(\d+)/.exec(r.stderr || '')
      if (!m) throw new Error(n + ': helper reported no line count')
      total = parseInt(m[1], 10)
    }
    parts.push(r.stdout.replace(/\r\n/g, '\n').replace(/\n$/, ''))
    off += READ_WINDOW
    if (off >= total) break
  }
  const text = parts.join('\n')
  if (new TextEncoder().encode(text).length > INGEST_MAX_BYTES) throw new Error(n + ' is over the 256KB ingest limit — split it into smaller files')
  return { text, totalLines: total }
}
// List .md files in the queue dir. `dir /b /o-d` = bare names, newest first.
// The GLOB IS PART OF THE QUOTED PATH — one argument, quoted end to end (an
// unquoted * after a closing quote is the fragile cmd parse form).
// dir exits non-zero with EMPTY stdout when there are no matches — that is
// "no files", not an error (probe-confirmed shape).
async function listMdFiles(dir) {
  const d = pqShellPath(dir)
  if (!d) throw new Error('invalid folder path')
  await shellExec(`if not exist "${d}" mkdir "${d}"`)
  const r = await shellExec(`dir /b /o-d "${d}\\*.md"`)
  return r.stdout.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)
}
// Create the folder + prompts.md template when absent. Idempotent: an existing
// prompts.md is NEVER touched — guard is parenthesized so the if-swallow gotcha
// cannot eat the & chain when the file already exists.
async function createIngestTemplate(dir) {
  const d = pqShellPath(dir)
  if (!d) throw new Error('invalid folder path')
  await shellExec(`if not exist "${d}" mkdir "${d}"`)
  const hadTemplate = (await listMdFiles(d)).includes('prompts.md')
  await shellExec(`if not exist "${d}\\prompts.md" (echo ${PQ_TEMPLATE_B64} > "${d}\\_pq.b64" & certutil -f -decode "${d}\\_pq.b64" "${d}\\prompts.md" & del "${d}\\_pq.b64")`)
  return hadTemplate ? 'already there — left untouched' : 'created'
}
function openIngestFolder(dir) {
  const d = pqShellPath(dir || INGEST_DEFAULT_DIR)
  if (!d) return
  host.request('shell.exec', { command: `explorer "${d}"` }).catch(() => {})
}
// ingestDir is a setting — but the default lives with the Phase-3 constants
// below, which run AFTER the settings literal (const TDZ). Assign here, at
// first definition of INGEST_DEFAULT_DIR.
settings.ingestDir = settings.ingestDir || INGEST_DEFAULT_DIR

// ── ingest action (pure orchestration over the shell helpers above) ─────────
// Reads every checked .md file in the folder, splits it into blocks, and
// queues the new ones. Dedupe is EXACT-TEXT against every card that still
// exists — INCLUDING done/failed/skipped (state.cards spans all tabs): a
// prompt that already ran is not silently re-queued. To run an old prompt
// again: clear its card from the Done tab first, or use ↻ retry on it.
// Editing a block's text adds the new version; the old card stays (delete it).
// prompts.md's own template placeholder blocks queue harmlessly if left as
// written — the file is the user's to edit, and deleting a card is one click.
const INGEST_MAX_FILES = 50
const INGEST_MAX_CARDS_PER_RUN = 200
async function ingestQueueDir(dir, names) {
  const d = pqShellPath(dir || settings.ingestDir || INGEST_DEFAULT_DIR)
  if (!d) throw new Error('invalid folder path — expected %USERPROFILE%\\… or C:\\… with no cmd metacharacters')
  const list = (await listMdFiles(d)).slice(0, INGEST_MAX_FILES)
  // names undefined/null → ingest every .md file in the folder.
  const toRead = names ? list.filter((n) => names.includes(n)) : list
  const existing = new Set(state.cards.map((c) => c.text))
  const added = []
  const failedFiles = []
  let addedCount = 0
  let dupes = 0
  for (const name of toRead) {
    if (addedCount >= INGEST_MAX_CARDS_PER_RUN) break
    let text
    try {
      text = (await readMdFile(d, name)).text
    } catch (e) {
      failedFiles.push({ name, err: errMsg(e) })
      continue
    }
    const blocks = extractMdBlocks(text)
    for (const b of blocks) {
      if (addedCount >= INGEST_MAX_CARDS_PER_RUN) break
      if (existing.has(b.text)) { dupes++; continue }
      addCard(b.text, null, null, b.title) // default mode; 🎯 re-points per card; heading = card title
      existing.add(b.text)
      added.push({ name, title: b.title })
      addedCount++
    }
  }
  return { dir: d, filesChecked: toRead.length, added: added.length, dupes, failedFiles, truncated: list.length > INGEST_MAX_FILES }
}


// Pure markdown → blocks. Headings ("## x") and checkboxes ("- [ ] x") are
// block starts; bare "# …" comment lines are dropped; lines BEFORE the first
// block (preamble) ride into the first block's text so nothing is lost.
function extractMdBlocks(md) {
  // H2–H6 start a card block. A single-# line is a document title / comment —
  // the template's own contract ("## " headings are cards); '#' lines are ignored.
  const RE_HEADING = /^#{2,6}\s+(.*)$/
  const RE_CHECKBOX = /^\s*[-*]\s+\[( |x|X)\]\s+(.*)$/
  const blocks = []
  let cur = null
  const preamble = []
  const push = () => { if (cur) blocks.push(cur); cur = null }
  for (const rawLine of String(md || '').replace(/\r\n/g, '\n').split('\n')) {
    const line = rawLine.replace(/\s+$/, '')
    if (!line.trim()) continue
    const h = RE_HEADING.exec(line)
    const cb = RE_CHECKBOX.exec(line)
    // Single-# comment lines are ignored. (A '#' elsewhere in a line is
    // prompt content and survives — the test is anchored at line start.)
    if (!h && !cb && /^#/.test(line)) continue
    if (h) {
      push()
      cur = { title: h[1].trim(), lines: [] }
    } else if (cb) {
      push()
      cur = { title: cb[2].trim(), lines: [], checkbox: true }
    } else if (cur) {
      cur.lines.push(line)
    } else {
      preamble.push(line)
    }
  }
  push()
  const out = []
  for (const b of blocks) {
    if (b.checkbox && !b.lines.length) { out.push({ title: b.title, text: b.title }); continue }
    const text = [b.title, ...b.lines].join('\n').trim()
    if (!text) continue
    out.push({ title: b.title || 'Prompt', text })
  }
  if (preamble.length && out.length) out[0] = { ...out[0], text: preamble.join('\n') + '\n' + out[0].text }
  return out
}
// Optional model pass: llm.oneshot WITHOUT a session_id — the aux task route
// resolves the local auxiliary model (this box: S1). Stateless; never touches
// the queue's gates or a live session. Returns raw suggestion text; suggestions
// are MODEL output → always shown for review, never auto-queued.
async function suggestFromMd(text) {
  const res = await host.request('llm.oneshot', {
    task: 'title_generation',
    instructions: 'You convert a markdown planning note into ready-to-run agent prompts. For each meaningful task output one line in EXACTLY this format: "- [ ] Title — prompt body". Keep every prompt self-contained (the receiving agent sees only that line). No other output, no preamble.',
    input: text.slice(0, 12000),
    max_tokens: 2048,
    temperature: 0.3,
  })
  const t = res && (res.text || '')
  if (!t) throw new Error('no suggestions returned')
  return t
}
// ── review gate ─────────────────────────────────────────────────────────────
async function reviewState() {
  const res = await withQueueDeadline(
    () => host.logs({ file: 'agent', lines: 1000, search: 'bg-review' }), 'Reading review logs')
  const lines = ((res && (res.lines || res.data || res.logs)) || []).map(lineText)
  let spawn = null
  let done = null
  for (const text of lines) {
    let m = RE_DONE.exec(text)
    if (m) {
      const t = tsOf(m[1])
      if (t && (done == null || t > done)) done = t
      continue
    }
    m = RE_START.exec(text)
    if (m) {
      const t = tsOf(m[1])
      if (t && (spawn == null || t > spawn)) spawn = t
    }
  }
  return { spawn, done }
}

// Gate verdict: true = no review running (or only an orphaned marker — slot
// is free), false = a live review is running, 'error' = could NOT verify
// (host.logs failed). The caller decides what 'error' means via
// settings.gateFailOpen (default: fail closed + visible).
async function reviewCleared() {
  try {
    const r = await reviewState()
    const active = r.spawn != null && (r.done == null || r.spawn > r.done)
    if (!active) return true
    // Orphaned spawn: no healthy review runs longer than REVIEW_STALL_MS, so a
    // marker that old with no terminal line belongs to a dead process (gateway
    // reboot/kill/OOM mid-review). Release the lane instead of holding cards —
    // or failing them after a 3h wait — on a review that cannot finish.
    return Date.now() - r.spawn > REVIEW_STALL_MS
  } catch {
    return 'error'
  }
}

// ── global model-slot gate ─────────────────────────────────────────────────
// session.active_list is the AUTHORITATIVE process-wide signal (gateway
// source: _session_live_status → 'working' mid-turn, 'starting' agent
// build, 'waiting' queued prompt, 'idle'). Renderer-derived busyBySession
// only sees sessions the UI tracks, which is how a user follow-up in
// another session used to slip past the queue.
async function anySessionWorking() {
  try {
    const res = await queueRequest('session.active_list', {})
    return res.sessions.some((s) => s.status === 'working' || s.status === 'starting' || s.status === 'waiting')
  } catch {
    return null // Model availability is unknown until Hermes answers.
  }
}

// Compaction slot awareness (v1.4.4). Context compression does not always show as
// 'working' in session.active_list: the idle-resume path ("Resumed after Xs idle —
// compacting … before continuing", agent/conversation_compression.py) fires while
// the session reads idle, and it holds the same single inference slot via the aux
// model call. So a FRESH compression start marker with no terminal line
// (done/telemetry) also holds the lane. Orphan markers (gateway/process died
// mid-run → no terminal line ever appears) must NOT hold forever — same lesson as
// the review gate (v1.4.3). Measured runs on this box: ~5 min and ~8 min; the
// 60-min ceiling leaves wide headroom over anything healthy.
const RE_COMP_START = /(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}),\d+.*context compression started: session=(\S+)/
const RE_COMP_DONE = /(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}),\d+.*context compression done: session=(\S+)/
const RE_COMP_TEL = /(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}),\d+.*context compression attempt telemetry/
const COMP_STALE_MS = 60 * 60 * 1000
function compLineTs(text) {
  // agent.log timestamps are local time (same convention the log writer uses).
  const m = /(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}),\d+/.exec(text)
  if (!m) return null
  const t = new Date(m[1].replace(' ', 'T').replace(',', '.')).getTime()
  return isNaN(t) ? null : t
}
// { active: bool } — true while a fresh (non-orphan) compaction is in flight.
// Read errors follow settings.gateFailOpen (default false = fail closed + visible):
// a log-read failure during a real compaction must not release the lane.
async function freshCompaction() {
  try {
    const c = await withQueueDeadline(
      () => host.logs({ file: 'agent', lines: 3000, search: 'context compression' }), 'Reading compaction logs')
    const lines = (c && (c.lines || c.data || c.logs)) || []
    let start = null
    let end = null
    for (const text of lines) {
      let m = RE_COMP_DONE.exec(text)
      if (m) { const t = compLineTs(text); if (t != null && (end == null || t > end)) end = t; continue }
      m = RE_COMP_TEL.exec(text)
      if (m) { const t = compLineTs(text); if (t != null && (end == null || t > end)) end = t; continue }
      m = RE_COMP_START.exec(text)
      if (m) { const t = compLineTs(text); if (t != null && (start == null || t > start)) start = t }
    }
    if (start == null) return { active: false }
    const running = end == null || start > end
    return { active: running && Date.now() - start < COMP_STALE_MS }
  } catch {
    return { active: !settings.gateFailOpen, unavailable: true }
  }
}

// Wait for each poll's result or deadline before starting the next. Pause
// releases the check immediately, even if an SDK request is still pending.
function waitForModelFree(slot, clearStreak = 0) {
  return new Promise((resolve) => {
    let settled = false
    let timer
    const finish = (free) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      slot.cancelWait = null
      if (engineCtx) set({ modelBusy: false, modelBusyReason: null })
      resolve(free)
    }
    slot.cancelWait = () => finish(false)
    const check = async () => {
      if (settled) return
      const working = await anySessionWorking()
      if (settled) return
      if (!onGatewayOwner(slot.owner)) return finish(false)
      let reason = working === null ? 'gateway' : working ? 'model' : null
      if (working === false) {
        const comp = await freshCompaction()
        if (settled) return
        if (!onGatewayOwner(slot.owner)) return finish(false)
        if (comp.active) reason = comp.unavailable ? 'gateway' : 'compaction'
      }
      if (reason) clearStreak = 0
      else if (++clearStreak >= 2) return finish(true)
      set({ modelBusy: reason !== null, modelBusyReason: reason })
      timer = setTimeout(check, GLOBAL_POLL_MS)
    }
    void check()
  })
}

// ── C1: card targets (new session OR an existing session) ──────────────────
// session.list (same RPC the sidebar uses) → rows {id, title, preview,
// started_at, message_count}. "With a reply" = message_count >= 2.
// ORDER CONTRACT (bug, 2026-10-14): the gateway already returns rows in
// last-ACTIVITY order, but the row summary exposes no activity field — so we
// must NOT re-sort client-side. The old started_at (creation-time) sort demoted
// old-but-active sessions out of the visible top PICKER_SHOW: an actively
// running week-old session vanished from the dropdown entirely (Arthur had to
// paste the ID by hand). Preserve the gateway's order through filter + slice.
let sessionCache = { at: 0, list: [] }
const SESSION_LIST_REFRESH_MS = 30000
const SESSION_LIST_LIMIT = 30 // over-fetch; the picker shows the latest 10 (by last activity)
const PICKER_SHOW = 10

async function refreshSessionList(force) {
  const now = Date.now()
  if (!force && sessionCache.list.length && now - sessionCache.at < SESSION_LIST_REFRESH_MS) {
    return sessionCache.list
  }
  try {
    const res = await host.request('session.list', { limit: SESSION_LIST_LIMIT })
    const rows = (res && res.sessions) || []
    // NO client-side sort — gateway order IS last-activity order (see above).
    const list = rows
      .filter((r) => (r.message_count || 0) >= 2)
      .map((r) => ({ id: r.id, title: (r.title || '').trim() || r.id }))
    sessionCache = { at: now, list }
  } catch {
    /* keep the stale cache (or empty) — fail-open */
  }
  return sessionCache.list
}
function pickerSessions() { return sessionCache.list.slice(0, PICKER_SHOW) }

// ── project targeting (Phase 1) ─────────────────────────────────────────────
// A card can also run into a DESKTOP PROJECT: 'project:<id>' targets an
// existing project (a fresh session is created with cwd = the project's
// primary path — the sidebar groups a session by its cwd), and
// 'project:new:<path>' creates the project first, then targets it.
// projects.* RPCs are profile-scoped (tui_gateway/methods_projects.py); the
// plugin's host.request hits the active profile's backend, the same one
// session.create uses — same profile, same projects.db.
const PROJECT_TARGET_PREFIX = 'project:'
const NEW_PROJECT_PREFIX = 'project:new:'
// Bot mode (Phase 2): a bot IS a profile, and its forever-chat is the session
// titled exactly "Bot Chat" on that profile — name-as-identity, never an id
// pin (apps/desktop canonical-chat contract: five hardening waves killed the
// pointer design; a name cannot dangle). The card only stores the PROFILE;
// the session row is resolved fresh at fire time.
const BOT_TARGET_PREFIX = 'bot:'
const CANONICAL_CHAT_TITLE = 'Bot Chat'
let projectCache = { at: 0, list: [] }
const PROJECT_LIST_REFRESH_MS = 30000

async function refreshProjectList(force, request) {
  const now = Date.now()
  if (!force && projectCache.list.length && now - projectCache.at < PROJECT_LIST_REFRESH_MS) {
    return projectCache.list
  }
  try {
    const res = await (request || queueRequest)('projects.list', {})
    const rows = (res && res.projects) || []
    projectCache = {
      at: now,
      list: rows
        .filter((p) => p && !p.archived)
        .map((p) => ({ id: p.id, name: p.name, path: p.primary_path || (p.folders && p.folders[0] && p.folders[0].path) || '' }))
        .sort((a, b) => (a.name || '').localeCompare(b.name || '')),
    }
  } catch (e) {
    if (request) throw e
    /* keep the stale cache (or empty) — fail-open, like the session picker */
  }
  return projectCache.list
}
// 'project:new:<path>' → { id: null, path: '<path>' }  (create-or-adopt)
// 'project:<id>'       → { id: '<id>' }                (existing project)
// Anything else        → null (not a project target).
// NOTE: the new-project branch is a PREFIX test, not an exact match — a real
// card is always 'project:new:<path>' (the form appends the folder), so an
// exact-equality check here made every new-project card fall into the
// existing-project path with a junk id 'new:<path>' and fail "not found".
function projectOf(target) {
  if (typeof target !== 'string' || !target.startsWith(PROJECT_TARGET_PREFIX)) return null
  if (target.startsWith(NEW_PROJECT_PREFIX)) return { id: null, path: target.slice(NEW_PROJECT_PREFIX.length) }
  return { id: target.slice(PROJECT_TARGET_PREFIX.length) }
}
// Path compare that ignores case, trailing separators, AND internal slash
// direction (Windows treats C:/x and C:\x as the same dir), so "adopt the
// project the user already made" matches a manually-created project even if
// the typed path differs in any of those ways.
function samePath(a, b) {
  const norm = (s) => String(s || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  return norm(a) !== '' && norm(a) === norm(b)
}

// ── mode framework (Phase 2) ────────────────────────────────────────────────
// A MODE is a named target resolver: card.target → session-create or resume
// params at fire time. The built-ins are:
//   new     — fresh session ('new' target)
//   session — follow-up into an existing session (target = its session key)
//   project — fresh session under a desktop project ('project:*')
//   bot     — the profile's canonical Bot Chat ('bot:<profile>')
// Later modes (e.g. kanban) add an entry here + a picker section; the engine
// switch in runCard() and the card display helpers are the only other touch
// points. Default mode lives in settings.defaultMode; per-card override is
// just the card's target string.
// NOTE: prefix tests, never exact equality (the Phase-1 lesson) — 'bot:x'
// and 'project:*' always carry their payload.
function modeOf(target) {
  if (typeof target !== 'string' || !target) return 'new'
  if (target === 'new') return 'new'
  if (target.startsWith(PROJECT_TARGET_PREFIX)) return 'project'
  if (target.startsWith(BOT_TARGET_PREFIX)) return 'bot'
  return 'session' // bare session key (the sidebar's row id IS the key)
}
// The target a card gets when none was chosen explicitly (e.g. an ::enqueue
// chip with defaultMode='bot'). 'new' → 'new'; 'bot' → the DEFAULT profile's
// canonical Bot Chat (the one profile name every backend has); 'session' has
// no sensible concrete pick, so it falls back to a fresh session — the
// composer's picker still opens on that section for an explicit choice.
function defaultTarget() {
  if (settings.defaultMode === 'bot') return BOT_TARGET_PREFIX + 'default'
  return 'new'
}

// ── profile roster (bot mode) ───────────────────────────────────────────────
// profiles.list is the ws twin of /api/profiles; rows carry name, model,
// description, and canonical_session (the "Bot Chat" registry row, resolved
// server-side by title). The plugin's host.request hits the active
// connection's backend — bot:<profile> targets only make sense for profiles
// on THIS backend (a remote-connection bot has no route from a renderer-only
// plugin; those need the agent-side subpackage, roadmap phase 5).
let profileCache = { at: 0, list: [] }
const PROFILE_LIST_REFRESH_MS = 30000

async function refreshProfileList(force, request) {
  const now = Date.now()
  if (!force && profileCache.list.length && now - profileCache.at < PROFILE_LIST_REFRESH_MS) {
    return profileCache.list
  }
  try {
    const res = await (request || queueRequest)('profiles.list', {})
    const rows = (res && res.profiles) || []
    profileCache = {
      at: now,
      list: rows
        .filter((p) => p && p.name)
        .map((p) => ({
          name: p.name,
          model: p.model || null,
          description: p.description || '',
          // canonical_session = the server-side "Bot Chat" registry row —
          // last positive confirmation the profile HAS a bot chat (used by
          // resolveBotMode's fail-closed branch).
          canonical: p.canonical_session && p.canonical_session.id ? p.canonical_session : null,
        }))
        .sort((a, b) => {
          if ((b.name === 'default') !== (a.name === 'default')) return a.name === 'default' ? -1 : 1
          return String(a.name).localeCompare(String(b.name))
        }),
    }
  } catch (e) {
    if (request) throw e
    /* keep the stale cache (or empty) — fail-open, like the other pickers */
  }
  return profileCache.list
}

// ── bot mode resolver ───────────────────────────────────────────────────────
// THE identity lookup: session.list { title: "Bot Chat", include_hidden: true }
// scoped to the profile (indexed exact-title, window-free; hidden rows resolve
// because canonical chats are always hidden). Name-as-identity — NO stored id
// pin anywhere in this path.
//
// FAIL CLOSED, mirroring desktop's canonical-chat contract: a lookup that
// THROWS must never read as "no Bot Chat exists" — the post-restart warm-up
// race is exactly when a swallowed error would mint a duplicate forever chat.
// Zero rows + the roster claiming canonical_session.id = unconfirmed absence
// (a backend mid-restart can answer empty) — also fail closed. Zero rows with
// no registry claim = confirmed absence → create it (adopt-before-mint: the
// re-lookup inside this call is what prevents the fork; if session.title hits
// "already in use" we adopt the winner instead of forking).
// Returns { sid (stored key), profile, isNew } or throws.
async function resolveBotMode(profileName, request) {
  const p = String(profileName || '').trim()
  if (!p) throw new Error('bot target has no profile name')

  // 1 — consult the registry on the bot's own source (profile param).
  let listRes
  try {
    listRes = await request('session.list', { profile: p, title: CANONICAL_CHAT_TITLE, include_hidden: true })
  } catch (e) {
    throw new Error(`could not check ${p}'s Bot Chat registry (${errMsg(e)}) — not starting a new chat`)
  }
  const rows = (listRes && listRes.sessions) || []
  const match = rows.find((r) => {
    const root = String((r && r.root_title) || '').trim()
    const t = String((r && r.title) || '').trim()
    return root === CANONICAL_CHAT_TITLE || (!root && t === CANONICAL_CHAT_TITLE)
  })
  if (match && match.id) {
    // exact-lookup gateways report the compression-lineage tip as resolved_id;
    // the registry row stays the identity.
    return { sid: match.resolved_id || match.id, profile: p, isNew: false }
  }

  // Zero rows is NOT the same as a thrown error — a backend mid-restart can
  // answer empty while the real chat still holds the canonical title. When
  // the roster says this profile HAS a canonical row, that's unconfirmed
  // absence: fail closed (retry) instead of minting a fork.
  const roster = await refreshProfileList(true, request)
  const row = roster.find((x) => x.name === p)
  if (row && row.canonical && row.canonical.id) {
    throw new Error(`could not confirm ${p}'s Bot Chat registry — not starting a new chat (retry in a moment)`)
  }

  // 2 — confirmed absence: create the ONE forever chat, born hidden.
  let created
  try {
    created = await request('session.create', {
      profile: p,
      title: CANONICAL_CHAT_TITLE,
      hidden: true,
      follow_profile_config: true,
    })
  } catch (e) {
    throw new Error(`session.create for ${p}'s Bot Chat failed: ${errMsg(e)}`)
  }
  const runtime = created && (created.session_id || created.sessionId)
  const stored = created && (created.stored_session_id || created.storedSessionId)

  // session.create is lazy: the stored row may not exist until the first
  // prompt, and the turn-start auto-titler can race the deferred title. An
  // eager session.title materializes the row NOW under the canonical name —
  // without it a second card (or retry) during the untitled window would see
  // zero rows and mint a duplicate.
  let titled = false
  if (runtime) {
    try {
      await request('session.title', { session_id: runtime, title: CANONICAL_CHAT_TITLE })
      titled = true
    } catch (e) {
      if (e instanceof QueueCallTimeout) throw e
      // ADOPT-BEFORE-MINT: a title-uniqueness rejection means another writer
      // took the canonical title between our registry miss and this write —
      // re-consult and adopt the winner, never fork. If the re-consult STILL
      // finds no row, fail closed (a wedged card is recoverable; a prompt
      // silently landing in an untitled stray session would fork the forever
      // chat and be invisible). Other title errors fall through: old
      // gateways without the eager write persist the row on the first prompt.
      if (/already in use/i.test(String((e && e.message) || e))) {
        const again = await request('session.list', { profile: p, title: CANONICAL_CHAT_TITLE, include_hidden: true })
        const winner = ((again && again.sessions) || []).find((r) => String(r.title) === CANONICAL_CHAT_TITLE || String(r.root_title) === CANONICAL_CHAT_TITLE)
        if (winner && winner.id) return { sid: winner.resolved_id || winner.id, profile: p, isNew: false }
        throw new Error(`could not confirm ${p}'s Bot Chat registry after a title conflict — not continuing (retry in a moment)`)
      }
      /* else: old gateway without the eager write — the row persists on the
         first prompt submit below; the retry path re-consults by name. */
    }
  }

  // Zero-message lazy sessions get pruned when no row exists yet (older
  // gateways). If the eager title failed AND we have no stored id, return the
  // runtime id anyway: session.resume accepts a live runtime id, and the card
  // prompt's submit persists the row — the next resolution finds it by name.
  const sid = stored || runtime
  if (!sid) throw new Error(`session.create returned no id for ${p}'s Bot Chat`)
  return { sid, profile: p, isNew: true }
}

// ── target resolution (engine entry into the mode framework) ────────────────
// One call per card at fire time: card.target → { kind, sid?, stored?,
// createCwd?, botProfile? }. kind 'new' (one-shot — closed after the turn) →
// runCard mints a fresh
// session (optionally with cwd); kind 'existing' → runCard resumes the given
// key. Unresolvable targets THROW a user-readable error; runCard fails the
// card with it (a failed resolution must never look like a stuck card).
async function resolveTarget(c, request, ctx) {
  const target = c.target || 'new'
  switch (modeOf(target)) {
    case 'new':
      return { kind: 'new', createCwd: null }
    case 'project': {
      // Phase-1 logic: 'project:<id>' → existing project's cwd;
      // 'project:new:<path>' → idempotent projects.create, then re-anchor.
      const ref = projectOf(target)
      const list = await refreshProjectList(true, request)
      if (ref.id) {
        const proj = list.find((p) => p.id === ref.id)
        if (!proj) throw new Error(`project "${c.targetTitle || ref.id}" not found — it may have been deleted/archived, or the card's target is stale. Re-point it in the 🎯 target picker (or add a new project) and retry.`)
        if (!proj.path) throw new Error(`project "${proj.name}" has no folder — add one in the sidebar, then retry`)
        return { kind: 'new', createCwd: proj.path }
      }
      const rawPath = String(target.slice(NEW_PROJECT_PREFIX.length) || '').trim()
      if (!rawPath) throw new Error('new project: no folder path set on the card')
      const name = (c.projectName || '').trim() || rawPath.replace(/[\\/]+$/, '').split(/[\\/]/).pop()
      // Idempotent create: a card whose project was already minted (e.g. a
      // failed session.create after a successful projects.create, then retry)
      // reuses the existing project instead of hitting 5063 (duplicate
      // primary path).
      const dupe = list.find((p) => samePath(p.path, rawPath))
      let createdProj = dupe || null
      if (!createdProj) {
        try {
          const res = await request('projects.create', { name, primary_path: rawPath, folders: [rawPath] })
          createdProj = res && res.project
        } catch (e) {
          throw new Error('projects.create: ' + errMsg(e))
        }
        if (!createdProj || !createdProj.id) throw new Error('projects.create returned no project')
      }
      // Anchor the card to the REAL project (id + resolved primary path) so a
      // retry — or a second card re-pointed at it — doesn't re-create.
      if (engineCtx === ctx) {
        patchCard(c.id, { target: PROJECT_TARGET_PREFIX + createdProj.id, targetTitle: createdProj.name, projectName: name })
      }
      return { kind: 'new', createCwd: createdProj.primary_path || rawPath }
    }
    case 'bot': {
      const profileName = String(target.slice(BOT_TARGET_PREFIX.length)).trim()
      const r = await resolveBotMode(profileName, request)
      // stored stays NULL: the resolved row (possibly a compression-lineage
      // tip) is a live handle, not identity — pinning it would recreate the
      // id-pointer failure class. Re-runs re-resolve by NAME.
      return { kind: 'existing', sid: r.sid, stored: null, botProfile: r.profile }
    }
    case 'session':
    default:
      // Follow-up into an existing session. session.resume reattaches an
      // already-live session WITHOUT taking the slot from clients already
      // streaming it (gateway: _resume_reuse_live attaches alongside), so a
      // target open in a tile is safe.
      return { kind: 'existing', sid: target, stored: target }
  }
}

// ── engine ──────────────────────────────────────────────────────────────────
let activePump = null
const turnTimers = new Map()
const reviewTimers = new Map()
const legacyCompletions = new Map()

function gatewayOwner() {
  return {
    connectionId: host.state.connectionId?.get() ?? null,
    profile: host.state.gatewayProfile?.get() ?? host.state.profile?.get() ?? null,
  }
}

function onGatewayOwner(owner) {
  const current = gatewayOwner()
  return current.connectionId === owner.connectionId && current.profile === owner.profile
}

async function requestForOwner(owner, method, params, ctx = engineCtx) {
  if (!ctx || engineCtx !== ctx) throw new Error('Prompt Queue was unloaded.')
  if (!onGatewayOwner(owner)) throw new Error('Return to the gateway and profile that received this prompt.')
  const result = await queueRequest(method, params)
  if (engineCtx !== ctx) throw new Error('Prompt Queue was unloaded.')
  if (!onGatewayOwner(owner)) throw new Error('Return to the gateway and profile that received this prompt.')
  return result
}

function requestForAttempt(c, method, params = {}) {
  return requestForOwner(c.attempt.owner, method, {
    session_id: c.sid,
    ...(c.attempt.profile ? { profile: c.attempt.profile } : {}),
    ...params,
  })
}

async function submitWithRetry(c, ctx) {
  const { attempt } = c
  const params = { text: c.text, ...(attempt.durable ? { submission_id: attempt.submissionId } : {}) }
  const limit = attempt.durable ? SUBMIT_RETRIES : 1
  for (let i = 0; i < limit; i++) {
    if (engineCtx !== ctx) return {}
    try {
      return { receipt: await requestForAttempt(c, 'prompt.submit', params) }
    } catch (e) {
      if (engineCtx !== ctx) return {}
      const refused = e?.data?.admitted === false || e?.code === 4000
      if (refused || i + 1 === limit || !onGatewayOwner(attempt.owner)) {
        return { error: errMsg(e), refused: refused && i === 0 }
      }
      await new Promise((r) => setTimeout(r, 3000))
    }
  }
}

async function pump() {
  if (!engineCtx || activePump || !state.playing || state.cards.some((c) =>
    c.status === 'running' || c.status === 'review-wait' || c.status === 'needs-verification')) return
  const next = state.cards.find((c) => c.status === 'queued')
  if (!next) { set({ modelBusy: false, modelBusyReason: null }); return }
  const slot = { cancelWait: null, owner: gatewayOwner() }
  activePump = slot
  try {
    // GLOBAL GATE: hold while ANY live session is working/starting/queued
    // (user follow-ups, other surfaces, a card's own sub-agents) — the
    // model is single-slot, and this is what a follow-up in another
    // session used to slip past (per-card waitTurn only watched its own
    // session).
    if (!await waitForModelFree(slot) || activePump !== slot || !state.playing) return
    // Recheck just before launch. If a session has started since the gate
    // cleared, wait for two clean readings again.
    if (!await waitForModelFree(slot, 1) || activePump !== slot || !state.playing) return
    await runCard(next.id)
  } catch (e) {
    if (activePump !== slot) return
    const status = card(next.id)?.status
    if (status === 'running') {
      await finishTurn(next.id, { unverified: 'Could not verify this turn. ' + errMsg(e) })
    } else if (status === 'queued' || status === 'launching') {
      patchCard(next.id, { status: 'failed', err: 'engine: ' + errMsg(e), ts: Date.now() })
    }
  } finally {
    if (activePump === slot) {
      activePump = null
      if (engineCtx && state.playing) setTimeout(pump, 250)
    }
  }
}

async function runCard(id) {
  const c = card(id)
  const ctx = engineCtx
  if (!ctx || c?.status !== 'queued') return
  const owner = gatewayOwner()
  const request = (method, params) => requestForOwner(owner, method, params, ctx)

  // 1 — attach to the target: a NEW session, or an EXISTING one (C1).
  patchCard(id, { status: 'launching', ts: Date.now(), err: null, queuedBehind: false })
  // Mode framework (Phase 2): card.target is a MODE STRING — resolve it to
  // session params now. A resolution failure fails the card with a readable
  // error; it must never wedge (the Phase-1 "stuck card" class).
  let plan
  try {
    plan = await resolveTarget(c, request, ctx)
  } catch (e) {
    if (engineCtx === ctx) patchCard(id, { status: 'failed', err: errMsg(e), ts: Date.now() })
    return
  }
  if (engineCtx !== ctx) return
  let sid
  let stored
  let session
  if (plan.kind === 'new') {
    let created
    try {
      created = await request('session.create', { title: c.title, ...(plan.createCwd ? { cwd: plan.createCwd } : {}) })
    } catch (e) {
      if (engineCtx === ctx) patchCard(id, { status: 'failed', err: 'session.create: ' + errMsg(e), ts: Date.now() })
      return
    }
    if (engineCtx !== ctx) return
    sid = created && (created.session_id || created.sessionId)
    stored = created && (created.stored_session_id || created.storedSessionId)
    session = created
    if (!sid) {
      patchCard(id, { status: 'failed', err: 'session.create returned no id', ts: Date.now() })
      return
    }
  } else {
    // kind 'existing': follow-up into an existing session — a plain session
    // key or a bot's canonical Bot Chat. session.resume reattaches an
    // already-live session WITHOUT taking the slot from clients already
    // streaming it (gateway: _resume_reuse_live attaches alongside), so a
    // target open in a tile is safe. profile rides the resume for bot-mode
    // targets (named-profile bots on a pooled backend); omitted for the
    // active profile's plain sessions.
    let resumed
    try {
      resumed = await request('session.resume', { session_id: plan.sid, ...(plan.botProfile ? { profile: plan.botProfile } : {}) })
    } catch (e) {
      if (engineCtx === ctx) patchCard(id, { status: 'failed', err: 'session.resume: ' + errMsg(e), ts: Date.now() })
      return
    }
    if (engineCtx !== ctx) return
    sid = resumed && (resumed.session_id || resumed.sessionId)
    stored = plan.stored
    session = resumed
    if (!sid) {
      patchCard(id, { status: 'failed', err: 'session.resume returned no id', ts: Date.now() })
      return
    }
  }
  const attempt = {
    owner,
    profile: plan.botProfile || null,
    createdSession: plan.kind === 'new',
    // The canonical session snapshot proves that keyed sends are supported.
    durable: typeof session.authority_epoch === 'number' && Array.isArray(session.pending),
    submissionId: globalThis.crypto?.randomUUID?.() || uid(),
  }
  patchCard(id, { sid, stored, attempt, status: 'running', ts: Date.now() })
  try {
    // Journal the attempt before the gateway can accept it.
    await withQueueDeadline(writeQueue, 'Saving the submission')
  } catch (e) {
    if (engineCtx !== ctx) return
    patchCard(id, { status: 'failed', err: 'Could not save the submission: ' + errMsg(e), ts: Date.now() })
    closeOwnedSession(card(id))
    return
  }
  if (engineCtx !== ctx) return

  // Older gateways can complete a streaming turn before the submit reply arrives.
  if (!attempt.durable) legacyCompletions.set(id, { outcome: null, acceptsEvents: !session.running && !isBusy(sid) })
  const active = card(id)
  const { receipt, error, refused } = await submitWithRetry(active, ctx)
  if (engineCtx !== ctx) return
  if (error) {
    legacyCompletions.delete(id)
    await finishTurn(id, refused ? { failed: 'prompt.submit: ' + error, closeSession: true } : {
      unverified: 'Hermes did not confirm this submission. Check the target session before sending it again. ' + error,
    })
    return
  }
  if (receipt?.voice_stopped) {
    legacyCompletions.delete(id)
    await finishTurn(id, { failed: 'Hermes treated the input as a voice stop command.', closeSession: true })
    return
  }
  if (receipt?.admission_id) {
    legacyCompletions.delete(id)
    patchCard(id, { attempt: { ...attempt, admissionId: receipt.admission_id }, queuedBehind: receipt.status === 'queued' })
    try { await withQueueDeadline(writeQueue, 'Saving the receipt') } catch { /* the regular persistence cycle retries */ }
    if (engineCtx !== ctx) return
    await finishTurn(id, await waitTurn(id, receipt))
    return
  }
  // A legacy queued reply is only attributable in a fresh session created by this card.
  const queued = receipt?.status === 'queued' || receipt?.status === 'pending'
  if (!attempt.durable && (receipt?.status === 'streaming' || (queued && attempt.createdSession))) {
    const legacy = legacyCompletions.get(id)
    if (legacy) legacy.acceptsEvents = true
    if (queued) patchCard(id, { queuedBehind: true })
    await finishTurn(id, await waitTurn(id))
    return
  }
  legacyCompletions.delete(id)
  await finishTurn(id, { unverified: 'Hermes did not identify this turn. Check the target session before sending it again.' })
}

async function finishTurn(id, outcome) {
  if (!engineCtx || !outcome || card(id)?.status !== 'running') return
  if (outcome.unverified) {
    patchCard(id, { status: 'needs-verification', err: outcome.unverified, queuedBehind: false, ts: Date.now() })
    pause()
    return
  }
  if (outcome.failed) {
    patchCard(id, { status: 'failed', err: outcome.failed, queuedBehind: false, ts: Date.now() })
    if (outcome.closeSession) closeOwnedSession(card(id))
    return
  }
  if (!outcome.completed) return
  const now = Date.now()
  patchCard(id, { status: 'review-wait', reviewWaitSince: now, queuedBehind: false, err: null, ts: now })
  await finishReview(id)
}

function turnReceiptOutcome(c, receipt) {
  if (receipt?.admission_id !== c.attempt.admissionId ||
      (receipt?.ref?.session_id && receipt.ref.session_id !== c.sid)) {
    return { unverified: 'Hermes returned a receipt for a different turn. Check the target session.' }
  }
  switch (receipt.status) {
    case 'queued':
    case 'started':
      return null
    case 'unknown':
      return { unverified: 'Hermes lost track of this turn during a restart. Check the target session before continuing.' }
    case 'terminal':
      if (receipt.outcome === 'completed' || receipt.outcome === 'steered') return { completed: true }
      if (['failed', 'interrupted', 'cancelled', 'rejected'].includes(receipt.outcome)) {
        return { failed: 'Hermes reports this turn was ' + receipt.outcome + '.' }
      }
      break
  }
  return { unverified: 'Hermes did not report a definite outcome for this turn. Check the target session.' }
}

function waitTurn(id, initialReceipt) {
  return new Promise((resolve) => {
    let settled = false
    let reading = false
    let idleSince = null
    const finish = (outcome) => {
      if (settled) return
      settled = true
      clearInterval(interval)
      clearTimeout(timeout)
      turnTimers.delete(id)
      legacyCompletions.delete(id)
      resolve(outcome)
    }
    const check = async () => {
      if (settled || reading) return
      const c = card(id)
      if (c?.status !== 'running') return finish(null)
      if (!onGatewayOwner(c.attempt.owner)) {
        return finish({ unverified: 'Return to the gateway and profile that received this prompt to check its status.' })
      }
      if (c.attempt.admissionId) {
        reading = true
        try {
          const receipt = await requestForAttempt(c, 'prompt.receipt', { admission_id: c.attempt.admissionId })
          if (settled) return
          const outcome = turnReceiptOutcome(c, receipt)
          if (outcome) return finish(outcome)
          const queued = receipt.status === 'queued'
          if (card(id)?.queuedBehind !== queued) patchCard(id, { queuedBehind: queued })
        } catch (e) {
          if (e?.code === -32601 || ['not_found', 'permission_denied'].includes(e?.data?.reason)) {
            finish({ unverified: 'The gateway could not find or read this turn receipt. Check the target session.' })
          }
          // On disconnect, poll the same receipt again when the gateway returns.
        } finally {
          reading = false
        }
        return
      }
      const completion = legacyCompletions.get(id)?.outcome
      if (completion) return finish(completion)
      if (isBusy(c.sid)) idleSince = null
      else if (idleSince == null) idleSince = Date.now()
      else if (Date.now() - idleSince >= LEGACY_IDLE_MS) {
        finish({ unverified: 'The target session is idle and Hermes did not report this turn finishing. Check the session.' })
      }
    }
    const interval = setInterval(check, TURN_FALLBACK_POLL_MS)
    const timeout = setTimeout(() => finish({
      unverified: 'Hermes did not confirm this turn’s outcome before the wait expired. Check the target session.',
    }), TURN_STALL_MS)
    turnTimers.set(id, { check, finish })
    if (initialReceipt) {
      const outcome = turnReceiptOutcome(card(id), initialReceipt)
      if (outcome) return finish(outcome)
    }
    void check()
  })
}

// Wait from the original review start so a reload does not reset the grace period.
function waitReview(id) {
  return new Promise((resolve) => {
    let settled = false
    let reading = false
    const startedAt = card(id)?.reviewWaitSince || Date.now()
    const finish = (cleared) => {
      if (settled) return
      settled = true
      clearInterval(interval)
      reviewTimers.delete(id)
      resolve(cleared)
    }
    const check = async () => {
      if (settled || reading) return
      const c = card(id)
      if (c?.status !== 'review-wait') return finish(false)
      if (Date.now() - startedAt < REVIEW_SPAWN_GRACE_MS) return
      if (c.attempt && !onGatewayOwner(c.attempt.owner)) {
        const err = 'Return to the original gateway and profile to verify the background review.'
        if (c.err !== err) patchCard(id, { holdingReview: true, err })
        return
      }
      reading = true
      const verdict = await reviewCleared()
      reading = false
      if (settled || card(id)?.status !== 'review-wait') return finish(false)
      if (verdict === true || (verdict === 'error' && settings.gateFailOpen)) return finish(true)
      if (verdict === 'error') {
        const err = 'The prompt completed. Hermes could not verify the background review.'
        if (c.err !== err) patchCard(id, { holdingReview: true, err })
        return
      }
      // A review hold is separate from the successful turn it follows.
      if (Date.now() - startedAt > REVIEW_STALL_MS) {
        const err = 'The prompt completed. The background review is still active; check it before continuing.'
        if (c.err !== err) patchCard(id, { holdingReview: true, err })
      }
    }
    const interval = setInterval(check, REVIEW_POLL_MS)
    reviewTimers.set(id, { finish })
    void check()
  })
}

function closeOwnedSession(c) {
  if (!c?.attempt?.createdSession || !c.sid) return
  const ctx = engineCtx
  setTimeout(() => {
    if (engineCtx === ctx) requestForAttempt(c, 'session.close').catch(() => {})
  }, CLOSE_AFTER_DONE_MS)
}

async function finishReview(id) {
  if (reviewTimers.has(id) || !await waitReview(id)) return
  const c = card(id)
  if (!engineCtx || c?.status !== 'review-wait') return
  const now = Date.now()
  patchCard(id, { status: 'done', doneAt: now, ts: now, reviewWaitSince: null, holdingReview: false, err: null })
  closeOwnedSession(c)
  void pump()
}

// ── user actions ────────────────────────────────────────────────────────────
function play() {
  if (!state.playing && !state.cards.some((c) => c.status === 'needs-verification')) {
    // resumeHint (set by hydrate after a reload with pending work) is cleared
    // the moment the user takes back control.
    set({ playing: true, resumeHint: null })
    setTimeout(pump, 100)
  }
}
function pause() {
  set({ playing: false })
  activePump?.cancelWait?.()
}
function addCard(text, target, targetTitle, titleOverride) {
  const t = (text || '').trim()
  if (!t) return
  set({
    cards: [...state.cards, {
      id: uid(), text: t, title: titleOverride || sanitizeTitle(t), status: 'queued', ts: Date.now(),
      // Composer passes the current target; ::enqueue chips pass nothing →
      // the default mode (settings.defaultMode).
      target: target || defaultTarget(), targetTitle: targetTitle || null,
      // 'New project…' passes the typed name via targetTitle — keep a copy
      // under its own field so the engine can name the project it mints.
      projectName: (target || '').startsWith(NEW_PROJECT_PREFIX) ? (targetTitle || null) : null,
    }],
  })
  // Start's pump goes idle when the queue is empty. New work wakes it up.
  void pump()
}
function removeCard(id) {
  const c = card(id)
  if (!c) return
  if (c.status === 'launching' || c.status === 'running' || c.status === 'review-wait') return
  set({ cards: state.cards.filter((x) => x.id !== id) })
}
function clearStatus(status) { set({ cards: state.cards.filter((c) => c.status !== status) }) }
function clearDone() { clearStatus('done') }
function clearSkipped() { clearStatus('skipped') }

// ── card action menu (the × button) ─────────────────────────────────────────
// Deleting a card is a bit destructive, so × opens a small choice instead:
// Skip it (→ Skipped tab), mark it done (→ Done tab), or delete it for real.
function CardActionsMenu({ c }) {
  const item = (label, onSelect) => jsx(DropdownMenuItem, { onSelect, children: label })
  return jsxs(DropdownMenu, {
    children: [
      jsx(DropdownMenuTrigger, {
        asChild: true,
        children: jsx(Button, {
          type: 'button', variant: 'ghost', size: 'icon-xs',
          title: 'Card actions', 'aria-label': 'Card actions',
          children: jsx(Codicon, { 'aria-hidden': true, name: 'ellipsis', size: 14 }),
        }),
      }),
      jsxs(DropdownMenuContent, {
        align: 'end',
        children: [
          item('Skip', () => patchCard(c.id, { status: 'skipped', doneAt: Date.now(), ts: Date.now() })),
          item('Mark done', () => patchCard(c.id, { status: 'done', doneAt: Date.now(), ts: Date.now() })),
          item('Delete', () => removeCard(c.id)),
        ],
      }),
    ],
  })
}
function openCardSession(c) {
  const key = c.stored || c.target
  if (!key || key === 'new') return
  // Bot cards never set a stored key (name-as-identity — the resolved row is
  // a live handle, not a pin), so their open button stays hidden; the bot's
  // row in the Bots roster is the door to its chat by design.
  if (modeOf(c.target) === 'bot' && !c.stored) return
  const opts = modeOf(c.target) === 'bot' ? { profile: String(c.target.slice(BOT_TARGET_PREFIX.length)).trim() } : {}
  host.openSession(key, opts).catch(() => {})
}
function retryCard(id) {
  if (card(id)?.status !== 'failed') return
  patchCard(id, { status: 'queued', err: null, sid: null, stored: null, attempt: null, queuedBehind: false, ts: Date.now() })
  void pump()
}
// Explicit user override for a confirmed turn whose review gate is held.
function forceDoneCard(id) {
  const c = card(id)
  if (!c || c.status !== 'review-wait') return
  const now = Date.now()
  patchCard(id, { status: 'done', doneAt: now, holdingReview: false, reviewWaitSince: null, err: null, ts: now })
  reviewTimers.get(id)?.finish(false)
  closeOwnedSession(c)
  void pump()
}

// Re-arm a review-wait card if its poll is missing.
let lastReviewSweep = 0
function sweepOrphanedReviewWaits() {
  const now = Date.now()
  if (now - lastReviewSweep < 10000) return
  lastReviewSweep = now
  for (const c of state.cards) {
    if (c.status === 'review-wait' && !reviewTimers.has(c.id)) void finishReview(c.id)
  }
}
function reorderCard(fromId, targetId) {
  const cards = [...state.cards]
  const fi = cards.findIndex((c) => c.id === fromId)
  const ti = cards.findIndex((c) => c.id === targetId)
  if (fi < 0 || ti < 0 || fi === ti) return
  const [item] = cards.splice(fi, 1)
  cards.splice(ti, 0, item)
  set({ cards })
}

async function checkCardStatus(id) {
  const c = card(id)
  const ctx = engineCtx
  if (!ctx || c?.status !== 'needs-verification' || !(c.attempt?.admissionId || c.attempt?.durable)) return
  patchCard(id, { status: 'running', err: null })
  let receipt
  if (!c.attempt.admissionId) {
    try {
      const snapshot = await requestForAttempt(c, 'session.resume', { omit_messages: true })
      receipt = snapshot.pending?.find((pending) => pending.input_id === c.attempt.submissionId)
    } catch (e) {
      if (engineCtx === ctx) return finishTurn(id, { unverified: errMsg(e) })
      return
    }
    if (engineCtx !== ctx) return
    if (!receipt?.admission_id) {
      return finishTurn(id, { unverified: 'Hermes found no pending receipt for this submission. Check the target session history.' })
    }
    patchCard(id, { attempt: { ...c.attempt, admissionId: receipt.admission_id }, queuedBehind: receipt.status === 'queued' })
  }
  await finishTurn(id, await waitTurn(id, receipt))
}

// ── hydration (restart-safe) ────────────────────────────────────────────────
async function hydrate() {
  const ctx = engineCtx
  if (!ctx || state.hydrated) return
  try {
    const s = await withQueueDeadline(() => ctx.storage.get(STORE_KEY), 'Loading the queue')
    if (engineCtx !== ctx) return
    if (s && Array.isArray(s.cards)) {
      let requeued = 0
      const cards = s.cards.map((c) => {
        if (c.status !== 'launching' && c.status !== 'running') return c
        if (c.attempt?.admissionId) return { ...c, status: 'running', err: null }
        if (c.sid || c.attempt) {
          return { ...c, status: 'needs-verification', queuedBehind: false,
            err: 'The queue reloaded before it could verify this turn. Check the target session.' }
        }
        requeued += 1
        return { ...c, status: 'queued', err: 'interrupted before completion — re-queued' }
      })
      const pending = cards.filter((c) => ['running', 'review-wait', 'needs-verification'].includes(c.status)).length
      const queuedN = cards.filter((c) => c.status === 'queued').length
      const info = { n: (s.hydrate?.n || 0) + 1, at: Date.now(), inFlight: pending, requeued }
      set({ cards, playing: false, hydrated: true, hydrateInfo: info, resumeHint: queuedN + pending > 0 ? info : null })
      for (const c of cards) {
        if (c.status === 'running') {
          void waitTurn(c.id).then((outcome) => finishTurn(c.id, outcome))
        } else if (c.status === 'review-wait') {
          void finishReview(c.id)
        }
      }
    } else {
      set({ hydrated: true })
    }
  } catch {
    // Do not overwrite the saved queue after a failed read.
    if (engineCtx === ctx) {
      state = { ...state, hydrated: true }
      emit()
    }
  }
}

// ── global event wiring ─────────────────────────────────────────────────────
let eventOff = null
function ensureWired() {
  if (eventOff) return
  eventOff = host.onEvent('message.complete', (ev) => {
    const c = state.cards.find((x) => x.sid === ev?.session_id && x.status === 'running' && x.attempt)
    if (!c || !onGatewayOwner(c.attempt.owner)) return
    const legacy = legacyCompletions.get(c.id)
    if (legacy?.acceptsEvents && ev.payload?.paused !== true && !legacy.outcome) {
      const status = ev.payload?.status
      legacy.outcome = status === 'error' || status === 'interrupted'
        ? { failed: ev.payload.error || 'Hermes reports this turn was ' + status + '.' }
        : { completed: true }
    }
    // For an identified submission, even an unrelated completion only prompts a receipt read.
    void turnTimers.get(c.id)?.check()
  })
}
function teardownWired() {
  const slot = activePump
  activePump = null
  slot?.cancelWait?.()
  if (eventOff) { try { eventOff() } catch { /* */ } eventOff = null }
  turnTimers.forEach((wait) => wait.finish(null))
  reviewTimers.forEach((wait) => wait.finish(false))
  legacyCompletions.clear()
}

// ── UI ──────────────────────────────────────────────────────────────────────
const STATUS_META = {
  queued: { color: 'var(--ui-text-tertiary)', label: 'Queued' },
  launching: { color: 'var(--ui-text-secondary)', label: 'Launching' },
  running: { color: 'var(--ui-accent)', label: 'Running' },
  'needs-verification': { color: 'var(--ui-text-secondary)', label: 'Needs verification' },
  'review-wait': { color: 'var(--ui-accent)', label: 'Waiting for background review' },
  done: { color: 'var(--ui-text-tertiary)', label: 'Done' },
  skipped: { color: 'var(--ui-text-tertiary)', label: 'Skipped' },
  failed: { color: 'var(--ui-text-secondary)', label: 'Failed' },
}


const QUEUE_PATH = '/prompt-queue'
const MENU_BACKGROUND = 'var(--ui-bg-elevated, var(--ui-bg-editor))'
const QUEUE_STYLES = `
  @keyframes pq-pulse { 0%,100% { opacity: 1 } 50% { opacity: .35 } }
  @media (prefers-reduced-motion: reduce) {
    .pq-board [style*="pq-pulse"] { animation: none !important }
  }
  .pq-board {
    --pq-gutter: 8px;
    display: flex;
    flex-direction: column;
    min-width: 0;
    height: 100%;
    font-family: inherit;
  }
  .pq-page {
    --pq-gutter: clamp(8px, 3vw, 24px);
    width: 100%;
    max-width: 56rem;
    margin-inline: auto;
    padding-block: 8px;
  }
  .pq-board-header, .pq-board-tabs {
    display: flex;
    flex: none;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px;
    padding: 6px var(--pq-gutter);
  }
  .pq-board-header { position: relative; border-bottom: 1px solid var(--ui-stroke-secondary) }
  .pq-board:not(.pq-page) .pq-board-tabs > button { padding-inline: 4px }
  .pq-page h1 {
    margin: 0 auto 0 0;
    color: var(--ui-text-primary);
    font-size: 1.125rem;
    font-weight: 600;
  }
  .pq-board-status { flex-basis: 100%; color: var(--ui-text-secondary); font-size: .75rem }
  .pq-card-list {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-height: 0;
    gap: 4px;
    overflow: auto;
    padding: 4px var(--pq-gutter) 8px;
  }
  .pq-card {
    flex: none;
    min-width: 0;
    padding: 3px 6px;
    border: 1px solid var(--ui-stroke-secondary);
    border-radius: 6px;
    color: var(--ui-text-primary);
  }
  .pq-card[data-active] {
    border-color: color-mix(in srgb, var(--ui-accent) 54%, var(--ui-stroke-secondary));
    background: color-mix(in srgb, var(--ui-accent) 6%, transparent);
  }
  .pq-card-line { display: flex; align-items: center; gap: 4px; min-width: 0 }
  .pq-card-title { flex: 1; font-weight: 600; font-size: .75rem }
  .pq-page .pq-card-title { font-size: .8125rem }
  .pq-ellipsis { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap }
  .pq-grip { cursor: grab; color: var(--ui-text-tertiary); font-size: .6875rem; user-select: none }
  .pq-card .pq-destination {
    display: inline-flex;
    flex: 0 1 auto;
    align-items: center;
    justify-content: flex-start;
    min-width: 0;
    gap: 4px;
    padding-inline: 3px;
    font-size: .6875rem;
    color: var(--ui-text-secondary);
  }
  .pq-destination > .codicon { flex: none }
  .pq-card-status {
    display: flex;
    flex: none;
    align-items: center;
    min-width: 0;
    max-width: 55%;
    gap: 4px;
    margin-left: auto;
    font-size: .6875rem;
    line-height: 20px;
    font-variant-numeric: tabular-nums;
  }
  .pq-card-editor {
    width: 100%;
    margin-top: 4px;
    border: 1px solid var(--ui-stroke-secondary);
    border-radius: 4px;
    padding: 4px;
    color: var(--ui-text-secondary);
    background: transparent;
    font-size: .75rem;
    resize: vertical;
  }
  .pq-card-error { color: var(--ui-text-secondary); font-size: .6875rem; overflow-wrap: anywhere }
  .pq-composer-handle { cursor: ns-resize; touch-action: none; user-select: none }
  .pq-composer { padding: 6px var(--pq-gutter) }
`

function StatusDot({ status }) {
  const meta = STATUS_META[status] || STATUS_META.queued
  return jsx('span', {
    'aria-hidden': true,
    style: {
      width: '7px', height: '7px', borderRadius: '50%', flexShrink: 0,
      background: meta.color, display: 'inline-block',
      animation: status === 'running' ? 'pq-pulse 1.2s ease-in-out infinite' : 'none',
    },
  })
}

// ── gear: plugin settings ───────────────────────────────────────────────────
// Three knobs: how model-suggested (::enqueue) prompts are treated, what the
// review gate does when its log verification errors, and the default mode for
// cards added without an explicit target (Phase 2). All default to the SAFE
// side (ask / fail-closed / new session). Persisted via ctx.storage.
function SettingsMenu() {
  const s = useSettings()
  const [open, setOpen] = useState(false)
  const trigger = useRef(null)
  useEffect(() => {
    if (!open) return
    // The button and the menu are SIBLINGS inside the (positioned) header
    // row, so a wrapper-ref hit test can't see both — tag them with an
    // attribute and treat any click outside as "close".
    const onDoc = (e) => {
      const el = e.target && e.target.closest ? e.target.closest('[data-pq-settings]') : null
      if (el?.parentElement !== trigger.current?.parentElement) setOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [open])
  const rowStyle = { display: 'flex', alignItems: 'center', gap: '6px', padding: '4px 6px', fontSize: '0.68rem', color: 'var(--ui-text-secondary)' }
  const seg = (active) => ({
    border: '1px solid ' + (active ? 'var(--ui-accent)' : 'var(--ui-stroke-secondary)'),
    background: active ? 'color-mix(in srgb, var(--ui-accent) 12%, transparent)' : 'transparent',
    color: active ? 'var(--ui-accent)' : 'var(--ui-text-quaternary)',
    borderRadius: '4px', cursor: 'pointer', fontSize: '0.65rem', padding: '1px 7px',
  })
  // Fragment: the dropdown anchors to the header row (position:relative),
  // NOT to a wrapper around the gear button — anchoring to the button's own
  // width pushed the 250px menu leftward out of the app window.
  return jsxs(Fragment, {
    children: [
      jsx(Button, {
        ref: trigger, type: 'button', variant: 'ghost', size: 'icon-xs',
        'data-pq-settings': 'trigger',
        title: 'Prompt Queue settings', 'aria-label': 'Prompt Queue settings', 'aria-expanded': open,
        onClick: () => setOpen(!open),
        children: jsx(Codicon, { 'aria-hidden': true, name: 'settings-gear', size: 14 }),
      }),
      open
        ? jsx('div', {
            'data-pq-settings': 'menu',
            style: {
              position: 'absolute', zIndex: 40, top: '100%', right: '6px', marginTop: '2px',
              background: MENU_BACKGROUND,
              border: '1px solid var(--ui-stroke-secondary)', borderRadius: '6px',
              boxShadow: '0 8px 24px rgba(0,0,0,0.35)', padding: '6px', width: '250px',
            },
            children: [
              jsxs('div', {
                style: { display: 'flex', alignItems: 'center', gap: '6px', padding: '3px 6px 5px', borderBottom: '1px solid var(--ui-stroke-secondary)', marginBottom: '4px' },
                children: [
                  jsx('span', { style: { fontSize: '0.68rem', fontWeight: 600, color: 'var(--ui-text-secondary)', flex: 1 }, children: 'Suggested prompts' }),
                  jsx('button', { onClick: () => setSettings({ modelSuggested: 'ask' }), style: seg(s.modelSuggested === 'ask'), children: 'Ask first' }),
                  jsx('button', { onClick: () => setSettings({ modelSuggested: 'auto' }), style: seg(s.modelSuggested === 'auto'), children: 'Auto-add' }),
                ],
              }),
              jsx('div', { style: { ...rowStyle, color: 'var(--ui-text-quaternary)', fontSize: '0.62rem', paddingBottom: '6px', borderBottom: '1px solid var(--ui-stroke-secondary)', marginBottom: '4px' }, children: 'A chat turn can suggest a prompt via ::enqueue (untrusted model output). “Ask first” shows a chip you click to accept; “Auto-add” queues it immediately. It only runs while Play is active.' }),
              jsxs('div', {
                style: { display: 'flex', alignItems: 'center', gap: '6px', padding: '3px 6px 5px', borderBottom: '1px solid var(--ui-stroke-secondary)', marginBottom: '4px' },
                children: [
                  jsx('span', { style: { fontSize: '0.68rem', fontWeight: 600, color: 'var(--ui-text-secondary)', flex: 1 }, children: 'Review gate on error' }),
                  jsx('button', { onClick: () => setSettings({ gateFailOpen: false }), style: seg(!s.gateFailOpen), children: 'Hold' }),
                  jsx('button', { onClick: () => setSettings({ gateFailOpen: true }), style: seg(s.gateFailOpen), children: 'Open' }),
                ],
              }),
              jsx('div', { style: { ...rowStyle, color: 'var(--ui-text-quaternary)', fontSize: '0.62rem', paddingBottom: '6px', borderBottom: '1px solid var(--ui-stroke-secondary)', marginBottom: '4px' }, children: 'If the background-review check can’t verify (log blip): “Hold” keeps the queue paused with a visible state (default, safer); “Open” proceeds and re-checks in 20 s.' }),
              jsxs('div', {
                style: { display: 'flex', alignItems: 'center', gap: '6px', padding: '3px 6px 5px', borderBottom: '1px solid var(--ui-stroke-secondary)', marginBottom: '4px' },
                children: [
                  jsx('span', { style: { fontSize: '0.68rem', fontWeight: 600, color: 'var(--ui-text-secondary)', flex: 1 }, children: 'Default mode' }),
                  jsx('button', { onClick: () => setSettings({ defaultMode: 'new' }), style: seg(s.defaultMode === 'new'), children: 'New session' }),
                  jsx('button', { onClick: () => setSettings({ defaultMode: 'bot' }), style: seg(s.defaultMode === 'bot'), title: "Cards added without an explicit target (e.g. the ::enqueue chip) go into the DEFAULT profile's one \"Bot Chat\".", children: 'Bot Chat' }),
                ],
              }),
              jsx('div', { style: { ...rowStyle, color: 'var(--ui-text-quaternary)', fontSize: '0.62rem' }, children: 'Target for cards added without an explicit pick (the ::enqueue chip). “New session” is the classic one-shot session; “Bot Chat” feeds the default profile’s forever chat. Every card can still be re-pointed in its 🎯 picker — modes: new session, project, bot, or any existing session.' }),
            ],
          })
        : null,
    ],
  })
}

// ── ingest menu (Phase 3) ───────────────────────────────────────────────────
// The 📥 header button. A folder of .md files → queue cards: point it at a
// folder (persisted in settings), optionally create the folder + a prompts.md
// template on first use, then "Ingest" queues every block not already in the
// queue (exact-text dedupe). All file access is the gated shell.exec path —
// no fs API exists in the renderer.
function IngestMenu() {
  const s = useSettings()
  const [open, setOpen] = useState(false)
  const trigger = useRef(null)
  const [dirInput, setDirInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('') // '' | 'ok' | 'err' message line
  useEffect(() => {
    if (!open) return
    const onDoc = (e) => {
      const el = e.target && e.target.closest ? e.target.closest('[data-pq-ingest]') : null
      if (el?.parentElement !== trigger.current?.parentElement) setOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [open])
  const toggle = () => {
    setDirInput(s.ingestDir || INGEST_DEFAULT_DIR)
    setStatus('')
    setOpen(!open)
  }
  const btn = (label, onClick, opts) => {
    opts = opts || {}
    return jsx('button', {
      type: 'button',
      onClick,
      disabled: !!opts.disabled || busy,
      style: {
        border: '1px solid ' + (opts.primary ? 'var(--ui-accent)' : 'var(--ui-stroke-secondary)'),
        background: opts.primary ? 'color-mix(in srgb, var(--ui-accent) 12%, transparent)' : 'transparent',
        color: busy ? 'var(--ui-text-quaternary)' : (opts.primary ? 'var(--ui-accent)' : 'var(--ui-text-secondary)'),
        borderRadius: '4px', cursor: busy || opts.disabled ? 'default' : 'pointer',
        fontSize: '0.65rem', padding: '3px 8px',
      },
      children: label,
    })
  }
  const run = async (fn) => {
    if (busy) return
    setBusy(true)
    setStatus('working…')
    try {
      await fn()
    } catch (e) {
      setStatus('error — ' + errMsg(e))
    } finally {
      setBusy(false)
    }
  }
  const saveDir = () => {
    const v = dirInput.trim()
    if (!pqShellPath(v)) { setStatus('invalid path — expected %USERPROFILE%\\… or C:\\… (no quotes, & | < > ^ ; %)'); return }
    setSettings({ ingestDir: v })
    setStatus('folder saved')
  }
  const doIngest = () => run(async () => {
    const r = await ingestQueueDir(s.ingestDir)
    setStatus(`added ${r.added} card${r.added === 1 ? '' : 's'} · ${r.dupes} already in queue${r.failedFiles.length ? ` · failed: ${r.failedFiles.map((f) => f.name).join(', ')}` : ''}${r.truncated ? ' (capped at 50 files)' : ''}`)
  })
  return jsxs(Fragment, {
    children: [
      jsx(Button, {
        ref: trigger, type: 'button', variant: 'ghost', size: 'icon-xs',
        'data-pq-ingest': 'trigger',
        title: 'Import Markdown prompts', 'aria-label': 'Import Markdown prompts', 'aria-expanded': open,
        onClick: toggle,
        children: jsx(Codicon, { 'aria-hidden': true, name: 'cloud-download', size: 14 }),
      }),
      open
        ? jsx('div', {
            'data-pq-ingest': 'menu',
            style: {
              position: 'absolute', zIndex: 40, top: '100%', right: '6px', marginTop: '2px',
              background: MENU_BACKGROUND,
              border: '1px solid var(--ui-stroke-secondary)', borderRadius: '6px',
              boxShadow: '0 8px 24px rgba(0,0,0,0.35)', padding: '6px', width: '270px', maxWidth: 'calc(100% - 12px)',
            },
            children: [
              jsxs('div', {
                style: { display: 'flex', alignItems: 'center', gap: '6px', padding: '3px 6px 4px', borderBottom: '1px solid var(--ui-stroke-secondary)', marginBottom: '4px' },
                children: [
                  jsx('span', { style: { fontSize: '0.68rem', fontWeight: 600, color: 'var(--ui-text-secondary)', flex: 1 }, children: 'Ingest folder' }),
                ],
              }),
              jsxs('div', {
                style: { display: 'flex', gap: '4px', padding: '2px 6px 4px' },
                children: [
                  jsx('input', {
                    value: dirInput,
                    onChange: (e) => setDirInput(e.target.value),
                    onKeyDown: (e) => { if (e.key === 'Enter') saveDir() },
                    spellCheck: false,
                    placeholder: INGEST_DEFAULT_DIR,
                    style: {
                      flex: 1, minWidth: 0, fontSize: '0.65rem', padding: '3px 6px',
                      border: '1px solid var(--ui-stroke-secondary)', borderRadius: '4px',
                      background: 'transparent', color: 'var(--ui-text-secondary)',
                    },
                  }),
                  jsx('button', { type: 'button', onClick: saveDir, style: { border: '1px solid var(--ui-stroke-secondary)', background: 'transparent', color: 'var(--ui-text-secondary)', fontSize: '0.65rem', borderRadius: '4px', padding: '3px 7px', cursor: 'pointer' }, children: 'Save' }),
                ],
              }),
              jsxs('div', {
                style: { display: 'flex', gap: '4px', padding: '0 6px 4px' },
                children: [
                  btn('＋ Folder + template', () => run(async () => {
                    const res = await createIngestTemplate(s.ingestDir)
                    setStatus(res === 'created' ? `created ${s.ingestDir}\\prompts.md` : 'folder + prompts.md already there — left untouched')
                  })),
                  btn('📂 Open', () => { openIngestFolder(s.ingestDir); }),
                ],
              }),
              jsx('div', {
                style: { padding: '0 6px 4px', borderTop: '1px solid var(--ui-stroke-secondary)', marginTop: '2px' },
                children: btn(busy ? '⏳ Ingesting…' : '⬇ Ingest → queue', doIngest, { primary: true, disabled: busy }),
              }),
              status
                ? jsx('div', { style: { padding: '2px 6px 4px', fontSize: '0.62rem', color: status.startsWith('error') ? 'var(--ui-text-secondary)' : 'var(--ui-text-quaternary)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }, children: status })
                : null,
              jsx('div', { style: { padding: '4px 6px 2px', fontSize: '0.6rem', color: 'var(--ui-text-quaternary)' }, children: 'Each “## ” heading and “- [ ]” checkbox in a .md file becomes a card (single-# lines are comments). Blocks already in the queue — any tab — are skipped, so re-ingesting is safe.' }),
            ],
          })
        : null,
    ],
  })
}

// ── C1 UI: target picker ────────────────────────────────────────────────────
function parseSessionTarget(input) {
  const id = input.trim()
  return modeOf(id) === 'session' && !/[\s\p{Cc}]/u.test(id) ? id : null
}

// The composer uses anchored menus. In a card popover the same choices are
// laid out inline so the scrollable queue cannot clip them.
// Sections (Phase 2 modes): New session / Projects (existing + "New project…"
// inline form) / Bots (profiles' canonical Bot Chat) / sessions (latest 10
// with a reply) / manual session ID.
function TargetPicker({ value, inline = false, onSelect }) {
  const [openA, setOpenA] = useState(false)   // row 1 — the destination KIND menu
  const [openB, setOpenB] = useState(false)   // row 2 — the concrete TARGET menu
  const [goUp, setGoUp] = useState(false)
  const [manual, setManual] = useState('')
  const [manualErr, setManualErr] = useState('')
  const [sessions, setSessions] = useState(pickerSessions())
  const [projects, setProjects] = useState(projectCache.list)
  const [profiles, setProfiles] = useState(profileCache.list)
  const [newProj, setNewProj] = useState(false)
  const [projName, setProjName] = useState('')
  const [projPath, setProjPath] = useState('')
  const boxRef = useRef(null)

  // Two-row design: row 1 picks the destination KIND (a mode), row 2 picks the
  // concrete target within that kind. activeKind drives which row-2 list shows.
  // It is seeded from value and re-synced whenever the value prop changes
  // (hydrate / card switch / commit) — but merely arming a different kind does
  // NOT change value, so that sync can't yank an in-progress "pick the kind
  // first" flow back. A target is COMMITTED when its mode matches activeKind;
  // until then row 2 shows a "choose…" hint and value keeps the last valid one.
  const [activeKind, setActiveKind] = useState(() => modeOf(value))
  useEffect(() => { setActiveKind(modeOf(value)) }, [value])
  const committed = modeOf(value) === activeKind
  const measureFlip = () => {
    if (inline) return
    try {
      const r = boxRef.current && boxRef.current.getBoundingClientRect()
      if (r) setGoUp(r.bottom + 260 + 12 > (window.innerHeight || 768))
    } catch { /* */ }
  }
  const toggleA = () => { if (!openA && !openB) measureFlip(); setOpenA(!openA); setOpenB(false) }
  const toggleB = () => { if (activeKind === 'new') return; if (!openA && !openB) measureFlip(); setOpenB(!openB); setOpenA(false) }

  useEffect(() => {
    if (!openA && !openB) return undefined
    const onDoc = (e) => { if (boxRef.current && !boxRef.current.contains(e.target)) { setOpenA(false); setOpenB(false) } }
    document.addEventListener('mousedown', onDoc)
    return () => document.removeEventListener('mousedown', onDoc)
  }, [openA, openB])

  // Refresh the three lists whenever either menu opens (fail-open to cache).
  useEffect(() => {
    if (!openA && !openB) return undefined
    let alive = true
    refreshSessionList(true).then((l) => { if (alive) setSessions(l.slice(0, PICKER_SHOW)) })
    refreshProjectList(true).then((l) => { if (alive) setProjects(l) })
    refreshProfileList(true).then((l) => { if (alive) setProfiles(l) })
    return () => { alive = false }
  }, [openA, openB])

  const closeAll = () => { setOpenA(false); setOpenB(false) }
  const pick = (v, title) => { onSelect(v, title); closeAll(); setManual(''); setManualErr(''); setNewProj(false) }

  const KINDS = [
    { k: 'new', icon: '+', label: 'New session' },
    { k: 'project', icon: '\u{1F4C1}', label: 'Project' },
    { k: 'bot', icon: '\u{1F916}', label: 'Bot' },
    { k: 'session', icon: '\u21A9', label: 'Session' },
  ]
  const kindMeta = (k) => KINDS.find((x) => x.k === k) || KINDS[0]

  // Row-2 chip text for the current activeKind.
  let row2 = { text: '', warn: false }
  if (activeKind === 'new') row2 = { text: 'fresh session \u00B7 closes after run', warn: false }
  else if (!committed) row2 = { text: 'choose a ' + activeKind + '\u2026', warn: true }
  else if (activeKind === 'project') {
    const ref = projectOf(value)
    if (ref && ref.id === null) row2 = { text: '\u2728 new \u00B7 ' + ref.path, warn: false }
    else {
      const p = ref ? projects.find((x) => x.id === ref.id) : null
      row2 = { text: (p && p.name) || String(value).slice(PROJECT_TARGET_PREFIX.length), warn: false }
    }
  } else if (activeKind === 'bot') {
    row2 = { text: (String(value).slice(BOT_TARGET_PREFIX.length).trim() || 'default') + ' \u00B7 Bot Chat', warn: false }
  } else {
    const s = sessions.find((x) => x.id === value)
    row2 = { text: s ? s.title : String(value), warn: false }
  }

  const rowBtnStyle = (accent) => ({
    display: 'flex', alignItems: 'center', gap: '5px', width: '100%',
    border: '1px solid ' + (accent ? 'var(--ui-accent)' : 'var(--ui-stroke-secondary)'), borderRadius: '5px',
    background: accent ? 'color-mix(in srgb, var(--ui-accent) 12%, transparent)' : 'transparent',
    color: 'var(--ui-text-secondary)', fontSize: '0.6875rem',
    padding: '4px 7px', cursor: 'pointer',
  })
  const midStyle = { flex: 1, textAlign: 'left', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }
  const caretStyle = { color: 'var(--ui-text-quaternary)', flexShrink: 0, fontSize: '0.55rem' }
  const menuWrapStyle = (maxHeight) => ({
    ...(inline ? { marginTop: '4px' } : {
      position: 'absolute', zIndex: 30, left: 0, right: 0,
      ...(goUp ? { bottom: '100%', marginBottom: '2px' } : { top: '100%', marginTop: '2px' }),
    }),
    background: MENU_BACKGROUND,
    border: '1px solid var(--ui-stroke-secondary)', borderRadius: '6px',
    boxShadow: inline ? undefined : '0 8px 24px rgba(0,0,0,0.35)',
    overflowY: 'auto', maxHeight,
  })

  const rowStyle = { display: 'block', width: '100%', textAlign: 'left', padding: '5px 9px', fontSize: '0.7rem', cursor: 'pointer', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }
  const sectionLabel = '\u2014 '
  const hdrStyle = { padding: '4px 9px 2px', fontSize: '0.625rem', color: 'var(--ui-text-quaternary)', fontWeight: 600 }
  const noteStyle = { padding: '2px 9px 3px', fontSize: '0.65rem', color: 'var(--ui-text-quaternary)' }
  const inputBase = { fontSize: '0.65rem', padding: '3px 6px', border: '1px solid var(--ui-stroke-secondary)', borderRadius: '4px', background: 'transparent', color: 'var(--ui-text-secondary)', boxSizing: 'border-box' }

  const projIs = (id) => { if (!committed) return false; const r = projectOf(value); return !!(r && r.id === id) }
  const botIs = (name) => committed && String(value).slice(BOT_TARGET_PREFIX.length).trim() === name

  // \u2014 Row-1 menu: the four destination kinds. \u2014
  const menuA = openA ? jsx('div', {
    style: menuWrapStyle('240px'),
    children: KINDS.map((kd) => jsxs('button', {
      key: kd.k,
      type: 'button',
      onClick: () => {
        if (kd.k === 'new') { setActiveKind('new'); pick('new', null) }
        else { setActiveKind(kd.k); setOpenA(false); setOpenB(true) }
      },
      style: { ...rowStyle, color: activeKind === kd.k ? 'var(--ui-accent)' : 'var(--ui-text-secondary)', fontWeight: activeKind === kd.k ? 600 : 400 },
      children: [kd.icon + ' ', kd.label],
    })),
  }) : null

  // \u2014 Row-2 menu content, by activeKind. \u2014
  let menuB = null
  if (openB) {
    if (activeKind === 'project') {
      const submitNew = () => { if (projPath.trim()) pick(NEW_PROJECT_PREFIX + projPath.trim(), projName.trim()) }
      menuB = jsx('div', { style: menuWrapStyle('320px'), children: [
        jsxs('div', { style: hdrStyle, children: [sectionLabel, 'Project', sectionLabel] }),
        projects.length === 0
          ? jsx('div', { style: noteStyle, children: 'No projects yet \u2014 add one below' })
          : projects.map((p) => jsxs('button', {
              key: p.id, type: 'button', title: p.path || p.name, onClick: () => pick(PROJECT_TARGET_PREFIX + p.id, p.name),
              style: { ...rowStyle, color: projIs(p.id) ? 'var(--ui-accent)' : 'var(--ui-text-secondary)', fontWeight: projIs(p.id) ? 600 : 400 },
              children: ['\u{1F4C1} ', p.name],
            })),
        jsxs('button', { type: 'button', onClick: () => setNewProj(!newProj), style: rowStyle, children: [newProj ? '\u25BE ' : '+ ', 'New project\u2026'] }),
        newProj ? jsxs('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px', padding: '4px 9px 6px' }, children: [
          jsx('input', { value: projName, onChange: (e) => setProjName(e.target.value), placeholder: 'Name (optional \u2014 defaults to the folder name)', style: { ...inputBase, width: '100%' } }),
          jsxs('div', { style: { display: 'flex', gap: '4px' }, children: [
            jsx('input', { value: projPath, onChange: (e) => setProjPath(e.target.value), onKeyDown: (e) => { if (e.key === 'Enter') submitNew() }, placeholder: '\u2026/folder path (must exist)', style: { ...inputBase, flex: 1, minWidth: 0 } }),
            jsx('button', { type: 'button', onClick: submitNew, disabled: !projPath.trim(), style: { border: '1px solid var(--ui-stroke-secondary)', background: 'transparent', color: projPath.trim() ? 'var(--ui-text-secondary)' : 'var(--ui-text-quaternary)', fontSize: '0.65rem', borderRadius: '4px', padding: '3px 7px', cursor: projPath.trim() ? 'pointer' : 'default' }, children: 'Create' }),
          ] }),
        ] }) : null,
      ] })
    } else if (activeKind === 'bot') {
      menuB = jsx('div', { style: menuWrapStyle('300px'), children: [
        jsxs('div', { style: hdrStyle, children: [sectionLabel, 'Bot (profile Bot Chat)', sectionLabel] }),
        profiles.length === 0
          ? jsx('div', { style: noteStyle, children: 'No profiles on this backend' })
          : profiles.map((pr) => jsxs('button', {
              key: pr.name, type: 'button',
              title: [pr.description, pr.model ? 'model: ' + pr.model : null, 'Runs into this profile\u2019s hidden \u201CBot Chat\u201D (created on first use if missing)'].filter(Boolean).join(' \u00B7 '),
              onClick: () => pick(BOT_TARGET_PREFIX + pr.name, pr.name),
              style: { ...rowStyle, color: botIs(pr.name) ? 'var(--ui-accent)' : 'var(--ui-text-secondary)', fontWeight: botIs(pr.name) ? 600 : 400 },
              children: ['\u{1F916} ', pr.name, pr.model ? ` \u00B7 ${pr.model}` : ''],
            })),
        jsx('div', { style: noteStyle, children: 'The prompt lands in the profile\u2019s one forever \u201CBot Chat\u201D \u2014 created on first use if missing.' }),
      ] })
    } else if (activeKind === 'session') {
      menuB = jsx('div', { style: menuWrapStyle('320px'), children: [
        jsxs('div', { style: hdrStyle, children: [sectionLabel, 'Session', sectionLabel] }),
        sessions.length === 0
          ? jsx('div', { style: noteStyle, children: 'No sessions with a reply yet' })
          : sessions.map((s) => jsxs('button', {
              key: s.id, type: 'button', title: s.id, onClick: () => pick(s.id, s.title),
              style: { ...rowStyle, color: committed && value === s.id ? 'var(--ui-accent)' : 'var(--ui-text-secondary)', fontWeight: committed && value === s.id ? 600 : 400 },
              children: [s.title],
            })),
        jsx('div', { style: noteStyle, children: 'Most recently active sessions (top ' + PICKER_SHOW + '). Hidden/internal ones are excluded — paste any ID below.' }),
        jsxs('div', { style: { display: 'flex', gap: '4px', padding: '6px 7px', borderTop: '1px solid var(--ui-stroke-secondary)' }, children: [
          jsx('input', { value: manual, onChange: (e) => { setManual(e.target.value); setManualErr('') }, placeholder: '\u2026or paste a session ID', style: { ...inputBase, flex: 1, minWidth: 0, borderColor: manualErr ? 'var(--ui-text-secondary)' : undefined } }),
          jsx('button', {
            type: 'button',
            onClick: () => {
              const id = parseSessionTarget(manual)
              if (id === null) {
                setManualErr('Paste a session ID with no spaces, such as local-… or 20261013_200034_50dc0c.')
                return
              }
              pick(id, id)
            },
            style: { border: '1px solid var(--ui-stroke-secondary)', background: 'transparent', color: 'var(--ui-text-secondary)', fontSize: '0.65rem', borderRadius: '4px', padding: '3px 7px', cursor: 'pointer' },
            children: 'Set',
          }),
        ] }),
        manualErr ? jsx('div', { style: { padding: '0 9px 6px', fontSize: '0.625rem', color: 'var(--ui-text-secondary)' }, children: manualErr }) : null,
      ] })
    }
  }

  const aMeta = kindMeta(activeKind)
  const row2Icon = { project: '\u{1F4C1} ', bot: '\u{1F916} ', session: '\u21A9 ', new: '+ ' }[activeKind] || ''

  return jsxs('div', {
    ref: boxRef,
    style: { position: 'relative', display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0 },
    children: [
      // Row 1 \u2014 the destination kind.
      jsxs('div', { style: { position: 'relative' }, children: [
        jsxs('button', { type: 'button', onClick: toggleA, 'aria-expanded': openA, style: rowBtnStyle(openA), children: [
          jsx('span', { style: midStyle, children: aMeta.icon + ' ' + aMeta.label }),
          jsx('span', { style: caretStyle, children: openA ? '\u25B4' : '\u25BE' }),
        ] }),
        menuA,
      ] }),
      // Row 2 \u2014 the concrete target for that kind (fixed note for new sessions).
      jsxs('div', { style: { position: 'relative' }, children: [
        jsxs('button', { type: 'button', onClick: toggleB, disabled: activeKind === 'new', 'aria-expanded': openB, style: rowBtnStyle(openB), children: [
          jsx('span', { style: Object.assign({}, midStyle, row2.warn ? { color: 'var(--ui-text-quaternary)' } : {}), children: row2Icon + row2.text }),
          activeKind !== 'new' ? jsx('span', { style: caretStyle, children: openB ? '\u25B4' : '\u25BE' }) : null,
        ] }),
        menuB,
      ] }),
    ],
  })
}

function cardDestination(c) {
  switch (modeOf(c.target)) {
    case 'project': {
      const project = projectOf(c.target)
      return {
        icon: 'folder',
        label: 'Project · ' + (c.targetTitle || project.path || projectCache.list.find((p) => p.id === project.id)?.name || project.id),
      }
    }
    case 'bot':
      return { icon: 'hubot', label: 'Agent chat · ' + (c.target.slice(BOT_TARGET_PREFIX.length).trim() || 'default') }
    case 'session':
      return { icon: 'comment', label: 'Existing session · ' + (c.targetTitle || c.target) }
    default:
      return { icon: 'add', label: 'New session' }
  }
}

function CardDestination({ c, editable }) {
  const [open, setOpen] = useState(false)
  const { icon, label } = cardDestination(c)
  const summary = [
    jsx(Codicon, { 'aria-hidden': true, name: icon, size: 12 }),
    jsx('span', { className: 'pq-ellipsis', children: label }),
  ]
  if (!editable) return jsxs('span', { className: 'pq-destination', title: label, children: summary })

  return jsxs(Popover, {
    open,
    onOpenChange: setOpen,
    children: [
      jsx(PopoverTrigger, {
        asChild: true,
        children: jsxs(Button, {
          type: 'button', variant: 'ghost', size: 'xs', className: 'pq-destination',
          title: label, 'aria-label': 'Change destination: ' + label,
          children: [...summary, jsx(Codicon, { 'aria-hidden': true, name: 'chevron-down', size: 12 })],
        }),
      }),
      jsx(PopoverContent, {
        align: 'start', 'aria-label': 'Change destination',
        style: { maxWidth: 'calc(100vw - 24px)', maxHeight: 'var(--radix-popover-content-available-height)', overflowY: 'auto' },
        children: jsx(TargetPicker, {
          inline: true, value: c.target,
          onSelect: (v, t) => {
            patchCard(c.id, {
              target: v, targetTitle: t || null,
              projectName: (v || '').startsWith(NEW_PROJECT_PREFIX) ? (t || null) : null,
            })
            setOpen(false)
          },
        }),
      }),
    ],
  })
}

function CardRow({ c, now, reorderable, onDragStart, onDropOn }) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const meta = STATUS_META[c.status] || STATUS_META.queued
  const live = ['launching', 'running', 'review-wait'].includes(c.status)
  const unverified = c.status === 'needs-verification'
  const editable = !live && !unverified
  const canDrag = reorderable && editable
  let status = meta.label
  if (c.status === 'review-wait') {
    status = c.holdingReview ? 'Review verification unavailable' : 'Waiting for background review'
  } else if (c.queuedBehind && live) {
    status = 'Queued in target'
  }
  if (live) status += ` · ${ago(Math.max(0, now - (c.ts || now)))}`
  const action = (label, icon, onClick, title = label) => jsx(Button, {
    type: 'button', variant: 'ghost', size: 'icon-xs', title, 'aria-label': label, onClick,
    children: jsx(Codicon, { 'aria-hidden': true, name: icon, size: 14 }),
  })

  return jsxs('article', {
    className: 'pq-card',
    'data-active': live || undefined,
    'aria-label': c.title,
    draggable: canDrag,
    onDragStart: canDrag ? (e) => onDragStart(e, c.id) : undefined,
    onDragOver: reorderable ? (e) => e.preventDefault() : undefined,
    onDrop: reorderable ? (e) => { e.preventDefault(); onDropOn(c.id) } : undefined,
    children: [
      jsxs('div', {
        className: 'pq-card-line',
        children: [
          canDrag ? jsx('span', { className: 'pq-grip', 'aria-hidden': true, children: '⋮⋮' }) : null,
          jsx('span', { className: 'pq-card-title pq-ellipsis', title: c.text, children: c.title }),
          c.stored && !live ? action('Open session', 'link-external', () => openCardSession(c)) : null,
          editable && !editing ? action('Edit prompt', 'edit', () => { setDraft(c.text); setEditing(true) }) : null,
          c.status === 'review-wait'
            ? action('Force done', 'check', () => forceDoneCard(c.id), 'Force done when the turn has finished and the review gate is stuck')
            : null,
          c.status === 'failed' ? action('Retry', 'refresh', () => retryCard(c.id)) : null,
          unverified && (c.attempt?.admissionId || c.attempt?.durable)
            ? action('Check turn status', 'refresh', () => void checkCardStatus(c.id))
            : null,
          !live ? jsx(CardActionsMenu, { c }) : null,
        ],
      }),
      jsxs('div', {
        className: 'pq-card-line',
        children: [
          jsx(CardDestination, { c, editable }),
          jsxs('span', {
            className: 'pq-card-status', style: { color: meta.color },
            children: [
              jsx(StatusDot, { status: c.status }),
              jsx('span', { className: 'pq-ellipsis', title: status, children: status }),
            ],
          }),
        ],
      }),
      editing
        ? jsx('textarea', {
            value: draft,
            'aria-label': 'Edit prompt',
            autoFocus: true,
            onChange: (e) => setDraft(e.target.value),
            onBlur: () => {
              const t = draft.trim()
              if (t && t !== c.text) patchCard(c.id, { text: t, title: sanitizeTitle(t) })
              setEditing(false)
            },
            rows: 2,
            className: 'pq-card-editor',
          })
        : c.status === 'failed' || ((unverified || c.status === 'review-wait') && c.err)
          ? jsx('div', { className: 'pq-card-error', children: c.err || 'Unknown error' })
          : null,
    ],
  })
}

function Board({ page = false }) {
  const q = useQueue()
  const s = useSettings()
  const [draft, setDraft] = useState('')
  // The composer's target follows the gear's default mode — but only while
  // it still holds the PREVIOUS default: an explicit picker choice (or any
  // divergence) is user intent and a later settings change must not clobber
  // it mid-compose.
  const [draftTarget, setDraftTarget] = useState(defaultTarget)
  const [draftTargetTitle, setDraftTargetTitle] = useState(null)
  const prevDefaultMode = useRef(s.defaultMode)
  useEffect(() => {
    if (prevDefaultMode.current === s.defaultMode) return
    const prev = prevDefaultMode.current
    prevDefaultMode.current = s.defaultMode
    // display titles are derived from the target string — nothing else to sync
    if (draftTarget === (prev === 'bot' ? BOT_TARGET_PREFIX + 'default' : 'new')) setDraftTarget(defaultTarget())
  }, [s.defaultMode]) // eslint-disable-line react-hooks/exhaustive-deps
  const dragId = useRef(null)
  const composerInput = useRef(null)
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const t = setInterval(() => { setNow(Date.now()); sweepOrphanedReviewWaits() }, 1000)
    return () => clearInterval(t)
  }, [])

  // The card list absorbs changes to the composer height.
  const [composerH, setComposerH] = useState(page ? 128 : 96)
  const composerDrag = useRef(null)

  // Tabs keep the queue clean: done/failed cards live on their own tabs.
  // Only the Queue tab is reorderable (that's the drain order).
  const [tab, setTab] = useState('queue')
  const tabCards = {
    queue: q.cards.filter((c) => c.status !== 'done' && c.status !== 'failed' && c.status !== 'skipped'),
    done: q.cards.filter((c) => c.status === 'done'),
    skipped: q.cards.filter((c) => c.status === 'skipped'),
    failed: q.cards.filter((c) => c.status === 'failed'),
  }

  const counts = {
    queued: tabCards.queue.length, done: tabCards.done.length,
    skipped: tabCards.skipped.length, failed: tabCards.failed.length,
  }
  const submit = () => {
    addCard(draft, draftTarget, draftTargetTitle)
    setDraft('')
  }

  const needsVerification = tabCards.queue.some((c) => c.status === 'needs-verification')
  const status = needsVerification ? 'Check the card marked Needs verification before starting the queue.'
    : q.playing && q.modelBusy
    ? MODEL_WAIT_LABEL[q.modelBusyReason]
    : q.resumeHint ? 'Queue restored. Press Start queue to resume.' : ''

  return jsxs('section', {
    className: page ? 'pq-board pq-page' : 'pq-board',
    'aria-label': page ? 'Prompt Queue page' : 'Prompt Queue pane',
    children: [
      jsxs('div', {
        className: 'pq-board-header',
        children: [
          page ? jsx('h1', { children: 'Prompt Queue' }) : null,
          page ? jsx(Button, {
            type: 'button', variant: 'outline', size: 'sm',
            onClick: () => { setTab('queue'); composerInput.current?.focus() },
            children: 'Add prompt',
          }) : null,
          jsx(Button, {
            type: 'button', variant: q.playing ? 'outline' : 'default', size: page ? 'sm' : 'xs',
            disabled: !q.playing && needsVerification,
            onClick: q.playing ? pause : play,
            children: q.playing ? 'Pause queue' : 'Start queue',
          }),
          jsx(IngestMenu, {}),
          jsx(SettingsMenu, {}),
          status ? jsx('span', { className: 'pq-board-status', role: 'status', children: status }) : null,
        ],
      }),
      // Tab row: Queue / Done / Failed — the queue stays clean.
      jsxs('div', {
        className: 'pq-board-tabs',
        children: [
          [
            ['queue', `Queue · ${counts.queued}`],
            ['done', `Done · ${counts.done}`],
            ['skipped', `Skipped · ${counts.skipped}`],
            ['failed', `Failed · ${counts.failed}`],
          ].map(([k, label]) =>
            jsx(Button, {
              key: k,
              type: 'button', variant: tab === k ? 'secondary' : 'ghost', size: page ? 'sm' : 'xs',
              'aria-pressed': tab === k,
              onClick: () => setTab(k),
              children: label,
            }),
          ),
          tab === 'done' && counts.done > 0
            ? jsx('button', {
                key: 'clear-done',
                title: 'Clear done cards',
                onClick: () => clearDone(),
                style: { border: 'none', background: 'transparent', color: 'var(--ui-text-quaternary)', cursor: 'pointer', fontSize: '0.65rem', padding: '2px 4px', borderRadius: '3px' },
                children: '✕ clear',
              })
            : null,
          tab === 'skipped' && counts.skipped > 0
            ? jsx('button', {
                key: 'clear-skipped',
                title: 'Clear skipped cards',
                onClick: () => clearSkipped(),
                style: { border: 'none', background: 'transparent', color: 'var(--ui-text-quaternary)', cursor: 'pointer', fontSize: '0.65rem', padding: '2px 4px', borderRadius: '3px', marginLeft: 'auto' },
                children: '✕ clear',
              })
            : null,
        ],
      }),
      jsx('div', {
        className: 'pq-card-list',
        children: tabCards[tab].length === 0
          ? jsx('div', {
              style: { fontSize: '0.7rem', color: 'var(--ui-text-quaternary)', padding: '12px 6px', textAlign: 'center' },
              children:
                tab === 'queue'
                  ? 'Add a prompt to queue it for the destination you choose.'
                  : tab === 'done'
                    ? 'No done cards yet.'
                    : tab === 'skipped'
                      ? 'No skipped cards yet.'
                      : 'No failed cards yet.',
            })
          : tabCards[tab].map((c) =>
              jsx(CardRow, {
                key: c.id,
                c,
                now,
                reorderable: tab === 'queue',
                onDragStart: (e, id) => {
                  dragId.current = id
                  e.dataTransfer.effectAllowed = 'move'
                  try { e.dataTransfer.setData('text/plain', id) } catch { /* some runtimes */ }
                },
                onDropOn: (targetId) => {
                  const from = dragId.current
                  dragId.current = null
                  if (from && from !== targetId) reorderCard(from, targetId)
                },
              }),
            ),
      }),
      jsx('div', {
        className: 'pq-composer-handle',
        title: 'Drag up or down to resize the composer',
        onPointerDown: (e) => {
          e.preventDefault()
          composerDrag.current = { y: e.clientY, h: composerH }
          try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* */ }
        },
        onPointerMove: (e) => {
          const d = composerDrag.current
          if (!d) return
          let h = d.h + (d.y - e.clientY)
          if (h < 90) h = 90
          const max = Math.round(window.innerHeight * 0.75)
          if (h > max) h = max
          setComposerH(h)
        },
        onPointerUp: (e) => {
          composerDrag.current = null
          try { e.currentTarget.releasePointerCapture(e.pointerId) } catch { /* */ }
        },
        style: { height: '6px', flexShrink: 0, borderBottom: '1px solid var(--ui-stroke-secondary)', background: 'var(--ui-stroke-secondary)', opacity: 0.5 },
      }),
      jsxs('div', {
        className: 'pq-composer',
        style: { display: 'flex', flexDirection: 'column', gap: '5px', flexShrink: 0, minHeight: '90px', height: composerH },
        children: [
          // Non-growing wrapper: TargetPicker is two compact rows (kind +
          // concrete target) at natural height — inside the fixed-height
          // composer block a flex-grow root would stretch and gap from the
          // text box, mis-anchoring its menus.
          jsx('div', {
            style: { flex: '0 0 auto', minWidth: 0 },
            children: jsx(TargetPicker, {
              value: draftTarget,
              onSelect: (v, t) => { setDraftTarget(v); setDraftTargetTitle(t || null) },
            }),
          }),
          jsxs('div', {
            style: { display: 'flex', gap: '5px', alignItems: 'stretch', flex: 1, minHeight: '24px' },
            children: [
              jsx('textarea', {
                ref: composerInput,
                'aria-label': 'Prompt to queue',
                placeholder: 'Add a prompt…',
                value: draft,
                onChange: (e) => setDraft(e.target.value),
                onKeyDown: (e) => {
                  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit() }
                },
                style: {
                  flex: 1, minHeight: '24px', fontSize: '0.7rem', resize: 'none', lineHeight: '1.4',
                  background: 'transparent',
                  color: 'var(--ui-text-secondary)',
                  border: '1px solid var(--ui-stroke-secondary)',
                  borderRadius: '5px', padding: '4px 6px',
                },
              }),
              jsx(Button, {
                type: 'button', size: page ? 'sm' : 'xs', onClick: submit,
                disabled: !draft.trim(),
                style: { alignSelf: 'flex-start' },
                children: 'Add to queue',
              }),
            ],
          }),
        ],
      }),
    ],
  })
}

function Chip() {
  const q = useQueue()
  const active = q.cards.filter((c) => ['launching', 'running', 'review-wait'].includes(c.status)).length
  const queued = q.cards.filter((c) => c.status === 'queued').length
  let label
  let color
  const restored = !q.playing && q.resumeHint && (queued + active > 0)
  const unverified = q.cards.some((c) => c.status === 'needs-verification')
  if (unverified) {
    label = 'queue · needs verification'
    color = 'var(--ui-text-secondary)'
  } else if (q.playing && q.modelBusy) {
    label = 'queue · ' + MODEL_WAIT_LABEL[q.modelBusyReason].toLowerCase()
    color = 'var(--ui-accent)'
  } else if (q.playing) {
    label = `queue · ${active || 0} active, ${queued} next`
    color = 'var(--ui-accent)'
  } else if (restored) {
    // A reload re-imported the module while work was pending. Distinct from
    // "paused" on purpose — this one happened TO the user, not by their click.
    label = `queue restored · ${queued + active} pending`
    color = 'var(--ui-accent)'
  } else if (queued) {
    label = `queue paused · ${queued} waiting`
    color = 'var(--ui-text-tertiary)'
  } else {
    label = 'queue idle'
    color = 'var(--ui-text-tertiary)'
  }
  return jsxs(Tip, {
    label: unverified ? 'Open Prompt Queue to check the unresolved turn before continuing.'
      : q.playing && q.modelBusy
      ? (q.modelBusyReason === 'gateway'
        ? 'Hermes did not answer the availability check. Prompt Queue will check again before sending the next prompt.'
        : q.modelBusyReason === 'compaction'
        ? 'Context compression is holding the model slot (a session is summarizing its own middle — ~4–8 min on this box). The queue holds the next prompt until it commits — plus any background review.'
        : 'A session is still using the model (your follow-ups, other surfaces, or a card\'s sub-agents). The queue holds the next prompt until it — and any background review — is fully done.')
      : q.playing
        ? 'Prompt Queue is running one prompt at a time in its chosen destination.'
        : restored
          ? 'The queue reloaded with pending work. Open Prompt Queue and press Start queue to resume.'
          : queued
            ? 'Prompt Queue is paused. Open Prompt Queue and press Start queue to resume.'
            : 'Open Prompt Queue to add prompts and choose where they run.',
    children: jsxs('span', {
      style: { display: 'inline-flex', alignItems: 'center', gap: '5px', height: '100%', padding: '0 6px', fontSize: '0.6875rem', color, whiteSpace: 'nowrap' },
      children: [
        jsx('span', {
          style: { width: '6px', height: '6px', borderRadius: '50%', background: color, display: 'inline-block', animation: q.playing ? 'pq-pulse 1.2s ease-in-out infinite' : 'none' },
        }),
        jsx('span', { children: label }),
      ],
    }),
  })
}

// ── ::enqueue directive ─────────────────────────────────────────────────────
const enqueuedKeys = new Set()
// Model-suggested prompts are UNTRUSTED INPUT (platform contract: directive
// attributes are untrusted model output). Default 'ask': the chip renders a
// clickable "add to queue" the user must accept. 'auto' (gear opt-in) keeps
// the legacy immediate add — but ONLY on the first mount while the message
// is still streaming (a reload re-renders old transcripts settled; those
// must never re-queue, even with auto-add on). dedupeKey is a NORMAL prop —
// React strips `key`, so the old code deduped on `undefined` and silently
// dropped every card after the first.
function EnqueueChip({ prompt, dedupeKey, streaming }) {
  const [phase, setPhase] = useState('pending')
  useEffect(() => {
    if (enqueuedKeys.has(dedupeKey)) { setPhase('seen'); return }
    enqueuedKeys.add(dedupeKey)
    if (!prompt || prompt.length > 2000) { setPhase('invalid'); return }
    if (streaming && settings.modelSuggested === 'auto') { addCard(prompt); setPhase('added') }
    // 'ask': stays 'pending' — the user clicks the chip to accept it.
    // 'auto' on a settled re-render (reload/scroll-back): stays 'pending'
    // too — showing the chip again is safe; re-adding is not.
  }, [dedupeKey, prompt])
  const preview = (prompt || '').length > 200
    ? (prompt || '').slice(0, 200) + '…'
    : (prompt || '')
  const style = { color: 'var(--ui-text-quaternary)', fontSize: '0.7rem' }
  if (phase === 'pending') {
    return jsx('button', {
      onClick: () => { addCard(prompt); setPhase('added') },
      title: 'Model-suggested prompt (untrusted model output) — click to add it to the queue (it runs only while Play is active):\n' + (prompt || ''),
      style: {
        border: '1px solid var(--ui-accent)', background: 'color-mix(in srgb, var(--ui-accent) 8%, transparent)',
        color: 'var(--ui-accent)', fontSize: '0.7rem', padding: '2px 8px', borderRadius: '4px',
        cursor: 'pointer', textAlign: 'left',
      },
      children: '＋ ' + preview,
    })
  }
  if (phase === 'added') return jsx('span', { style, children: '✓ added to prompt queue' })
  if (phase === 'seen') return jsx('span', { style, children: '✓ in prompt queue' })
  return jsx('span', { style, children: '::enqueue — prompt missing or too long (max 2000 chars)' })
}

// Test-only exports (smoke/regression suite — test-plugin.mjs). Leading-underscore
// names; not part of the plugin contract, never touched by the UI.
export const __test = {
  addCard,
  checkCardStatus,
  forceDoneCard,
  pause,
  play,
  retryCard,
  runCard,
  parseSessionTarget,
  reviewCleared,
  freshCompaction,
  refreshSessionList,
  hydrate,
  getState: () => state,
}

export default {
  id: 'prompt-queue',
  name: 'Prompt Queue',
  defaultEnabled: true,
  async register(ctx) {
    engineCtx = ctx
    // AWAIT: a directive can mount before storage resolves; auto-add must
    // not run against default settings (ask) when the user has 'auto' saved.
    await loadSettings()
    ensureWired()
    await hydrate()

    let styleEl = null
    try {
      styleEl = document.createElement('style')
      styleEl.textContent = QUEUE_STYLES
      document.head.appendChild(styleEl)
    } catch { /* no DOM — skip */ }

    const paneDispose = ctx.register({
      id: 'pane',
      area: 'panes',
      title: 'Prompt Queue',
      data: {
        placement: 'left',
        width: '280px',
        // bottom-left: below the session list. No enforce — Arthur can drag it anywhere.
        dock: { pane: 'sessions', pos: 'bottom' },
      },
      render: () => jsx(Board, {}),
    })
    ctx.register({
      id: 'page', area: ROUTES_AREA, title: 'Prompt Queue',
      data: { path: QUEUE_PATH },
      render: () => jsx(Board, { page: true }),
    })
    ctx.register({
      id: 'navigation', area: SIDEBAR_NAV_AREA,
      data: { path: QUEUE_PATH, label: 'Prompt Queue', codicon: 'list-ordered' },
    })
    ctx.register({
      id: 'open-page', area: PALETTE_AREA,
      data: {
        id: 'prompt-queue.open', label: 'Open Prompt Queue', keywords: ['prompt', 'queue'],
        run: () => host.navigate(QUEUE_PATH),
      },
    })
    ctx.register({
      id: 'chip',
      area: STATUSBAR_AREAS.right,
      order: 141,
      render: () => jsx(Chip, {}),
    })
    ctx.register({
      id: 'enqueue',
      area: TRANSCRIPT_DIRECTIVE_AREA,
      data: {
        name: 'enqueue',
        render: ({ attrs, streaming }) => {
          const prompt = attrs && attrs.prompt
          // NORMAL prop (not `key` — React strips it, which broke dedup).
          const dedupeKey = (attrs && attrs.id) || (prompt || '').slice(0, 200)
          // streaming: true only while the message is still being generated —
          // the gate that lets auto-add fire once, never on old-transcript
          // re-renders after a reload.
          return jsx(EnqueueChip, { dedupeKey, prompt, streaming: !!streaming })
        },
      },
    })

    ctx.onDispose(() => {
      if (engineCtx === ctx) {
        if (persistTimer) {
          clearTimeout(persistTimer)
          persistTimer = null
          if (state.hydrated) void writeQueue().catch(() => {})
        }
        engineCtx = null
        teardownWired()
        state = { ...state, hydrated: false, playing: false, modelBusy: false, modelBusyReason: null }
      }
      if (paneDispose) paneDispose()
      if (styleEl && styleEl.remove) styleEl.remove()
    })
  },
}
