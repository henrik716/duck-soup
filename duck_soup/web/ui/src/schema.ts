import { mkEl, val, refreshIcons, esc } from './dom'
import { SOURCE_SCHEMAS } from './state'
import { setComboOptions, ensureComboOption, type ComboOptionDef } from './combo'
import { mapRow } from './cards/map-row'
import { showToast } from './toast'
import type { MapItem, SourceProgress } from './types'
import { renderIcons } from './icons'
import { exprValue } from './expr-field'
import { exprColumn, exprMentions } from './aggregates'
import { derivedColumns, splitList } from './step-sources'

// ---- slow-source progress (download / Parquet conversion) ----
const mb = (n: number) => `${(n / 1e6).toFixed(1)} MB`

export function formatSourceProgress(p: SourceProgress): string {
  if (p.stage === 'queued') return 'preparing…'
  if (p.stage === 'http') return `looking up… ${p.done ?? 0} / ${p.total ?? '?'} requests`
  if (p.stage === 'convert') {
    return `converting to Parquet for fast previews… ${Math.round(p.elapsed)} s`
  }
  if (p.stage === 'extract') {
    return p.total ? `unzipping… ${Math.round((100 * (p.bytes ?? 0)) / p.total)}%` : 'unzipping…'
  }
  const bytes = p.bytes ?? 0
  if (p.total) return `downloading… ${mb(bytes)} / ${mb(p.total)} (${Math.round((100 * bytes) / p.total)}%)`
  // No Content-Length (a per-request export): size so far and speed, no percentage.
  const speed = p.elapsed > 0.5 ? ` · ${mb(bytes / p.elapsed)}/s` : ''
  return `downloading… ${mb(bytes)}${speed}`
}

/** One pending source, briefly, for a list of several: "segmentert 23.4 MB". */
function shortSourceProgress(p: SourceProgress): string {
  if (p.stage === 'queued') return 'queued'
  if (p.stage === 'convert') return 'converting'
  if (p.stage === 'extract') return 'unzipping'
  if (p.stage === 'http') return `${p.done ?? 0}/${p.total ?? '?'} requests`
  if (p.total) return `${Math.round((100 * (p.bytes ?? 0)) / p.total)}%`
  return mb(p.bytes ?? 0)
}

/** The header status while sources are prepared: the one in full ("segmentert:
 * downloading… 23.4 MB · 4.1 MB/s"), or several briefly ("2 sources: segmentert 23.4 MB ·
 * roads converting"). */
export function formatPendingSources(list: SourceProgress[]): string {
  if (list.length === 1) {
    const p = list[0]
    return `${p.source ? `${p.source}: ` : ''}${formatSourceProgress(p)}`
  }
  return `${list.length} sources: ${list.map(p => `${p.source ?? '?'} ${shortSourceProgress(p)}`).join(' · ')}`
}

/** How far the sources being prepared are, in percent, when that's known: one download of
 *  a known size, or an http_lookup step's requests. Null for anything else. */
export function pendingPercent(list: SourceProgress[]): number | null {
  if (list.length !== 1) return null
  const p = list[0]
  if ((p.stage === 'download' || p.stage === 'extract') && p.total) return Math.round((100 * (p.bytes ?? 0)) / p.total)
  if (p.stage === 'http' && p.total) return Math.round((100 * (p.done ?? 0)) / p.total)
  return null
}

/** How long to wait before asking again about a source that's still being prepared. */
export const PENDING_RETRY_MS = 700

// ---- schema badge ----
export function updateSourceBadge(card: Element, status: null | { loading?: boolean; loadingText?: string | null; ok?: boolean; columns?: { name: string; type: string }[]; error?: string }): void {
  const badge = card.querySelector<HTMLElement>('.schema-badge')
  const schemaList = card.querySelector<HTMLElement>('.schema-list')
  if (!badge || !schemaList) return

  if (!status) {
    badge.innerHTML = ''
    schemaList.innerHTML = ''
    schemaList.style.display = 'none'
    return
  }

  if (status.loading) {
    const text = status.loadingText || 'inspecting…'
    // Already showing the spinner (a progress update): swap the text only, so the spinner
    // animation doesn't restart on every poll.
    const existing = badge.querySelector<HTMLElement>('[data-loading-text]')
    if (existing) { existing.textContent = text; return }
    badge.innerHTML = `<span style="font-size:11px;color:var(--muted);display:inline-flex;align-items:center;gap:4px">
      <i data-lucide="loader" class="spin-animation" style="width:11px;height:11px"></i> <span data-loading-text>${esc(text)}</span></span>`
    renderIcons(badge)
    return
  }

  if (status.ok && status.columns) {
    const colCount = status.columns.length
    badge.innerHTML = `<a href="#" class="schema-toggle-btn" style="font-size:11px;color:var(--ok);border:1px solid rgb(var(--ok-rgb) / 0.2);background:var(--ok-soft);padding:2px 6px;border-radius:4px;display:inline-flex;align-items:center;gap:4px">
      <i data-lucide="database" style="width:11px;height:11px"></i> ${colCount} cols <i data-lucide="chevron-down" style="width:10px;height:10px"></i></a>`
    schemaList.innerHTML =
      `<div style="display:grid;grid-template-columns:1fr 1fr;gap:4px 12px;max-height:120px;overflow-y:auto;padding:4px;">` +
      status.columns.map(c =>
        `<div style="display:flex;justify-content:space-between;border-bottom:1px dashed rgb(var(--hi-rgb) / 0.05);">` +
        `<span style="color:var(--ink)">${esc(c.name)}</span><span style="color:var(--muted);font-size:10px">${esc(c.type)}</span></div>`
      ).join('') + `</div>`

    badge.querySelector<HTMLAnchorElement>('.schema-toggle-btn')!.onclick = e => {
      e.preventDefault()
      const hidden = schemaList.style.display === 'none'
      schemaList.style.display = hidden ? 'block' : 'none'
      const chevron = badge.querySelector<HTMLElement>('.schema-toggle-btn i:last-child')
      if (chevron) chevron.style.transform = hidden ? 'rotate(180deg)' : 'none'
    }
    renderIcons(badge)
  } else {
    const msg = status.error || 'failed'
    badge.innerHTML = `<span title="${esc(msg)}" style="font-size:11px;color:var(--warn);border:1px solid rgb(var(--warn-rgb) / 0.2);background:var(--warn-soft);padding:2px 6px;border-radius:4px;display:inline-flex;align-items:center;gap:4px;cursor:help">
      <i data-lucide="alert-circle" style="width:11px;height:11px"></i> error</span>`
    schemaList.innerHTML = `<div style="color:var(--warn);padding:4px;">${esc(msg)}</div>`
    schemaList.style.display = 'none'
    renderIcons(badge)
  }
}

// ---- autocomplete datalists (scoped to a pipeline card) ----
export function collectSourceIdsScoped(scope: Element): string[] {
  return [...scope.querySelectorAll('.pl-sources > .card')]
    .map(c => (c.querySelector<HTMLInputElement>('[data-k="id"]')?.value ?? '').trim())
    .filter(Boolean)
}

export function collectDerivedSourceIdsScoped(scope: Element): string[] {
  return [...scope.querySelectorAll('.pl-derived-sources > .card')]
    .map(c => (c.querySelector<HTMLInputElement>('[data-k="id"]')?.value ?? '').trim())
    .filter(Boolean)
}

// snapshot steps name the running chain's state mid-pipeline; any *later*
// step can join back against that name like any other source. The combo
// options below don't enforce position (any step can pick any snapshot id) —
// picking one defined later in the list is still caught by backend/CLI
// validation with a clear error.
export function collectSnapshotIdsScoped(scope: Element): string[] {
  return [...scope.querySelectorAll('.pl-steps > .card[data-type="snapshot"]')]
    .map(c => (c.querySelector<HTMLInputElement>('[data-k="id"]')?.value ?? '').trim())
    .filter(Boolean)
}

// Real sources + derived sources + snapshots — anywhere a step's `source:`
// (or a derived_source's `from:`) can point.
export function collectAllSourceIdsScoped(scope: Element): string[] {
  return [...collectSourceIdsScoped(scope), ...collectDerivedSourceIdsScoped(scope), ...collectSnapshotIdsScoped(scope)]
}

// Resolve a source/derived_source/snapshot id to its underlying column schema
// by walking the derived_source `from` chain until a real, inspected source
// is found, or falling back to the chain's accumulated columns for a snapshot.
export function resolveSchemaScoped(scope: Element, id: string, seen = new Set<string>()): { name: string; type: string }[] {
  if (SOURCE_SCHEMAS[id]) return SOURCE_SCHEMAS[id]
  if (seen.has(id)) return []
  seen.add(id)
  const derivedCard = [...scope.querySelectorAll('.pl-derived-sources > .card')]
    .find(c => (c.querySelector<HTMLInputElement>('[data-k="id"]')?.value ?? '').trim() === id)
  const fromId = (derivedCard?.querySelector<HTMLInputElement>('[data-k="from"]')?.value ?? '').trim()
  if (derivedCard && fromId) {
    const set = (derivedCard as HTMLElement & { _columns?: MapItem[] })._columns ?? []
    const drop = splitList(derivedCard.querySelector<HTMLInputElement>('[data-k="drop"]')?.value ?? '')
    return derivedColumns(resolveSchemaScoped(scope, fromId, seen), set.map(c => c.to), drop)
  }
  if (collectSnapshotIdsScoped(scope).includes(id)) {
    return [...collectAvailableColumnsScoped(scope)].map(name => ({ name, type: '' }))
  }
  return []
}

/** The columns of the sources a merge step card adds the rows of. */
function mergedColumns(scope: Element, card: Element, skipSnapshots = false): { name: string; type: string }[] {
  const field = (k: string) => card.querySelector<HTMLInputElement>(`[data-k="${k}"]`)?.value.trim() ?? ''
  const several = splitList(field('sources'))
  const ids = several.length ? several : splitList(field('source'))
  const snapshots = skipSnapshots ? collectSnapshotIdsScoped(scope) : []
  return ids.filter(id => !snapshots.includes(id)).flatMap(id => resolveSchemaScoped(scope, id))
}

/** The columns a step card adds to the rows: a join's pulled fields (and nearest_neighbor's
 *  distance field), explode's part number, the columns an attributes step sets, a dissolve's (or combine_lines')
 *  named keys and its aggregates. */
export function stepOutputColumns(stepCard: Element): string[] {
  const values = (sel: string) => [...stepCard.querySelectorAll<HTMLInputElement>(sel)]
    .map(i => i.value.trim()).filter(Boolean)
  // A dissolve/combine_lines key without a name is a column that's already there.
  return [
    ...values('[data-fields] .kv [data-fo]'),
    ...values('[data-k="distance_field"]'),
    // explode's part number
    ...values('[data-k="part_field"]'),
    // merge's optional source tag column
    ...values('[data-k="source_field"]'),
    ...values('[data-hfields] .kv [data-fo]'),
    ...values('[data-k="status_field"]'),
    // make_points gives the rows geometry (from a base source without any).
    ...((stepCard as HTMLElement).dataset?.['type'] === 'make_points' ? ['geom'] : []),
    ...values('.st-columns > .map-item [data-to]'),
    ...values('[data-by-as]'),
    ...values('[data-agg-to]'),
  ]
}

/**
 * The columns the rows have when they reach `stepCard`: the base source's, then what each
 * step before it adds (pulled fields, set columns, merged sources' columns), overwrites or
 * removes (an attributes step's drops; a dissolve or combine_lines keeps only its keys and
 * aggregates). Steps
 * on another branch don't count; a step on a branch sees the chain as it was at the snapshot
 * that made the branch. Unlike collectAvailableColumnsScoped, nothing from a later step.
 */
export function collectColumnsBeforeStep(scope: Element, stepCard: Element): AvailableColumnDetail[] {
  type Cols = Map<string, AvailableColumnDetail>  // keyed by lower-case name, like DuckDB
  const MAIN = '__main__'
  const branchOf = (card: Element) => {
    const v = card.querySelector<HTMLInputElement>('[data-k="branch"]')?.value.trim() || ''
    return v && v !== 'main' ? v : MAIN
  }
  const add = (cols: Cols, name: string, type: string, origin: string) => {
    if (name) cols.set(name.toLowerCase(), { name, type, origin })
  }
  const values = (card: Element, sel: string) => [...card.querySelectorAll<HTMLInputElement>(sel)]
    .map(i => i.value.trim()).filter(Boolean)

  const baseId = scope.querySelector<HTMLInputElement>('.pl-base')?.value || ''
  const main: Cols = new Map()
  ;(SOURCE_SCHEMAS[baseId] || []).forEach(c => add(main, c.name, c.type || '', 'base'))
  const chains = new Map<string, Cols>([[MAIN, main]])

  const steps = [...scope.querySelectorAll('.pl-steps > .card')]
  const idx = steps.indexOf(stepCard)
  for (let i = 0; i < (idx < 0 ? steps.length : idx); i++) {
    const card = steps[i]
    const type = (card as HTMLElement).dataset['type'] || ''
    const origin = `step ${i + 1} (${type})`
    if (type === 'snapshot') {
      const id = card.querySelector<HTMLInputElement>('[data-k="id"]')?.value.trim()
      if (id) chains.set(id, new Map(chains.get(branchOf(card)) ?? main))
      continue
    }
    const target = branchOf(card)
    const cols = chains.get(target) ?? new Map(main)
    chains.set(target, cols)
    if (type === 'dissolve' || type === 'combine_lines') {
      const kept: Cols = new Map()
      const geom = cols.get('geom')
      if (geom) kept.set('geom', geom)
      card.querySelectorAll('[data-by-row]').forEach(r => {
        const as = r.querySelector<HTMLInputElement>('[data-by-as]')?.value.trim() || ''
        const col = r.querySelector<HTMLInputElement>('[data-by-col]')?.value.trim() || ''
        if (as) add(kept, as, '', origin)
        else if (col) kept.set(col.toLowerCase(), cols.get(col.toLowerCase()) ?? { name: col, type: '', origin })
      })
      values(card, '[data-agg-to]').forEach(n => add(kept, n, '', origin))
      chains.set(target, kept)
    } else if (type === 'attributes') {
      values(card, '.st-columns > .map-item [data-to]').forEach(n => add(cols, n, '', origin))
      values(card, '[data-drop-col]').forEach(n => cols.delete(n.toLowerCase()))
    } else if (type === 'merge') {
      mergedColumns(scope, card).forEach(c => {
        if (!cols.has(c.name.toLowerCase())) add(cols, c.name, c.type || '', origin)
      })
      stepOutputColumns(card).forEach(n => add(cols, n, '', origin))
    } else {
      stepOutputColumns(card).forEach(n => add(cols, n, '', origin))
    }
  }
  // A snapshot card's own `branch` names the chain it copies, any other step's the chain it runs on.
  return [...(chains.get(idx >= 0 ? branchOf(stepCard) : MAIN) ?? main).values()]
}

/** Column options for a combo, grouped by where each column comes from. */
function columnOptions(details: AvailableColumnDetail[]): ComboOptionDef[] {
  return details.map(c => ({
    value: c.name,
    group: originLabel(c.origin),
    label: `<span style="font-family:var(--mono);">${esc(c.name)}</span>` + (c.type
      ? ` <span data-tag style="font-size:10px;color:var(--muted);">${esc(c.type)}</span>`
      : ''),
  }))
}

/** An attributes step card's "available here" list: the columns reaching the step, grouped
 *  by origin. Click one to add a row setting it; its × adds it to the drop list. The card
 *  does the adding (`_poolSet` / `_poolDrop`, see step-card.ts), which keeps this module from
 *  importing the step card. */
function renderAttributesPool(scope: Element, card: HTMLElement): void {
  const list = card.querySelector<HTMLElement>('.st-pool-list')
  if (!list) return
  const details = collectColumnsBeforeStep(scope, card)
  const set = new Set([...card.querySelectorAll<HTMLInputElement>('.st-columns > .map-item [data-to]')]
    .map(i => i.value.trim().toLowerCase()))
  const dropped = new Set([...card.querySelectorAll<HTMLInputElement>('[data-drop-col]')]
    .map(i => i.value.trim().toLowerCase()))
  const actions = card as HTMLElement & { _poolSet?: (name: string) => void; _poolDrop?: (name: string) => void }
  list.innerHTML = ''
  const groups = new Map<string, AvailableColumnDetail[]>()
  // The geometry has a chip of its own: it can be replaced (an expression returning a
  // geometry, such as ST_Boundary(geom)), but not dropped.
  if (details.some(c => c.name.toLowerCase() === 'geom')) {
    list.appendChild(mkEl('div', { className: 'st-pool-head', textContent: 'geometry' }))
    const chip = mkEl('span', { className: 'st-pool-chip' })
    chip.classList.toggle('is-set', set.has('geom'))
    chip.innerHTML = `<button type="button" class="st-pool-set" title="Replace the geometry with an expression, e.g. ST_Boundary(geom) or ST_ConvexHull(geom): the expression builder's Geometry group has more">geom</button>`
    chip.querySelector('.st-pool-set')!.addEventListener('click', () => actions._poolSet?.('geom'))
    list.appendChild(chip)
  }
  for (const c of details) {
    if (c.name.toLowerCase() === 'geom') continue
    if (!groups.has(c.origin)) groups.set(c.origin, [])
    groups.get(c.origin)!.push(c)
  }
  for (const [origin, cols] of groups) {
    list.appendChild(mkEl('div', { className: 'st-pool-head', textContent: originLabel(origin) }))
    for (const c of cols) {
      const key = c.name.toLowerCase()
      const chip = mkEl('span', { className: 'st-pool-chip' })
      chip.classList.toggle('is-set', set.has(key))
      chip.classList.toggle('is-dropped', dropped.has(key))
      const tip = `${c.name}${c.type ? ` (${c.type})` : ''}`
      chip.innerHTML = `<button type="button" class="st-pool-set" title="${esc(tip)} — click to set this column">${esc(c.name)}${c.type ? `<span class="pool-field-type">${esc(c.type)}</span>` : ''}</button><button type="button" class="st-pool-drop" title="Drop ${esc(c.name)}" aria-label="Drop ${esc(c.name)}">×</button>`
      chip.querySelector('.st-pool-set')!.addEventListener('click', () => actions._poolSet?.(c.name))
      chip.querySelector('.st-pool-drop')!.addEventListener('click', () => actions._poolDrop?.(c.name))
      list.appendChild(chip)
    }
  }
  if (!list.children.length) {
    list.innerHTML = '<div class="pool-empty">No columns known yet. Set the base source first.</div>'
  }
}

/** Of `columns` (the ones reaching a dissolve or combine_lines card), the lower-cased names
 *  of its group keys (plain columns, or a column renamed with "as": `renamed` has the new
 *  name), and of the columns its aggregates keep: by name, by their `from` column, or used
 *  in their SQL. */
export function aggregateColumnStates(card: Element, columns: string[]): { keys: Set<string>; renamed: Map<string, string>; kept: Set<string> } {
  const keys = new Set<string>()
  const renamed = new Map<string, string>()
  card.querySelectorAll('[data-by-row]').forEach(r => {
    const as = r.querySelector<HTMLInputElement>('[data-by-as]')?.value.trim()
    const col = exprValue(r.querySelector<HTMLInputElement>('[data-by-col]')!).trim()
    const grouped = as ? exprColumn(col, columns) : col
    if (!grouped) return
    keys.add(grouped.toLowerCase())
    if (as) renamed.set(grouped.toLowerCase(), as)
  })
  const kept = new Set([...card.querySelectorAll<HTMLInputElement>('[data-agg-to], [data-agg-from]')]
    .map(i => i.value.trim().toLowerCase()).filter(Boolean))
  card.querySelectorAll<HTMLInputElement>('[data-agg-expr]').forEach(i => {
    const expr = exprValue(i)
    columns.filter(n => exprMentions(expr, n)).forEach(n => kept.add(n.toLowerCase()))
  })
  return { keys, renamed, kept }
}

/** A dissolve or combine_lines card's "columns reaching this step" list, marked as group
 *  keys, kept (an aggregate keeps them) or dropped. Click a dropped one to keep it, or its
 *  "by" to group by it (`_aggKeep` / `_aggGroup`, see step-card.ts). */
function renderAggregatePool(scope: Element, card: HTMLElement): void {
  const list = card.querySelector<HTMLElement>('.st-pool-list')
  if (!list) return
  const columns = collectColumnsBeforeStep(scope, card)
  const { keys, renamed, kept } = aggregateColumnStates(card, columns.map(c => c.name))
  const actions = card as HTMLElement & { _aggKeep?: (name: string) => void; _aggGroup?: (name: string) => void }
  list.innerHTML = ''
  for (const c of columns) {
    const key = c.name.toLowerCase()
    if (key === 'geom' || key.startsWith('__')) continue
    const chip = mkEl('span', { className: 'st-pool-chip' })
    const state = keys.has(key) ? 'is-key' : kept.has(key) ? 'is-set' : 'is-dropped'
    chip.classList.add(state)
    const as = renamed.get(key)
    const tip = state === 'is-key' ? (as ? `grouped by, as ${esc(as)}` : 'grouped by') :state === 'is-set' ? 'kept' : 'dropped: click to keep it'
    chip.innerHTML = `<button type="button" class="st-pool-set" title="${esc(c.name)}${c.type ? ` (${esc(c.type)})` : ''}: ${tip}">${esc(c.name)}${c.type ? `<span class="pool-field-type">${esc(c.type)}</span>` : ''}</button>`
    if (state === 'is-dropped') chip.querySelector('.st-pool-set')!.addEventListener('click', () => actions._aggKeep?.(c.name))
    if (state !== 'is-key') {
      chip.insertAdjacentHTML('beforeend', `<button type="button" class="st-pool-group" title="Group by ${esc(c.name)}" aria-label="Group by ${esc(c.name)}">by</button>`)
      chip.querySelector('.st-pool-group')!.addEventListener('click', () => actions._aggGroup?.(c.name))
    }
    list.appendChild(chip)
  }
  if (!list.children.length) {
    list.innerHTML = '<div class="pool-empty">No columns known yet. Set the base source first.</div>'
  }
  card.querySelectorAll<HTMLElement & { _recheck?: () => void }>('[data-agg-row]').forEach(r => r._recheck?.())
}

export function collectAvailableColumnsScoped(scope: Element): Set<string> {
  const baseId = scope.querySelector<HTMLInputElement>('.pl-base')?.value
  const cols = new Set<string>()
  if (baseId && SOURCE_SCHEMAS[baseId]) SOURCE_SCHEMAS[baseId].forEach(c => cols.add(c.name))
  scope.querySelectorAll<HTMLElement>('.pl-steps > .card').forEach(st => {
    // A snapshot's columns come from the chain itself (and resolving one leads back here).
    if (st.dataset['type'] === 'merge') {
      const known = new Set([...cols].map(c => c.toLowerCase()))
      mergedColumns(scope, st, true).filter(c => !known.has(c.name.toLowerCase())).forEach(c => cols.add(c.name))
    }
    stepOutputColumns(st).forEach(c => cols.add(c))
  })
  return cols
}

// One row of the mapping tab's field pool: click to append a `from` mapping for it.
function poolField(scope: Element, c: AvailableColumnDetail, plId: string): HTMLElement {
  const el = mkEl('button', { className: 'pool-field' })
  el.type = 'button'
  el.title = c.type ? `${c.name} (${c.type}) — click to map` : `${c.name} — click to map`
  el.innerHTML = `<i data-lucide="plus"></i><span class="pool-field-name">${esc(c.name)}</span>${c.type ? `<span class="pool-field-type">${esc(c.type)}</span>` : ''}`
  el.addEventListener('click', () => {
    const mappingEl = scope.querySelector('.pl-mapping')!
    const mappedTo = new Set([...mappingEl.querySelectorAll('.map-item')]
      .map(w => w.querySelector<HTMLInputElement>('[data-to]')?.value.trim() || '').filter(Boolean))

    if (!mappedTo.has(c.name)) {
      const syncCallback = (scope as any)._scopedSync || (() => {})
      mappingEl.appendChild(mapRow({ to: c.name, from: c.name }, syncCallback, plId))
      refreshIcons()
      syncCallback()
      showToast(`Mapped ${c.name}`, 'ok')
    } else {
      showToast(`${c.name} is already mapped`, 'info')
    }
  })
  return el
}

export interface AvailableColumnDetail { name: string; type: string; origin: string }

/** An AvailableColumnDetail origin as a group heading: `base`, `step 2 · spatial_join`. */
export function originLabel(origin: string): string {
  return origin.replace(/^(step \d+) \((.*)\)$/, '$1 · $2')
}

// Same column set as collectAvailableColumnsScoped, but resolved with type (for base-source
// columns) and origin (`base` or `step N (type)`) — used anywhere a column picker wants to
// show more than a bare name, e.g. the expression builder's column list.
export function collectAvailableColumnDetailsScoped(scope: Element): AvailableColumnDetail[] {
  const available = collectAvailableColumnsScoped(scope)
  const baseId = scope.querySelector<HTMLInputElement>('.pl-base')?.value || ''
  const baseCols = baseId ? (SOURCE_SCHEMAS[baseId] || []) : []
  const steps = Array.from(scope.querySelectorAll('.pl-steps > .card'))

  return [...available].map(col => {
    const baseCol = baseCols.find(c => c.name === col)
    if (baseCol) return { name: col, type: baseCol.type || '', origin: 'base' }

    let origin = 'step'
    let type = ''
    for (let i = 0; i < steps.length; i++) {
      const stepCard = steps[i] as HTMLElement
      const stepType = stepCard.dataset['type'] || ''
      const added = stepType === 'merge' ? mergedColumns(scope, stepCard, true).find(c => c.name === col) : undefined
      if (added || stepOutputColumns(stepCard).includes(col)) {
        origin = `step ${i + 1} (${stepType})`
        type = added?.type ?? ''
        break
      }
    }
    return { name: col, type, origin }
  })
}

export function updateDatalistsScoped(scope: Element): void {
  let container = scope.querySelector<HTMLElement>('.pl-datalists')
  if (!container) return
  let html = ''
  for (const [srcId, columns] of Object.entries(SOURCE_SCHEMAS)) {
    html += `<datalist id="dl-src-${scope.getAttribute('data-pl-id')}-${srcId}">`
    columns.forEach(c => { html += `<option value="${esc(c.name)}">${esc(c.type)}</option>` })
    html += '</datalist>'
  }
  const available = collectAvailableColumnsScoped(scope)
  const plId = scope.getAttribute('data-pl-id') ?? '0'
  html += `<datalist id="dl-cols-${plId}">`
  available.forEach(col => { html += `<option value="${esc(col)}">available column</option>` })
  html += '</datalist>'
  container.innerHTML = html

  // Build rich ComboOptionDef list for mapping columns
  const details = collectAvailableColumnDetailsScoped(scope)
  // Grouped by origin (base, step 1, …) like the field pool below, so a column's type is the
  // only tag left on its row.
  const availableOptions = columnOptions(details)

  // Render fields in the side visual schema mapper panel, grouped by where each column comes
  // from (base, step 1, …) so the origin is a group heading rather than a tag repeated on, and
  // crowding, every row.
  const fieldsListEl = scope.querySelector('.pl-available-fields-list')
  if (fieldsListEl) {
    fieldsListEl.innerHTML = ''
    const groups = new Map<string, AvailableColumnDetail[]>()
    for (const c of details) {
      if (!groups.has(c.origin)) groups.set(c.origin, [])
      groups.get(c.origin)!.push(c)
    }
    for (const [origin, cols] of groups) {
      fieldsListEl.appendChild(mkEl('div', { className: 'pool-group-head', textContent: originLabel(origin) }))
      for (const c of cols) fieldsListEl.appendChild(poolField(scope, c, plId))
    }

    if (details.length === 0) {
      fieldsListEl.innerHTML = '<div class="pool-empty">No fields available. Set base source first.</div>'
    } else {
      renderIcons(fieldsListEl)
    }
  }

  // Point all "from" inputs to the right datalist
  const noUpstreamText = 'No upstream columns yet — set the base source, or pull fields in a step'
  // Inside a step card, only the columns that reach that step (collectColumnsBeforeStep).
  const stepOptions = new Map<Element, ComboOptionDef[]>()
  scope.querySelectorAll<HTMLInputElement>('[data-from-list]').forEach(inp => {
    const cur = inp.value
    const stepCard = inp.closest('.pl-steps > .card')
    let options = availableOptions
    if (stepCard) {
      if (!stepOptions.has(stepCard)) stepOptions.set(stepCard, columnOptions(collectColumnsBeforeStep(scope, stepCard)))
      options = stepOptions.get(stepCard)!
    }
    setComboOptions(inp, options, noUpstreamText)
    ensureComboOption(inp, cur)
  })
  scope.querySelectorAll<HTMLElement>('.pl-steps > .card[data-type="attributes"]').forEach(card => renderAttributesPool(scope, card))
  scope.querySelectorAll<HTMLElement>('.pl-steps > .card:is([data-type="dissolve"], [data-type="combine_lines"])').forEach(card => renderAggregatePool(scope, card))

  // Populate each step's source-column selects from the inspected source schema.
  // `[data-src-col]` is attribute_join's `right`, which picks from the same schema as the
  // pulled-fields column picker and so shares this refill.
  scope.querySelectorAll<HTMLElement>('.pl-steps .card').forEach(stepEl => {
    const srcId = (stepEl.querySelector<HTMLInputElement>('[data-k="source"]')?.value ?? '').trim()
    const cols = srcId ? resolveSchemaScoped(scope, srcId) : []

    // An empty dropdown used to open blank, which reads as broken. Say which of the two
    // reasons it is instead.
    const emptyText = !srcId
      ? 'Pick a source for this step first'
      : `"${srcId}" has no inspected columns yet — check its uri`

    stepEl.querySelectorAll<HTMLInputElement>('[data-fc], [data-src-col]').forEach(sel => {
      const cur = sel.value

      const stepColOptions: ComboOptionDef[] = cols.map(c => ({
        value: c.name,
        label: `<span style="font-family:var(--mono);">${esc(c.name)}</span> <span data-tag style="font-size:10px;color:var(--muted);background:rgb(var(--hi-rgb) / 0.05);padding:1px 4px;border-radius:3px;">${esc(c.type || 'unknown')}</span>`
      }))

      setComboOptions(sel, stepColOptions, emptyText)
      if (cur) {
        ensureComboOption(sel, cur)
        sel.value = cur
      }
    })

    // "all columns" can only do something once the source resolves to a schema.
    const allBtn = stepEl.querySelector<HTMLButtonElement>('[data-addallfields]')
    if (allBtn) {
      allBtn.disabled = cols.length === 0
      allBtn.title = cols.length === 0
        ? emptyText
        : `Pull every column of "${srcId}" that isn't pulled yet`
    }
  })
}

// A step's `source:` can point at a real source, a derived source or a mid-pipeline
// snapshot, and the flat list of ids gave no way to tell which is which — the three behave
// quite differently. Same right-floated badge treatment as the column pickers above.
const SOURCE_KIND_BADGE: Record<string, { text: string; color: string; bg: string; border: string }> = {
  source: { text: 'source', color: 'var(--muted)', bg: 'rgb(var(--hi-rgb) / 0.03)', border: 'var(--line)' },
  derived: { text: 'derived', color: 'var(--accent)', bg: 'var(--accent-soft)', border: 'rgb(var(--accent-rgb) / 0.2)' },
  snapshot: { text: 'snapshot', color: 'var(--spatial)', bg: 'rgb(var(--spatial-rgb) / 0.08)', border: 'rgb(var(--spatial-rgb) / 0.2)' },
}

function badgedSourceOptions(scope: Element): ComboOptionDef[] {
  const derived = new Set(collectDerivedSourceIdsScoped(scope))
  const snapshots = new Set(collectSnapshotIdsScoped(scope))
  return collectAllSourceIdsScoped(scope).map(id => {
    const kind = snapshots.has(id) ? 'snapshot' : derived.has(id) ? 'derived' : 'source'
    const b = SOURCE_KIND_BADGE[kind]!
    return {
      value: id,
      label: `<span style="font-family:var(--mono);">${esc(id)}</span> <span data-tag style="font-size:10px;color:${b.color};background:${b.bg};border:1px solid ${b.border};padding:1px 4px;border-radius:3px;">${b.text}</span>`,
    }
  })
}

export function refreshBaseOptionsScoped(scope: Element): void {
  const ids = collectSourceIdsScoped(scope)
  const allIds = collectAllSourceIdsScoped(scope)
  const allOptions = badgedSourceOptions(scope)
  const baseEl = scope.querySelector<HTMLInputElement>('.pl-base')!
  if (!baseEl) return
  const cur = baseEl.value
  setComboOptions(baseEl, ids, 'No sources defined yet — add one above')
  if (ids.includes(cur)) {
    baseEl.value = cur
  } else if (ids.length > 0) {
    // Keep the invariant "any sources => one of them is base" instead of leaving base
    // blank or pointing at an id that was renamed/removed — a pipeline with sources but
    // no valid base fails to preview/run with a confusing error the moment anything
    // downstream (working CRS, the engine's base view) tries to resolve it.
    baseEl.value = ids[0]
  }

  scope.querySelectorAll<HTMLInputElement>('.pl-steps [data-k="source"]').forEach(s => {
    const c = s.value
    setComboOptions(s, allOptions, 'No sources defined yet — add one above')
    if (allIds.includes(c)) s.value = c
  })

  scope.querySelectorAll<HTMLInputElement>('.pl-derived-sources [data-k="from"]').forEach(s => {
    const c = s.value
    setComboOptions(s, allOptions, 'No sources defined yet — add one above')
    if (allIds.includes(c)) s.value = c
  })

  const snapshotIds = collectSnapshotIdsScoped(scope)
  scope.querySelectorAll<HTMLInputElement>('.pl-steps [data-k="branch"]').forEach(s => {
    const c = s.value
    setComboOptions(s, snapshotIds, 'No snapshot steps yet — add one to fork the chain')
    if (snapshotIds.includes(c)) s.value = c
  })

  // Highlight base source
  const baseId = baseEl.value
  scope.querySelectorAll<HTMLElement>('.pl-sources > .card').forEach(c => {
    const id = val(c, 'id')
    const isBase = !!id && id === baseId
    c.style.borderColor = isBase ? 'rgb(var(--accent-rgb) / 0.6)' : 'var(--line)'
    c.style.boxShadow = isBase ? '0 0 15px rgb(var(--accent-rgb) / 0.15)' : 'none'
    const starBtn = c.querySelector<HTMLButtonElement>('[data-set-base]')
    if (starBtn) {
      starBtn.classList.toggle('is-base', isBase)
      starBtn.setAttribute('aria-pressed', String(isBase))
      const label = isBase ? 'Base source' : 'Set as base source'
      starBtn.title = label
      starBtn.setAttribute('aria-label', label)
    }
  })
}
