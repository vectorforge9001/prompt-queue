// prompt-queue smoke/regression suite.
//
// Loads the REAL desktop/plugin.js in a node:vm module graph with faked
// @hermes/plugin-sdk / react (same harness pattern as bg-review-watch), then
// drives the actual gate + hydration functions through the __test export —
// no re-implementation of logic under test.
//
// Run:  node --experimental-vm-modules test-plugin.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('./desktop/plugin.js', import.meta.url), 'utf8')

// ── synthetic log lines (agent.log format, local time) ──────────────────────
const M = 60 * 1000
const H = 60 * M
const pad = (n, w = 2) => String(n).padStart(w, '0')
const logTs = msAgo => {
  const d = new Date(Date.now() - msAgo)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())},500`
}
const REVIEW_SPAWN = ago =>
  `${logTs(ago)} INFO run_agent: OpenAI client created (agent_init, shared=True) thread=bg-review:42424 provider=custom base_url=http://127.0.0.1:8080/v1 model=Qwen38-27b-q8`
const REVIEW_DONE = ago =>
  `${logTs(ago)} INFO agent.run_agent: Background review complete result=patched`
const COMP_START = ago =>
  `${logTs(ago)} INFO agent.conversation_compression: context compression started: session=test_sess messages=210 tokens=~199,555 model=Qwen38-27b-q8 focus=None`
const COMP_DONE = ago =>
  `${logTs(ago)} INFO agent.conversation_compression: context compression done: session=test_sess messages=210->12 rough_tokens=~45000 awaiting_real_usage=true`

let reviewLines = [] // fake 'bg-review' search results
let compLines = [] // fake 'context compression' search results
let sessionRows = [] // fake session.list rows

const eventHandlers = new Map()
const host = {
  navigate: (path) => { navigatedTo = path },
  logs: async ({ search }) => ({
    lines:
      search === 'bg-review' ? reviewLines
      : search === 'context compression' ? compLines
      : [],
  }),
  request: async (method) =>
    method === 'session.list' ? { sessions: sessionRows }
    : method === 'session.active_list' ? { sessions: [] }
    : {},
  onEvent(type, fn) {
    eventHandlers.set(type, fn)
    return () => eventHandlers.delete(type)
  },
  state: { busyBySession: { get: () => ({}) } },
}
let navigatedTo

function synthetic(exports) {
  const names = Object.keys(exports)
  return new vm.SyntheticModule(names, function initialize() {
    for (const [name, value] of Object.entries(exports)) this.setExport(name, value)
  })
}

const modules = new Map([
  ['@hermes/plugin-sdk', synthetic({
    host,
    Tip: (props) => ({ type: 'Tip', props }),
    Button: 'Button',
    Codicon: 'Codicon',
    DropdownMenu: 'DropdownMenu',
    DropdownMenuContent: 'DropdownMenuContent',
    DropdownMenuItem: 'DropdownMenuItem',
    DropdownMenuTrigger: 'DropdownMenuTrigger',
    Popover: 'Popover',
    PopoverContent: 'PopoverContent',
    PopoverTrigger: 'PopoverTrigger',
    PALETTE_AREA: 'palette',
    ROUTES_AREA: 'routes',
    SIDEBAR_NAV_AREA: 'sidebar.nav',
    STATUSBAR_AREAS: { right: 'statusBar.right' },
    TRANSCRIPT_DIRECTIVE_AREA: 'transcript.directive',
  })],
  ['react/jsx-runtime', synthetic({
    jsx: (type, props) => ({ type, props }),
    jsxs: (type, props) => ({ type, props }),
  })],
  ['react', synthetic({
    useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useRef: (v) => ({ current: v }),
    Fragment: 'Fragment',
  })],
])

const pluginModule = new vm.SourceTextModule(source, { identifier: 'prompt-queue/desktop/plugin.js' })
await pluginModule.link((specifier) => {
  const linked = modules.get(specifier)
  assert.ok(linked, `unexpected import: ${specifier}`)
  return linked
})
await pluginModule.evaluate()

const ns = pluginModule.namespace
const plugin = ns.default
assert.equal(plugin.id, 'prompt-queue')
assert.equal(plugin.defaultEnabled, true)
const t = ns.__test
assert.equal(typeof t.reviewCleared, 'function', '__test.reviewCleared exported')
assert.equal(typeof t.freshCompaction, 'function', '__test.freshCompaction exported')
assert.equal(typeof t.refreshSessionList, 'function', '__test.refreshSessionList exported')

// register against a fake ctx (storage + contributions); register is async.
const stored = new Map()
let dispose = () => {}
let contributions = []
const registerTestPlugin = () => plugin.register({
  storage: {
    get: (k) => Promise.resolve(stored.has(k) ? stored.get(k) : null),
    set: (k, v) => { stored.set(k, v); return Promise.resolve() },
  },
  register: (c) => { contributions.push(c); return () => {} },
  onDispose: (cb) => { dispose = cb },
})
await registerTestPlugin()
await new Promise((r) => setTimeout(r, 100)) // let wiring settle

const pane = contributions.find((c) => c.area === 'panes')
const page = contributions.find((c) => c.area === 'routes')
const nav = contributions.find((c) => c.area === 'sidebar.nav')
const palette = contributions.find((c) => c.area === 'palette')
assert.equal(pane.data.dock.pane, 'sessions', 'pane still docks beside sessions')
assert.equal(page.render().type, pane.render().type, 'page and pane use the same board')
assert.equal(page.render().props.page, true, 'page renders the workspace layout')
assert.equal(nav.data.path, page.data.path, 'nav reaches the workspace page')
palette.data.run()
assert.equal(navigatedTo, page.data.path, 'palette command reaches the workspace page')
assert.ok(contributions.some((c) => c.area === 'statusBar.right'), 'status bar chip registered')
assert.ok(contributions.some((c) => c.area === 'transcript.directive'), 'enqueue directive registered')

// ── 1. review gate verdicts (v1.4.3 orphan semantics + healthy paths) ───────
reviewLines = [REVIEW_SPAWN(4 * H)] // orphan: no terminal line, older than REVIEW_STALL_MS (3h)
assert.equal(await t.reviewCleared(), true, 'orphan spawn (>3h, no terminal) releases the lane')

reviewLines = [REVIEW_SPAWN(1 * H)] // fresh spawn, live review in flight
assert.equal(await t.reviewCleared(), false, 'fresh spawn (1h, no terminal) holds the lane')

reviewLines = [REVIEW_SPAWN(2.9 * H)]
assert.equal(await t.reviewCleared(), false, 'boundary 2.9h — still holds')
reviewLines = [REVIEW_SPAWN(3.1 * H)]
assert.equal(await t.reviewCleared(), true, 'boundary 3.1h — releases (orphan)')

reviewLines = [REVIEW_SPAWN(30 * M), REVIEW_DONE(25 * M)]
assert.equal(await t.reviewCleared(), true, 'healthy run (terminal after spawn) clears')

// ── 2. compaction gate verdicts (v1.4.4) ─────────────────────────────────────
compLines = [COMP_START(10 * M)]
assert.equal((await t.freshCompaction()).active, true, 'healthy mid-run compaction holds')

compLines = [COMP_START(59 * M)]
assert.equal((await t.freshCompaction()).active, true, 'boundary 59m — still holds')

compLines = [COMP_START(61 * M)]
assert.equal((await t.freshCompaction()).active, false, 'boundary 61m — orphan ceiling releases')

compLines = [COMP_START(2 * H)]
assert.equal((await t.freshCompaction()).active, false, 'orphan start (2h, no terminal) releases')

compLines = [COMP_START(20 * M), COMP_DONE(15 * M)]
assert.equal((await t.freshCompaction()).active, false, 'committed run clears')

// ── 3. picker order contract (v1.4.1 regression: NO client-side re-sort) ─────
// The gateway returns session.list in LAST-ACTIVITY order; the row summary has
// no activity field, so a started_at sort (the old bug) demoted an active
// week-old session out of the visible picker. Order must pass through.
sessionRows = [
  { id: 's-older-active', title: 'Old but active', preview: 'x', started_at: '2026-10-01T09:00:00Z', message_count: 5 },
  { id: 's-newer', title: 'Newer session', preview: 'y', started_at: '2026-10-14T09:00:00Z', message_count: 3 },
  { id: 's-no-reply', title: 'No reply yet', preview: 'z', started_at: '2026-10-15T09:00:00Z', message_count: 1 },
]
const list = await t.refreshSessionList(true)
assert.deepEqual(
  list.map((r) => r.id),
  ['s-older-active', 's-newer'],
  'gateway (last-activity) order preserved; no-reply rows filtered')

const localSessionId = 'local-' + 'a'.repeat(64)
assert.equal(t.parseSessionTarget(` ${localSessionId} `), localSessionId, 'pasted modern IDs are trimmed and preserved')
assert.equal(t.parseSessionTarget('20261013_200034_50dc0c'), '20261013_200034_50dc0c', 'legacy IDs still work')
assert.equal(t.parseSessionTarget('ssh:lab:session-42'), 'ssh:lab:session-42', 'prefixed IDs are passed through')
for (const invalid of ['', 'two ids', 'id\u0000value', 'new', 'bot:default', 'project:example']) {
  assert.equal(t.parseSessionTarget(invalid), null, 'pasting an invalid ID cannot change the target mode')
}

// ── 4. hydration: v3 payload (no `hydrate` field) survives a reload ─────────
// A v3 payload predates re-import diagnostics; absence must be treated as the
// first incarnation, playing forced false, and a running card with no live
// session re-queued (never dropped).
t.getState().hydrated = false // allow one more hydrate() for the test
stored.set('prompt-queue-state-v1', {
  v: 3,
  cards: [{ id: 'c1', text: 'p', title: 'p', status: 'running', ts: 1 }],
  playing: true,
})
await t.hydrate()
const st = t.getState()
assert.equal(st.hydrated, true)
assert.equal(st.playing, false, 'playing is forced false on reload (restart-safe)')
assert.equal(st.cards.length, 1)
assert.equal(st.cards[0].status, 'queued', 'orphaned running card re-queues, never drops')
assert.match(st.cards[0].err || '', /re-queued/)
assert.ok(st.resumeHint && st.resumeHint.n === 1, 'resume hint visible with incarnation count')

// ── 5. scheduling: work arriving after a started queue has gone idle (#3) ──
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(predicate, message, timeout = 8000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(20)
  }
  assert.fail(message)
}

async function restorePausedQueue(cards) {
  t.getState().hydrated = false
  stored.set('prompt-queue-state-v1', { v: 4, cards, playing: false })
  await t.hydrate()
}

const baseRequest = host.request
const submissions = []
let activeReads = 0
let creates = 0
host.request = async (method, params) => {
  if (method === 'session.active_list') activeReads++
  if (method === 'session.create') {
    creates++
    if (creates === 1) return {} // fail this dispatch so the queue drains back to idle
    return { session_id: 'queue-test', stored_session_id: 'queue-test' }
  }
  if (method === 'prompt.submit') {
    submissions.push(params.text)
    return { status: 'streaming' }
  }
  return baseRequest(method, params)
}

await restorePausedQueue([{ id: 'failed', text: 'Retry later', title: 'Retry later', status: 'failed', ts: 1, queuedBehind: true }])
t.retryCard('failed')
t.addCard('Add while paused')
await sleep(150)
assert.deepEqual(t.getState().cards.map((c) => c.status), ['queued', 'queued'])
assert.equal(activeReads, 0, 'adding or retrying while paused does not wake the runner')
assert.equal(t.getState().cards[0].queuedBehind, false, 'a retry clears the previous attempt’s queued status')

await restorePausedQueue([])
t.play()
await sleep(150) // let Start's initial pump find a genuinely empty queue
assert.equal(t.getState().playing, true)
assert.equal(activeReads, 0, 'an empty queue stays idle while started')
t.addCard('Prompt added after Start')
await waitFor(() => t.getState().cards[0]?.status === 'failed', 'adding to an idle, started queue wakes dispatch')
const failedCard = t.getState().cards[0]
assert.equal(creates, 1)
assert.match(failedCard.err, /session.create returned no id/)

await sleep(300) // let the drain's follow-up pump find no queued work again
t.retryCard(failedCard.id)
t.addCard('Prompt behind the retry')
await waitFor(() => submissions.length > 0, 'retrying in an idle, started queue wakes dispatch')
assert.deepEqual(submissions, ['Prompt added after Start'], 'only the first queued prompt is dispatched')
assert.equal(t.getState().cards[1].status, 'queued', 'the next prompt waits for the running card')

function complete(sessionId) {
  eventHandlers.get('message.complete')({ session_id: sessionId, payload: { status: 'complete' } })
}

t.pause()
complete('queue-test')
await waitFor(() => t.getState().cards[0]?.status === 'review-wait', 'a legacy streaming turn reaches the review gate')
t.forceDoneCard(failedCard.id)
await sleep(0)

// ── 6. a session completion is only a signal to check the specific receipt (#2) ──
await restorePausedQueue([])
const owner = { connectionId: 'test-machine', profile: 'default' }
host.state.connectionId = { get: () => owner.connectionId }
host.state.gatewayProfile = { get: () => owner.profile }
const target = { session_id: localSessionId, stored_session_id: localSessionId, authority_epoch: 1, running: false, pending: [] }
const receipt = { admission_id: 'queue-admission', ref: { session_id: localSessionId }, status: 'queued', outcome: null }
let ownerReceipt = receipt
let receiptReads = 0
const sends = []
host.request = async (method, params) => {
  if (method === 'session.resume') return target
  if (method === 'prompt.submit') {
    const saved = stored.get('prompt-queue-state-v1')
    assert.equal(saved.cards[0].attempt.submissionId, params.submission_id, 'persist the submission ID before sending')
    assert.equal(params.session_id, localSessionId, 'the pasted session ID reaches the gateway unchanged')
    sends.push(params.submission_id)
    if (sends.length === 1) throw new Error('Simulated lost submit response')
    return receipt
  }
  if (method === 'prompt.receipt') {
    assert.equal(params.admission_id, receipt.admission_id)
    receiptReads++
    return ownerReceipt
  }
  return baseRequest(method, params)
}
t.addCard('Wait for the right turn', localSessionId)
const trackedId = t.getState().cards[0].id
const tracked = t.runCard(trackedId)
await waitFor(() => receiptReads === 1, 'an ordinary queued receipt is tracked by admission ID')
assert.ok(sends[0], 'Durable sends identify the attempt')
assert.deepEqual(sends, [sends[0], sends[0]], 'a lost acknowledgement retries the same submission ID')
complete(localSessionId)
await waitFor(() => receiptReads === 2, 'a completion in the same session triggers a receipt check')
assert.equal(t.getState().cards[0].status, 'running', 'another turn completing leaves a queued admission active')
await sleep(0) // let that receipt read finish before delivering the next event

ownerReceipt = { ...receipt, status: 'terminal', outcome: 'completed' }
complete(localSessionId)
await waitFor(() => t.getState().cards[0].status === 'review-wait', 'only the matching completed admission reaches review')
t.forceDoneCard(trackedId)
await tracked
assert.equal(t.getState().cards[0].status, 'done')

// Reload a saved receipt. A restart-lost turn holds the queue until it can be verified.
const savedAttempt = t.getState().cards[0].attempt
ownerReceipt = { ...receipt, status: 'unknown' }
await restorePausedQueue([{ id: 'restored', sid: localSessionId, stored: localSessionId, attempt: savedAttempt,
  text: 'Recovered prompt', title: 'Recovered prompt', status: 'running', ts: 1 }])
await waitFor(() => t.getState().cards[0].status === 'needs-verification', 'a restart-lost receipt requires verification')
t.play()
assert.equal(t.getState().playing, false, 'Start stays paused while a turn outcome is unknown')
ownerReceipt = { ...receipt, status: 'terminal', outcome: 'completed' }
const recheck = t.checkCardStatus('restored')
await waitFor(() => t.getState().cards[0].status === 'review-wait', 'rechecking a confirmed receipt reaches the review gate')
t.forceDoneCard('restored')
await recheck
assert.equal(sends.length, 2, 'recovery only reads the receipt')

ownerReceipt = { ...receipt, status: 'terminal', outcome: 'failed' }
await restorePausedQueue([{ id: 'failed-turn', sid: localSessionId, attempt: savedAttempt,
  text: 'An explicitly failed turn', title: 'An explicitly failed turn', status: 'running', ts: 1 }])
await waitFor(() => t.getState().cards[0].status === 'failed', 'an explicit failure still reaches the Failed tab')
assert.equal(t.getState().cards[0].queuedBehind, false)

// A successful turn with an overdue review stays in the review gate, not the Retry tab.
reviewLines = [REVIEW_SPAWN(5 * M)]
await restorePausedQueue([{ id: 'review', attempt: savedAttempt, sid: localSessionId,
  text: 'Already completed', title: 'Already completed', status: 'review-wait', reviewWaitSince: Date.now() - 4 * H, ts: 1 }])
await waitFor(() => t.getState().cards[0].holdingReview, 'a still-active review remains visible after the review deadline')
t.retryCard('review')
assert.equal(t.getState().cards[0].status, 'review-wait', 'a successful prompt cannot be retried to release its review hold')
t.forceDoneCard('review')

// A fresh legacy session has no earlier turn to mistake for the queued prompt.
await restorePausedQueue([])
let legacySubmit
host.request = async (method, params) => {
  if (method === 'session.create') return { session_id: 'legacy-new', stored_session_id: 'legacy-new' }
  if (method === 'prompt.submit') {
    legacySubmit = params
    return { status: 'queued' }
  }
  return baseRequest(method, params)
}
t.addCard('Fresh session on an older gateway')
const legacyId = t.getState().cards[0].id
const legacyRun = t.runCard(legacyId)
await waitFor(() => t.getState().cards[0].queuedBehind, 'a fresh legacy session waits for its queued turn')
assert.equal(legacySubmit.submission_id, undefined, 'legacy sends use the legacy wire shape')
complete('legacy-new')
await waitFor(() => t.getState().cards[0].status === 'review-wait', 'the fresh legacy session’s completion is accepted')
t.forceDoneCard(legacyId)
await legacyRun

await restorePausedQueue([])
const legacyFollowup = { session_id: 'legacy-new', running: false }
const legacyRequest = host.request
host.request = (method, params) => method === 'session.resume' ? legacyFollowup : legacyRequest(method, params)
t.addCard('Queued follow-up without a receipt', 'legacy-new')
await t.runCard(t.getState().cards[0].id)
assert.equal(t.getState().cards[0].status, 'needs-verification', 'an unidentifiable legacy follow-up never becomes a false failure')

// ── 7. a gateway call that never replies can wedge the slot after Pause/Start (#3) ──
await restorePausedQueue([])
let gateReads = 0
let replyToStalledRead
let recoveredCreates = 0
host.request = async (method, params) => {
  if (method === 'session.active_list' && ++gateReads === 3) {
    // The final read before launch has no other polling loop to release it.
    return new Promise(resolve => { replyToStalledRead = resolve })
  }
  if (method === 'session.create') {
    recoveredCreates++
    return {}
  }
  return baseRequest(method, params)
}
t.play()
t.addCard('Dispatch after a stuck gateway read')
await waitFor(() => replyToStalledRead, 'the last model check is waiting on a stalled gateway')
assert.equal(t.getState().cards[0].status, 'queued')
t.pause()
t.play()
await waitFor(() => recoveredCreates === 1, 'Pause/Start recovers dispatch while the old gateway call is still pending')
replyToStalledRead({ sessions: [] })
await sleep(300)
assert.equal(recoveredCreates, 1, 'a late gateway reply cannot dispatch the old card again')

// Missing log replies hold the model gate visibly, then retry automatically.
t.pause()
await restorePausedQueue([])
const baseLogs = host.logs
const noReply = new Promise(() => {})
let compactionReads = 0
let createsAfterLogTimeout = 0
host.logs = (params) => {
  if (params.search === 'bg-review') return noReply
  if (params.search === 'context compression' && ++compactionReads === 1) return noReply
  return baseLogs(params)
}
host.request = (method, params) => {
  if (method === 'session.create') {
    createsAfterLogTimeout++
    return {}
  }
  return baseRequest(method, params)
}
t.addCard('Dispatch after logs recover')
t.play()
const stalledReview = t.reviewCleared()
await waitFor(() => t.getState().modelBusyReason === 'gateway', 'a log deadline makes the hold visible', 18000)
assert.equal(compactionReads, 1, 'the queue does not stack compaction polls behind a stalled one')
assert.equal(createsAfterLogTimeout, 0, 'unavailable model checks never authorize a submission')
assert.equal(await stalledReview, 'error', 'an unanswered review log call reaches the normal review-error path')
await waitFor(() => t.getState().cards[0].status === 'failed', 'dispatch resumes after two healthy checks', 11000)
assert.equal(createsAfterLogTimeout, 1)
host.logs = baseLogs

// Plugin disposal releases the old check. Re-registration restores queued work.
t.pause()
await restorePausedQueue([])
let replyAfterReload
let reloadCreates = 0
host.request = (method, params) => {
  if (method === 'session.active_list' && !replyAfterReload) {
    return new Promise(resolve => { replyAfterReload = resolve })
  }
  if (method === 'session.create') {
    reloadCreates++
    return {}
  }
  return baseRequest(method, params)
}
t.addCard('Dispatch after plugin reload')
t.play()
await waitFor(() => replyAfterReload, 'an availability check is pending before disposal')
dispose()
await registerTestPlugin()
await waitFor(() => t.getState().hydrated, 'the re-registered plugin loads the queue')
assert.equal(t.getState().playing, false)
assert.equal(t.getState().cards[0].status, 'queued')
t.play()
await waitFor(() => t.getState().cards[0].status === 'failed', 'the new runner can dispatch after disposal')
replyAfterReload({ sessions: [] })
await sleep(300)
assert.equal(reloadCreates, 1, 'the disposed runner cannot dispatch when its read finally returns')

// Re-registration can also recover an admitted turn without resending it.
t.pause()
let oldReceiptReply
let reloadSends = 0
host.request = (method, params) => {
  if (method === 'prompt.receipt') {
    if (!oldReceiptReply) return new Promise(resolve => { oldReceiptReply = resolve })
    return { ...receipt, status: 'terminal', outcome: 'completed' }
  }
  if (method === 'prompt.submit') reloadSends++
  return baseRequest(method, params)
}
await restorePausedQueue([{ id: 'reload-turn', sid: localSessionId, attempt: savedAttempt,
  text: 'Recover a turn in flight', title: 'Recover a turn in flight', status: 'running', ts: 1 }])
await waitFor(() => oldReceiptReply, 'a receipt read is pending before disposal')
dispose()
await registerTestPlugin()
await waitFor(() => t.getState().cards[0].status === 'review-wait', 'the new runner verifies the saved admission')
oldReceiptReply({ ...receipt, status: 'terminal', outcome: 'failed' })
await sleep(0)
assert.equal(t.getState().cards[0].status, 'review-wait', 'a disposed receipt read cannot overwrite the verified outcome')
assert.equal(reloadSends, 0, 'the restored runner checks the receipt without sending again')
t.forceDoneCard('reload-turn')

// A dead submit acknowledgement is different from a dead availability read.
// Pause/Start must preserve that attempt and hold subsequent cards.
t.pause()
await restorePausedQueue([])
let lateSubmit
let legacySends = 0
host.request = (method, params) => {
  if (method === 'session.create') return { session_id: 'submit-timeout', stored_session_id: 'submit-timeout' }
  if (method === 'prompt.submit') {
    legacySends++
    return new Promise(resolve => { lateSubmit = resolve })
  }
  return baseRequest(method, params)
}
t.addCard('Prompt with missing acknowledgement')
t.addCard('Wait behind the unresolved prompt')
t.play()
await waitFor(() => lateSubmit, 'the gateway receives a legacy submission')
t.pause()
t.play()
await waitFor(() => t.getState().cards[0].status === 'needs-verification',
  'a submit deadline leaves the admitted status uncertain', 18000)
assert.equal(t.getState().cards[1].status, 'queued')
assert.match(t.getState().cards[0].err, /prompt\.submit timed out/)
lateSubmit({ status: 'streaming' })
t.play()
await sleep(300)
assert.equal(t.getState().playing, false)
assert.equal(legacySends, 1, 'Pause/Start and a late submit response never resend an uncertain legacy turn')

dispose()
console.log('Prompt Queue smoke test passed (UI contributions, gates, session targets, hydration, scheduling, turn receipts, lockup recovery)')
process.exit(0)
