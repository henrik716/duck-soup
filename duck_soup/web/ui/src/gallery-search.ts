// The step gallery's search: which cards a query matches. Kept free of the DOM so it can be
// unit-tested; step-gallery.ts shows and hides the cards.

export interface SearchableStep {
  type: string
  name: string
  desc: string
  /** What the step is called elsewhere: FME transformers, QGIS tools, everyday words. */
  aliases?: string[]
}

/** Lower case, accents off, and anything but letters and digits as a single space. */
export function normalize(text: string): string {
  return text.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ').trim()
}

/** The text a card is found by: its name, step type, description, group and aliases. */
export function haystack(item: SearchableStep, group = ''): string {
  return normalize([item.name, item.type, item.desc, group, ...(item.aliases ?? [])].join(' '))
}

/**
 * Whether `item` matches `query`: every word of the query is found in the card's text,
 * also with the spaces taken out, so "snapto" finds Snap to Grid, "linecombiner"
 * LineCombiner and "remove dup" Remove Duplicates. An empty query matches everything.
 */
export function matchesQuery(item: SearchableStep, query: string, group = ''): boolean {
  const words = normalize(query).split(' ').filter(Boolean)
  if (!words.length) return true
  const text = haystack(item, group)
  const joined = text.replace(/ /g, '')
  return words.every(w => text.includes(w) || joined.includes(w))
}

/**
 * How well `item` matches `query`, for ordering the palette's results: 0 when it doesn't
 * match at all (same rule as matchesQuery), and higher the closer the query is to the
 * card's name. Per query word: the start of the name ranks above the start of a word in
 * it, above anywhere in the name, above an alias, above the rest (description, group).
 * An empty query scores 1 for everything.
 */
export function scoreQuery(item: SearchableStep, query: string, group = ''): number {
  const q = normalize(query)
  const words = q.split(' ').filter(Boolean)
  if (!words.length) return 1
  if (!matchesQuery(item, query, group)) return 0
  const name = normalize(item.name)
  const nameJoined = name.replace(/ /g, '')
  const aliases = (item.aliases ?? []).map(normalize)
  let score = 0
  for (const w of words) {
    if (nameJoined.startsWith(w)) score += 100
    else if (` ${name}`.includes(` ${w}`)) score += 60
    else if (nameJoined.includes(w)) score += 40
    else if (aliases.some(a => a.startsWith(w) || a.replace(/ /g, '').startsWith(w))) score += 30
    else if (aliases.some(a => a.replace(/ /g, '').includes(w))) score += 20
    else score += 5
  }
  score /= words.length
  if (q === name || q.replace(/ /g, '') === nameJoined) score += 50
  return score
}

/** The parts of a keydown that decide whether it opens the palette. */
export interface KeyLike {
  key: string
  ctrlKey: boolean
  metaKey: boolean
  altKey: boolean
  isComposing?: boolean
}

const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT'])

/**
 * Whether a keydown starts the palette by typing: a single letter or digit (Shift allowed),
 * no Ctrl/Meta/Alt, not mid-composition, and not in a field that takes text itself.
 */
export function isPaletteKey(e: KeyLike, target: { tagName: string; isContentEditable?: boolean } | null): boolean {
  if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return false
  if (!/^[\p{L}\p{N}]$/u.test(e.key)) return false
  return !(target && (EDITABLE_TAGS.has(target.tagName) || target.isContentEditable))
}

// How much a "go to" entry's score counts. The palette is for adding first: in a config whose
// pipelines, layers and steps are named after step types (the tutorial's), an exact match on a
// card's name otherwise outranked the step itself, and typing "buffer" + Enter opened the
// buffer layer instead of adding a buffer step. A card still comes first when nothing to add
// matches as well, as for a source's own id.
const GO_TO_WEIGHT = 0.6

/** What rankEntries needs of an entry, beyond what the search looks in. */
export interface RankedEntry extends SearchableStep {
  id: string
  kind: string
  /** Extra text the search also looks in (a step's group); the kind when missing. */
  group?: string
}

/**
 * The palette's entries for `query`, best first: by score ("go to" entries' weighed down by
 * GO_TO_WEIGHT), then by `kindOrder`, then in
 * the order given. An empty query lists the `recent` ids first, then everything but the
 * "go to" entries (a config's own cards are found by typing), kind by kind.
 */
export function rankEntries<T extends RankedEntry>(entries: T[], query: string, kindOrder: readonly string[], recent: string[] = []): T[] {
  const kindRank = (e: T) => kindOrder.indexOf(e.kind)
  if (!query.trim()) {
    const rec = recent.map(id => entries.find(e => e.id === id)).filter((e): e is T => !!e)
    const rest = entries.filter(e => !rec.includes(e) && e.kind !== 'go to')
      .map((e, i) => ({ e, i })).sort((a, b) => kindRank(a.e) - kindRank(b.e) || a.i - b.i).map(x => x.e)
    return [...rec, ...rest]
  }
  return entries
    .map((e, i) => ({ e, i, s: scoreQuery(e, query, e.group ?? e.kind) * (e.kind === 'go to' ? GO_TO_WEIGHT : 1) }))
    .filter(x => x.s > 0)
    .sort((a, b) => b.s - a.s || kindRank(a.e) - kindRank(b.e) || a.i - b.i)
    .map(x => x.e)
}
