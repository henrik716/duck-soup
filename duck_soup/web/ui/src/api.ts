import type {
  Config,
  CountsResponse,
  ExportScriptResponse,
  FilePlace,
  FileSearchResponse,
  FilesResponse,
  HttpSampleResponse,
  InspectFileResponse,
  InspectResponse,
  MetaResponse,
  ParseYamlResponse,
  PipelineListResponse,
  PipelineLoadResponse,
  PlanResponse,
  PreviewResponse,
  ProgressResponse,
  RunRecord,
  RunResponse,
  Source,
  ValidateResponse,
  VersionResponse,
} from './types'
import { sharedRequests } from './request-share'

const JSON_HEADERS = { 'content-type': 'application/json' }

/** The JSON body of an `{ ok, error }` endpoint, or an `{ ok: false, error }` saying what
 *  went wrong when the request itself failed — e.g. a 404 from a server started before the
 *  endpoint existed, which would otherwise surface as a bare "unknown error". */
async function okJson<T extends { ok: boolean; error?: string }>(r: Response, what: string): Promise<T> {
  if (r.ok) return r.json()
  let detail = r.statusText
  try {
    const body = await r.json()
    detail = typeof body.detail === 'string' ? body.detail : JSON.stringify(body.detail)
  } catch { /* not JSON */ }
  const hint = r.status === 404 ? ` — the server has no ${what}; restart it so it runs the current version` : ''
  return { ok: false, error: `${r.status} ${detail}${hint}` } as T
}

export async function fetchMeta(): Promise<MetaResponse> {
  return (await fetch('/api/meta')).json()
}

/** Null when the server predates /api/version (or the request failed): no badge then. */
export async function fetchVersion(): Promise<VersionResponse | null> {
  try {
    const r = await fetch('/api/version')
    return r.ok ? await r.json() : null
  } catch {
    return null
  }
}

/** `?folder=…` for a pipeline folder other than the project's own (''). */
const inFolder = (folder: string) => (folder ? `?folder=${encodeURIComponent(folder)}` : '')

/** Null when the folder isn't there. */
export async function fetchPipelineList(folder: string): Promise<PipelineListResponse | null> {
  const r = await fetch('/api/pipelines' + inFolder(folder))
  return r.ok ? r.json() : null
}

function encodePipelinePath(name: string): string {
  return name.split('/').map(encodeURIComponent).join('/')
}

export async function fetchPipeline(name: string, folder: string): Promise<PipelineLoadResponse> {
  const r = await fetch('/api/pipelines/' + encodePipelinePath(name) + inFolder(folder))
  if (!r.ok) {
    let detail = r.statusText
    try { detail = (await r.json()).detail ?? detail } catch { /* body wasn't JSON */ }
    throw new Error(`failed to load '${name}': ${detail}`)
  }
  return r.json()
}

export async function savePipeline(name: string, folder: string, config: Config): Promise<Response> {
  return fetch('/api/pipelines/' + encodePipelinePath(name) + inFolder(folder), {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ config }),
  })
}

export async function parseYaml(yamlText: string): Promise<ParseYamlResponse> {
  const r = await fetch('/api/parse_yaml', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ yaml: yamlText }),
  })
  return r.json()
}

export async function validateConfig(config: Config): Promise<ValidateResponse> {
  const r = await fetch('/api/validate', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ config }),
  })
  return r.json()
}

// Identifies this editor tab to the server, which drops a tab's previews once a newer one
// arrives instead of computing every one of them in turn (see _preview_ticket in app.py).
// crypto.randomUUID needs a secure context, which an editor opened over plain http on a
// LAN address isn't.
export function newClientId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`
}
const CLIENT_ID = newClientId()

export async function previewConfig(
  config: Config,
  pipeline_idx = 0,
  limit = 1000,
  preview_until_step?: number,
  bbox?: [number, number, number, number],
  rejects = false,
  /** Who's asking: previews from the same client replace each other (default: this tab's
   *  main preview). A live check passes its own, so it doesn't stop the main preview. */
  client = CLIENT_ID,
  /** Run the chain on the first `sample` base features only (a live check), rather than
   *  on all the data a dissolve or summarize step would otherwise read. */
  sample?: number,
  /** Output layer index or name to preview (default: 0). */
  layer?: number | string,
): Promise<PreviewResponse> {
  const r = await fetch('/api/preview', {
    method: 'POST',
    headers: JSON_HEADERS,
    // A live check (the one kind of preview with a `sample`) never sends an http_lookup
    // step's requests: it goes without responses that aren't cached yet.
    body: JSON.stringify({
      config, pipeline_idx, limit, preview_until_step, bbox, rejects, client, sample,
      ...(layer !== undefined ? { layer } : {}),
      cached_http: sample !== undefined,
    }),
  })
  return r.json()
}

/** How far this tab's preview and the run in progress are: DuckDB's percentage for the query
 *  each is running now (null: nothing to report yet). See /api/progress. */
export async function fetchProgress(): Promise<ProgressResponse> {
  const r = await fetch(`/api/progress?client=${encodeURIComponent(CLIENT_ID)}`)
  return r.json()
}

/** Stops this tab's preview; its /api/preview request then answers `stale: true`. */
export async function cancelPreview(): Promise<void> {
  await fetch('/api/preview/cancel', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ client: CLIENT_ID }),
  })
}

/** An http_lookup step's request for the first row reaching it, and its response. */
export async function httpSample(config: Config, pipeline_idx: number, step: number): Promise<HttpSampleResponse> {
  const r = await fetch('/api/http_sample', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ config, pipeline_idx, step }),
  })
  return okJson<HttpSampleResponse>(r, 'test request')
}

export async function fetchPlan(config: Config, pipeline_idx = 0): Promise<PlanResponse> {
  const r = await fetch('/api/plan', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ config, pipeline_idx }),
  })
  return okJson(r, '/api/plan')
}

/** `limit` null counts all the data; a number counts the first N base features. */
export async function fetchCounts(
  config: Config,
  pipeline_idx: number,
  limit: number | null,
  bbox?: [number, number, number, number],
): Promise<CountsResponse> {
  const r = await fetch('/api/counts', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ config, pipeline_idx, limit, bbox }),
  })
  return okJson(r, '/api/counts')
}

export async function fetchRuns(name: string, folder: string): Promise<RunRecord[]> {
  const r = await fetch('/api/runs/' + encodePipelinePath(name) + inFolder(folder))
  if (!r.ok) return []
  return (await r.json()).runs
}

export async function fetchRun(name: string, folder: string, id: string): Promise<RunRecord | null> {
  const r = await fetch(`/api/runs/${encodePipelinePath(name)}/${encodeURIComponent(id)}${inFolder(folder)}`)
  return r.ok ? r.json() : null
}

/** `name` and `folder` key the run history: the saved config's name, and the pipeline folder. */
// No timeout: a run takes as long as it takes, in its own engine process on the server
// (previews keep working meanwhile), and cancelRun stops it.
/** `reuseDownloads` (minutes): remote files downloaded at most that long ago are used as
 *  they are instead of being downloaded again. */
export async function runConfig(config: Config, name: string, folder: string, reuseDownloads?: number): Promise<RunResponse> {
  const r = await fetch('/api/run', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ config, name, folder, reuse_downloads: reuseDownloads ?? null }),
  })
  return r.json()
}

/** Stops the run in progress; its /api/run request then answers `cancelled: true`. */
export async function cancelRun(): Promise<void> {
  await fetch('/api/run/cancel', { method: 'POST' })
}

export async function exportScript(config: Config, name: string): Promise<ExportScriptResponse> {
  const r = await fetch('/api/export_script', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ config, name }),
  })
  return r.json()
}

// Cards with the same source definition (or file) share one inspect: see request-share.ts.
// An answer is kept for a few seconds, enough for a config's cards loading together.
const INSPECT_SHARE_MS = 10_000
const sharedInspects = sharedRequests<InspectResponse>(d => d.ok && !d.pending, INSPECT_SHARE_MS)
const sharedFileInspects = sharedRequests<InspectFileResponse>(d => d.ok && !d.pending, INSPECT_SHARE_MS)

// The inspects of the config on screen. Loading another config aborts the rest
// (abortInspects): left running, they held the browser's few connections to the server, and
// the server's engine worker, while the new config's preview waited behind them.
let inspects = new AbortController()

/** Abort every inspect in flight; the server skips the ones it hasn't started. Answers
 *  already in hand stay shared (an aborted request isn't kept, see request-share.ts). */
export function abortInspects(): void {
  inspects.abort()
  inspects = new AbortController()
}

export async function inspectSource(source: Source): Promise<InspectResponse> {
  const body = JSON.stringify({ source })
  return sharedInspects.get(body, async () => {
    const r = await fetch('/api/inspect', { method: 'POST', headers: JSON_HEADERS, body, signal: inspects.signal })
    return r.json()
  })
}

/** Forget the shared inspect answers, so the next inspects read the sources again: a file
 *  may have been replaced on disk. */
export function forgetInspects(): void {
  sharedInspects.clear()
  sharedFileInspects.clear()
}

/** Download a remote file source again; answers pending while it runs (like inspect). */
export async function refreshSource(source: Source): Promise<InspectResponse> {
  // The file is downloaded again: what was inspected before is out of date.
  forgetInspects()
  const r = await fetch('/api/refresh_source', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ source }),
  })
  return r.json()
}

export async function inspectFile(uri: string, format: string, headers?: Record<string, string>, member?: string): Promise<InspectFileResponse> {
  const body = JSON.stringify({ uri, format, ...(headers && Object.keys(headers).length ? { headers } : {}), ...(member ? { member } : {}) })
  return sharedFileInspects.get(body, async () => {
    const r = await fetch('/api/inspect_file', { method: 'POST', headers: JSON_HEADERS, body, signal: inspects.signal })
    return r.json()
  })
}

export async function fetchFiles(subpath: string): Promise<FilesResponse> {
  const r = await fetch(`/api/files?subpath=${encodeURIComponent(subpath)}`)
  if (!r.ok) {
    const detail = await r.json().then(b => b?.detail, () => null)
    throw new Error(typeof detail === 'string' ? detail : 'Failed to load directory')
  }
  return r.json()
}

export async function fetchFilePlaces(): Promise<FilePlace[]> {
  const r = await fetch('/api/files/places')
  if (!r.ok) return []
  return (await r.json()).places
}

export async function searchFiles(q: string, subpath: string, signal?: AbortSignal): Promise<FileSearchResponse> {
  const params = new URLSearchParams({ q, subpath })
  const r = await fetch(`/api/files/search?${params}`, { signal })
  if (!r.ok) throw new Error('Search failed')
  return r.json()
}

export async function uploadFile(file: File, relpath?: string): Promise<{ ok: boolean; path?: string; error?: string }> {
  const formData = new FormData()
  formData.append('file', file)
  if (relpath) formData.append('relpath', relpath)
  const r = await fetch('/api/upload', {
    method: 'POST',
    body: formData,
  })
  return r.json()
}
