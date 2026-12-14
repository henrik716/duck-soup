import { describe, expect, it } from 'vitest'
import { isPaletteKey, matchesQuery, normalize, rankEntries, scoreQuery, type RankedEntry } from './gallery-search'
import { STEP_GALLERY } from './step-gallery'

/** The step types the gallery shows for `query`, in gallery order. */
const found = (query: string): string[] =>
  STEP_GALLERY.flatMap(g => g.items.filter(it => matchesQuery(it, query, `${g.name} ${g.what}`)).map(it => it.type))

describe('normalize', () => {
  it('lower-cases, drops accents and turns punctuation into single spaces', () => {
    expect(normalize('  Erase / Difference ')).toBe('erase difference')
    expect(normalize('Généralisér_v.clean')).toBe('generaliser v clean')
  })
})

describe('matchesQuery', () => {
  it('matches everything for an empty query', () => {
    expect(found('').length).toBe(STEP_GALLERY.flatMap(g => g.items).length)
    expect(found('   ').length).toBe(found('').length)
  })

  it('finds a step by its name, type or description', () => {
    expect(found('simplify')).toContain('simplify')
    expect(found('remove_duplicates')).toEqual(['remove_duplicates'])
    expect(found('centimetres')).toEqual(['snap_to_grid'])
  })

  it('finds a step by an FME transformer or QGIS tool name, in any case', () => {
    expect(found('Deaggregator')).toEqual(['explode'])
    expect(found('linecombiner')).toEqual(['combine_lines'])
    expect(found('donuthole')).toEqual(['fill_holes'])
    expect(found('HTTPCaller')).toEqual(['http_lookup'])
    expect(found('delete duplicate geometries')).toEqual(['remove_duplicates'])
  })

  it('needs every word, each one anywhere', () => {
    expect(found('snap grid')).toEqual(['snap_to_grid'])
    expect(found('remove dup')).toEqual(['remove_duplicates'])
    expect(found('grid snap')).toEqual(['snap_to_grid'])
  })

  it('finds words written together', () => {
    expect(found('snapto')).toEqual(['snap_to_grid'])
    expect(found('multipart')).toContain('explode')
  })

  it('matches the group too', () => {
    expect(found('paddling')).toEqual(STEP_GALLERY[0]!.items.map(it => it.type))
  })

  it('finds nothing for a word no card has', () => {
    expect(found('zebra crossing')).toEqual([])
  })
})

describe('STEP_GALLERY', () => {
  it('has each step type once', () => {
    const types = STEP_GALLERY.flatMap(g => g.items.map(it => it.type))
    expect(new Set(types).size).toBe(types.length)
  })
})

// The palette's entries in miniature: every step, a few sources, a column and actions.
const KINDS = ['step', 'source', 'column', 'output', 'go to', 'action']
const ENTRIES: RankedEntry[] = [
  ...STEP_GALLERY.flatMap(g => g.items.map(it => ({ ...it, id: `step:${it.type}`, kind: 'step', group: `${g.name} ${g.what}` }))),
  { id: 'source:gpkg', kind: 'source', type: 'gpkg', name: 'GeoPackage source', desc: 'Add a GeoPackage source.', aliases: ['reader', 'file'] },
  { id: 'source:wfs', kind: 'source', type: 'wfs', name: 'WFS source', desc: 'Add a WFS source.', aliases: ['reader', 'service'] },
  { id: 'column:uuid', kind: 'column', type: 'uuid', name: 'uuid column', desc: 'Generates a unique UUIDv4 per row', aliases: ['function'] },
  { id: 'goto:0:step:0', kind: 'go to', type: '', name: 'step 1 · buffer', desc: 'step' },
  { id: 'goto:0:layer:buffer', kind: 'go to', type: '', name: 'buffer', desc: 'output layer' },
  { id: 'goto:0:source:districts', kind: 'go to', type: '', name: 'districts', desc: 'source' },
  { id: 'action:run', kind: 'action', type: '', name: 'Run', desc: 'Run the whole config.', aliases: ['execute'] },
  { id: 'action:tab:log-tab', kind: 'action', type: '', name: 'Run Logs tab', desc: 'Show the Run Logs tab.', aliases: ['show'] },
]
const ids = (query: string, recent: string[] = []) => rankEntries(ENTRIES, query, KINDS, recent).map(e => e.id)

describe('scoreQuery', () => {
  const buffer = STEP_GALLERY.flatMap(g => g.items).find(it => it.type === 'buffer')!
  it('is 0 for no match and 1 for an empty query', () => {
    expect(scoreQuery(buffer, 'zebra')).toBe(0)
    expect(scoreQuery(buffer, '')).toBe(1)
  })
  it('ranks the start of the name above an alias, above the description', () => {
    expect(scoreQuery(buffer, 'buf')).toBeGreaterThan(scoreQuery(buffer, 'bufferer'))
    expect(scoreQuery(buffer, 'grow')).toBeGreaterThan(scoreQuery(buffer, 'expand'))
  })
})

describe('rankEntries', () => {
  it('puts the closest name first', () => {
    expect(ids('buf')[0]).toBe('step:buffer')
    expect(ids('clip')[0]).toBe('step:clip')
    expect(ids('gpkg')[0]).toBe('source:gpkg')
    expect(ids('geopackage')[0]).toBe('source:gpkg')
    expect(ids('uuid')[0]).toBe('column:uuid')
  })
  it('finds steps by their other names', () => {
    expect(ids('deaggregator')[0]).toBe('step:explode')
    expect(ids('reader')).toEqual(['source:gpkg', 'source:wfs'])
  })
  it("puts adding a step above a card named after it (the tutorial's layers)", () => {
    expect(ids('buffer')[0]).toBe('step:buffer')
    expect(ids('buffer')).toContain('goto:0:layer:buffer')
  })
  it('puts a card first when nothing to add matches as well', () => {
    expect(ids('districts')[0]).toBe('goto:0:source:districts')
  })
  it('ranks an exact name above a longer one', () => {
    expect(ids('run').indexOf('action:run')).toBeLessThan(ids('run').indexOf('action:tab:log-tab'))
  })
  it("finds a config's own cards by typing, but leaves them out of the empty list", () => {
    expect(ids('step 1')).toContain('goto:0:step:0')
    expect(ids('')).not.toContain('goto:0:step:0')
  })
  it('lists recent picks first for an empty query, then by kind', () => {
    const list = ids('', ['action:run', 'source:wfs', 'gone:entry'])
    expect(list.slice(0, 2)).toEqual(['action:run', 'source:wfs'])
    expect(list[2]).toBe(`step:${STEP_GALLERY[0]!.items[0]!.type}`)
    expect(list.filter(id => id === 'action:run').length).toBe(1)
  })
})

describe('isPaletteKey', () => {
  const key = (k: string, mods: Partial<{ ctrlKey: boolean; metaKey: boolean; altKey: boolean }> = {}) =>
    ({ key: k, ctrlKey: false, metaKey: false, altKey: false, ...mods })
  const div = { tagName: 'DIV' }
  it('opens on a letter or digit outside a field', () => {
    for (const k of ['b', 'B', '7', 'ø', 'é']) expect(isPaletteKey(key(k), div)).toBe(true)
    expect(isPaletteKey(key('b'), null)).toBe(true)
  })
  it('leaves other keys and shortcuts alone', () => {
    for (const k of [' ', 'Enter', 'ArrowDown', 'Escape', 'Tab', '/', '+', '-']) expect(isPaletteKey(key(k), div)).toBe(false)
    expect(isPaletteKey(key('s', { ctrlKey: true }), div)).toBe(false)
    expect(isPaletteKey(key('k', { metaKey: true }), div)).toBe(false)
    expect(isPaletteKey(key('x', { altKey: true }), div)).toBe(false)
    expect(isPaletteKey({ ...key('a'), isComposing: true }, div)).toBe(false)
  })
  it('never takes a key typed into a field', () => {
    for (const tagName of ['INPUT', 'TEXTAREA', 'SELECT']) expect(isPaletteKey(key('a'), { tagName })).toBe(false)
    expect(isPaletteKey(key('a'), { tagName: 'DIV', isContentEditable: true })).toBe(false)
  })
})
