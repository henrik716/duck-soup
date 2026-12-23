import { describe, expect, it } from 'vitest'
import {
  allFolders, folderLabel, initiallyOpen, matchParts, parentFolders, splitName, treeRows, withRecent,
  type TreeRow,
} from './pipeline-tree'

const NAMES = [
  'zebra', 'Birds/Mallards', 'Birds/Eiders', 'Birds/Old/Dodos',
  'Rivers/Marshes', 'apple', 'Shores/FeedingSpots',
]

/** One line per row, indented: `+`/`-` a closed/open folder. */
const draw = (rows: TreeRow[]) => rows.map(r =>
  '  '.repeat(r.depth) + (r.kind === 'folder' ? `${r.open ? '-' : '+'} ${r.label} (${r.count})` : r.label))

describe('treeRows', () => {
  it('shows closed folders with their counts, then the pipelines beside them', () => {
    expect(draw(treeRows(NAMES, new Set()))).toEqual([
      '+ Birds (3)', '+ Rivers (1)', '+ Shores (1)', 'apple', 'zebra',
    ])
  })

  it('shows what is in an open folder, subfolders first', () => {
    expect(draw(treeRows(NAMES, new Set(['Birds'])))).toEqual([
      '- Birds (3)', '  + Old (1)', '  Eiders', '  Mallards',
      '+ Rivers (1)', '+ Shores (1)', 'apple', 'zebra',
    ])
  })

  it('keeps the full name, which is what gets loaded', () => {
    const rows = treeRows(NAMES, new Set(['Birds', 'Birds/Old']))
    expect(rows.filter(r => r.kind === 'pipeline').map(r => r.kind === 'pipeline' && r.name))
      .toContain('Birds/Old/Dodos')
  })

  it('searches every folder, open or not, and counts the matches', () => {
    expect(draw(treeRows(NAMES, new Set(), 'ar'))).toEqual([
      '- Birds (1)', '  Mallards', '- Rivers (1)', '  Marshes',
    ])
  })

  it('needs every word, in the folder or the name', () => {
    expect(draw(treeRows(NAMES, new Set(), 'birds ma'))).toEqual([
      '- Birds (1)', '  Mallards',
    ])
    expect(draw(treeRows(NAMES, new Set(), 'feeding spots'))).toEqual([
      '- Shores (1)', '  FeedingSpots',
    ])
    expect(treeRows(NAMES, new Set(), 'nothing')).toEqual([])
  })

  it("doesn't mix up folders that start the same", () => {
    expect(draw(treeRows(['a/x', 'ab/y'], new Set()))).toEqual(['+ a (1)', '+ ab (1)'])
  })
})

describe('initiallyOpen', () => {
  const many = Array.from({ length: 20 }, (_, i) => `f${i % 4}/p${i}`)

  it('opens every folder of a short list', () => {
    expect([...initiallyOpen(NAMES, '')].sort()).toEqual(allFolders(NAMES).sort())
  })

  it("opens only the open config's folder of a long one", () => {
    expect([...initiallyOpen(many, 'f1/p1')]).toEqual(['f1'])
    expect([...initiallyOpen(many, '')]).toEqual([])
    expect([...initiallyOpen(many, 'gone/p1')]).toEqual([])
  })

  it('opens the only folder there is', () => {
    expect([...initiallyOpen(many.map(n => n.replace(/^f\d/, 'f')), '')]).toEqual(['f'])
  })
})

describe('names and paths', () => {
  it('splits a name', () => {
    expect(splitName('a/b/c')).toEqual({ folder: 'a/b', label: 'c' })
    expect(splitName('c')).toEqual({ folder: '', label: 'c' })
    expect(parentFolders('a/b/c')).toEqual(['a', 'a/b'])
    expect(parentFolders('c')).toEqual([])
  })

  it('names a folder by its last part', () => {
    expect(folderLabel('C:/Users/me/duck-counts')).toBe('duck-counts')
    expect(folderLabel('/data/')).toBe('data')
    expect(folderLabel('D:/')).toBe('D:')
    expect(folderLabel('/')).toBe('/')
  })

  it('keeps recent folders newest first, without the project folder', () => {
    expect(withRecent(['a', 'b'], 'b')).toEqual(['b', 'a'])
    expect(withRecent(['a', 'b'], 'c', 2)).toEqual(['c', 'a'])
    expect(withRecent(['a'], '')).toEqual(['a'])
  })
})

describe('matchParts', () => {
  const marked = (label: string, q: string) => matchParts(label, q).map(p => (p.hit ? `[${p.text}]` : p.text)).join('')

  it('marks every word of the search, whatever its case', () => {
    expect(marked('FeedingSpots', 'feed spo')).toBe('[Feed]ing[Spo]ts')
    expect(marked('FeedingSpots', '')).toBe('FeedingSpots')
    expect(marked('a.b (c)', '. (')).toBe('a[.]b [(]c)')
  })
})
