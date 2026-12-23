// The header's "load" button and the panel it opens: the pipelines of the open folder as a tree
// with a search, and the folders to switch to. main.ts owns what's open (the folder, the
// config) and does the loading; this only shows it and reports the picks. The rows themselves
// come from pipeline-tree.ts.

import { esc, qs } from './dom'
import { openFileExplorer } from './file-explorer'
import { renderIcons } from './icons'
import { closeOverlay, openOverlay } from './overlay'
import {
  allFolders, folderLabel, initiallyOpen, matchParts, parentFolders, splitName, treeRows, type TreeRow,
} from './pipeline-tree'

export interface PickerState {
  /** The open folder: '' for the project's own pipelines/, else its absolute path. */
  folder: string
  /** Its absolute path either way. */
  path: string
  names: string[]
  /** The search for pipelines gave up early (a very large folder). */
  truncated: boolean
  /** The open config's name, '' for one that isn't saved. */
  current: string
  /** Folders opened before, newest first. */
  recent: string[]
  /** The project folder, which relative paths in a pipeline are read from. */
  project: string
}

export interface PickerActions {
  /** Load a pipeline. False when the user kept the open one after all. */
  load: (name: string) => boolean
  /** Switch folder; resolves to whether it did. */
  changeFolder: (folder: string) => Promise<boolean>
}

let state: PickerState = { folder: '', path: '', names: [], truncated: false, current: '', recent: [], project: '' }
let actions: PickerActions = { load: () => false, changeFolder: async () => false }
// Which folders are open in the tree, per pipeline folder, while the page is.
const openFolders = new Map<string, Set<string>>()
let rows: TreeRow[] = []
let active = -1

const ICON = (name: string, size = 14) => `<i data-lucide="${name}" style="width:${size}px;height:${size}px"></i>`
const panel = () => document.getElementById('pipelinePicker')
const button = () => qs<HTMLButtonElement>('#loadBtn')!
const searchInput = () => qs<HTMLInputElement>('#pickerSearch')!
const isShown = () => panel()?.hidden === false

function opened(): Set<string> {
  let set = openFolders.get(state.folder)
  if (!set) openFolders.set(state.folder, set = initiallyOpen(state.names, state.current))
  return set
}

export function initPicker(a: PickerActions): void {
  actions = a
  button().addEventListener('click', () => (isShown() ? closePicker() : openPicker()))
}

/** Show a changed folder, list or open config, in the button and the panel if it's open. */
export function updatePicker(next: Partial<PickerState>): void {
  const moved = next.current !== undefined && next.current !== state.current
  state = { ...state, ...next }
  // The config just opened or saved is in view the next time.
  if (moved && state.names.includes(state.current)) parentFolders(state.current).forEach(f => opened().add(f))
  renderButton()
  if (isShown()) render()
}

function renderButton(): void {
  const { folder, label } = splitName(state.current)
  const name = qs<HTMLElement>('#loadBtnName')!
  name.innerHTML = state.current
    ? `${folder ? `<span class="load-btn-folder">${esc(folder)}/</span>` : ''}<span class="load-btn-label">${esc(label)}</span>`
    : '<span class="load-btn-label load-btn-none">open a pipeline…</span>'
  button().title = state.current ? `${state.path}/${state.current}.yaml` : `Open a pipeline from ${state.path}`
}

function ensurePanel(): HTMLElement {
  const existing = panel()
  if (existing) return existing
  const el = document.createElement('div')
  el.id = 'pipelinePicker'
  el.className = 'picker'
  el.hidden = true
  el.setAttribute('role', 'dialog')
  el.setAttribute('aria-label', 'Open a pipeline')
  el.innerHTML = `
    <div class="picker-head">
      ${ICON('folder-open', 16)}
      <div class="picker-where"><strong id="pickerFolder"></strong><span id="pickerPath"></span></div>
      <button type="button" class="ghost mini" id="pickerChoose" title="Open the pipelines of another folder">change folder…</button>
    </div>
    <div class="picker-search">
      ${ICON('search', 13)}
      <input id="pickerSearch" type="text" role="combobox" aria-expanded="true" aria-controls="pickerTree"
        aria-label="Find a pipeline" placeholder="find a pipeline…" autocomplete="off" spellcheck="false">
      <span id="pickerCount"></span>
      <button type="button" class="picker-link" id="pickerToggleAll"></button>
    </div>
    <div class="picker-tree" id="pickerTree" role="tree" aria-label="Pipelines"></div>
    <div class="picker-foot" id="pickerFoot"></div>`
  document.body.appendChild(el)
  renderIcons(el)

  const input = searchInput()
  input.addEventListener('input', () => { active = -1; render() })
  input.addEventListener('keydown', onKey)
  qs('#pickerChoose')!.addEventListener('click', chooseFolder)
  qs('#pickerToggleAll')!.addEventListener('click', () => {
    const all = allFolders(state.names)
    openFolders.set(state.folder, new Set(all.every(f => opened().has(f)) ? [] : all))
    render()
    input.focus()
  })
  qs('#pickerTree')!.addEventListener('click', e => {
    const row = (e.target as HTMLElement).closest<HTMLElement>('.picker-row')
    if (row) activate(Number(row.dataset['i']))
  })
  qs('#pickerFoot')!.addEventListener('click', e => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-folder]')
    if (b) void switchFolder(b.dataset['folder'] ?? '')
  })
  return el
}

export function openPicker(): void {
  const el = ensurePanel()
  if (isShown()) return
  el.hidden = false
  place()
  button().setAttribute('aria-expanded', 'true')
  searchInput().value = ''
  active = -1
  render()
  openOverlay(el, closePicker)
  // After the overlay's own focus on the first button.
  setTimeout(() => {
    searchInput().focus()
    el.querySelector('.picker-row.is-current')?.scrollIntoView({ block: 'center' })
  }, 0)
  document.addEventListener('pointerdown', onOutside, true)
  window.addEventListener('resize', place)
}

export function closePicker(): void {
  const el = panel()
  if (!el || el.hidden) return
  el.hidden = true
  button().setAttribute('aria-expanded', 'false')
  document.removeEventListener('pointerdown', onOutside, true)
  window.removeEventListener('resize', place)
  closeOverlay(el)
}

function onOutside(e: Event): void {
  const t = e.target as Node
  if (!panel()?.contains(t) && !button().contains(t)) closePicker()
}

/** Below the button, inside the window. */
function place(): void {
  const el = panel()
  if (!el) return
  const r = button().getBoundingClientRect()
  const width = Math.min(420, window.innerWidth - 24)
  el.style.width = `${width}px`
  el.style.left = `${Math.max(12, Math.min(r.left, window.innerWidth - width - 12))}px`
  el.style.top = `${r.bottom + 6}px`
  el.style.maxHeight = `${Math.max(220, Math.min(620, window.innerHeight - r.bottom - 18))}px`
}

/** Pick a folder in the file browser, then come back here with its pipelines. */
export function chooseFolder(): void {
  closePicker()
  const picked = document.createElement('input')
  picked.value = state.path
  picked.addEventListener('input', () => { void switchFolder(picked.value) })
  openFileExplorer(picked, { mode: 'folder', exts: ['yaml'], title: 'choose a pipeline folder' })
}

async function switchFolder(folder: string): Promise<void> {
  if (!(await actions.changeFolder(folder))) return
  if (isShown()) {
    searchInput().value = ''
    active = -1
    render()
    searchInput().focus()
  } else openPicker()
}

// ---- rendering ----

function render(): void {
  const query = searchInput().value
  const tree = qs<HTMLElement>('#pickerTree')!
  rows = treeRows(state.names, opened(), query)
  // In a search, Enter opens the first match straight away.
  if (query.trim() && active < 0) active = rows.findIndex(r => r.kind === 'pipeline')
  if (active >= rows.length) active = rows.length - 1

  qs('#pickerFolder')!.textContent = state.folder ? folderLabel(state.path) : 'project pipelines'
  const path = qs<HTMLElement>('#pickerPath')!
  path.textContent = state.path
  path.title = state.path

  const folders = allFolders(state.names)
  const matches = rows.filter(r => r.kind === 'pipeline').length
  qs('#pickerCount')!.textContent = query.trim()
    ? `${matches} of ${state.names.length}`
    : `${state.names.length} pipeline${state.names.length === 1 ? '' : 's'}`
  const toggle = qs<HTMLElement>('#pickerToggleAll')!
  toggle.hidden = !folders.length || !!query.trim()
  toggle.textContent = folders.every(f => opened().has(f)) ? 'close all' : 'open all'

  tree.innerHTML = rows.map(rowHtml).join('') || emptyHtml(query.trim())
  if (state.truncated) {
    tree.insertAdjacentHTML('beforeend',
      '<p class="picker-note">This folder is very large, so the search for pipelines stopped early. Pick a folder further in.</p>')
  }
  renderFoot()
  renderIcons(panel()!)
  syncActive()
}

function rowHtml(r: TreeRow, i: number): string {
  const label = matchParts(r.label, searchInput().value)
    .map(p => (p.hit ? `<mark>${esc(p.text)}</mark>` : esc(p.text))).join('')
  const common = `id="picker-row-${i}" data-i="${i}" role="treeitem" aria-level="${r.depth + 1}" style="--depth:${r.depth}"`
  if (r.kind === 'folder') {
    return `<div class="picker-row is-folder" ${common} aria-expanded="${r.open}">
      ${ICON(r.open ? 'chevron-down' : 'chevron-right', 13)}${ICON(r.open ? 'folder-open' : 'folder')}
      <span class="picker-label">${label}</span><span class="picker-badge">${r.count}</span></div>`
  }
  const current = r.name === state.current
  return `<div class="picker-row${current ? ' is-current' : ''}" ${common} title="${esc(r.name)}"${current ? ' aria-current="true"' : ''}>
    ${ICON('file-code')}<span class="picker-label">${label}</span>${current ? '<span class="picker-badge">open</span>' : ''}</div>`
}

function emptyHtml(query: string): string {
  return query
    ? `<p class="picker-note">No pipeline here matches “${esc(query)}”.</p>`
    : '<p class="picker-note">No pipelines (.yaml files) in this folder yet. <strong>save</strong> puts them here.</p>'
}

function renderFoot(): void {
  const others = ['', ...state.recent].filter(f => f !== state.folder)
  const links = others.map(f => `
    <button type="button" class="picker-folder-link" data-folder="${esc(f)}" title="${esc(f || `${state.project}/pipelines`)}">
      ${ICON(f ? 'folder' : 'house', 13)}<span>${esc(f ? folderLabel(f) : 'project pipelines')}</span></button>`).join('')
  // Only worth saying for a folder elsewhere: that's where someone would expect otherwise.
  const note = state.folder
    ? `<p class="picker-note">Relative paths in these pipelines, like <code>data/…</code>, are read from the project folder, <code>${esc(state.project)}</code>.</p>`
    : ''
  const foot = qs<HTMLElement>('#pickerFoot')!
  foot.innerHTML = (links ? `<div class="picker-folders"><span class="picker-foot-label">other folders</span>${links}</div>` : '') + note
  foot.hidden = !foot.innerHTML
}

function syncActive(): void {
  const input = searchInput()
  input.removeAttribute('aria-activedescendant')
  document.querySelectorAll<HTMLElement>('#pickerTree .picker-row').forEach((el, i) => {
    el.classList.toggle('is-active', i === active)
    if (i === active) {
      input.setAttribute('aria-activedescendant', el.id)
      el.scrollIntoView({ block: 'nearest' })
    }
  })
}

// ---- picking ----

function setOpen(path: string, open: boolean): void {
  if (open) opened().add(path)
  else opened().delete(path)
  render()
}

function activate(i: number): void {
  const row = rows[i]
  if (!row) return
  active = i
  if (row.kind === 'folder') {
    if (!searchInput().value.trim()) setOpen(row.path, !row.open)
    searchInput().focus()
  } else if (actions.load(row.name)) closePicker()
}

function onKey(e: KeyboardEvent): void {
  const move = (to: number) => {
    e.preventDefault()
    if (!rows.length) return
    active = (to + rows.length) % rows.length
    syncActive()
  }
  const row = rows[active]
  const searching = !!searchInput().value.trim()
  switch (e.key) {
    case 'ArrowDown': move(active + 1); break
    case 'ArrowUp': move(active < 0 ? rows.length - 1 : active - 1); break
    case 'Enter': e.preventDefault(); activate(active); break
    // As in any tree: right opens a folder, left closes it or goes to the one it's in. In a
    // search the arrows move the text cursor.
    case 'ArrowRight':
      if (searching || row?.kind !== 'folder') break
      if (row.open) move(active + 1)
      else { e.preventDefault(); setOpen(row.path, true) }
      break
    case 'ArrowLeft': {
      if (searching || !row) break
      e.preventDefault()
      if (row.kind === 'folder' && row.open) { setOpen(row.path, false); break }
      const parent = splitName(row.kind === 'folder' ? row.path : row.name).folder
      const at = rows.findIndex(r => r.kind === 'folder' && r.path === parent)
      if (at >= 0) move(at)
      break
    }
  }
}
