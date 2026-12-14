// The palette: start typing anywhere outside a field (or press Ctrl+K) and a search opens
// over everything you can add or reach (palette-entries.ts). ↑/↓ choose, Enter picks, Esc
// closes. Steps go after the step you're on (see stepTarget in lineage.ts); sources,
// columns and layers into the pipeline you last worked in.

import { esc } from './dom'
import { openOverlay, closeOverlay, overlayOpen } from './overlay'
import { renderIcons } from './icons'
import { isPaletteKey, rankEntries } from './gallery-search'
import { stepTarget } from './lineage'
import { paletteEntries, KIND_ORDER, type PaletteEntry } from './palette-entries'

const RECENT_KEY = 'ducksoup.paletteRecent'
// Whether typing a letter outside a field opens the palette ('0': no, only Ctrl+K and the
// top bar's search button do). A single-key shortcut must be possible to turn off: speech
// input and stray key presses set it off too.
const TYPING_KEY = 'ducksoup.paletteTyping'
const RECENT_MAX = 6
const MAX_ROWS = 60

let lastPipeline = 0

function typingOpens(): boolean {
  try { return localStorage.getItem(TYPING_KEY) !== '0' } catch { return true }
}

function readRecent(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]')
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch { return [] }
}

function remember(entry: PaletteEntry): void {
  if (entry.kind === 'go to') return // those name cards of this config only
  try {
    const recent = [entry.id, ...readRecent().filter(id => id !== entry.id)].slice(0, RECENT_MAX)
    localStorage.setItem(RECENT_KEY, JSON.stringify(recent))
  } catch { /* private mode */ }
}

function ensureModal(): HTMLElement {
  let modal = document.getElementById('paletteModal')
  if (modal) return modal
  modal = document.createElement('div')
  modal.id = 'paletteModal'
  modal.className = 'modal-overlay palette-overlay'
  modal.innerHTML = `
    <div class="modal-card palette-card" role="dialog" aria-label="Add or find">
      <div class="palette-search">
        <i data-lucide="search" style="width:14px;height:14px"></i>
        <input type="text" id="paletteInput" role="combobox" aria-expanded="true" aria-controls="paletteList"
          aria-autocomplete="list" placeholder="Find a step, source, column, card or action…" autocomplete="off" spellcheck="false">
      </div>
      <ul class="palette-list" id="paletteList" role="listbox" aria-label="Matches"></ul>
      <p class="palette-empty" hidden>Nothing matches. Try another word, or press Esc.</p>
      <div class="palette-foot">
        <span class="palette-where"></span>
        <span class="palette-keys"><kbd>↑</kbd><kbd>↓</kbd> choose · <kbd>Enter</kbd> pick · <kbd>Esc</kbd> close</span>
        <label class="palette-typing" title="Off: only Ctrl+K and the search button open this">
          <input type="checkbox" id="paletteTyping"> open by typing outside a field
        </label>
      </div>
    </div>`
  document.body.appendChild(modal)
  renderIcons(modal)
  modal.querySelector<HTMLInputElement>('#paletteTyping')!.addEventListener('change', e => {
    try { localStorage.setItem(TYPING_KEY, (e.target as HTMLInputElement).checked ? '1' : '0') } catch { /* private mode */ }
  })
  return modal
}

/** Opens the palette with `initial` already typed into it. */
export function openPalette(initial = ''): void {
  if (overlayOpen()) return
  const target = stepTarget(document.activeElement, lastPipeline)
  const entries = paletteEntries(target)
  const recent = readRecent()
  const modal = ensureModal()
  const list = modal.querySelector<HTMLElement>('.palette-list')!
  const empty = modal.querySelector<HTMLElement>('.palette-empty')!
  const plName = document.querySelectorAll<HTMLElement>('.pipeline-card')[target.pIdx]
    ?.querySelector<HTMLInputElement>('.pl-name')?.value.trim()
  modal.querySelector('.palette-where')!.textContent =
    `${plName ? `${plName} · ` : ''}a new step goes ${target.where}`

  // A fresh input each open, so the last open's handlers go with the old one.
  const old = modal.querySelector<HTMLInputElement>('#paletteInput')!
  const input = old.cloneNode(true) as HTMLInputElement
  old.replaceWith(input)
  input.value = initial
  modal.querySelector<HTMLInputElement>('#paletteTyping')!.checked = typingOpens()

  let shown: PaletteEntry[] = []
  let sel = 0
  let done = false

  const close = () => {
    modal.classList.remove('show')
    closeOverlay(modal)
  }
  const pick = (i: number) => {
    const entry = shown[i]
    if (!entry || done) return
    done = true
    remember(entry)
    close()
    // After the overlay has handed focus back to its opener, so what the entry opens keeps it.
    setTimeout(() => entry.run(), 0)
  }
  const select = (i: number) => {
    if (!shown.length) return
    sel = (i + shown.length) % shown.length
    list.querySelectorAll<HTMLElement>('.palette-row').forEach((r, j) => {
      const on = j === sel
      r.classList.toggle('is-selected', on)
      r.setAttribute('aria-selected', String(on))
      if (on) r.scrollIntoView({ block: 'nearest' })
    })
    input.setAttribute('aria-activedescendant', `palette-opt-${sel}`)
  }
  const render = () => {
    shown = rankEntries(entries, input.value, KIND_ORDER, recent).slice(0, MAX_ROWS)
    const recentIds = input.value.trim() ? new Set<string>() : new Set(recent)
    list.innerHTML = shown.map((e, i) => `
      <li class="palette-row" id="palette-opt-${i}" role="option" data-i="${i}" aria-selected="false">
        <span class="palette-icon"><i data-lucide="${esc(e.icon)}" style="width:14px;height:14px"></i></span>
        <span class="palette-text"><span class="palette-name">${esc(e.name)}</span><span class="palette-desc">${esc(e.desc)}</span></span>
        <span class="palette-kind" data-kind="${esc(e.kind)}">${recentIds.has(e.id) ? 'recent · ' : ''}${esc(e.kind)}</span>
      </li>`).join('')
    renderIcons(list)
    empty.hidden = shown.length > 0
    list.hidden = shown.length === 0
    sel = 0
    select(0)
  }

  input.addEventListener('input', render)
  input.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown') { e.preventDefault(); select(sel + 1) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); select(sel - 1) }
    else if (e.key === 'PageDown') { e.preventDefault(); select(Math.min(sel + 8, shown.length - 1)) }
    else if (e.key === 'PageUp') { e.preventDefault(); select(Math.max(sel - 8, 0)) }
    else if (e.key === 'Enter') { e.preventDefault(); pick(sel) }
  })
  list.onclick = e => {
    const row = (e.target as HTMLElement).closest<HTMLElement>('.palette-row')
    if (row) pick(Number(row.dataset['i']))
  }
  list.onmousemove = e => {
    const row = (e.target as HTMLElement).closest<HTMLElement>('.palette-row')
    if (row && Number(row.dataset['i']) !== sel) select(Number(row.dataset['i']))
  }
  modal.onclick = e => { if (e.target === modal) close() }

  render()
  modal.classList.add('show')
  openOverlay(modal, close)
  // Focus now, not on the overlay's next tick, so the keys typed right after the first one
  // land in the search too.
  input.focus()
  input.setSelectionRange(input.value.length, input.value.length)
}

/**
 * Opens the palette on typing a letter or digit outside a field (unless turned off in its
 * footer), on Ctrl/Cmd+K anywhere, or from the top bar's search button, and keeps track of the pipeline last worked in (where sources, columns and steps go).
 */
export function wirePalette(): void {
  const track = (e: Event) => {
    const t = e.target
    if (!(t instanceof Element)) return
    const card = t.closest('.pipeline-card')
    if (card) {
      lastPipeline = [...document.querySelectorAll('.pipeline-card')].indexOf(card)
      return
    }
    const row = t.closest<HTMLElement>('.lineage-row')
    if (row) lastPipeline = Number(row.dataset['pipelineIndex']) || 0
  }
  document.getElementById('paletteBtn')?.addEventListener('click', () => openPalette())
  document.addEventListener('focusin', track)
  document.addEventListener('pointerdown', track)

  document.addEventListener('keydown', e => {
    if (e.defaultPrevented || overlayOpen()) return
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
      e.preventDefault()
      openPalette()
      return
    }
    if (typingOpens() && isPaletteKey(e, e.target as HTMLElement | null)) {
      e.preventDefault()
      openPalette(e.key)
    }
  })
}
