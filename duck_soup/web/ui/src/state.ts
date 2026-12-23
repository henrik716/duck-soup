import type { CodeListDef, Config } from './types'

// ---- shared app state ----
// The editor's vocabulary, from /api/meta (filled in before any card is drawn).
/** Fills in a field the config left empty (a file's only layer, its CRS) without that counting
 *  as an unsaved change. main.ts, which keeps track of those, sets it. */
export const autoFill = { run: (fill: () => void): void => fill() }

export const META = {
  project: '',
  formats: [] as string[], predicates: [] as string[], funcs: [] as string[], step_types: [] as string[],
  tabular_geom_formats: [] as string[], header_row_formats: [] as string[], archive_formats: [] as string[],
  aggregate_hows: [] as string[], numeric_aggregate_hows: [] as string[],
  aggregate_sql: {} as Record<string, string>,
}
/** The open config's shared codelists (top-level `codelists:`). No card edits them: they're
 *  kept from load to save, and offered by name in the codelist panel. */
export const SHARED = { codelists: {} as Record<string, CodeListDef> }

/** `{ codelists }` to spread into a Config, when there are any. A throwaway preview Config
 *  needs them too, or a column using one by `ref` doesn't validate. */
export function sharedCodelists(): Pick<Config, 'codelists'> {
  return Object.keys(SHARED.codelists).length ? { codelists: SHARED.codelists } : {}
}

export const SOURCE_SCHEMAS: Record<string, { name: string; type: string }[]> = {}

// Map file extensions to format values
export const EXT_FORMAT: Record<string, string> = {
  gpkg: 'gpkg',
  geojson: 'geojson', json: 'geojson',
  gml: 'gml', xml: 'gml',
  gdb: 'fgdb',
  parquet: 'parquet',
  fgb: 'flatgeobuf',
  shp: 'shp',
  xlsx: 'xlsx', xls: 'xlsx',
  csv: 'csv',
}
