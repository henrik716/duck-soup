// The pipelines of a folder as a tree: which rows the picker (pipeline-picker.ts) shows for
// the names the server lists ('Birds/Mallards'), which folders are open, and a search.
// No DOM, so it can be tested on its own.

export interface FolderRow {
  kind: 'folder'
  /** Its path below the pipeline folder: 'Birds', 'Birds/Old'. */
  path: string
  label: string
  depth: number
  /** Pipelines in it, subfolders included (only the ones that match, in a search). */
  count: number
  open: boolean
}

export interface PipelineRow {
  kind: 'pipeline'
  /** The name it's loaded and saved under: 'Birds/Mallards'. */
  name: string
  label: string
  depth: number
}

export type TreeRow = FolderRow | PipelineRow

/** Up to this many pipelines, every folder starts open: it all fits in the panel. */
const OPEN_ALL_MAX = 12

const compare = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true })

/** 'Birds/Old/Mallards' → folder 'Birds/Old', label 'Mallards'. */
export function splitName(name: string): { folder: string; label: string } {
  const i = name.lastIndexOf('/')
  return { folder: name.slice(0, Math.max(i, 0)), label: name.slice(i + 1) }
}

/** The folders a name is in, outermost first: 'a/b/c' → ['a', 'a/b']. */
export function parentFolders(name: string): string[] {
  const parts = name.split('/').slice(0, -1)
  return parts.map((_, i) => parts.slice(0, i + 1).join('/'))
}

/** Every folder that holds a pipeline, or a folder with one. */
export function allFolders(names: string[]): string[] {
  return [...new Set(names.flatMap(parentFolders))]
}

/** The folders to show open at first: all of a short list, else the open config's own. */
export function initiallyOpen(names: string[], current: string): Set<string> {
  const folders = allFolders(names)
  if (names.length <= OPEN_ALL_MAX || folders.length === 1) return new Set(folders)
  return new Set(names.includes(current) ? parentFolders(current) : [])
}

export function searchTerms(query: string): string[] {
  return query.toLowerCase().split(/[\s/]+/).filter(Boolean)
}

/** The rows to show, in order: a folder's subfolders, then its pipelines, by name. A search
 *  keeps the pipelines whose name (folder included) has every word, in opened folders. */
export function treeRows(names: string[], open: ReadonlySet<string>, query = ''): TreeRow[] {
  const terms = searchTerms(query)
  const shown = names.filter(n => terms.every(t => n.toLowerCase().includes(t)))
  const folders = allFolders(shown)
  const rows: TreeRow[] = []

  const add = (parent: string, depth: number) => {
    for (const path of folders.filter(f => splitName(f).folder === parent).sort(compare)) {
      const isOpen = terms.length > 0 || open.has(path)
      rows.push({
        kind: 'folder', path, label: splitName(path).label, depth,
        count: shown.filter(n => n.startsWith(path + '/')).length, open: isOpen,
      })
      if (isOpen) add(path, depth + 1)
    }
    for (const name of shown.filter(n => splitName(n).folder === parent).sort(compare)) {
      rows.push({ kind: 'pipeline', name, label: splitName(name).label, depth })
    }
  }
  add('', 0)
  return rows
}

/** `label` cut where the search words match, for highlighting. */
export function matchParts(label: string, query: string): { text: string; hit: boolean }[] {
  const terms = searchTerms(query).map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  if (!terms.length) return [{ text: label, hit: false }]
  // With a capturing group, split keeps the matches: they're the odd parts.
  return label.split(new RegExp(`(${terms.join('|')})`, 'gi'))
    .map((text, i) => ({ text, hit: i % 2 === 1 }))
    .filter(p => p.text)
}

/** The last part of a folder's path, for a short name: 'C:/x/duck-counts' → 'duck-counts'. */
export function folderLabel(path: string): string {
  return path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path
}

/** `folder` first, then the others, without repeats. */
export function withRecent(recent: string[], folder: string, max = 5): string[] {
  return folder ? [folder, ...recent.filter(f => f !== folder)].slice(0, max) : recent
}
