// Which sources are read over HTTP, and so can send request headers (config.Source.headers).
// Pure, so the source card and its test share it.

// Formats that always talk to a web service.
const SERVICE_FORMATS = ['wfs', 'arcgis_rest', 'oapif']
// Formats that never do, whatever their uri looks like.
const NEVER_HTTP_FORMATS = ['postgres', 'parquet']

/** True when this source is fetched over HTTP: a service format, or a file format whose uri
 *  is an http(s) URL. Postgres and Parquet never are. */
export function readsOverHttp(format: string, uri: string): boolean {
  if (SERVICE_FORMATS.includes(format)) return true
  if (NEVER_HTTP_FORMATS.includes(format)) return false
  return /^https?:\/\//i.test(uri.trim())
}

/** The non-empty header rows as {name: value}, or undefined when there are none. */
export function cleanHeaders(rows: Array<[string, string]>): Record<string, string> | undefined {
  const out: Record<string, string> = {}
  for (const [name, value] of rows) {
    const n = name.trim(), v = value.trim()
    if (n && v) out[n] = v
  }
  return Object.keys(out).length ? out : undefined
}
