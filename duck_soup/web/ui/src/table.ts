import { qs, esc } from './dom'
import { showToast } from './toast'

// ---- table ----
let currentPreviewRows: Record<string, unknown>[] = []
let tableSortCol: string | null = null
let tableSortAsc = true
let tableSearchQuery = ''
let listenersInitialized = false
// Signature of the columns currently on screen, so a refresh that returns the same shape
// can keep the user's sort/filter instead of resetting it (see updateTable).
let currentColsKey = ''
// The preview limit the current rows were fetched under, so the count can say whether the
// result is truncated. The backend has no COUNT(*), so "1000 rows" is all we can know —
// but "1000 rows (limit reached)" at least tells the user not to trust it as a total.
let currentLimit = 0
// Rows are identified by their index in currentPreviewRows, the same index the map uses as
// the feature id, so a selection survives sorting and filtering the table.
let rowIndex = new Map<Record<string, unknown>, number>()
let selectedRow: number | null = null
let rowSelectListener: ((row: number | null) => void) | null = null
let rowHoverListener: ((row: number | null) => void) | null = null

const dataCols = (row: Record<string, unknown>): string[] =>
  Object.keys(row).filter(k => k !== '__geojson' && k !== 'geom')

function renderRowCount(shown: number): void {
  const el = qs<HTMLElement>('#tableRowCount')
  if (!el) return
  const total = currentPreviewRows.length
  if (total === 0) { el.textContent = ''; el.removeAttribute('title'); return }

  const truncated = currentLimit > 0 && total >= currentLimit
  const base = shown === total ? `${total} row${total !== 1 ? 's' : ''}` : `${shown} of ${total} rows`
  el.textContent = truncated ? `${base} · limit reached` : base
  el.classList.toggle('truncated', truncated)
  if (truncated) {
    el.title = `The preview stopped at the limit of ${currentLimit}. There are probably more features — raise the limit in the map toolbar, or use "in view" to narrow by map extent.`
  } else {
    el.removeAttribute('title')
  }
}

function getFilteredAndSortedRows(): Record<string, unknown>[] {
  let result = [...currentPreviewRows]
  if (tableSearchQuery) {
    result = result.filter(row => {
      return Object.entries(row)
        .filter(([k]) => k !== '__geojson' && k !== 'geom')
        .some(([, v]) => v !== null && v !== undefined && String(v).toLowerCase().includes(tableSearchQuery))
    })
  }
  if (tableSortCol) {
    const col = tableSortCol
    const asc = tableSortAsc
    result.sort((a, b) => {
      const valA = a[col]
      const valB = b[col]
      if (valA === null || valA === undefined) return asc ? 1 : -1
      if (valB === null || valB === undefined) return asc ? -1 : 1
      if (typeof valA === 'number' && typeof valB === 'number') {
        return asc ? valA - valB : valB - valA
      }
      const strA = String(valA).toLowerCase()
      const strB = String(valB).toLowerCase()
      if (strA < strB) return asc ? -1 : 1
      if (strA > strB) return asc ? 1 : -1
      return 0
    })
  }
  return result
}

function exportToCSV(rows: Record<string, unknown>[], filename = 'preview.csv'): void {
  if (!rows || !rows.length) return
  const cols = dataCols(rows[0])
  const header = cols.join(',')
  const body = rows.map(row =>
    cols.map(col => {
      const val = row[col] === null || row[col] === undefined ? '' : String(row[col])
      if (val.includes(',') || val.includes('"') || val.includes('\n')) {
        return `"${val.replace(/"/g, '""')}"`
      }
      return val
    }).join(',')
  ).join('\n')
  const blob = new Blob([header + '\n' + body], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.setAttribute('download', filename)
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
}

function renderTableFilteredSorted(): void {
  const container = qs<HTMLElement>('#preview-table-container')
  if (!container) return
  const filteredSortedRows = getFilteredAndSortedRows()
  renderRowCount(filteredSortedRows.length)
  if (filteredSortedRows.length === 0) {
    container.innerHTML = '<div style="color:var(--muted);font-size:12px;padding:12px;">No matching rows</div>'
    return
  }
  const cols = dataCols(currentPreviewRows[0])
  let html = `<table style="width:100%;border-collapse:collapse;font-family:var(--mono);font-size:11px;color:var(--ink);">`
  html += `<thead style="background:var(--panel2);border-bottom:1px solid var(--line);position:sticky;top:0;z-index:1;"><tr>`
  cols.forEach(c => {
    let indicator = ''
    let sortClass = 'sortable'
    if (tableSortCol === c) {
      indicator = tableSortAsc ? ' ▲' : ' ▼'
      sortClass += tableSortAsc ? ' sorted-asc' : ' sorted-desc'
    }
    const ariaSort = tableSortCol === c ? (tableSortAsc ? 'ascending' : 'descending') : 'none'
    html += `<th class="${sortClass}" data-col="${esc(c)}" tabindex="0" role="columnheader" aria-sort="${ariaSort}" ` +
            `title="Sort by ${esc(c)}" style="padding:10px 12px;text-align:left;border-right:1px solid var(--line);font-weight:600;">` +
            `${esc(c)}<span class="sort-indicator">${indicator}</span></th>`
  })
  html += `</tr></thead><tbody>`
  filteredSortedRows.forEach((row, i) => {
    const idx = rowIndex.get(row)
    html += `<tr class="preview-row${idx === selectedRow ? ' selected' : ''}" data-row="${idx}" tabindex="0" ` +
            `aria-selected="${idx === selectedRow}" ` +
            `style="border-bottom:1px solid var(--line);${i % 2 === 1 ? 'background:rgb(var(--hi-rgb) / 0.01);' : ''}">`
    cols.forEach(c => {
      const v = row[c] !== null && row[c] !== undefined ? row[c] : 'NULL'
      html += `<td style="padding:8px 12px;border-right:1px solid var(--line);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:200px;" title="${esc(v)}">${esc(v)}</td>`
    })
    html += `</tr>`
  })
  html += `</tbody></table>`
  container.innerHTML = html

  container.querySelectorAll<HTMLElement>('th.sortable').forEach(th => {
    const sort = () => {
      const col = th.getAttribute('data-col')
      if (!col) return
      if (tableSortCol === col) {
        tableSortAsc = !tableSortAsc
      } else {
        tableSortCol = col
        tableSortAsc = true
      }
      renderTableFilteredSorted()
      // The header row is rebuilt, so move focus back to the equivalent cell.
      container.querySelector<HTMLElement>(`th[data-col="${CSS.escape(col)}"]`)?.focus()
    }
    th.addEventListener('click', sort)
    th.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); sort() }
    })
  })
}

export function showTableError(message: string): void {
  const container = qs<HTMLElement>('#preview-table-container')
  if (!container) return
  currentPreviewRows = []
  currentColsKey = ''
  selectedRow = null
  renderRowCount(0)
  container.innerHTML = `<div style="color:var(--warn);font-size:12px;padding:12px;">Preview failed: ${
    message.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  }</div>`
}

/** A message in place of the rows (not an error), with an optional button under it. */
export function showTableNote(message: string, action?: { label: string; onClick: () => void }): void {
  const container = qs<HTMLElement>('#preview-table-container')
  if (!container) return
  currentPreviewRows = []
  currentColsKey = ''
  selectedRow = null
  renderRowCount(0)
  const note = document.createElement('div')
  note.className = 'table-note'
  const text = document.createElement('p')
  text.textContent = message
  note.append(text)
  if (action) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.textContent = action.label
    btn.addEventListener('click', action.onClick)
    note.append(btn)
  }
  container.replaceChildren(note)
}

export function updateTable(rows: Record<string, unknown>[], limit = 0): void {
  const container = qs<HTMLElement>('#preview-table-container')
  if (!container) return

  // Assign before the empty-state return: otherwise "export csv" after an empty preview
  // would silently export the *previous* result set.
  currentPreviewRows = rows ?? []
  currentLimit = limit
  rowIndex = new Map(currentPreviewRows.map((row, i) => [row, i]))
  // The map decides whether a refresh keeps the selection (see updateMap) and clears it
  // through selectTableRow(null) when it doesn't.
  if (selectedRow !== null && selectedRow >= currentPreviewRows.length) selectedRow = null

  if (currentPreviewRows.length === 0) {
    currentColsKey = ''
    renderRowCount(0)
    container.innerHTML = '<div style="color:var(--muted);font-size:12px;padding:12px;">No rows returned</div>'
    return
  }

  // The debounced sync → validate → runPreview chain fires after *any* keystroke anywhere
  // in the builder, so unconditionally resetting here threw away the user's sort and filter
  // constantly. Only reset when the shape of the data actually changed.
  const colsKey = dataCols(currentPreviewRows[0]).join(' ')
  if (colsKey !== currentColsKey) {
    currentColsKey = colsKey
    const searchInp = document.getElementById('tableSearch') as HTMLInputElement | null
    if (searchInp) {
      searchInp.value = ''
      tableSearchQuery = ''
    }
    tableSortCol = null
    tableSortAsc = true
  }

  if (!listenersInitialized) {
    const searchInp = document.getElementById('tableSearch') as HTMLInputElement | null
    if (searchInp) {
      searchInp.addEventListener('input', () => {
        tableSearchQuery = searchInp.value.trim().toLowerCase()
        renderTableFilteredSorted()
      })
    }
    const exportBtn = document.getElementById('tableExportBtn') as HTMLButtonElement | null
    if (exportBtn) {
      exportBtn.addEventListener('click', () => {
        const filtered = getFilteredAndSortedRows()
        exportToCSV(filtered, 'flow_preview_export.csv')
        showToast('CSV exported successfully', 'ok')
      })
    }
    wireRowSelection(container)
    listenersInitialized = true
  }

  renderTableFilteredSorted()
}

function rowOf(target: EventTarget | null): number | null {
  const tr = (target as HTMLElement | null)?.closest<HTMLElement>('tr.preview-row')
  const row = tr ? Number(tr.dataset['row']) : NaN
  return Number.isInteger(row) ? row : null
}

// Delegated on the container, which outlives every re-render of the table inside it.
function wireRowSelection(container: HTMLElement): void {
  const toggle = (row: number) => {
    const next = row === selectedRow ? null : row
    selectTableRow(next)
    rowSelectListener?.(next)
  }
  container.addEventListener('click', e => {
    const row = rowOf(e.target)
    if (row !== null) toggle(row)
  })
  container.addEventListener('keydown', e => {
    if (e.key !== 'Enter' && e.key !== ' ') return
    const row = rowOf(e.target)
    if (row === null || (e.target as HTMLElement).tagName !== 'TR') return
    e.preventDefault()
    toggle(row)
  })
  let hovered: number | null = null
  const hover = (row: number | null) => {
    if (row === hovered) return
    hovered = row
    rowHoverListener?.(row)
  }
  container.addEventListener('mouseover', e => hover(rowOf(e.target)))
  container.addEventListener('mouseleave', () => hover(null))
}

/** Fires `cb` with the row index when a row is clicked (null when its selection is toggled off). */
export function onRowSelect(cb: (row: number | null) => void): void {
  rowSelectListener = cb
}

/** Fires `cb` with the row index under the pointer, or null when it leaves the rows. */
export function onRowHover(cb: (row: number | null) => void): void {
  rowHoverListener = cb
}

/** Mark row `row` (an index into the preview rows) as selected, without firing onRowSelect.
 *  With `scroll`, scrolls it into view when it's shown (not filtered out). */
export function selectTableRow(row: number | null, opts?: { scroll?: boolean }): void {
  selectedRow = row
  const container = qs<HTMLElement>('#preview-table-container')
  if (!container) return
  container.querySelectorAll<HTMLElement>('tr.preview-row').forEach(tr => {
    const on = Number(tr.dataset['row']) === row
    tr.classList.toggle('selected', on)
    tr.setAttribute('aria-selected', String(on))
    if (on && opts?.scroll) tr.scrollIntoView({ block: 'nearest' })
  })
}
