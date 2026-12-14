import { describe, it, expect } from 'vitest'
import { readsOverHttp, cleanHeaders } from './source-http'

describe('readsOverHttp', () => {
  it('is true for the service formats whatever the uri', () => {
    for (const f of ['wfs', 'arcgis_rest', 'oapif']) expect(readsOverHttp(f, '')).toBe(true)
  })
  it('is true for a file format with an http(s) uri', () => {
    expect(readsOverHttp('geojson', 'https://example.com/a.geojson')).toBe(true)
    expect(readsOverHttp('csv', ' HTTP://example.com/a.csv')).toBe(true)
  })
  it('is false for a local path', () => {
    expect(readsOverHttp('gpkg', 'data/places.gpkg')).toBe(false)
    expect(readsOverHttp('csv', '')).toBe(false)
  })
  it('is false for postgres and parquet', () => {
    expect(readsOverHttp('postgres', 'postgresql://u:p@h/db')).toBe(false)
    expect(readsOverHttp('parquet', 'https://example.com/a.parquet')).toBe(false)
  })
})

describe('cleanHeaders', () => {
  it('drops incomplete rows and trims', () => {
    expect(cleanHeaders([[' X-Key ', ' ${KEY} '], ['', 'v'], ['n', '']])).toEqual({ 'X-Key': '${KEY}' })
  })
  it('is undefined when nothing is left', () => {
    expect(cleanHeaders([['', '']])).toBeUndefined()
  })
})
