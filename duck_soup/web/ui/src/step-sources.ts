import type { Step } from './types'

// Which sources a step reads. All but `merge` read one at most, in `source`; a merge can
// list several in `sources` instead.

/** A comma-separated field as a list, without blanks. */
export function splitList(text: string): string[] {
  return text.split(',').map(x => x.trim()).filter(Boolean)
}

/** The ids of the sources (or derived sources, or snapshots) `st` reads. */
export function stepSources(st: Step): string[] {
  if (st.type === 'merge' && st.sources?.length) return st.sources
  return 'source' in st && st.source ? [st.source] : []
}

/** Those ids in a few words, for a card's title or a node: all of them up to two, else how many. */
export function sourcesLabel(ids: string[]): string {
  return ids.length > 2 ? `${ids.length} sources` : ids.join(', ')
}

/** The columns of a derived source, from those of the source it's made from: `drop` goes
 *  after `columns`, as in the engine, and names match in any case. */
export function derivedColumns<T extends { name: string; type: string }>(
  from: T[], set: string[], drop: string[],
): { name: string; type: string }[] {
  const setKeys = new Set(set.map(n => n.toLowerCase()))
  const dropKeys = new Set(drop.map(n => n.toLowerCase()))
  return [
    ...from.filter(c => !setKeys.has(c.name.toLowerCase())),
    ...set.map(name => ({ name, type: '' })),
  ].filter(c => !dropKeys.has(c.name.toLowerCase()))
}
