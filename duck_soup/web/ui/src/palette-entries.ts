// What the palette (palette.ts) offers: steps, sources by format, mapping columns and
// functions, output layers, the cards already in the config, and the editor's actions.
// Built afresh each time the palette opens, from the DOM, META and the step gallery, so
// the cards to go to and the pipeline things are added to are always current.

import { META } from './state'
import { STEP_GALLERY } from './step-gallery'
import { addStepAt, getSourceIcon, type StepTarget } from './lineage'
import { openInFlowEditor } from './flow-editor'
import { FUNC_DESCRIPTIONS } from './cards/map-row'
import { chooseFolder } from './pipeline-picker'
import type { SearchableStep } from './gallery-search'
import type { MapItem, Source, Step } from './types'

export type PaletteKind = 'step' | 'source' | 'column' | 'output' | 'go to' | 'action'

/** The order kinds are listed in when their matches score the same. */
export const KIND_ORDER: PaletteKind[] = ['step', 'source', 'column', 'output', 'go to', 'action']

export interface PaletteEntry extends SearchableStep {
  /** Stable id, for remembering recent picks (`step:buffer`, `action:run`, …). */
  id: string
  kind: PaletteKind
  icon: string
  /** Extra text the search also looks in (a step's group), not shown. */
  group?: string
  run: () => void
}

interface PipelineCardEl extends HTMLElement {
  _activateSection?: (sec: string) => void
  _syncCollapse?: () => void
  _addSource?: (src?: Partial<Source>) => HTMLElement
  _addMapping?: (init?: Partial<MapItem>) => HTMLElement
}

// The formats' everyday names, for the search and the row. A format missing here (a new
// one in config.py) still gets a row, under its code.
const FORMAT_NAMES: Record<string, string> = {
  gpkg: 'GeoPackage', geojson: 'GeoJSON', gml: 'GML', fgdb: 'File Geodatabase', wfs: 'WFS',
  arcgis_rest: 'ArcGIS REST', oapif: 'OGC API - Features', parquet: 'Parquet / GeoParquet',
  flatgeobuf: 'FlatGeobuf', shp: 'Shapefile', xlsx: 'Excel', csv: 'CSV', json: 'JSON',
  postgres: 'PostgreSQL / PostGIS',
}
const SERVICE_FORMATS = new Set(['wfs', 'arcgis_rest', 'oapif', 'postgres'])

const plCards = () => [...document.querySelectorAll<PipelineCardEl>('.pipeline-card')]
const plName = (plCard: HTMLElement | undefined, i: number) =>
  plCard?.querySelector<HTMLInputElement>('.pl-name')?.value.trim() || `pipeline ${i + 1}`
const inputVal = (el: Element, sel: string) => el.querySelector<HTMLInputElement>(sel)?.value.trim() ?? ''

/** Opens `plCard` (if collapsed) on section `sec`. */
function reveal(plCard: PipelineCardEl, sec: string): void {
  plCard.classList.remove('collapsed')
  plCard._syncCollapse?.()
  plCard._activateSection?.(sec)
}

/** Clicks `sel` in `plCard`, then opens the card that click added last in `list`. */
function addAndOpen(plCard: PipelineCardEl, sel: string, list: string, sec: string, title: string): void {
  plCard.querySelector<HTMLButtonElement>(sel)?.click()
  const cards = plCard.querySelectorAll<HTMLElement>(list)
  const card = cards[cards.length - 1]
  if (card) setTimeout(() => openInFlowEditor(card, sec, title), 0)
}

export function paletteEntries(target: StepTarget): PaletteEntry[] {
  const cards = plCards()
  const plCard = cards[target.pIdx]
  const many = cards.length > 1
  const inPipeline = many ? ` to ${plName(plCard, target.pIdx)}` : ''
  const entries: PaletteEntry[] = []

  // ---- steps ----
  for (const g of STEP_GALLERY) {
    for (const it of g.items) {
      entries.push({
        id: `step:${it.type}`, kind: 'step', icon: it.icon, type: it.type, name: it.name, desc: it.desc,
        aliases: it.aliases, group: `${g.name} ${g.what}`,
        run: () => addStepAt(target.pIdx, target.index, it.type as Step['type'], target.branch),
      })
    }
  }

  if (plCard) {
    // ---- sources ----
    for (const f of META.formats) {
      const label = FORMAT_NAMES[f] ?? f
      entries.push({
        id: `source:${f}`, kind: 'source', icon: getSourceIcon(f).icon, type: f,
        name: `${label} source`, desc: `Add a ${label} source${inPipeline}.`,
        aliases: ['add source', 'read', 'reader', 'open', 'load', 'input', SERVICE_FORMATS.has(f) ? 'service' : 'file'],
        run: () => {
          const card = plCard._addSource?.({ format: f as Source['format'] })
          if (!card) return
          setTimeout(() => openInFlowEditor(card, 'sources', `source · new ${label}`), 0)
          // After the flow editor's own focus on the card (its next tick), like the template buttons.
          setTimeout(() => card.querySelector<HTMLInputElement>('[data-k="uri"]')?.focus(), 50)
        },
      })
    }
    entries.push({
      id: 'source:derived', kind: 'source', icon: 'git-branch', type: 'derived_source',
      name: 'Derived source', desc: `Add a filtered or buffered view of an existing source${inPipeline}.`,
      aliases: ['view', 'subset', 'fork'],
      run: () => addAndOpen(plCard, '.pl-add-derived', '.pl-derived-sources > .card', 'derived_sources', 'derived source · new'),
    })

    // ---- mapping ----
    entries.push({
      id: 'column:new', kind: 'column', icon: 'plus', type: 'mapping',
      name: 'Output column', desc: `Add a column to the mapping${inPipeline}.`,
      aliases: ['add column', 'field', 'attribute', 'mapping'],
      run: () => { reveal(plCard, 'mapping'); plCard._addMapping?.() },
    })
    entries.push({
      id: 'column:auto', kind: 'column', icon: 'sparkles', type: 'auto_map',
      name: 'Auto-map all columns', desc: 'Map every available column, as is.',
      aliases: ['automap', 'map all', 'all fields'],
      run: () => { reveal(plCard, 'mapping'); plCard.querySelector<HTMLButtonElement>('.pl-auto-map')?.click() },
    })
    for (const f of META.funcs) {
      entries.push({
        id: `column:${f}`, kind: 'column', icon: 'hash', type: f,
        name: `${f} column`, desc: FUNC_DESCRIPTIONS[f] ?? `A column from the ${f} function.`,
        aliases: ['function', 'func', 'add column', 'mapping'],
        // Named after the function to start with; the name is selected, to type over.
        run: () => { reveal(plCard, 'mapping'); plCard._addMapping?.({ to: f, func: f as MapItem['func'] }) },
      })
    }

    // ---- output ----
    entries.push({
      id: 'output:layer', kind: 'output', icon: 'layers', type: 'output_layer',
      name: 'Output layer', desc: `Add a layer to the output file${inPipeline}.`,
      aliases: ['add layer', 'writer', 'write', 'destination'],
      run: () => addAndOpen(plCard, '.pl-add-layer', '.pl-output-layers > .card', 'output', 'output layer · new'),
    })
  }

  // ---- go to ----
  cards.forEach((card, p) => {
    const where = many ? ` · ${plName(card, p)}` : ''
    const goto = (id: string, icon: string, name: string, desc: string, run: () => void) =>
      entries.push({ id: `goto:${p}:${id}`, kind: 'go to', icon, type: '', name, desc, run })

    card.querySelectorAll<HTMLElement>('.pl-sources > .card').forEach(c => {
      const id = inputVal(c, '[data-k="id"]')
      if (id) goto(`src:${id}`, getSourceIcon(inputVal(c, '[data-k="format"]')).icon, id, `source${where}`,
        () => openInFlowEditor(c, 'sources', `source · ${id}`))
    })
    card.querySelectorAll<HTMLElement>('.pl-derived-sources > .card').forEach(c => {
      const id = inputVal(c, '[data-k="id"]')
      if (id) goto(`derived:${id}`, 'git-branch', id, `derived source${where}`,
        () => openInFlowEditor(c, 'derived_sources', `derived source · ${id}`))
    })
    card.querySelectorAll<HTMLElement>('.pl-steps > .card').forEach((c, i) => {
      const type = (c.dataset['type'] ?? '').replace(/_/g, ' ')
      const title = c.querySelector('.item-title')?.textContent?.trim()
      goto(`step:${i}`, 'corner-down-right', `step ${i + 1} · ${type}`, `${title ? `${title} · ` : ''}step${where}`,
        () => openInFlowEditor(c, 'steps', `step ${i + 1} · ${type}`))
    })
    card.querySelectorAll<HTMLElement>('.pl-mapping > .map-item').forEach((row, i) => {
      const to = inputVal(row, '[data-to]')
      goto(`col:${i}`, 'columns-2', to || `column ${i + 1} (unnamed)`, `output column${where}`, () => {
        reveal(card, 'mapping')
        const inp = row.querySelector<HTMLInputElement>('[data-to]')
        row.scrollIntoView({ block: 'center' })
        setTimeout(() => inp?.focus(), 0)
      })
    })
    card.querySelectorAll<HTMLElement>('.pl-output-layers > .card').forEach((c, i) => {
      const name = inputVal(c, '[data-k="layer"]') || `layer ${i + 1}`
      goto(`layer:${i}`, 'layers', name, `output layer${where}`, () => openInFlowEditor(c, 'output', `output layer · ${name}`))
    })
  })

  // ---- actions ----
  const click = (sel: string) => () => document.querySelector<HTMLElement>(sel)?.click()
  const action = (id: string, icon: string, name: string, desc: string, aliases: string[], sel: string) =>
    entries.push({ id: `action:${id}`, kind: 'action', icon, type: '', name, desc, aliases, run: click(sel) })
  action('run', 'play', 'Run', 'Run the whole config and write the output file (Ctrl+Enter).', ['execute', 'go', 'write'], '#runBtn')
  action('validate', 'check-square', 'Validate', 'Check the config now (Ctrl+Shift+V).', ['check', 'problems'], '#validateBtn')
  action('save', 'save', 'Save', 'Save the config (Ctrl+S).', ['store'], '#saveBtn')
  action('open', 'folder-open', 'Open pipeline', 'Find a saved pipeline and open it.', ['load', 'config', 'file'], '#loadBtn')
  entries.push({
    id: 'action:folder', kind: 'action', icon: 'folder', type: '',
    name: 'Change pipeline folder', desc: 'Open the pipelines of another folder.',
    aliases: ['open folder', 'load', 'directory', 'switch'], run: chooseFolder,
  })
  action('new', 'plus-circle', 'New config', 'Start an empty config.', ['blank', 'reset', 'clear'], '#newBtn')
  action('import', 'file-code', 'Import YAML', 'Paste a pipeline YAML to import it.', ['paste', 'yaml'], '#pasteYamlBtn')
  action('export', 'download', 'Export Python script', 'Export as a standalone script, runnable without the editor.', ['py', 'python', 'export'], '#exportScriptBtn')
  action('pipeline', 'plus', 'New pipeline', 'Add another pipeline to this config.', ['add pipeline'], '#addPipeline')
  document.querySelectorAll<HTMLButtonElement>('.tab-btn').forEach(btn => {
    const clone = btn.cloneNode(true) as HTMLElement
    clone.querySelector('.tab-badge')?.remove()
    const label = clone.textContent?.trim() ?? ''
    if (!label) return
    entries.push({
      id: `action:tab:${btn.dataset['tab']}`, kind: 'action', icon: 'arrow-right', type: '',
      name: `${label} tab`, desc: `Show the ${label} tab.`, aliases: ['show', 'tab', 'view'],
      run: () => btn.click(),
    })
  })
  return entries
}
