import './styles.css'

import {
  fetchMeta, fetchVersion, fetchPipelineList, fetchPipeline, savePipeline,
  abortInspects, validateConfig, previewConfig, runConfig, cancelRun, exportScript, fetchPlan, fetchCounts,
  fetchProgress, cancelPreview,
} from './api'
import { initMap, updateMap, getMapBounds, onViewChange, onFeatureSelect, selectFeature, hoverFeature } from './map'
import { initLayout } from './layout'
import { updateLineageDiagram, setLineageCounts, clearLineageCounts } from './lineage'
import { closeFlowEditor, syncFlowEditor } from './flow-editor'
import { renderSqlPlan, renderSqlPlanError, revealPlanStep, sqlPlanText } from './sql-plan'
import { renderRunHistory } from './run-history'
import { qs, mkEl, esc, wireCollapse, docsUrl } from './dom'
import { META, autoFill } from './state'
import { pipelineCard } from './cards/pipeline-card'
import { buildMetadataSection } from './metadata'
import { collectConfig, hydrate } from './config-io'
import { showToast } from './toast'
import { closeFileExplorer, openFileExplorer } from './file-explorer'
import { updateTable, showTableError, showTableNote, onRowSelect, onRowHover, selectTableRow } from './table'
import { setPreviewBusy, resetPreviewBusy, setRunBusy, setPreviewProgress, setPreviewStop, setRunProgress } from './busy'
import { initHistory, wireHistoryShortcuts, pushSnapshot, clearHistory } from './history'
import { openPasteYamlModal } from './paste-yaml'
import { initTheme, toggleTheme, getTheme, onThemeChange } from './theme'
import type { Config, CountsResponse, PipelineListResponse, PreviewResponse, SourceProgress, WrittenLayer } from './types'
import { formatPendingSources, pendingPercent, PENDING_RETRY_MS } from './schema'
import { renderIcons } from './icons'
import { describeProblemPath, parseProblems, type Problem } from './problem-path'
import { wirePalette } from './palette'
import { initPicker, updatePicker } from './pipeline-picker'
import { folderLabel, withRecent } from './pipeline-tree'

const LAST_CONFIG_KEY = 'ducksoup.lastConfig'

const BLANK_CONFIG: Config = {
  name: 'new_config',
  output: 'output/data.gpkg',
  pipelines: [{ name: 'pipeline_1', sources: [], base: '', steps: [], mapping: [], layers: [{ layer: 'layer1', crs: 'EPSG:25833' }] }],
}

// ---- tabs ----
function switchTab(tabId: string): void {
  document.querySelectorAll<HTMLButtonElement>('.tab-btn').forEach(btn => {
    const active = btn.dataset['tab'] === tabId
    btn.classList.toggle('active', active)
    btn.setAttribute('aria-selected', String(active))
    btn.tabIndex = active ? 0 : -1
  })
  document.querySelectorAll('.tab-content').forEach(content => content.classList.toggle('active', content.id === tabId))
}

function activeTab(): string {
  return document.querySelector<HTMLButtonElement>('.tab-btn.active')?.dataset['tab'] ?? 'table-tab'
}

let rawYaml = ''
let syncTimer = 0
let validateSeq = 0
let previewSeq = 0
let previewLimit = 1000
// Above this many preview features, warn that the map/table may get slow (the limit itself is uncapped).
const PREVIEW_WARN_LIMIT = 20000
// After this long a preview's progress chip offers a Stop button (busy.ts): a step that
// suddenly has much more to do (a source that grew tenfold) otherwise looks like a hang.
const SLOW_PREVIEW_S = 10
let bboxMode = false
let bboxMoveTimer = 0
let lastErrorDetail = ''
let lastSavedJson = ''
let loadedConfigName = ''
// The open pipeline folder and what's in it.
let pipelineList: PipelineListResponse = { folder: '', path: '', names: [], truncated: false }

// Global active preview state. This is the single source of truth for what the table and
// map are showing; the map toolbar's "view" dropdown writes into it rather than
// short-circuiting the preview path, which is what used to make the target unpredictable.
// 'rejects' previews the rejects of step `stepIdx` (a step with a `rejects` layer).
let activePreview: { type: 'output' | 'source' | 'step' | 'rejects'; id?: string; stepIdx?: number; pipelineIdx?: number; layerIdx?: number } = { type: 'output' }

// ---- dirty tracking ----
function currentJson(): string {
  try { return JSON.stringify(collectConfig()) } catch { return '' }
}

/** `json`: the config as currentJson() gives it, when the caller has just collected it. */
function isDirty(json: string = currentJson()): boolean {
  return lastSavedJson !== '' && json !== lastSavedJson
}

function markSaved(): void {
  lastSavedJson = currentJson()
  updateDirtyIndicator()
}

function updateDirtyIndicator(json?: string): void {
  const btn = qs<HTMLButtonElement>('#saveBtn')
  const dirty = isDirty(json)
  btn?.classList.toggle('dirty', dirty)
  if (btn) btn.title = dirty ? 'Save config — you have unsaved changes' : 'Save config'
}

autoFill.run = fill => {
  const dirty = isDirty()
  fill()
  if (!dirty && lastSavedJson) markSaved()
}

/** Ask before throwing away unsaved work. Returns true if it's safe to proceed. */
function confirmDiscard(action: string): boolean {
  if (!isDirty()) return true
  return window.confirm(`You have unsaved changes. ${action} and lose them?`)
}

// ---- preview highlighting ----
function findBaseSourceCard(plCard: HTMLElement): HTMLElement | null {
  const baseId = plCard.querySelector<HTMLInputElement>('.pl-base')?.value
  if (!baseId) return null
  return Array.from(plCard.querySelectorAll<HTMLElement>('.pl-sources > .card'))
    .find(c => c.querySelector<HTMLInputElement>('[data-k="id"]')?.value.trim() === baseId) ?? null
}

function highlightPreviewingStep(): void {
  clearStepHighlights()
  const plCards = Array.from(document.querySelectorAll<HTMLElement>('.pipeline-card'))
  const plCard = plCards[activePreview.pipelineIdx ?? 0]
  if (!plCard) return

  if (activePreview.type === 'source') {
    Array.from(plCard.querySelectorAll<HTMLElement>('.pl-sources > .card'))
      .find(c => c.querySelector<HTMLInputElement>('[data-k="id"]')?.value.trim() === activePreview.id)
      ?.classList.add('is-previewing')
    return
  }
  if ((activePreview.type !== 'step' && activePreview.type !== 'rejects') || activePreview.stepIdx === undefined) return

  const target = activePreview.stepIdx === 0
    ? findBaseSourceCard(plCard)
    : Array.from(plCard.querySelectorAll<HTMLElement>('.pl-steps > .card'))[activePreview.stepIdx - 1]
  target?.classList.add('is-previewing')
}

function clearStepHighlights(): void {
  document.querySelectorAll<HTMLElement>('.is-previewing').forEach(el => el.classList.remove('is-previewing'))
}

function previewLabel(): string | null {
  const cfg = collectConfig()
  const multi = cfg.pipelines.length > 1
  const plName = cfg.pipelines[activePreview.pipelineIdx ?? 0]?.name

  if (activePreview.type === 'step') {
    const step = activePreview.stepIdx === 0 ? 'Base source' : `Step ${activePreview.stepIdx}`
    return `${step}${multi && plName ? ` of ${plName}` : ''} — intermediate rows, output mapping is bypassed`
  }
  if (activePreview.type === 'rejects') {
    const st = cfg.pipelines[activePreview.pipelineIdx ?? 0]?.steps?.[(activePreview.stepIdx ?? 1) - 1]
    const layer = st && 'rejects' in st ? st.rejects : ''
    return `Rejects of step ${activePreview.stepIdx}${multi && plName ? ` of ${plName}` : ''}${layer ? ` — written to layer <strong>${esc(layer)}</strong>` : ''}`
  }
  if (activePreview.type === 'source') {
    return `Source <strong>${esc(activePreview.id ?? '')}</strong> — raw features, no steps or mapping applied`
  }
  // Output previews are the default and only worth calling out when it's ambiguous which
  // pipeline's output you're looking at.
  const lyrIdx = activePreview.layerIdx ?? 0
  const lyrName = cfg.pipelines[activePreview.pipelineIdx ?? 0]?.layers?.[lyrIdx]?.layer
  const multiLayers = (cfg.pipelines[activePreview.pipelineIdx ?? 0]?.layers?.length ?? 0) > 1
  if (multiLayers && lyrName) {
    return `Output layer <strong>${esc(lyrName)}</strong>${multi && plName ? ` of ${esc(plName)}` : ''}`
  }
  if (multi && plName) return `Output of pipeline <strong>${esc(plName)}</strong>`
  return null
}

function updatePreviewBanner(): void {
  const tab = document.getElementById('table-tab')
  if (!tab) return
  let banner = document.getElementById('preview-banner') as HTMLDivElement | null
  const label = previewLabel()

  if (!label) {
    banner?.remove()
    return
  }
  if (!banner) {
    banner = document.createElement('div')
    banner.id = 'preview-banner'
    banner.style.cssText = 'background:var(--accent-soft);border:1px solid var(--accent-soft-border);border-radius:var(--radius-sm);padding:8px 12px;margin-bottom:10px;display:flex;align-items:center;justify-content:space-between;gap:10px;font-family:var(--display);font-size:12px;flex-shrink:0;'
    tab.insertBefore(banner, tab.firstChild)
  }
  const resettable = activePreview.type !== 'output'
  banner.innerHTML =
    `<span>${label}</span>` +
    (resettable ? `<button type="button" class="mini primary" id="reset-preview-btn" style="padding:4px 8px;font-size:11px;height:24px;line-height:1;flex-shrink:0">Show pipeline output</button>` : '')

  document.getElementById('reset-preview-btn')?.addEventListener('click', () => {
    const sel = qs<HTMLSelectElement>('#map-layer-select')
    if (sel) sel.value = ''
    setActivePreview({ type: 'output', pipelineIdx: activePreview.pipelineIdx })
  })
  // Neither element above carries a data-lucide icon, so there's nothing here for
  // createIcons() to do — and calling it anyway had a real cost: this function runs from a
  // document-wide 'focusin' listener (tracking which pipeline card is active), and
  // createIcons() replaces every [data-lucide] icon in the whole document, including
  // whichever icon button the user's mousedown just focused. Replacing that button's icon
  // mid-click meant mousedown and mouseup landed on two different DOM nodes, which made the
  // browser drop the resulting 'click' event entirely — the reported "have to click a
  // pipeline's chevron twice" bug (first click focused it and silently ate the click; only
  // the second click, with focus already settled, actually toggled it).
}

/** The one way to change what's being previewed. */
function setActivePreview(next: typeof activePreview): void {
  activePreview = next
  highlightPreviewingStep()
  updatePreviewBanner()
  runPreview()
}

function updateMapLayerSelect(cfg: Config): void {
  const sel = document.getElementById('map-layer-select') as HTMLSelectElement | null
  if (!sel) return
  const prev = sel.value
  sel.innerHTML = '<option value="">pipeline output</option>'
  const hasMultiLayers = cfg.pipelines.some(p => (p.layers?.length ?? 0) > 1)
  if (hasMultiLayers) {
    const og = document.createElement('optgroup')
    og.label = 'output layers'
    cfg.pipelines.forEach((pdef, pIdx) => {
      (pdef.layers || []).forEach((lyr, lIdx) => {
        const opt = document.createElement('option')
        opt.value = `layer:${pIdx}:${lIdx}`
        opt.textContent = cfg.pipelines.length > 1 ? `${pdef.name} / ${lyr.layer}` : lyr.layer
        og.appendChild(opt)
      })
    })
    sel.appendChild(og)
  }
  const srcGroup = hasMultiLayers ? document.createElement('optgroup') : null
  if (srcGroup) srcGroup.label = 'sources'
  cfg.pipelines.forEach(pdef => {
    pdef.sources.forEach(src => {
      if (!src.id) return
      const label = cfg.pipelines.length > 1 ? `${pdef.name} / ${src.id}` : src.id
      const opt = document.createElement('option')
      opt.value = src.id
      opt.textContent = label
      ;(srcGroup ?? sel).appendChild(opt)
    })
  })
  if (srcGroup && srcGroup.children.length) sel.appendChild(srcGroup)
  if ([...sel.options].some(o => o.value === prev)) sel.value = prev
  else if (prev && (activePreview.type === 'source' || activePreview.layerIdx !== undefined)) {
    // The source or layer being previewed was renamed or removed — fall back to the output.
    activePreview = { type: 'output', pipelineIdx: activePreview.pipelineIdx }
    updatePreviewBanner()
  }
}

// ---- sync: runs after every form change ----
// Every edit and every card's event syncs, so a burst of them (each source card of a big
// config answering its inspect) syncs once: collecting the config is the costly part, and a
// sync per card, each collecting all the cards, took a minute for the tutorial's 34
// pipelines. A timer, not requestAnimationFrame, which a background tab never runs.
let syncQueued = false

function sync(): void {
  if (syncQueued) return
  syncQueued = true
  window.setTimeout(() => {
    syncQueued = false
    runSync()
  }, 0)
}

function runSync(): void {
  const cfg = collectConfig()
  updateMapLayerSelect(cfg)
  syncFlowEditor()
  updateLineageDiagram(cfg)
  let json = ''
  try { json = JSON.stringify(cfg) } catch { /* as currentJson */ }
  updateDirtyIndicator(json)
  clearTimeout(syncTimer)
  syncTimer = window.setTimeout(validate, 250)
}

// ---- validate ----
async function validate(): Promise<void> {
  const cfg = collectConfig()
  const seq = ++validateSeq
  setStatus('busy', 'validating…')
  try {
    const d = await validateConfig(cfg)
    if (seq !== validateSeq) return // a newer edit superseded this request
    if (d.ok && d.yaml) {
      rawYaml = d.yaml
      const lines = d.yaml.split('\n')
      const numbered = lines.map((line, idx) => {
        if (idx === lines.length - 1 && line === '') return ''
        const num = String(idx + 1).padStart(3, ' ')
        return `<span style="color:var(--muted);user-select:none;margin-right:12px;border-right:1px solid var(--line);padding-right:8px;">${num}</span>${line}`
      }).join('\n')
      qs<HTMLElement>('#yaml')!.innerHTML = numbered
      setStatus('ok', 'valid')
      runPreview()
      refreshSqlPlan(cfg)
    } else {
      setStatus('bad', (d.error || 'invalid').split('\n')[0], d.error || 'invalid')
    }
  } catch {
    setStatus('bad', 'server error', 'The validation request did not reach the server. Is the backend still running?')
  }
}

// A problem was reported and no preview has succeeded since (see setStatus, problemFixed).
let problemOpen = false
// The tab the problems panel replaced when it opened by itself, to return to once the
// problem is fixed. Cleared when the user picks a tab themselves.
let problemsReturnTab: string | null = null

function setStatus(kind: 'idle' | 'ok' | 'bad' | 'busy', msg: string, detail?: string): void {
  const s = qs<HTMLButtonElement>('#status')!
  s.className = `status ${kind}`
  s.textContent = msg

  lastErrorDetail = kind === 'bad' ? (detail ?? msg) : ''
  // The pill has a fixed width, so a long text is cut short: the title has it in full. Not
  // while busy: a counter rewriting the title every second makes the tooltip flicker under
  // the mouse, and the progress shows in full over the preview panel (busy.ts) anyway.
  s.title = lastErrorDetail
    ? `${lastErrorDetail}\n\n(click to open the problems panel)`
    : kind === 'busy' ? 'working on it: the progress shows over the preview panel' : msg

  renderProblems()

  if (kind !== 'bad') return
  // Reveal the panel when a problem first appears, but don't yank the user out of whatever
  // tab they're on for every re-validate of an already-broken config. "valid" alone doesn't
  // end the problem (problemFixed does): a config can validate and still fail to preview.
  if (!problemOpen && activeTab() === 'table-tab') {
    switchTab('problems-tab')
    problemsReturnTab = 'table-tab'
  }
  problemOpen = true
}

/** A preview succeeded, so the config works. If the problems panel opened by itself and the
 *  user is still on it, go back to the tab it replaced. Not on "valid" alone: a preview
 *  follows it and can still fail, which would flip the tabs back and forth. */
function problemFixed(): void {
  if (problemOpen && problemsReturnTab && activeTab() === 'problems-tab') switchTab(problemsReturnTab)
  problemOpen = false
  problemsReturnTab = null
}

/** A tab change the user asked for: the problems panel no longer returns anywhere by itself. */
function userSwitchTab(tabId: string): void {
  problemsReturnTab = null
  switchTab(tabId)
}

// ---- problems panel ----
// A problem's config path (see problem-path.ts) links it to the card or row it's about.
const SECTION_FOR_FIELD: Record<string, string> = {
  sources: 'sources',
  derived_sources: 'derived_sources',
  steps: 'steps',
  mapping: 'mapping',
  layers: 'output',
  base: 'sources',
  working_crs: 'sources',
}

const CARDS_SELECTOR: Record<string, string> = {
  sources: '.pl-sources > .card',
  derived_sources: '.pl-derived-sources > .card',
  steps: '.pl-steps > .card',
  mapping: '.pl-mapping > .map-item',
  output: '.pl-output-layers > .card',
}

function flash(el: HTMLElement): void {
  el.scrollIntoView({ behavior: 'smooth', block: 'center' })
  el.classList.add('highlight-flash')
  setTimeout(() => el.classList.remove('highlight-flash'), 1500)
}

interface ProblemTarget {
  plCard: HTMLElement
  sec?: string
  /** The card or mapping row the path points into, when it points into one. */
  card?: HTMLElement
}

/** Where a loc path like `pipelines.0.steps.3.source` points, without opening anything. */
function findProblemTarget(path: string): ProblemTarget | null {
  const parts = path.split('.')
  if (parts[0] !== 'pipelines') return null
  const plCard = Array.from(document.querySelectorAll<HTMLElement>('.pipeline-card'))[Number(parts[1])]
  if (!plCard) return null
  const sec = SECTION_FOR_FIELD[parts[2] ?? '']
  if (!sec) return { plCard }
  const idx = Number(parts[3])
  const selector = CARDS_SELECTOR[sec]
  const card = selector && Number.isInteger(idx)
    ? Array.from(plCard.querySelectorAll<HTMLElement>(selector))[idx]
    : undefined
  return { plCard, sec, card }
}

/** Open whatever a problem's path points at, and flash it. */
function gotoProblem(path: string): void {
  const target = findProblemTarget(path)
  if (!target) return
  const { plCard, sec, card } = target
  plCard.classList.remove('collapsed')
  if (!sec) { flash(plCard); return }

  ;(plCard as HTMLElement & { _activateSection?: (sec: string) => void })._activateSection?.(sec)
  if (card) {
    card.classList.remove('collapsed')
    flash(card)
    return
  }
  const block = plCard.querySelector<HTMLElement>(`.pl-panel[data-sec="${sec}"]`)
  if (block) flash(block)
}

/** Outline the cards and rows the current problems are about, until they're fixed. */
function markProblemTargets(problems: Problem[]): void {
  document.querySelectorAll('.has-problem').forEach(el => el.classList.remove('has-problem'))
  problems.forEach(p => findProblemTarget(p.path)?.card?.classList.add('has-problem'))
}

function renderProblems(): void {
  const detailEl = qs<HTMLElement>('#problemsDetail')
  const locEl = qs<HTMLElement>('#problemsLocators')
  const badge = qs<HTMLElement>('#problemsBadge')
  if (!detailEl || !locEl) return

  if (!lastErrorDetail) {
    detailEl.textContent = 'No problems — the config is valid.'
    locEl.innerHTML = ''
    if (badge) badge.hidden = true
    markProblemTargets([])
    return
  }

  detailEl.textContent = lastErrorDetail
  const problems = parseProblems(lastErrorDetail)

  if (badge) {
    badge.hidden = problems.length === 0
    badge.textContent = String(problems.length)
  }

  const severalPipelines = document.querySelectorAll('.pipeline-card').length > 1
  locEl.innerHTML = problems.map(p =>
    `<button type="button" class="problem-locator" data-path="${esc(p.path)}" title="Go to ${esc(p.path)}">` +
    `<span class="loc-path">${esc(describeProblemPath(p.path, severalPipelines))}</span>` +
    (p.msg ? `<span class="loc-msg">${esc(p.msg)}</span>` : '') +
    `<span class="loc-go">click to go to error <i data-lucide="arrow-right"></i></span>` +
    `</button>`
  ).join('')
  renderIcons(locEl)

  locEl.querySelectorAll<HTMLButtonElement>('.problem-locator').forEach(btn => {
    btn.addEventListener('click', () => gotoProblem(btn.dataset['path'] ?? ''))
  })
  markProblemTargets(problems)
}

// ---- preview ----
/** Re-issue `request` while the backend answers that a source is still being downloaded /
 * converted to Parquet in the background (`pending`, see web/app.py's _pending_response),
 * reporting what it's doing through `onProgress`. Null once `stale()` (a newer request took
 * over), so callers just return. */
async function awaitPrepared<T extends { pending?: boolean; progress?: SourceProgress; pending_sources?: SourceProgress[] }>(
  request: () => Promise<T>,
  onProgress: (text: string, pct: number | null) => void,
  stale: () => boolean,
): Promise<T | null> {
  let d = await request()
  while (d.pending && d.progress) {
    if (stale()) return null
    const list = d.pending_sources?.length ? d.pending_sources : [d.progress]
    onProgress(formatPendingSources(list), pendingPercent(list))
    await new Promise(resolve => setTimeout(resolve, PENDING_RETRY_MS))
    if (stale()) return null
    d = await request()
  }
  return stale() ? null : d
}

async function runPreview(): Promise<void> {
  const cfg = collectConfig()
  if (!cfg.pipelines.length) return
  const bbox = bboxMode ? getMapBounds() ?? undefined : undefined

  if (activePreview.type === 'source' && activePreview.id) {
    const srcCfg = sourcePreviewConfig(cfg, activePreview.id)
    if (!srcCfg) return
    return showPreview(() => previewConfig(srcCfg, 0, previewLimit, undefined, bbox))
  }

  const pipelineIdx = Math.min(activePreview.pipelineIdx ?? 0, cfg.pipelines.length - 1)
  const rejects = activePreview.type === 'rejects'
  const preview_until_step = activePreview.type === 'step' || rejects ? activePreview.stepIdx : undefined

  // The nearest-neighbour search-radius overlay needs the step being previewed.
  let activeStep: unknown = null
  if (activePreview.type === 'step' && (activePreview.stepIdx ?? 0) > 0) {
    activeStep = cfg.pipelines[pipelineIdx]?.steps?.[(activePreview.stepIdx as number) - 1] ?? null
  }

  const layerIdx = activePreview.type === 'output' ? (activePreview.layerIdx ?? 0) : undefined
  return showPreview(
    () => previewConfig(cfg, pipelineIdx, previewLimit, preview_until_step, bbox, rejects, undefined, undefined, layerIdx),
    activeStep,
  )
}

/** A throwaway config previewing source `sourceId` on its own, with no steps or mapping. */
function sourcePreviewConfig(cfg: Config, sourceId: string): Config | null {
  const src = cfg.pipelines.flatMap(p => p.sources).find(s => s.id === sourceId)
  if (!src) return null
  return {
    name: 'preview',
    output: 'preview.gpkg',
    pipelines: [{
      name: 'preview',
      // An optional source can't be a pipeline's base, which it is here.
      sources: [{ ...src, optional: undefined }],
      base: sourceId,
      steps: [],
      mapping: [],
      layers: [{ layer: 'preview', crs: src.crs || 'EPSG:4326' }],
    }],
  }
}

/** Send a preview `request` and show its rows on the map and in the table. A newer preview
 *  supersedes it; while a source is still being downloaded or converted, its progress is
 *  shown instead (see awaitPrepared). `activeStep` is the step being previewed, if any. */
async function showPreview(request: () => Promise<PreviewResponse>, activeStep?: unknown): Promise<void> {
  const seq = ++previewSeq
  setPreviewBusy(true)
  setPreviewStop(null)
  // A slow preview takes seconds: count them in the status rather than leave it on "valid"
  // while nothing seems to happen, with DuckDB's percentage once it reports one (it does
  // after a query has run for a moment). Not while it shows a source's download or
  // conversion progress (awaitPrepared), which says more.
  const started = Date.now()
  let ticking = false
  let progressAt = 0
  let pct: number | null = null
  let stopOffered = false
  const ticker = window.setInterval(() => {
    const secs = Math.floor((Date.now() - started) / 1000)
    if (seq !== previewSeq) return
    if (secs >= SLOW_PREVIEW_S && !stopOffered) {
      stopOffered = true
      setPreviewStop(() => stopPreview(started))
    }
    if (secs < 1 || Date.now() - progressAt < 2500) return
    ticking = true
    const text = `previewing… ${pct != null ? `${pct}% · ` : ''}${secs}s`
    setStatus('busy', text)
    setPreviewProgress(text, pct)
    void fetchProgress().then(p => { pct = p.preview }, () => {})
  }, 1000)
  try {
    let waited = false
    const d = await awaitPrepared(
      request,
      (text, known) => {
        waited = true; progressAt = Date.now()
        setStatus('busy', text)
        setPreviewProgress(text, known)
      },
      () => seq !== previewSeq, // a newer edit superseded this request
    )
    clearInterval(ticker)
    if (!d || d.stale) return
    setPreviewProgress(null)
    if (waited || ticking) setStatus('ok', 'valid')
    if (d.ok && d.rows) {
      updateMap(d.rows, activeStep, { fitBounds: !bboxMode })
      updateTable(d.rows as Record<string, unknown>[], previewLimit)
      problemFixed()
    } else {
      setStatus('bad', d.error?.split('\n')[0] || 'preview failed', d.error || 'unknown error')
      showTableError(d.error || 'unknown error')
    }
  } catch (e) {
    console.error('Preview failed:', e)
    setStatus('bad', 'preview request failed', String(e))
    showTableError(String(e))
  } finally {
    clearInterval(ticker)
    setPreviewBusy(false)
  }
}

/** The progress chip's Stop button: drop the preview in progress (started at `started`) and
 *  have the server interrupt it. The next change previews again, like the note says. */
function stopPreview(started: number): void {
  previewSeq++ // the running showPreview drops whatever it gets back
  void cancelPreview()
  setPreviewStop(null)
  setPreviewProgress(null)
  setStatus('idle', 'preview stopped')
  const secs = Math.round((Date.now() - started) / 1000)
  showTableNote(
    `Preview stopped after ${secs} s. It previews again when you change the pipeline. ` +
    'To find a slow step, preview the steps before it one by one.',
    { label: 'Preview again', onClick: () => { void runPreview() } },
  )
}

// ---- save ----
async function save(): Promise<void> {
  const cfg = collectConfig()
  const name = qs<HTMLInputElement>('#saveName')?.value.trim() || cfg.name

  // Saving over a *different* existing config silently replaced it. Re-saving the config
  // you currently have open is the normal case and shouldn't prompt.
  if (name !== loadedConfigName && pipelineList.names.includes(name)) {
    if (!window.confirm(`A config named "${name}" already exists. Overwrite it?`)) return
  }

  const r = await savePipeline(name, pipelineList.folder, cfg)
  if (r.ok) {
    setLoadedConfig(name)
    setStatus('ok', `saved ${name}.yaml`)
    showToast(`Saved: ${name}`, 'ok')
    await loadList()
    markSaved()
    refreshRunHistory()
  } else {
    const d = await r.json()
    setStatus('bad', d.detail?.split('\n')[0] || 'save failed', d.detail || 'save failed')
    showToast(d.detail || 'Save failed', 'bad')
  }
}

// ---- export as standalone script ----
async function exportScriptFile(): Promise<void> {
  const cfg = collectConfig()
  const name = qs<HTMLInputElement>('#saveName')?.value.trim() || cfg.name

  try {
    const d = await exportScript(cfg, name)
    if (d.ok && d.script) {
      const blob = new Blob([d.script], { type: 'text/x-python;charset=utf-8;' })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.setAttribute('download', d.filename || `${name}.py`)
      document.body.appendChild(link)
      link.click()
      document.body.removeChild(link)
      URL.revokeObjectURL(url)
      showToast(`Exported: ${d.filename}`, 'ok')
    } else {
      showToast(d.error || 'Export failed', 'bad')
    }
  } catch (e) {
    showToast(String(e instanceof Error ? e.message : e), 'bad')
  }
}

// Escapes the raw log line, then marks up the parts worth picking out at a glance.
function highlightLogLine(raw: string): string {
  let html = raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')

  // Highlight timings [0.45s]
  html = html.replace(/(\[\d+(?:\.\d+)?s\])/g, '<span class="log-time">$1</span>')

  // Highlight steps (step 1: spatial_join)
  html = html.replace(/(step \d+: \w+)/g, '<span class="log-keyword-step">$1</span>')

  // Highlight sources (source 'ambassader')
  html = html.replace(/(source '[^']+')/g, '<span class="log-keyword-src">$1</span>')

  // Highlight output path writing
  html = html.replace(/(writing \S+|→ wrote \S+)/g, '<span class="log-keyword-path">$1</span>')

  return html
}

function appendLogLine(log: HTMLElement, text: string, cls = '', id = ''): void {
  const d = mkEl('div', { className: `log-line ${cls}`, id })
  d.innerHTML = highlightLogLine(text)
  log.appendChild(d)
  log.scrollTop = log.scrollHeight
}

// Swaps the run button for a live "running… Ns" counter, and shows how far the query the
// run is on is (DuckDB's percentage, which starts over for each step and layer) next to the
// preview tabs and on the Run Logs tab's pulse line; returns the stop function.
function startRunButtonTicker(runBtn: HTMLButtonElement, startedAt: number): () => void {
  let pct: number | null = null
  const renderBtn = () => {
    const secs = Math.floor((Date.now() - startedAt) / 1000)
    runBtn.innerHTML = `<i data-lucide="loader" class="spin-animation" style="width:14px;height:14px"></i> <span>running… ${secs}s</span>`
    renderIcons(runBtn)
    const text = `running… ${pct != null ? `query ${pct}% · ` : ''}${secs}s`
    setRunProgress(text, pct)
    const pulse = document.getElementById('log-pulse-line')
    if (pulse) pulse.textContent = pct != null ? `running… query ${pct}%` : 'running…'
  }
  renderBtn()
  const ticker = window.setInterval(() => {
    renderBtn()
    void fetchProgress().then(p => { pct = p.run }, () => {})
  }, 1000)
  return () => clearInterval(ticker)
}

// ---- run ----
async function run(): Promise<void> {
  const cfg = collectConfig()
  const log = qs<HTMLElement>('#log')!
  setStatus('busy', 'running…')

  // A run you can't see is a run you can't debug. Previously a failure only toasted
  // "check logs" without ever showing them.
  switchTab('log-tab')
  setRunBusy(true)

  const runBtn = qs<HTMLButtonElement>('#runBtn')!
  const originalHtml = runBtn.innerHTML
  runBtn.disabled = true

  const startedAt = Date.now()
  const stopTicker = startRunButtonTicker(runBtn, startedAt)
  const cancelBtn = qs<HTMLButtonElement>('#cancelRunBtn')!
  cancelBtn.hidden = false
  cancelBtn.disabled = false
  cancelBtn.onclick = () => {
    cancelBtn.disabled = true
    void cancelRun()
  }

  const add = (t: string, cls = '', id = '') => appendLogLine(log, t, cls, id)

  // Append rather than clear, so two runs can be compared.
  if (log.textContent?.trim() && log.textContent.trim() !== 'no run yet') {
    add('────────────────────────────')
  } else {
    log.innerHTML = ''
  }
  const stamp = new Date().toLocaleTimeString()
  add(`[${stamp}] starting ${cfg.name} (${cfg.pipelines.length} pipeline${cfg.pipelines.length !== 1 ? 's' : ''}) …`)
  // /api/run is still one synchronous request — nothing streams in until it's all done — so
  // without this the log tab looks inert for however long the run takes. Removed the moment
  // real output (or an error) arrives.
  add('running…', 'log-pulse', 'log-pulse-line')

  try {
    const d = await runConfig(cfg, historyName(), pipelineList.folder, reuseDownloadsMinutes())
    document.getElementById('log-pulse-line')?.remove()
    ;(d.log || []).forEach(l => add(l))
    const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1)
    if (d.ok) {
      ;(d.layers || []).forEach(l =>
        add(`  ${l.kind === 'rejects' ? 'rejects ' : ''}layer '${l.layer}': ${l.rows.toLocaleString()} rows`, l.kind === 'rejects' ? '' : 'ok'))
      add(`→ wrote ${d.output} [${elapsed}s]`, 'ok')
      setStatus('ok', 'run complete')
      showToast('Run completed!', 'ok')
      showRunCounts(cfg, d.layers || [])
    } else if (d.cancelled) {
      add(`${d.error} [${elapsed}s]`, 'bad')
      setStatus('idle', 'run cancelled')
      showToast('Run cancelled.', 'info')
    } else {
      add(`ERROR: ${d.error}`, 'bad')
      if (d.trace) add(d.trace.split('\n').slice(-4).join('\n'), 'bad')
      setStatus('bad', d.crashed ? 'engine crashed' : 'run failed', d.error || 'run failed')
      showToast(d.crashed ? 'The engine crashed — see the Run Logs tab.' : 'Run failed — see the Run Logs tab.', 'bad')
    }
  } catch (e) {
    add(`request failed: ${e}`, 'bad')
    setStatus('bad', 'run failed', String(e))
    showToast('Network error during run', 'bad')
  } finally {
    document.getElementById('log-pulse-line')?.remove()
    stopTicker()
    cancelBtn.hidden = true
    runBtn.disabled = false
    runBtn.innerHTML = originalHtml
    setRunBusy(false)
    renderIcons(runBtn)
    refreshRunHistory()
  }
}

// ---- SQL plan ----
let planSeq = 0
async function refreshSqlPlan(cfg: Config = collectConfig()): Promise<void> {
  const container = qs<HTMLElement>('#sqlPlan')
  if (!container || !cfg.pipelines.length) return
  const seq = ++planSeq
  const pipelineIdx = Math.min(activePreview.pipelineIdx ?? 0, cfg.pipelines.length - 1)
  const scope = qs<HTMLElement>('#sqlPlanScope')
  if (scope) scope.textContent = cfg.pipelines.length > 1 ? `· ${cfg.pipelines[pipelineIdx].name}` : ''
  try {
    const d = await fetchPlan(cfg, pipelineIdx)
    if (seq !== planSeq) return
    if (d.ok && d.plan) renderSqlPlan(container, d.plan)
    else renderSqlPlanError(container, d.error || 'no plan')
  } catch (e) {
    if (seq === planSeq) renderSqlPlanError(container, String(e))
  }
}

// ---- row counts on the lineage diagram ----
let countSeq = 0
function setCountStatus(text: string, title = '', bad = false): void {
  const el = qs<HTMLElement>('#lineageCountStatus')
  if (!el) return
  el.textContent = text
  el.title = title
  el.classList.toggle('is-bad', bad)
}

/** Counts every pipeline's rows after each step: over the first `limit` base features, or
 *  (null) over all the data. Pipelines go one at a time — the server runs one query at once. */
async function countRows(limit: number | null): Promise<void> {
  const cfg = collectConfig()
  if (!cfg.pipelines.length) return
  const seq = ++countSeq
  const bbox = bboxMode ? getMapBounds() ?? undefined : undefined
  const scope = limit == null ? 'all data' : `first ${limit.toLocaleString()} base features${bbox ? ' in view' : ''}`
  setCountStatus(`counting… (${scope})`)
  const buttons = [qs<HTMLButtonElement>('#countSampleBtn'), qs<HTMLButtonElement>('#countAllBtn')]
  buttons.forEach(b => { if (b) b.disabled = true })
  try {
    for (let i = 0; i < cfg.pipelines.length; i++) {
      const d = await awaitPrepared(
        () => fetchCounts(cfg, i, limit, bbox),
        text => setCountStatus(`waiting for ${text}`),
        () => seq !== countSeq,
      )
      if (!d) return
      if (!d.ok) {
        setCountStatus('count failed', d.error || '', true)
        showToast(`Counting rows failed: ${(d.error || 'unknown error').split('\n')[0]}`, 'bad')
        return
      }
      setLineageCounts(i, d, JSON.stringify(cfg.pipelines[i]))
    }
    setCountStatus(`rows: ${scope}`, limit == null
      ? 'Rows after every step, over all the data'
      : `Rows after every step, over the first ${limit.toLocaleString()} base features (the preview limit). Source counts need "all data".`)
    updateLineageDiagram(collectConfig())
  } catch (e) {
    if (seq === countSeq) setCountStatus('count failed', String(e), true)
  } finally {
    if (seq === countSeq) buttons.forEach(b => { if (b) b.disabled = false })
  }
}

/** After a run, the written layers' row counts (all the data) go on the diagram too. */
function showRunCounts(cfg: Config, written: WrittenLayer[]): void {
  cfg.pipelines.forEach((pdef, i) => {
    const mine = written.filter(w => w.pipeline === pdef.name)
    if (!mine.length) return
    const layers = pdef.layers.map(l => mine.find(w => w.kind === 'layer' && w.layer === l.layer)?.rows ?? 0)
    const rejects: Record<string, number> = {}
    pdef.steps.forEach((st, idx) => {
      const hit = 'rejects' in st && st.rejects ? mine.find(w => w.kind === 'rejects' && w.layer === st.rejects) : undefined
      if (hit) rejects[String(idx + 1)] = hit.rows
    })
    const run: CountsResponse = { ok: true, limit: null, layers, rejects, steps: {}, sources: {} }
    setLineageCounts(i, run, JSON.stringify(pdef))
  })
  setCountStatus('rows: written by the last run', 'Rows written to each layer by the last run. Count rows for the steps in between.')
  updateLineageDiagram(collectConfig())
}

// ---- run history ----
/** The name run history is kept under: the saved config's name (its YAML file's stem). */
function historyName(): string {
  return loadedConfigName || qs<HTMLInputElement>('#saveName')?.value.trim() || ''
}

function refreshRunHistory(): void {
  const container = qs<HTMLElement>('#runsList')
  if (!container) return
  const name = historyName()
  const scope = qs<HTMLElement>('#runsScope')
  if (scope) scope.textContent = name ? `· ${name}` : ''
  renderRunHistory(container, name, pipelineList.folder, pipelineList.path)
}

/** Forget everything tied to the previously open config. */
function resetForNewConfig(): void {
  closeFlowEditor({ restoreFocus: false })
  clearLineageCounts()
  setCountStatus('')
}

// ---- the pipeline folder ----
// The open config always belongs to the open folder: changing folder leaves the config, so
// there's never a doubt about where save writes.

const folderKey = () => `ducksoup.pipelineFolder:${META.project}`
/** The config last open in a folder (the plain key is the project's own pipelines/). */
const lastConfigKey = (folder: string) => (folder ? `${LAST_CONFIG_KEY}:${folder}` : LAST_CONFIG_KEY)

function readStored(key: string): string {
  try { return localStorage.getItem(key) ?? '' } catch { return '' /* private mode */ }
}
function store(key: string, value: string): void {
  try { localStorage.setItem(key, value) } catch { /* private mode */ }
}

function readFolders(): { current: string; recent: string[] } {
  try {
    const v = JSON.parse(readStored(folderKey()))
    return {
      current: typeof v.current === 'string' ? v.current : '',
      recent: Array.isArray(v.recent) ? v.recent.filter((f: unknown) => typeof f === 'string') : [],
    }
  } catch { return { current: '', recent: [] } }
}

function useList(list: PipelineListResponse, recent: string[]): void {
  pipelineList = list
  store(folderKey(), JSON.stringify({ current: list.folder, recent }))
  updatePicker({ ...list, recent })
}

/** Read the open folder's list again. */
async function loadList(): Promise<void> {
  const list = await fetchPipelineList(pipelineList.folder)
  if (list) useList(list, readFolders().recent)
}

async function changeFolder(folder: string): Promise<boolean> {
  if (folder === pipelineList.folder || folder === pipelineList.path) { await loadList(); return true }
  if (!confirmDiscard(`Open ${folder ? `the folder "${folderLabel(folder)}"` : "the project's own pipelines"}`)) return false
  // For a free connection to the server, as in loadPipelineConfig.
  abortInspects()
  const list = await fetchPipelineList(folder)
  if (!list || list.folder === pipelineList.folder) {
    // The config stays open after all: build it again, so its sources are inspected.
    hydrate(collectConfig(), sync)
    if (list) { useList(list, readFolders().recent); return true }
    showToast(`Can't open the folder ${folder}: it isn't there`, 'bad')
    const { current, recent } = readFolders()
    const left = recent.filter(f => f !== folder)
    store(folderKey(), JSON.stringify({ current, recent: left }))
    updatePicker({ recent: left })
    return false
  }
  // Blank first, while the list is still the old folder's, then the config last open there.
  newConfig()
  useList(list, withRecent(readFolders().recent, list.folder))
  const last = readStored(lastConfigKey(list.folder))
  if (list.names.includes(last)) void loadPipelineConfig(last)
  return true
}

/** Which saved config is open; '' for one that isn't saved yet. */
function setLoadedConfig(name: string): void {
  loadedConfigName = name
  if (name) store(lastConfigKey(pipelineList.folder), name)
  updatePicker({ current: name })
}

async function loadPipelineConfig(name: string): Promise<void> {
  if (!name) return
  // Before fetching it, not only in hydrate: the open config's inspects, waiting on the
  // server behind its preview, can hold every connection the browser allows to the server,
  // and this request would wait for a free one.
  abortInspects()
  let d
  const { folder } = pipelineList
  try {
    d = await fetchPipeline(name, folder)
  } catch (e) {
    setStatus('bad', 'load failed', String(e instanceof Error ? e.message : e))
    showToast(String(e instanceof Error ? e.message : e), 'bad')
    return
  }
  if (folder !== pipelineList.folder) return // another folder was opened meanwhile
  activePreview = { type: 'output' }
  clearStepHighlights()
  resetPreviewBusy()
  clearHistory()
  resetForNewConfig()
  hydrate(d.config, sync)
  updatePreviewBanner()

  setLoadedConfig(name)
  refreshRunHistory()
  const saveNameEl = qs<HTMLInputElement>('#saveName')
  if (saveNameEl) saveNameEl.value = name
  markSaved()

  if (d.warning) {
    showToast(`Loaded '${name}' but it has a validation problem: ${d.warning}`, 'bad')
  }
}

function newConfig(): void {
  activePreview = { type: 'output' }
  clearStepHighlights()
  resetPreviewBusy()
  clearHistory()
  resetForNewConfig()
  hydrate(structuredClone(BLANK_CONFIG), sync)
  updatePreviewBanner()
  setLoadedConfig('')
  refreshRunHistory()
  const saveNameEl = qs<HTMLInputElement>('#saveName')
  if (saveNameEl) saveNameEl.value = ''
  markSaved()
}

// Imported YAML isn't tied to a saved file (same as "new") — it replaces whatever's open
// rather than merging into it, so it goes through the same reset sequence as newConfig/load.
function importConfig(cfg: Config): void {
  activePreview = { type: 'output' }
  clearStepHighlights()
  resetPreviewBusy()
  clearHistory()
  resetForNewConfig()
  hydrate(cfg, sync)
  updatePreviewBanner()
  setLoadedConfig('')
  refreshRunHistory()
  const saveNameEl = qs<HTMLInputElement>('#saveName')
  if (saveNameEl) saveNameEl.value = cfg.name || ''
  markSaved()
  showToast('Pipeline imported from pasted YAML', 'ok')
}

const LINEAGE_COLLAPSED_KEY = 'ducksoup.lineageCollapsed'

// The lineage diagram is a single global panel (not per-config, unlike the pl-block sections'
// own collapse-state persistence), so a plain global flag is enough. Persisting via a
// MutationObserver on the class attribute — rather than a click listener alongside
// wireCollapse's own — means it stays correct regardless of whether the toggle came from
// clicking the header or the chevron button (which stops the click from bubbling to the header).
// The Run Logs tab's "reuse downloads from the last hour": remembered per browser, off by
// default (a run then downloads its remote files fresh).
const REUSE_DOWNLOADS_KEY = 'ducksoup.reuseDownloads'
const REUSE_DOWNLOADS_MINUTES = 60

function wireReuseDownloads(): void {
  const box = qs<HTMLInputElement>('#reuseDownloads')
  if (!box) return
  try { box.checked = localStorage.getItem(REUSE_DOWNLOADS_KEY) === '1' } catch { /* private mode */ }
  box.addEventListener('change', () => {
    try { localStorage.setItem(REUSE_DOWNLOADS_KEY, box.checked ? '1' : '0') } catch { /* private mode */ }
  })
}

function reuseDownloadsMinutes(): number | undefined {
  return qs<HTMLInputElement>('#reuseDownloads')?.checked ? REUSE_DOWNLOADS_MINUTES : undefined
}

function wireLineageCollapse(): void {
  const container = document.getElementById('lineage-diagram-container')
  if (!container) return

  let collapsed = false
  try { collapsed = localStorage.getItem(LINEAGE_COLLAPSED_KEY) === '1' } catch { /* private mode */ }
  container.classList.toggle('collapsed', collapsed)

  wireCollapse(container, { headerSel: '.lineage-header', chevronSel: '.card-chevron', bodySel: '#lineage-diagram' })

  new MutationObserver(() => {
    try { localStorage.setItem(LINEAGE_COLLAPSED_KEY, container.classList.contains('collapsed') ? '1' : '0') } catch { /* private mode */ }
  }).observe(container, { attributes: true, attributeFilter: ['class'] })
}

// Global shortcuts for the three header actions reached for most often. Same
// textarea/contentEditable guard as wireHistoryShortcuts (history.ts) — a real text editor
// (the expression drawer) or any free-text field mid-edit keeps its native/own key handling.
function wireGlobalShortcuts(): void {
  document.addEventListener('keydown', e => {
    const t = e.target as HTMLElement | null
    if (t && (t.tagName === 'TEXTAREA' || t.isContentEditable)) return
    if (!(e.ctrlKey || e.metaKey)) return

    if (e.key.toLowerCase() === 's' && !e.shiftKey) {
      e.preventDefault()
      save()
    } else if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      run()
    } else if (e.shiftKey && e.key.toLowerCase() === 'v') {
      e.preventDefault()
      validate()
    }
  })
}

// ---- init ----
function wireThemeToggle(): void {
  const btn = document.getElementById('themeBtn')
  if (!btn) return
  const label = () => { btn.title = getTheme() === 'light' ? 'Switch to dark mode' : 'Switch to light mode' }
  label()
  onThemeChange(label)
  btn.addEventListener('click', toggleTheme)
}

async function init(): Promise<void> {
  initTheme()
  wireThemeToggle()
  setStatus('busy', 'loading…')

  void showVersion() // asks PyPI, so never awaited: it mustn't hold up loading
  const meta = await fetchMeta()
  Object.assign(META, meta)

  initMap()
  // The map and the preview table share one selection, by row index.
  onFeatureSelect(row => selectTableRow(row, { scroll: true }))
  onRowSelect(row => selectFeature(row, { reveal: true }))
  onRowHover(hoverFeature)
  initLayout()
  initHistory(sync)
  wireHistoryShortcuts()
  wireGlobalShortcuts()
  wirePalette()
  wireLineageCollapse()

  // Order matters below: META must already be populated, and loadInitialConfig() has to
  // stay last because it hydrates the DOM everything above has just been wired against.
  wireFocusTracking()
  wireMapLayerSelect()
  wirePreviewControls()
  wireTabNav()
  wireHeaderActions()
  wireLoadSaveControls()
  wirePreviewStepEvent()

  await loadInitialConfig()

  renderIcons()
}

/** The version next to the brand; it turns into an "update available" badge when PyPI has
 *  a newer release, and a click copies the upgrade command. */
async function showVersion(): Promise<void> {
  const info = await fetchVersion()
  const badge = qs<HTMLButtonElement>('#versionBadge')
  if (!info || !badge) return
  badge.hidden = false
  if (!info.update_available || !info.latest) {
    badge.textContent = `v${info.version}`
    badge.title = info.latest
      ? `duck soup ${info.version}, the latest release. Click for the release notes.`
      : `duck soup ${info.version}. Click for the release notes.`
    badge.onclick = () => window.open(info.release_notes, '_blank', 'noopener')
    return
  }
  const [cmd, ...others] = info.upgrade
  badge.classList.add('update')
  badge.textContent = `v${info.version} · update to ${info.latest}`
  badge.title = [
    `duck soup ${info.latest} is available (you have ${info.version}).`,
    `Click to copy the upgrade command: ${cmd}`,
    ...others.map(o => `  or: ${o}`),
    'then restart duck soup.',
  ].join('\n')
  badge.onclick = async () => {
    const notes = { label: 'release notes', onClick: () => window.open(info.release_notes, '_blank', 'noopener') }
    try {
      await navigator.clipboard.writeText(cmd)
      showToast(`Copied "${cmd}". Run it in a terminal, then restart duck soup.`, 'ok', { action: notes, durationMs: 8000 })
    } catch {
      showToast(`To upgrade, run "${cmd}" in a terminal, then restart duck soup.`, 'info', { action: notes, durationMs: 0 })
    }
  }
}

// Track which pipeline card the user is actually working in, so the output preview
// follows edits to pipeline 2+ instead of always showing pipeline 1's output. Left alone
// during an explicit source/step preview, whose pipelineIdx was chosen deliberately.
function wireFocusTracking(): void {
  document.addEventListener('focusin', e => {
    if (activePreview.type !== 'output') return
    const card = (e.target as HTMLElement).closest?.('.pipeline-card')
    if (!card) return
    const idx = Array.from(document.querySelectorAll('.pipeline-card')).indexOf(card)
    if (idx >= 0 && activePreview.pipelineIdx !== idx) {
      activePreview.pipelineIdx = idx
      updatePreviewBanner()
      runPreview()
      refreshSqlPlan()
    }
  })
}

function wireMapLayerSelect(): void {
  document.getElementById('map-layer-select')?.addEventListener('change', e => {
    const id = (e.target as HTMLSelectElement).value
    const m = id.match(/^layer:(\d+):(\d+)$/)
    if (m) {
      setActivePreview({ type: 'output', pipelineIdx: Number(m[1]), layerIdx: Number(m[2]) })
    } else if (id) {
      setActivePreview({ type: 'source', id, pipelineIdx: activePreview.pipelineIdx })
    } else {
      setActivePreview({ type: 'output', pipelineIdx: activePreview.pipelineIdx })
    }
  })
}

function wirePreviewControls(): void {
  const limitInput = qs<HTMLInputElement>('#previewLimit')
  limitInput?.addEventListener('change', () => {
    const n = Math.max(1, Math.round(Number(limitInput.value)) || 1000)
    limitInput.value = String(n)
    if (n > PREVIEW_WARN_LIMIT && previewLimit <= PREVIEW_WARN_LIMIT) {
      showToast(`Previewing more than ${PREVIEW_WARN_LIMIT.toLocaleString()} features can make the editor slow or unresponsive`, 'bad')
    }
    limitInput.classList.toggle('limit-warn', n > PREVIEW_WARN_LIMIT)
    previewLimit = n
    runPreview()
  })

  const bboxBtn = qs<HTMLButtonElement>('#bboxToggleBtn')
  const setBboxBtnVisual = () => {
    if (!bboxBtn) return
    bboxBtn.style.background = bboxMode ? 'var(--accent-fill)' : ''
    bboxBtn.style.borderColor = bboxMode ? 'var(--accent-fill-border)' : ''
    bboxBtn.style.color = bboxMode ? 'var(--on-accent)' : ''
    bboxBtn.style.fontWeight = bboxMode ? '600' : ''
    bboxBtn.setAttribute('aria-pressed', String(bboxMode))
  }
  bboxBtn?.addEventListener('click', () => {
    bboxMode = !bboxMode
    setBboxBtnVisual()
    runPreview()
  })

  // While "in view" is on, re-preview (debounced) whenever the user finishes panning/zooming.
  onViewChange(() => {
    if (!bboxMode) return
    clearTimeout(bboxMoveTimer)
    bboxMoveTimer = window.setTimeout(runPreview, 300)
  })
}

// tab buttons — click plus roving-tabindex arrow navigation
function wireTabNav(): void {
  const tabBtns = [...document.querySelectorAll<HTMLButtonElement>('.tab-btn')]
  tabBtns.forEach((btn, i) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset['tab']
      if (tab) userSwitchTab(tab)
    })
    btn.addEventListener('keydown', e => {
      const map: Record<string, number> = { ArrowRight: 1, ArrowLeft: -1 }
      let next = -1
      if (e.key in map) next = (i + map[e.key] + tabBtns.length) % tabBtns.length
      else if (e.key === 'Home') next = 0
      else if (e.key === 'End') next = tabBtns.length - 1
      if (next < 0) return
      e.preventDefault()
      const target = tabBtns[next]
      userSwitchTab(target.dataset['tab'] ?? '')
      target.focus()
    })
  })

  qs('#status')?.addEventListener('click', () => userSwitchTab('problems-tab'))
}

function wireHeaderActions(): void {
  // The static help links in index.html; their URLs come from docsUrl like every other one.
  const docsLinks: [string, string, string?][] = [
    ['#docsBtn', ''],
    ['#lineageHelp', 'editor/overview/', 'ducks-in-a-row-the-pipeline-flow'],
    ['#problemsHelp', 'troubleshooting/'],
  ]
  for (const [sel, page, anchor] of docsLinks) {
    const a = qs<HTMLAnchorElement>(sel)
    if (a) a.href = docsUrl(page, anchor)
  }

  // mount metadata section
  const metaMount = qs<HTMLElement>('#cfg-metadata-mount')
  if (metaMount) metaMount.appendChild(buildMetadataSection({}, sync))

  // cfg-level inputs
  qs('#cfg_name')?.addEventListener('input', sync)
  qs('#cfg_output')?.addEventListener('input', sync)

  // browse button for cfg output
  qs('#cfg_output_browse')?.addEventListener('click', () => {
    const inp = qs<HTMLInputElement>('#cfg_output')
    if (inp) openFileExplorer(inp, { mode: 'save', exts: ['gpkg', 'parquet', 'geoparquet'], title: 'save output as' })
  })

  // add pipeline button
  qs('#addPipeline')?.addEventListener('click', () => {
    pushSnapshot('add pipeline')
    const container = document.querySelector<HTMLElement>('#pipelines')!
    container.appendChild(pipelineCard({}, sync))
    renderIcons(container)
    sync()
  })

  qs('#copyYamlBtn')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(rawYaml || qs<HTMLElement>('#yaml')!.textContent || '')
      showToast('Copied YAML to clipboard', 'ok')
    } catch { showToast('Failed to copy YAML', 'bad') }
  })

  qs('#copySqlBtn')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(sqlPlanText())
      showToast('Copied the SQL plan to the clipboard', 'ok')
    } catch { showToast('Failed to copy the SQL', 'bad') }
  })
  qs('#refreshRunsBtn')?.addEventListener('click', refreshRunHistory)
  qs('#countSampleBtn')?.addEventListener('click', () => countRows(previewLimit))
  qs('#countAllBtn')?.addEventListener('click', () => countRows(null))

  wireReuseDownloads()
  qs('#clearLogBtn')?.addEventListener('click', () => {
    qs<HTMLElement>('#log')!.innerHTML = '<span class="log-line">log cleared</span>'
    showToast('Logs cleared', 'info')
  })

  qs('#closeFileModalBtn')?.addEventListener('click', closeFileExplorer)
  qs('#fileModal')?.addEventListener('click', e => {
    if (e.target === qs('#fileModal')) closeFileExplorer()
  })

  qs('#validateBtn')?.addEventListener('click', validate)
  qs('#saveBtn')?.addEventListener('click', save)
  qs('#runBtn')?.addEventListener('click', run)
  qs('#exportScriptBtn')?.addEventListener('click', exportScriptFile)
}

function wireLoadSaveControls(): void {
  updatePicker({ project: META.project })
  initPicker({
    load: name => {
      if (!confirmDiscard(`Load "${name}"`)) return false
      void loadPipelineConfig(name)
      return true
    },
    changeFolder,
  })

  qs('#newBtn')?.addEventListener('click', () => {
    if (!confirmDiscard('Start a new config')) return
    newConfig()
  })

  qs('#pasteYamlBtn')?.addEventListener('click', () => {
    if (!confirmDiscard('Import a pipeline')) return
    openPasteYamlModal(importConfig)
  })

  window.addEventListener('beforeunload', e => {
    if (!isDirty()) return
    e.preventDefault()
    e.returnValue = ''
  })
}

function wirePreviewStepEvent(): void {
  document.addEventListener('preview-step', (e: Event) => {
    const ce = e as CustomEvent<{ stepIdx: number; pipelineIdx: number }>
    const sel = qs<HTMLSelectElement>('#map-layer-select')
    if (sel) sel.value = ''
    setActivePreview({ type: 'step', stepIdx: ce.detail.stepIdx, pipelineIdx: ce.detail.pipelineIdx })
  })
  // A rejects node in the lineage diagram: preview what that step rejects.
  document.addEventListener('preview-rejects', (e: Event) => {
    const ce = e as CustomEvent<{ stepIdx: number; pipelineIdx: number }>
    const sel = qs<HTMLSelectElement>('#map-layer-select')
    if (sel) sel.value = ''
    switchTab('table-tab')
    setActivePreview({ type: 'rejects', stepIdx: ce.detail.stepIdx, pipelineIdx: ce.detail.pipelineIdx })
  })
  // A step card's code button: show that step in the SQL tab.
  document.addEventListener('show-step-sql', async (e: Event) => {
    const ce = e as CustomEvent<{ stepIdx: number; pipelineIdx: number }>
    switchTab('sql-tab')
    if ((activePreview.pipelineIdx ?? 0) !== ce.detail.pipelineIdx) {
      activePreview = { type: 'output', pipelineIdx: ce.detail.pipelineIdx }
      updatePreviewBanner()
      runPreview()
    }
    await refreshSqlPlan()
    const container = qs<HTMLElement>('#sqlPlan')
    if (container) revealPlanStep(container, ce.detail.stepIdx)
  })
  // A source card's eye button: same preview as picking the source in the map's
  // "what to preview" dropdown, which is kept in sync.
  document.addEventListener('preview-source', (e: Event) => {
    const ce = e as CustomEvent<{ id: string; pipelineIdx: number }>
    const sel = qs<HTMLSelectElement>('#map-layer-select')
    if (sel) sel.value = ce.detail.id
    setActivePreview({ type: 'source', id: ce.detail.id, pipelineIdx: ce.detail.pipelineIdx })
  })
}

// Opens the config the user had last, falling back to the first saved one, else a blank.
async function loadInitialConfig(): Promise<void> {
  const { current, recent } = readFolders()
  let list = await fetchPipelineList(current)
  if (!list) {
    showToast(`The pipeline folder ${current} isn't there any more: back to the project's own`, 'bad')
    list = await fetchPipelineList('')
  }
  if (list) useList(list, recent)
  const names = pipelineList.names
  const remembered = readStored(lastConfigKey(pipelineList.folder))

  // The first one of the project's own; a folder picked elsewhere may hold anything, so there
  // nothing is opened (and maybe downloaded) before it's asked for.
  const initial = names.includes(remembered) ? remembered : pipelineList.folder ? '' : names[0]
  if (initial) {
    await loadPipelineConfig(initial)
  } else {
    hydrate(structuredClone(BLANK_CONFIG), sync)
    markSaved()
    if (!names.length) showToast('No saved configs yet — add a source to get started.', 'info')
  }
}

init()
