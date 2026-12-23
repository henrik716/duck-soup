import { mkEl, val, refreshIcons, getDragAfterElement, esc, qs, wireCollapse, helpLink } from '../dom'
import { mutate } from '../history'
import { comboField, wireCombos } from '../combo'
import { CRS_COMBO_OPTIONS } from '../crs-list'
import {
  refreshBaseOptionsScoped, updateDatalistsScoped,
  collectAvailableColumnsScoped, collectAllSourceIdsScoped, resolveSchemaScoped,
} from '../schema'
import { META } from '../state'
import { showToast } from '../toast'
import { splitList } from '../step-sources'
import { attachCrsFormatCheck } from '../validation'
import { openStepGalleryModal } from '../step-gallery'
import { sourceCard, readSourceHeaders } from './source-card'
import { wireSourceUpload } from './source-upload'
import { derivedSourceCard } from './derived-source-card'
import { stepCard, KINDS_WITH_REJECTS, readAggregates, readAttributes, readByKeys, readDuplicateColumns } from './step-card'
import { readHttpLookup } from './http-lookup'
import { mapRow, type MapRowElement } from './map-row'
import { outputLayerCard, readLayerMapping } from './output-layer-card'
import type { Aggregate, AggregateHow, DerivedSource, MapItem, OutputLayer, PipelineDef, Source, Step } from '../types'

// ---- pipeline card ----
let _plCounter = 0

function buildPipelineCardMarkup(pdef: Partial<PipelineDef>, plId: string): string {
  return `
    <div class="pipeline-card-header">
      <i data-lucide="layers" style="width:14px;height:14px;color:var(--accent);flex-shrink:0"></i>
      <input class="pl-name" placeholder="pipeline name" value="${esc(pdef.name)}">
      <button class="mini danger ghost pl-remove" title="Remove pipeline" aria-label="Remove this entire pipeline"><i data-lucide="trash-2" style="width:12px;height:12px"></i></button>
      <i data-lucide="chevron-down" class="chevron" style="flex-shrink:0"></i>
    </div>
    <div class="pipeline-card-body">
      <div class="pl-datalists"></div>

      <div class="pl-tabs" role="tablist" aria-label="Pipeline sections">
        <button class="pl-tab-btn" type="button" role="tab" data-sec="sources" id="pl-tab-sources-${plId}" aria-controls="pl-panel-sources-${plId}">
          <i data-lucide="database" class="pl-tab-icon" style="width:13px;height:13px;color:var(--accent)"></i>
          <span class="pl-tab-title">sources</span>
          <span class="pl-tab-summary"></span>
        </button>
        <button class="pl-tab-btn" type="button" role="tab" data-sec="derived_sources" id="pl-tab-derived_sources-${plId}" aria-controls="pl-panel-derived_sources-${plId}">
          <i data-lucide="git-branch" class="pl-tab-icon" style="width:13px;height:13px;color:var(--accent)"></i>
          <span class="pl-tab-title">derived sources</span>
          <span class="pl-tab-summary"></span>
        </button>
        <button class="pl-tab-btn" type="button" role="tab" data-sec="steps" id="pl-tab-steps-${plId}" aria-controls="pl-panel-steps-${plId}">
          <i data-lucide="git-merge" class="pl-tab-icon" style="width:13px;height:13px;color:var(--spatial)"></i>
          <span class="pl-tab-title">steps</span>
          <span class="pl-tab-summary"></span>
        </button>
        <button class="pl-tab-btn" type="button" role="tab" data-sec="mapping" id="pl-tab-mapping-${plId}" aria-controls="pl-panel-mapping-${plId}">
          <i data-lucide="columns-2" class="pl-tab-icon" style="width:13px;height:13px;color:var(--ok)"></i>
          <span class="pl-tab-title">mapping</span>
          <span class="pl-tab-summary"></span>
        </button>
        <button class="pl-tab-btn" type="button" role="tab" data-sec="output" id="pl-tab-output-${plId}" aria-controls="pl-panel-output-${plId}" title="Layers this pipeline writes into the shared output file set at the top of the page">
          <i data-lucide="layers" class="pl-tab-icon" style="width:13px;height:13px;color:var(--ok)"></i>
          <span class="pl-tab-title">output layers</span>
          <span class="pl-tab-summary"></span>
        </button>
      </div>

      <div class="pl-panels">
        <!-- Sources -->
        <div class="pl-panel" data-sec="sources" id="pl-panel-sources-${plId}" role="tabpanel" aria-labelledby="pl-tab-sources-${plId}">
          <div class="pl-panel-actions">
            <label class="field inline" title="Internal CRS used for every join/step (spatial joins, buffer, clip, etc.) and for area/length calcs — pick a projected (metric) CRS if you use those. Every source is reprojected into this CRS before processing, then reprojected again to the output layer's CRS. Leave blank to use the base source's declared CRS.">
              <span>working CRS <i data-lucide="info" style="width:10px;height:10px;vertical-align:middle"></i></span>
              ${comboField('class="pl-working-crs"', pdef.working_crs ?? '', CRS_COMBO_OPTIONS, 'auto (base CRS)')}
            </label>
            <span class="spacer"></span>
            <button class="mini ghost pl-refresh-sources" style="width:auto;padding:3px 9px;margin:0;font-size:11px" title="Read every source again: download the remote files again, and re-read the columns of the rest (a file may have been replaced). Then preview again." aria-label="Refresh all sources"><i data-lucide="refresh-cw" style="width:11px;height:11px"></i> refresh all</button>
            <button class="mini ghost pl-preview-base" style="width:auto;padding:3px 9px;margin:0;font-size:11px" title="Preview base source" aria-label="Preview the base source before any steps"><i data-lucide="eye" style="width:11px;height:11px"></i></button>
            <button class="addbtn pl-add-source" style="width:auto;padding:3px 9px;margin:0;font-size:11px"><i data-lucide="plus" style="width:11px;height:11px"></i> add</button>
            ${helpLink('editor/sources/', '', 'sources')}
          </div>
          <input type="hidden" class="pl-base" value="${esc(pdef.base)}">
          <p class="hint" style="margin-top:6px">Add sources below, then click <strong>★ base</strong> on the one the pipeline starts from — its features flow through every step to the output.</p>
          <div class="sources-dropzone" role="button" tabindex="0" aria-label="Add source files — drag and drop, or activate to browse your computer">
            <i data-lucide="upload-cloud" style="width:24px;height:24px;margin-bottom:4px"></i>
            <span class="title">Drag &amp; drop spatial files here</span>
            <span class="subtitle">Or click to browse from your computer</span>
          </div>
          <div class="templates-grid">
            <button type="button" class="template-btn" data-fmt="gpkg"><i data-lucide="package"></i> GPKG</button>
            <button type="button" class="template-btn" data-fmt="oapif" title="OGC API - Features"><i data-lucide="link"></i> OAPIF</button>
            <button type="button" class="template-btn" data-fmt="geojson"><i data-lucide="globe"></i> GeoJSON</button>
            <button type="button" class="template-btn" data-fmt="wfs"><i data-lucide="network"></i> WFS</button>
            <button type="button" class="template-btn" data-fmt="flatgeobuf"><i data-lucide="file-code"></i> FlatGeobuf</button>
            <button type="button" class="template-btn" data-fmt="parquet"><i data-lucide="server"></i> Parquet</button>
            <button type="button" class="template-btn" data-fmt="postgres" title="PostgreSQL / PostGIS"><i data-lucide="database-zap"></i> Postgres</button>
            <button type="button" class="template-btn" data-fmt="csv"><i data-lucide="file-text"></i> CSV</button>
            <button type="button" class="template-btn" data-fmt="xlsx"><i data-lucide="file-spreadsheet"></i> Excel</button>
            <button type="button" class="template-btn" data-fmt="json" title="Plain JSON records (not GeoJSON)"><i data-lucide="file-code"></i> JSON</button>
            <button type="button" class="template-btn" data-fmt="fgdb"><i data-lucide="database"></i> FileGDB</button>
            <button type="button" class="template-btn" data-fmt="shp"><i data-lucide="map"></i> Shapefile</button>
            <button type="button" class="template-btn" data-fmt="arcgis_rest"><i data-lucide="map-pinned"></i> ArcGIS REST</button>
          </div>
          <div class="pl-sources"></div>
        </div>

        <!-- Derived sources -->
        <div class="pl-panel" data-sec="derived_sources" id="pl-panel-derived_sources-${plId}" role="tabpanel" aria-labelledby="pl-tab-derived_sources-${plId}">
          <div class="pl-panel-actions">
            <button class="addbtn pl-add-derived" style="width:auto;padding:3px 9px;margin:0;font-size:11px"><i data-lucide="plus" style="width:11px;height:11px"></i> add</button>
            ${helpLink('editor/sources/', 'derived-sources', 'derived sources')}
          </div>
          <div class="pl-derived-sources"></div>
          <div class="section-empty-hint" data-empty="derived_sources" hidden>
            <span class="hint-icon">🌿</span>
            <p>No derived sources. Optional — a <strong>filtered or buffered view</strong> of an existing source, usable anywhere a step needs a source.</p>
          </div>
          <p class="hint" style="margin-top:6px">Fork part of a source, transform it, then join it back into the base.</p>
        </div>

        <!-- Steps -->
        <div class="pl-panel" data-sec="steps" id="pl-panel-steps-${plId}" role="tabpanel" aria-labelledby="pl-tab-steps-${plId}">
          <div class="pl-panel-actions">
            <button class="addbtn pl-add-step" title="Add a step (or just start typing its name)" style="width:auto;padding:3px 9px;margin:0;font-size:11px"><i data-lucide="plus" style="width:11px;height:11px"></i> add step</button>
            ${helpLink('editor/steps/', '', 'steps')}
          </div>
          <div class="pl-steps"></div>
          <div class="section-empty-hint" data-empty="steps" hidden>
            <span class="hint-icon">🔗</span>
            <p>No steps yet — add one below to enrich, filter or reshape the base features, or just start typing a step's name.</p>
          </div>
          <button class="addbtn pl-add-step-bottom"><i data-lucide="plus" style="width:12px;height:12px"></i> add step</button>
        </div>

        <!-- Mapping -->
        <div class="pl-panel" data-sec="mapping" id="pl-panel-mapping-${plId}" role="tabpanel" aria-labelledby="pl-tab-mapping-${plId}">
          <div class="pl-panel-actions">
            <button class="addbtn pl-add-map" style="width:auto;padding:3px 9px;margin:0;font-size:11px"><i data-lucide="plus" style="width:11px;height:11px"></i> column</button>
            <button class="mini ghost pl-auto-map" style="border:1px dashed var(--line);color:var(--muted);padding:3px 9px;" title="Auto-map all available columns" aria-label="Map every available source column"><i data-lucide="sparkles" style="width:11px;height:11px"></i></button>
            ${helpLink('editor/mapping/', '', 'mapping')}
          </div>
          <div class="auto-map-banner-container"></div>
          <div class="mapping-container-layout" style="display: flex; gap: 20px; align-items: stretch; min-height: 200px;">
            <!-- Left Side: Available Fields Pool -->
            <div class="pl-available-pool" style="width: 250px; flex-shrink: 0; background: var(--panel2-solid); border: 1px solid var(--line); border-radius: var(--radius-sm); padding: 12px; display: flex; flex-direction: column; gap: 8px;">
              <div style="font-size: 10px; font-family: var(--mono); text-transform: uppercase; color: var(--muted); border-bottom: 1px solid var(--line); padding-bottom: 6px; font-weight: 600; display: flex; align-items: center; gap: 4px;">
                <i data-lucide="database" style="width: 12px; height: 12px;"></i> Available Source Fields
              </div>
              <div class="pl-available-fields-list">
                <!-- Filled dynamically by updateDatalistsScoped -->
              </div>
            </div>

            <!-- Right Side: Mapped Fields Grid -->
            <div style="flex: 1; display: flex; flex-direction: column;">
              <div class="map-grid pl-map-header" style="margin-bottom:4px;padding:0 0 4px;border-bottom:1px solid var(--line)">
                <span></span><span class="head">output column</span><span class="head">value source</span>
                <span class="head">value</span><span class="head">cast</span><span></span>
              </div>
              <div class="pl-mapping" style="flex: 1; min-height: 100px;"></div>
              <div class="section-empty-hint" data-empty="mapping" hidden>
                <span class="hint-icon">🧭</span>
                <p>No output columns yet — add one below, click a field in the pool on the left, or hit <strong>✨ auto-map</strong> above to map every available column at once.<br>With no mapping at all, every upstream column is written as-is.</p>
              </div>
              <button class="addbtn pl-add-map-bottom"><i data-lucide="plus" style="width:12px;height:12px"></i> column</button>
            </div>
          </div>
        </div>

        <!-- Output layers -->
        <div class="pl-panel" data-sec="output" id="pl-panel-output-${plId}" role="tabpanel" aria-labelledby="pl-tab-output-${plId}">
          <div class="pl-panel-actions">
            <button class="addbtn pl-add-layer" style="width:auto;padding:3px 9px;margin:0;font-size:11px"><i data-lucide="plus" style="width:11px;height:11px"></i> add layer</button>
            ${helpLink('editor/output-layers/', '', 'output layers')}
          </div>
          <div class="pl-output-layers"></div>
          <p class="hint" style="margin-top:6px">Each layer writes the same upstream chain, optionally narrowed by its own filter — e.g. one layer for matched rows, another for unmatched.</p>
        </div>
      </div>
    </div>`
}

export function pipelineCard(pdef: Partial<PipelineDef> = {}, syncFn: () => void): HTMLElement {
  const plId = String(_plCounter++)
  const card = mkEl('div', { className: 'pipeline-card' })
  card.setAttribute('data-pl-id', plId)

  card.innerHTML = buildPipelineCardMarkup(pdef, plId)

  const { activateSection, restoreActiveSection } = createSectionControls(card)
  ;(card as any)._activateSection = activateSection

  const sourcesEl = card.querySelector<HTMLElement>('.pl-sources')!
  const derivedEl = card.querySelector<HTMLElement>('.pl-derived-sources')!
  const stepsEl = card.querySelector<HTMLElement>('.pl-steps')!
  const mappingEl = card.querySelector<HTMLElement>('.pl-mapping')!
  const layersEl = card.querySelector<HTMLElement>('.pl-output-layers')!

  const { scopedSync, autoMapAll, updateSummaries, fullSync } = createSyncHelpers(
    card, plId, syncFn, { sourcesEl, derivedEl, stepsEl, mappingEl, layersEl },
  )
  ;(card as any)._scopedSync = scopedSync

  wireSectionTabs(card, activateSection)

  // Wire base source preview button
  card.querySelector('.pl-preview-base')!.addEventListener('click', e => {
    e.stopPropagation()
    const plCards = Array.from(document.querySelectorAll('.pipeline-card'))
    const pipelineIdx = plCards.indexOf(card)
    card.dispatchEvent(new CustomEvent('preview-step', {
      bubbles: true,
      detail: { stepIdx: 0, pipelineIdx }
    }))
  })

  card.querySelector('.pl-refresh-sources')!.addEventListener('click', e => {
    e.stopPropagation()
    sourcesEl.querySelectorAll<HTMLElement>(':scope > *').forEach(s => (s as any)._refresh?.())
  })

  // A source card can't reach the pipeline-level `.pl-base` field directly (it's rendered
  // generically, with no pipeline scope) — it dispatches a bubbling event and this listens.
  sourcesEl.addEventListener('set-base', e => {
    const id = (e as CustomEvent<{ id: string }>).detail.id
    const baseEl = card.querySelector<HTMLInputElement>('.pl-base')!
    if (baseEl.value === id) return
    mutate('set base source')
    baseEl.value = id
    scopedSync()
    updateSummaries()
  })

  // ---- add buttons ----
  // A new source card, already open, as one undo step. Empty from the add button and the
  // lineage diagram's "+ source"; filled in from a template button or an upload.
  const addSource = (src: Partial<Source> = {}, action = 'add source'): HTMLElement => {
    mutate(action)
    activateSection('sources')
    const newCard = sourceCard(src, fullSync, { guessGeometry: true })
    newCard.classList.remove('collapsed')
    sourcesEl.appendChild(newCard)
    refreshIcons()
    fullSync()
    return newCard
  }
  ;(card as any)._addSource = addSource
  card.querySelector('.pl-add-source')!.addEventListener('click', e => {
    e.stopPropagation()
    addSource()
  })

  card.querySelector('.pl-add-derived')!.addEventListener('click', e => {
    e.stopPropagation()
    mutate('add derived source')
    activateSection('derived_sources')
    const newCard = derivedSourceCard({}, fullSync, collectAllSourceIdsScoped(card))
    newCard.classList.remove('collapsed')
    derivedEl.appendChild(newCard)
    refreshIcons()
    fullSync()
  })

  // Template buttons
  card.querySelectorAll<HTMLButtonElement>('.template-btn').forEach(btn => {
    btn.addEventListener('click', e => {
      e.stopPropagation()
      const fmt = btn.dataset['fmt'] as Source['format']
      const uri = btn.dataset['uri'] || ''
      const newCard = addSource({ format: fmt, uri })
      setTimeout(() => newCard.querySelector<HTMLInputElement>('[data-k="uri"]')?.focus(), 50)
    })
  })

  wireSourceUpload(card, addSource)

  // A new step card at `index` (0-based; past the end appends), already open. Shared by the
  // add-step buttons and the lineage diagram's "+" on a connection, which also passes the
  // branch that connection belongs to.
  const insertStep = (kind: Step['type'], index: number, init: Partial<Step> = {}): HTMLElement => {
    mutate('add step')
    activateSection('steps')
    const newCard = stepCard(kind, init, fullSync, collectAllSourceIdsScoped(card))
    newCard.classList.remove('collapsed')
    stepsEl.insertBefore(newCard, stepsEl.children[index] ?? null)
    refreshIcons()
    fullSync()
    return newCard
  }
  ;(card as any)._insertStep = insertStep

  // Moves the step at `from` so it ends up at index `to` (both 0-based) — the lineage
  // diagram's drag-to-reorder, same effect as the card's own up/down buttons.
  ;(card as any)._moveStep = (from: number, to: number) => {
    const cards = [...stepsEl.children]
    const moving = cards[from]
    if (!moving || from === to) return
    mutate('reorder step')
    const rest = cards.filter(c => c !== moving)
    stepsEl.insertBefore(moving, rest[to] ?? null)
    fullSync()
  }

  // Step picker gallery modal
  const addStepBtn = card.querySelector<HTMLButtonElement>('.pl-add-step')!
  addStepBtn.addEventListener('click', e => {
    e.stopPropagation()
    openStepGalleryModal(k => {
      const newCard = insertStep(k, stepsEl.children.length)
      // The new card lands at the bottom of a list that's often taller than the viewport, so
      // adding one could look like nothing happened. Focus scrolls it into view for free.
      // Deferred because the gallery modal restores focus to its trigger as it closes.
      setTimeout(() => {
        const first = newCard.querySelector<HTMLInputElement>('.card-content input')
        if (first) first.focus()
        else newCard.scrollIntoView({ block: 'nearest' })
      }, 50)
    })
  })

  // A step card can't resolve a source id to its schema without importing schema.ts, which
  // would close an import cycle back through this module — so it asks here instead. Like
  // autoMapAll, the whole batch is one snapshot so a single undo reverses it.
  stepsEl.addEventListener('pull-all-fields', e => {
    const stepEl = e.target as HTMLElement & { _addField?: (out?: string, col?: string) => void }
    if (!stepEl._addField) return
    const srcId = (stepEl.querySelector<HTMLInputElement>('[data-k="source"]')?.value ?? '').trim()
    if (!srcId) { showToast('Pick a source for this step first', 'info'); return }

    const cols = resolveSchemaScoped(card, srcId)
    if (cols.length === 0) { showToast(`No inspected schema for "${srcId}"`, 'info'); return }

    const pulled = new Set([...stepEl.querySelectorAll<HTMLInputElement>('[data-fields] .kv [data-fc]')]
      .map(i => i.value.trim()).filter(Boolean))
    const missing = cols.map(c => c.name).filter(name => !pulled.has(name))
    if (missing.length === 0) { showToast('Every column is already pulled', 'info'); return }

    mutate('pull all fields', {
      undoToast: `Pulled ${missing.length} field${missing.length !== 1 ? 's' : ''}`,
    })
    missing.forEach(name => stepEl._addField!('', name))
    refreshIcons()
    fullSync()
  })

  // A new mapping row at the bottom, focused on its column name. Shared by the add-column
  // buttons and the palette, which passes a func.
  const addMapping = (init: Partial<MapItem> = {}): HTMLElement => {
    mutate('add mapping column')
    activateSection('mapping')
    const newRow = mapRow(init, scopedSync, plId)
    mappingEl.appendChild(newRow)
    refreshIcons()
    scopedSync()
    // Same reason as add-step: the row appends to the bottom, so without this, clicking add
    // from the collapsed-section header looks like it did nothing.
    setTimeout(() => {
      const to = newRow.querySelector<HTMLInputElement>('[data-to]')
      to?.focus()
      to?.select()
    }, 50)
    return newRow
  }
  ;(card as any)._addMapping = addMapping
  card.querySelector('.pl-add-map')!.addEventListener('click', e => {
    e.stopPropagation()
    addMapping()
  })
  card.querySelector('.pl-auto-map')!.addEventListener('click', e => {
    e.stopPropagation()
    activateSection('mapping')
    autoMapAll()
  })

  card.querySelector('.pl-add-layer')!.addEventListener('click', e => {
    e.stopPropagation()
    mutate('add output layer')
    activateSection('output')
    const newCard = outputLayerCard({}, fullSync)
    newCard.classList.remove('collapsed')
    layersEl.appendChild(newCard)
    refreshIcons()
    fullSync()
  })

  // ---- drag-reorder (steps and mapping rows) ----
  wireDragReorder(stepsEl, '.card.dragging', '.card', 'reorder step', syncFn)
  wireDragReorder(mappingEl, '.map-item.dragging', undefined, 'reorder mapping', syncFn)

  wireRemovePipeline(card, { sourcesEl, stepsEl, mappingEl }, syncFn)

  // ---- top-level collapse ----
  wireCollapse(card, {
    headerSel: '.pipeline-card-header',
    chevronSel: '.pipeline-card-header .chevron',
    bodySel: '.pipeline-card-body',
  })

  // ---- input changes ----
  card.querySelector<HTMLInputElement>('.pl-name')!.addEventListener('input', syncFn)
  card.querySelector<HTMLInputElement>('.pl-working-crs')!.addEventListener('input', syncFn)
  attachCrsFormatCheck(card.querySelector<HTMLInputElement>('.pl-working-crs')!)
  wireCombos(card)

  // ---- hydrate (always stays collapsed — summaries show content at a glance) ----
  ;(pdef.sources || []).forEach(s => sourcesEl.appendChild(sourceCard(s, fullSync)))
  ;(pdef.derived_sources || []).forEach(ds => derivedEl.appendChild(derivedSourceCard(ds, fullSync, collectAllSourceIdsScoped(card))))
  ;(pdef.steps || []).forEach(st => stepsEl.appendChild(stepCard(st.type, st, fullSync, collectAllSourceIdsScoped(card))))
  ;(pdef.mapping || []).forEach(m => mappingEl.appendChild(mapRow(m, fullSync, plId)))
  ;(pdef.layers && pdef.layers.length ? pdef.layers : [{ layer: '', crs: 'EPSG:25833' }]).forEach(ol => layersEl.appendChild(outputLayerCard(ol, fullSync)))

  refreshBaseOptionsScoped(card)

  // The header add buttons stay — they're reachable while the section is collapsed, and they
  // keep the six section headers uniform. But a new row appends to the bottom of a list that
  // can be several screens long, and that's exactly where you are when you want another one,
  // so each list also gets an add button where the row actually lands. Both delegate to the
  // single real handler rather than duplicating it.
  card.querySelector('.pl-add-step-bottom')?.addEventListener('click', e => {
    e.stopPropagation()
    ;(card.querySelector('.pl-add-step') as HTMLButtonElement | null)?.click()
  })
  card.querySelector('.pl-add-map-bottom')?.addEventListener('click', e => {
    e.stopPropagation()
    ;(card.querySelector('.pl-add-map') as HTMLButtonElement | null)?.click()
  })

  activateSection(restoreActiveSection())
  updateSummaries()
  // createIcons is called by the caller after the card is in the DOM
  return card
}

const KNOWN_SECTIONS = ['sources', 'derived_sources', 'steps', 'mapping', 'output']

// Sections are an exclusive tab bar — one visible at a time. (An earlier version kept them
// as independently-collapsible blocks specifically so you could see e.g. a source and the
// step consuming it simultaneously; switched to tabs on request, trading that away for a
// shorter card per section.)
function createSectionControls(card: HTMLElement) {
  // Which section is showing is a working-layout preference, not config — remember it so it
  // survives a reload and an undo (which rebuilds this DOM wholesale).
  const blockStateKey = () => `ducksoup.blocks.${qs<HTMLInputElement>('#cfg_name')?.value.trim() || 'default'}`

  const persistActiveSection = (sec: string) => {
    try { localStorage.setItem(blockStateKey(), sec) } catch { /* private mode */ }
  }

  const activateSection = (secName: string) => {
    card.querySelectorAll<HTMLButtonElement>('.pl-tab-btn').forEach(btn => {
      const active = btn.dataset['sec'] === secName
      btn.classList.toggle('active', active)
      btn.setAttribute('aria-selected', String(active))
      btn.tabIndex = active ? 0 : -1
    })
    card.querySelectorAll<HTMLElement>('.pl-panel').forEach(p => {
      p.classList.toggle('active', p.dataset['sec'] === secName)
    })
    persistActiveSection(secName)
  }

  const restoreActiveSection = (): string => {
    // Older builds stored this key as a JSON array of open sections, not a single id — fall
    // back to the default rather than "activating" that raw string and matching no tab.
    let stored: string | null = null
    try { stored = localStorage.getItem(blockStateKey()) } catch { /* private mode */ }
    return stored && KNOWN_SECTIONS.includes(stored) ? stored : 'sources'
  }

  return { activateSection, restoreActiveSection }
}

function wireSectionTabs(card: HTMLElement, activateSection: (sec: string) => void): void {
  card.querySelectorAll<HTMLButtonElement>('.pl-tab-btn').forEach(btn => {
    btn.addEventListener('click', () => activateSection(btn.dataset['sec'] ?? 'sources'))
  })
  // Roving tabindex: arrow keys move focus between tabs, matching the sidebar's own tab strip.
  card.querySelector<HTMLElement>('.pl-tabs')!.addEventListener('keydown', e => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    const tabs = [...card.querySelectorAll<HTMLButtonElement>('.pl-tab-btn')]
    const i = tabs.indexOf(document.activeElement as HTMLButtonElement)
    if (i < 0) return
    e.preventDefault()
    const next = tabs[(i + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length]
    next.focus()
    activateSection(next.dataset['sec'] ?? 'sources')
  })
}

type PanelEls = {
  sourcesEl: HTMLElement; derivedEl: HTMLElement; stepsEl: HTMLElement
  mappingEl: HTMLElement; layersEl: HTMLElement
}

/** The mutually-recursive sync/summary/auto-map closures this card's handlers all call. */
function createSyncHelpers(card: HTMLElement, plId: string, syncFn: () => void, els: PanelEls) {
  const { sourcesEl, derivedEl, stepsEl, mappingEl, layersEl } = els

  // Scoped sync: refresh base options + datalists, then call global sync
  const scopedSync = () => {
    refreshBaseOptionsScoped(card)
    updateDatalistsScoped(card)
    syncFn()
  }

  const mappedColumns = () => new Set([...mappingEl.querySelectorAll('.map-item')]
    .map(w => w.querySelector<HTMLInputElement>('[data-to]')?.value.trim() || '').filter(Boolean))

  // One click can append dozens of rows that would otherwise have to be deleted one at a
  // time, so it snapshots first and offers a single-action undo.
  const autoMapAll = () => {
    const mapped = mappedColumns()
    const unmapped = [...collectAvailableColumnsScoped(card)].filter(col => !mapped.has(col))
    if (unmapped.length === 0) return

    mutate('auto-map columns', {
      undoToast: `Mapped ${unmapped.length} column${unmapped.length !== 1 ? 's' : ''}`,
    })
    unmapped.forEach(col => mappingEl.appendChild(mapRow({ to: col, from: col }, fullSync, plId)))
    refreshIcons()
    fullSync()
  }

  const updateAutoMapBanner = () => {
    const bannerContainer = card.querySelector<HTMLElement>('.auto-map-banner-container')
    if (!bannerContainer) return

    const mapped = mappedColumns()
    const unmapped = [...collectAvailableColumnsScoped(card)].filter(c => !mapped.has(c))
    if (unmapped.length > 0) {
      bannerContainer.innerHTML = `
        <div class="auto-map-banner">
          <span>💡 <strong>${unmapped.length} schema columns</strong> are not mapped yet.</span>
          <button type="button" class="mini pl-banner-auto-map">Auto-map all</button>
        </div>`

      bannerContainer.querySelector('.pl-banner-auto-map')!.addEventListener('click', e => {
        e.stopPropagation()
        autoMapAll()
      })
    } else {
      bannerContainer.innerHTML = ''
    }
  }

  const updateSummaries = () => {
    const srcCount = sourcesEl.querySelectorAll('.card').length
    const derivedCount = derivedEl.querySelectorAll('.card').length
    const stepCount = stepsEl.querySelectorAll('.card').length
    const mapCount = mappingEl.querySelectorAll('.map-item').length
    const baseVal = card.querySelector<HTMLInputElement>('.pl-base')!.value
    const layerCards = [...layersEl.querySelectorAll<HTMLElement>('.card')]
    const layerNames = layerCards.map(c => c.querySelector<HTMLInputElement>('[data-k="layer"]')?.value.trim()).filter(Boolean)

    const setSummary = (sec: string, text: string) => {
      const el = card.querySelector<HTMLElement>(`.pl-tab-btn[data-sec="${sec}"] .pl-tab-summary`)
      if (el) el.textContent = text
    }
    const srcSummary = srcCount ? `${srcCount} source${srcCount !== 1 ? 's' : ''}` : ''
    setSummary('sources', baseVal ? `${srcSummary} · base: ${baseVal}` : srcSummary)
    setSummary('derived_sources', derivedCount ? `${derivedCount} derived` : '')
    setSummary('steps', stepCount ? `${stepCount} step${stepCount !== 1 ? 's' : ''}` : 'none')
    setSummary('mapping', mapCount ? `${mapCount} column${mapCount !== 1 ? 's' : ''}` : '')
    setSummary('output', layerNames.length ? layerNames.join(', ') : '')

    // Empty sections get a real empty state instead of a blank box.
    const setEmpty = (name: string, empty: boolean) => {
      const el = card.querySelector<HTMLElement>(`.section-empty-hint[data-empty="${name}"]`)
      if (el) el.hidden = !empty
    }
    setEmpty('derived_sources', derivedCount === 0)
    setEmpty('steps', stepCount === 0)
    setEmpty('mapping', mapCount === 0)

    updateAutoMapBanner()
  }

  const fullSync = () => { scopedSync(); updateSummaries() }

  return { scopedSync, autoMapAll, updateSummaries, fullSync }
}

/**
 * Drag-to-reorder for a list container. `draggingSel` matches the row being dragged;
 * `afterSel` is passed through to getDragAfterElement (mapping rows use its default).
 */
export function wireDragReorder(
  container: HTMLElement,
  draggingSel: string,
  afterSel: string | undefined,
  mutateLabel: string,
  syncFn: () => void,
): void {
  let snapshotTaken = false
  const clearMarkers = () => {
    container.querySelectorAll('.drop-target-above, .drop-target-below')
      .forEach(el => el.classList.remove('drop-target-above', 'drop-target-below'))
  }

  container.addEventListener('dragover', e => {
    e.preventDefault()
    const dragging = container.querySelector<HTMLElement>(draggingSel)
    if (!dragging) return
    if (!snapshotTaken) { mutate(mutateLabel); snapshotTaken = true }

    const after = afterSel
      ? getDragAfterElement(container, e.clientY, afterSel)
      : getDragAfterElement(container, e.clientY)
    // A visible insertion line — previously the only feedback was the dragged row fading.
    clearMarkers()
    if (after) after.classList.add('drop-target-above')
    else container.lastElementChild?.classList.add('drop-target-below')

    if (after === null) container.appendChild(dragging)
    else if (after !== dragging.nextElementSibling) container.insertBefore(dragging, after)
  })
  container.addEventListener('drop', () => {
    snapshotTaken = false
    clearMarkers()
    syncFn()
  })
}

// The only delete in the app that takes a whole subtree with it — sources, steps, mapping
// and layers all go at once — so this one gets a confirm rather than an undo toast.
function wireRemovePipeline(
  card: HTMLElement,
  els: Pick<PanelEls, 'sourcesEl' | 'stepsEl' | 'mappingEl'>,
  syncFn: () => void,
): void {
  card.querySelector('.pl-remove')!.addEventListener('click', e => {
    e.stopPropagation()
    const name = card.querySelector<HTMLInputElement>('.pl-name')?.value.trim() || 'this pipeline'
    const counts = [
      `${els.sourcesEl.querySelectorAll('.card').length} source(s)`,
      `${els.stepsEl.querySelectorAll('.card').length} step(s)`,
      `${els.mappingEl.querySelectorAll('.map-item').length} mapped column(s)`,
    ].join(', ')
    if (!window.confirm(`Remove "${name}"?\n\nThis also removes its ${counts}.`)) return
    mutate('remove pipeline', { undoToast: `Removed pipeline "${name}"` })
    card.remove(); syncFn()
  })
}

// ---- collect ----
export function collectPipelineDef(card: HTMLElement): PipelineDef {
  const name = card.querySelector<HTMLInputElement>('.pl-name')!.value.trim() || 'pipeline'
  const sources = [...card.querySelectorAll('.pl-sources > .card')].map(c => {
    const s: Partial<Source> = { id: val(c, 'id'), format: val(c, 'format') as Source['format'], uri: val(c, 'uri') }
    if (val(c, 'layer')) s.layer = val(c, 'layer')
    if (val(c, 'crs')) s.crs = val(c, 'crs')
    const headerRow = val(c, 'header_row')
    if (headerRow) s.header_row = headerRow === 'true'
    if (s.format === 'json' && val(c, 'records')) s.records = val(c, 'records')
    if (val(c, 'x_field')) s.x_field = val(c, 'x_field')
    if (val(c, 'y_field')) s.y_field = val(c, 'y_field')
    if (val(c, 'geom_field')) s.geom_field = val(c, 'geom_field')
    if (META.archive_formats.includes(s.format!) && val(c, 'member')) s.member = val(c, 'member')
    const mv = c.querySelector<HTMLInputElement>('[data-k="make_valid"]')
    if (mv && !mv.checked) s.make_valid = false
    const f2d = c.querySelector<HTMLInputElement>('[data-k="force_2d"]')
    if (f2d?.checked) s.force_2d = true
    const flat = c.querySelector<HTMLInputElement>('[data-k="flatten_nested"]')
    if (flat?.checked && s.format === 'geojson') s.flatten_nested = true
    const opt = c.querySelector<HTMLInputElement>('[data-k="optional"]')
    if (opt?.checked) s.optional = true
    const headers = readSourceHeaders(c)
    if (headers) s.headers = headers
    return s as Source
  }).filter(s => s.id && s.uri)

  const derived_sources = [...card.querySelectorAll('.pl-derived-sources > .card')].map(c => {
    const ds: Partial<DerivedSource> = { id: val(c, 'id'), from: val(c, 'from') }
    const where = val(c, 'where'); if (where) ds.where = where
    const buffer = val(c, 'buffer'); if (buffer) ds.buffer = parseFloat(buffer)
    const mv = c.querySelector<HTMLInputElement>('[data-k="make_valid"]')
    if (mv && !mv.checked) ds.make_valid = false
    const drop = splitList(val(c, 'drop'))
    if (drop.length) ds.drop = drop
    const cols = (c as HTMLElement & { _columns?: DerivedSource['columns'] })._columns
    if (cols?.length) ds.columns = cols
    return ds as DerivedSource
  }).filter(ds => ds.id && ds.from)

  const base = card.querySelector<HTMLInputElement>('.pl-base')!.value

  const steps = [...card.querySelectorAll<HTMLElement>('.pl-steps > .card')].map(c => {
    const t = c.dataset['type'] as Step['type']
    const st: Record<string, unknown> = { type: t }
    const branchVal = val(c, 'branch')
    if (branchVal) st['branch'] = branchVal
    if (['spatial_join', 'attribute_join', 'nearest_neighbor', 'clip', 'erase', 'intersect_overlay', 'line_overlay'].includes(t)) {
      st['source'] = val(c, 'source')
    }
    if (t === 'merge') {
      const multi = splitList(val(c, 'sources'))
      if (multi.length) st['sources'] = multi
      else st['source'] = val(c, 'source')
      const sf = val(c, 'source_field')
      if (sf) st['source_field'] = sf
    }
    if (['spatial_join', 'clip', 'erase'].includes(t)) {
      st['predicate'] = val(c, 'predicate') || 'intersects'
    }
    if (t === 'spatial_join') {
      st['match'] = val(c, 'match') || 'first'
      // Only written when it changes anything, so existing YAML round-trips unchanged.
      if (st['match'] === 'first' && val(c, 'on_multiple') === 'largest_overlap') st['on_multiple'] = 'largest_overlap'
    }
    if (t === 'filter') {
      st['where'] = val(c, 'where')
    }
    if (t === 'make_points') {
      st['x'] = val(c, 'x')
      st['y'] = val(c, 'y')
      st['crs'] = val(c, 'crs') || 'EPSG:4326'
    }
    if (t === 'http_lookup') {
      Object.assign(st, readHttpLookup(c))
    }
    if (KINDS_WITH_REJECTS.includes(t) && val(c, 'rejects')) {
      st['rejects'] = val(c, 'rejects')
    }
    if (t === 'snapshot') {
      st['id'] = val(c, 'id')
    }
    if (t === 'attribute_join') {
      st['left'] = val(c, 'left')
      st['right'] = val(c, 'right')
      // Only written when it changes anything, so existing YAML round-trips unchanged.
      if (val(c, 'match') === 'summarize') st['match'] = 'summarize'
    }
    if (t === 'nearest_neighbor') {
      const maxDist = val(c, 'max_distance')
      if (maxDist) st['max_distance'] = parseFloat(maxDist)
      const distField = val(c, 'distance_field').trim()
      if (distField) st['distance_field'] = distField
    }
    if (t === 'line_overlay') {
      const tol = parseFloat(val(c, 'tolerance'))
      if (tol > 0) st['tolerance'] = tol
    }
    if (t === 'buffer') {
      st['distance'] = parseFloat(val(c, 'distance')) || 0
    }
    if (t === 'dissolve' || t === 'combine_lines') {
      st['by'] = readByKeys(c)
      // Only written when there are any, so existing YAML round-trips unchanged.
      const aggregates = readAggregates(c)
      if (aggregates.length) st['aggregates'] = aggregates
    }
    if (t === 'combine_lines' && !c.querySelector<HTMLInputElement>('[data-k="preserve_direction"]')?.checked) {
      st['preserve_direction'] = false
    }
    // Ticked boxes only, so existing YAML round-trips unchanged.
    const ticked = (k: string) => !!c.querySelector<HTMLInputElement>(`[data-k="${k}"]`)?.checked
    if (t === 'simplify') {
      st['tolerance'] = parseFloat(val(c, 'tolerance')) || 0
      if (ticked('shared_boundaries')) {
        st['shared_boundaries'] = true
        if (ticked('keep_outer_boundary')) st['keep_outer_boundary'] = true
      }
    }
    if (t === 'snap_to_grid') {
      st['grid_size'] = parseFloat(val(c, 'grid_size')) || 0
    }
    if (t === 'clean_coverage') {
      for (const k of ['snap_distance', 'max_gap_width']) {
        const v = parseFloat(val(c, k))
        if (v > 0) st[k] = v
      }
    }
    if (t === 'split_lines') {
      if (val(c, 'source')) st['source'] = val(c, 'source')
      const tol = parseFloat(val(c, 'tolerance'))
      if (tol > 0) st['tolerance'] = tol
    }
    if (t === 'fill_holes' || t === 'eliminate_slivers') {
      const maxArea = parseFloat(val(c, 'max_area'))
      if (maxArea > 0) st['max_area'] = maxArea
    }
    if (t === 'eliminate_slivers') {
      const where = val(c, 'where').trim()
      if (where) st['where'] = where
      if (val(c, 'merge_into') === 'largest') st['merge_into'] = 'largest'
    }
    if (t === 'explode') {
      const partField = val(c, 'part_field').trim()
      if (partField) st['part_field'] = partField
    }
    if (t === 'remove_duplicates') {
      st['by'] = readDuplicateColumns(c)
      if (ticked('geometry')) st['geometry'] = true
    }
    if (t === 'attributes') {
      const { columns, drop } = readAttributes(c)
      st['columns'] = columns
      if (drop.length) st['drop'] = drop
    }
    if (['spatial_join', 'attribute_join', 'nearest_neighbor', 'intersect_overlay', 'line_overlay'].includes(t)) {
      // With match: summarize a field says how to combine the matches' values.
      const summarize = st['match'] === 'summarize'
      const f: Record<string, string | Omit<Aggregate, 'to'>> = {}
      c.querySelectorAll('[data-fields] .kv').forEach(r => {
        const o = r.querySelector<HTMLInputElement>('[data-fo]')!.value.trim()
        const col = r.querySelector<HTMLInputElement>('[data-fc]')!.value.trim()
        if (!o) return
        if (!summarize) { if (col) f[o] = col; return }
        const how = r.querySelector<HTMLSelectElement>('[data-fhow]')!.value
        const expr = r.querySelector<HTMLInputElement>('[data-fexpr]')!.value.trim()
        if (how === 'sql') { if (expr) f[o] = { expr } }
        else if (how === 'count') f[o] = { how: 'count' }
        else if (col) f[o] = { from: col, how: how as AggregateHow }
      })
      st['fields'] = f
    }
    return st as unknown as Step
  })

  const mapping = [...card.querySelectorAll('.pl-mapping > .map-item')]
    .map(w => (w as MapRowElement)._readMapping?.() ?? null)
    .filter((x): x is MapItem => x !== null)

  const layers = [...card.querySelectorAll<HTMLElement>('.pl-output-layers > .card')].map(c => {
    const ol: OutputLayer = {
      layer: (c.querySelector<HTMLInputElement>('[data-k="layer"]')?.value.trim() || 'output'),
      crs: (c.querySelector<HTMLInputElement>('[data-k="crs"]')?.value.trim() || 'EPSG:25833'),
    }
    const filterVal = c.querySelector<HTMLInputElement>('[data-k="filter"]')?.value.trim()
    if (filterVal) ol.filter = filterVal
    const layerMapping = readLayerMapping(c)
    if (layerMapping) ol.mapping = layerMapping
    return ol
  })
  const workingCrs = card.querySelector<HTMLInputElement>('.pl-working-crs')!.value.trim()

  return {
    name, sources, ...(derived_sources.length ? { derived_sources } : {}),
    base, steps, mapping, layers, ...(workingCrs ? { working_crs: workingCrs } : {}),
  }
}
