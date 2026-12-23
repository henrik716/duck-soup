import { mkEl, wireCollapse } from '../dom'
import { wireCombos, comboField } from '../combo'
import { mutate } from '../history'
import { collectPipelineDef } from './pipeline-card'
import { attachLiveValidation, renderValidationMsg } from '../validation'
import type { Config, DerivedSource } from '../types'
import { renderIcons } from '../icons'
import { attachConditionBuilder } from '../condition-builder'
import { resolveSchemaScoped } from '../schema'

// ---- derived source card ----
// A filtered/buffered view of an existing source, registered under its own
// id so any step's `source:` can target it — the fork/transform/rejoin
// pattern (filter a subset of a source, buffer it, join it back into base).
export function derivedSourceCard(ds: Partial<DerivedSource> = {}, syncFn: () => void, sourceIds: string[] = []): HTMLElement {
  const c = mkEl('div', { className: 'card collapsed' })
  c.innerHTML = `
    <div class="item-head" style="cursor:pointer; user-select:none;">
      <span class="tag"><i data-lucide="git-branch" style="width:12px;height:12px;margin-right:2px"></i>derived</span>
      <span class="item-title" style="font-family:var(--mono); font-size:11px; font-weight:600; margin-left:8px; color:var(--ink);"></span>
      <span class="spacer"></span>
      <button class="mini danger ghost" data-del aria-label="Remove this derived source"><i data-lucide="trash-2" style="width:12px;height:12px"></i> remove</button>
      <i data-lucide="chevron-down" class="card-chevron" style="width:14px;height:14px;color:var(--muted);transition:transform 0.2s;margin-left:8px;"></i>
    </div>
    <div class="card-content" style="margin-top:12px;">
      <div class="row">
        <label class="field grow">id<input data-k="id" placeholder="ponds_buffered"></label>
        <label class="field grow">from${comboField('data-k="from"', ds.from ?? '', sourceIds)}</label>
      </div>
      <label class="field" style="margin-top:8px">where (optional: only the rows that match)
        <input data-k="where" placeholder="district_name = 'Old Puddleton'">
        <div class="expr-validation-msg" data-where-validation></div>
      </label>
      <div class="row" style="margin-top:8px">
        <label class="field grow">buffer distance (optional, working CRS units)<input data-k="buffer" type="number" step="any" placeholder="none"></label>
        <label class="field grow">drop columns (optional, comma-separated)<input data-k="drop" placeholder="col_a, col_b"></label>
        <label class="field-check"><input type="checkbox" data-k="make_valid" checked> repair invalid geometry</label>
      </div>
      <p class="hint" style="margin-top:8px">A filtered/buffered view of an existing source, usable anywhere a step needs a "source" — fork part of a source, transform it, then join it back into the base flow.</p>
    </div>`

  wireCombos(c)

  c.querySelector('[data-del]')!.addEventListener('click', (e) => {
    e.stopPropagation()
    const id = c.querySelector<HTMLInputElement>('[data-k="id"]')?.value.trim()
    mutate('remove derived source', { undoToast: `Removed derived source${id ? ` "${id}"` : ''}` })
    c.classList.add('slide-out')
    setTimeout(() => { c.remove(); syncFn() }, 250)
  })

  for (const [k, v] of Object.entries(ds)) {
    if (k === 'make_valid' || k === 'columns' || k === 'drop') continue
    const inp = c.querySelector<HTMLInputElement | HTMLSelectElement>(`[data-k="${k}"]`)
    if (inp && v != null) inp.value = String(v)
  }
  c.querySelector<HTMLInputElement>('[data-k="make_valid"]')!.checked = ds.make_valid !== false
  if (ds.drop?.length) {
    const dropInp = c.querySelector<HTMLInputElement>('[data-k="drop"]')
    if (dropInp) dropInp.value = ds.drop.join(', ')
  }
  // Preserve `columns` defined on derived sources so YAML configs round-trip cleanly.
  if (ds.columns?.length) (c as HTMLElement & { _columns?: DerivedSource['columns'] })._columns = ds.columns

  c.querySelectorAll('[data-k]').forEach(i => {
    i.addEventListener('input', syncFn)
    i.addEventListener('change', syncFn)
  })

  const idInp = c.querySelector<HTMLInputElement>('[data-k="id"]')!
  const fromInp = c.querySelector<HTMLInputElement>('[data-k="from"]')!

  // `where` runs over the `from` source's own columns, not the pipeline's base — a minimal
  // single-source throwaway config rather than the pipeline's real (and possibly unrelated)
  // base chain. Only resolves when `from` points at a real source; a `from` chained through
  // another derived source or snapshot is skipped rather than resolving the whole chain.
  const whereInp = c.querySelector<HTMLInputElement>('[data-k="where"]')!
  const whereMsg = c.querySelector<HTMLElement>('[data-where-validation]')!
  const whereValidation = attachLiveValidation({
    getValue: () => whereInp.value,
    buildPreviewConfig: (draft): Config | null => {
      const card = c.closest('.pipeline-card') as HTMLElement | null
      const fromId = fromInp.value.trim()
      if (!card || !fromId) return null
      const pdef = collectPipelineDef(card)
      const fromSource = pdef.sources.find(s => s.id === fromId)
      if (!fromSource) return null
      return {
        name: 'derived_where_preview',
        output: 'preview.gpkg',
        pipelines: [{
          name: 'p',
          sources: [fromSource],
          base: fromSource.id,
          steps: [],
          mapping: [{ to: '_check', expr: `CASE WHEN (${draft}) THEN 1 ELSE 0 END` }],
          layers: [{ layer: 'preview', crs: 'EPSG:25833' }],
        }],
      }
    },
    render: (state, message) => renderValidationMsg(whereMsg, state, message),
  })
  whereInp.addEventListener('input', () => whereValidation.schedule())
  whereInp.addEventListener('blur', () => whereValidation.runNow())
  // The `from` source's columns.
  attachConditionBuilder(whereInp, () => {
    const card = c.closest('.pipeline-card')
    const fromId = fromInp.value.trim()
    return card && fromId ? resolveSchemaScoped(card, fromId).map(col => ({ ...col, origin: fromId })) : []
  })

  const titleEl = c.querySelector<HTMLElement>('.item-title')!
  const updateTitle = () => {
    const id = idInp.value.trim()
    const from = fromInp.value.trim()
    titleEl.textContent = id ? `${id}${from ? ` ← ${from}` : ''}` : ''
  }
  idInp.addEventListener('input', updateTitle)
  fromInp.addEventListener('input', updateTitle)
  fromInp.addEventListener('change', updateTitle)
  updateTitle()

  wireCollapse(c, { headerSel: '.item-head', chevronSel: '.card-chevron', bodySel: '.card-content' })

  renderIcons(c)
  return c
}
