import { describe, expect, it } from 'vitest'
import { derivedColumns, sourcesLabel, splitList, stepSources } from './step-sources'

describe('stepSources', () => {
  it('lists every source of a merge, from either field', () => {
    expect(stepSources({ type: 'merge', sources: ['b', 'c'] })).toEqual(['b', 'c'])
    expect(stepSources({ type: 'merge', source: 'b' })).toEqual(['b'])
    expect(stepSources({ type: 'merge', source: 'b', sources: [] })).toEqual(['b'])
    expect(stepSources({ type: 'merge', source: '' })).toEqual([])
  })
  it('gives the one source of another step, or none', () => {
    expect(stepSources({ type: 'clip', source: 'mask', predicate: 'intersects' })).toEqual(['mask'])
    expect(stepSources({ type: 'filter', where: 'a = 1' })).toEqual([])
  })
})

describe('splitList and sourcesLabel', () => {
  it('skips blanks', () => {
    expect(splitList(' b, ,c ,')).toEqual(['b', 'c'])
    expect(splitList('')).toEqual([])
  })
  it('counts more than two', () => {
    expect(sourcesLabel(['b', 'c'])).toBe('b, c')
    expect(sourcesLabel(['b', 'c', 'd'])).toBe('3 sources')
  })
})

describe('derivedColumns', () => {
  const from = [{ name: 'Name', type: 'VARCHAR' }, { name: 'bad', type: 'JSON' }]
  it('sets, overwrites and drops, in any case', () => {
    expect(derivedColumns(from, ['name', 'code'], ['BAD'])).toEqual([
      { name: 'name', type: '' }, { name: 'code', type: '' },
    ])
  })
  it('leaves a source without either as it is', () => {
    expect(derivedColumns(from, [], [])).toEqual(from)
  })
})
