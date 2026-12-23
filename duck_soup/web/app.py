"""Web backend for the Duck Soup pipeline editor.

Run: uvicorn duck_soup.web.app:app --reload
Then open http://127.0.0.1:8000
"""
from __future__ import annotations

import asyncio
import itertools
import os
import tempfile
import threading
import time
import traceback
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable
import shutil

import yaml
import anyio.from_thread
from fastapi import FastAPI, Form, HTTPException, Request, UploadFile, File
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from ..config import (
    AGGREGATE_HOWS,
    ARCHIVE_FORMATS,
    HEADER_ROW_FORMATS,
    JOIN_PREDICATES,
    MAP_FUNCS,
    NUMERIC_AGGREGATE_HOWS,
    SOURCE_FORMATS,
    STEP_TYPES,
    TABULAR_GEOM_FORMATS,
    Source,
    dump_config_yaml,
    load_config,
    load_config_dict,
)
from .. import history, http_lookup, version
from ..engine import plan_config_pipeline
from ..sources import (
    archive_layers,
    cached_read_note,
    download_info,
    download_remote_sources,
    extract_archive,
    fresh_downloads,
    fetch_remote_file,
    is_zipped_source,
    large_file_reader_note,
    latest_download,
    prepare_source,
    remote_file_name,
    should_download,
    list_arcgis_rest_layers,
    list_oapif_collections,
    list_wfs_layers,
    resolve_archive,
)
from ..steps import AGGREGATE_SQL
from ..worker import ENGINE, INSPECTOR, RUNNER, EngineCancelled, EngineCrashed, EngineSuperseded

ROOT = Path(os.environ.get("DUCK_SOUP_ROOT", Path.home() / "duck-soup")).resolve()
PIPELINE_DIR = ROOT / "pipelines"
STATIC_DIR = Path(__file__).resolve().parent / "static"
# Run history lives in <RUNS_ROOT>/runs/ (see history.py): the same place `duck-soup run`
# records scheduled runs when run from this project folder or with DUCK_SOUP_ROOT set.
RUNS_ROOT = ROOT

PIPELINE_DIR.mkdir(parents=True, exist_ok=True)
# Relative paths in a pipeline (source uris, codelist files, the output) resolve against the
# working folder, which the workers inherit (worker._context). Make that the project folder,
# whatever folder the server was started from: the configs saved there, and the paths the file
# browser hands out relative to ROOT, assume it.
os.chdir(ROOT)
print(f"Using {ROOT} for pipelines/data/output (override with DUCK_SOUP_ROOT)")

app = FastAPI(title="Duck Soup editor")


@app.get("/")
def index() -> FileResponse:
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/api/meta")
def meta() -> dict:
    """Vocabulary for the editor's dropdowns."""
    return {
        # Which project this is: the editor remembers the pipeline folder it had open per project.
        "project": ROOT.as_posix(),
        "formats": SOURCE_FORMATS,
        "predicates": JOIN_PREDICATES,
        "funcs": MAP_FUNCS,
        "aggregate_hows": AGGREGATE_HOWS,
        "numeric_aggregate_hows": NUMERIC_AGGREGATE_HOWS,
        # What each `how` compiles to ({col}: the quoted column), so the editor can turn one
        # into SQL to edit.
        "aggregate_sql": AGGREGATE_SQL,
        "step_types": STEP_TYPES,
        "tabular_geom_formats": list(TABULAR_GEOM_FORMATS),
        "header_row_formats": list(HEADER_ROW_FORMATS),
        "archive_formats": list(ARCHIVE_FORMATS),
    }


@app.get("/api/version")
def version_endpoint() -> dict:
    """The running version and the newest on PyPI (a plain `def`, so the PyPI request runs
    in the threadpool; the editor asks for it after it has loaded, never blocking on it)."""
    return version.version_info()


def _pipeline_folder(folder: str) -> Path:
    """The folder pipelines are opened from and saved in: PIPELINE_DIR for "", else one the
    user picked in the editor (absolute, or relative to ROOT like the file browser's paths)."""
    if not folder.strip():
        return PIPELINE_DIR.resolve()
    path = _resolve_browse_dir(folder.strip())
    if not path.is_dir():
        raise HTTPException(404, f"folder '{folder}' not found")
    return path


def _pipeline_path(name: str, folder: str = "") -> Path:
    """Resolve a pipeline name (optionally inside subfolders, e.g. 'Birds/Mallards')
    under the pipeline folder, refusing any path that escapes it."""
    clean = name.strip().strip("/\\")
    if not clean or any(part in ("", ".", "..") for part in clean.replace("\\", "/").split("/")):
        raise HTTPException(400, f"invalid pipeline name '{name}'")
    if clean.lower().endswith(".yaml"):
        clean = clean[:-5]
    root = _pipeline_folder(folder)
    target = (root / f"{clean}.yaml").resolve()
    if not target.is_relative_to(root):
        raise HTTPException(400, f"invalid pipeline name '{name}'")
    return target


def _pipeline_names(root: Path) -> tuple[list[str], bool]:
    """Every .yaml below `root`, as 'subfolder/name', and whether the search stopped early:
    the folder is the user's pick, so it may be a whole drive (bounded like search_files)."""
    deadline = time.monotonic() + 3.0
    names: list[str] = []
    queue, scanned = [root], 0
    while queue:
        if scanned >= 50_000 or time.monotonic() > deadline:
            return sorted(names), True
        try:
            with os.scandir(queue.pop(0)) as it:
                children = list(it)
        except OSError:
            continue
        scanned += len(children)
        for e in children:
            try:
                if e.is_dir(follow_symlinks=False):
                    if not e.name.startswith(".") and e.name not in _HIDDEN_DIRS:
                        queue.append(Path(e.path))
                elif e.name.endswith(".yaml") and e.is_file():
                    names.append(Path(e.path).relative_to(root).with_suffix("").as_posix())
            except OSError:
                continue
    return sorted(names), False


@app.get("/api/pipelines")
def list_pipelines(folder: str = "") -> dict:
    """The pipelines in a folder and its subfolders. `folder` comes back as the editor should
    remember it: "" for the project's own pipelines/, else the absolute path."""
    root = _pipeline_folder(folder)
    names, truncated = _pipeline_names(root)
    return {
        "folder": "" if root == PIPELINE_DIR.resolve() else root.as_posix(),
        "path": root.as_posix(),
        "names": names,
        "truncated": truncated,
    }


@app.get("/api/pipelines/{name:path}")
def get_pipeline(name: str, folder: str = "") -> dict:
    path = _pipeline_path(name, folder)
    if not path.exists():
        raise HTTPException(404, f"pipeline '{name}' not found")
    text = path.read_text(encoding="utf-8")
    try:
        cfg = load_config(path)
        config_dict = cfg.model_dump(by_alias=True, exclude_none=True)
        warning = None
    except Exception as e:
        # Saved YAML can go stale/invalid between edits (e.g. a mapping row left
        # mid-edit with no source picked yet). Load it raw so the editor can still
        # open it and let the user fix it there, instead of refusing to load at all.
        config_dict = yaml.safe_load(text) or {}
        warning = str(e)
    return {
        "name": name,
        "config": config_dict,
        "yaml": text,
        "warning": warning,
    }


class SaveRequest(BaseModel):
    config: dict


@app.post("/api/pipelines/{name:path}")
def save_pipeline(name: str, req: SaveRequest, folder: str = "") -> dict:
    path = _pipeline_path(name, folder)
    try:
        cfg = load_config_dict(req.config)
    except Exception as e:
        raise HTTPException(422, f"invalid config: {e}")
    text = dump_config_yaml(cfg)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")
    return {"ok": True, "yaml": text}


class InspectRequest(BaseModel):
    source: dict


class RefreshSourceRequest(BaseModel):
    source: dict


@app.post("/api/refresh_source")
def refresh_source(req: RefreshSourceRequest) -> dict:
    """Download a remote file source again (previews otherwise keep reusing its download, see
    sources.settings.REMOTE_CACHE_DIR). Runs in the background like any download: answers
    pending, and the editor re-inspects until it's done."""
    try:
        src = Source.model_validate(req.source)
    except Exception as e:
        return {"ok": False, "error": f"Invalid source config: {e}"}
    prog = prepare_source(src, refresh=True)
    if prog is None:
        return {"ok": True}  # not a downloaded source: nothing to refresh
    if prog["stage"] == "error":
        return {"ok": False, "error": prog["error"]}
    return {"ok": False, "pending": True, "progress": {**prog, "source": src.id}}


def _pending_response(sources: list[Source]) -> dict | None:
    """A response for when some of `sources` still need downloading / converting to Parquet
    (see sources.prepare_source): `{"ok": False, "pending": True, "progress": {...},
    "pending_sources": [...]}`, which the editor shows and then retries. `progress` is the
    first pending source's, `pending_sources` every one's (each with its `source` id). All of
    them are started, not just the first. None when all can be read right away."""
    pending = []
    for src in sources:
        prog = prepare_source(src)
        if prog is None:
            continue
        if prog["stage"] == "error":
            return {"ok": False, "error": f"source '{src.id}': {prog['error']}"}
        pending.append({**prog, "source": src.id})
    if not pending:
        return None
    return {"ok": False, "pending": True, "progress": pending[0], "pending_sources": pending}


def _http_waiting(client: str, signature: str) -> dict | None:
    """While the background job an earlier, identical request started is still fetching an
    http_lookup step's responses, its progress, in _pending_response's shape: the editor asks
    again every second or so, and the pipeline needn't be computed again each time."""
    prog = http_lookup.job_progress(client, signature)
    if prog is None:
        return None
    if prog["stage"] == "error":
        return {"ok": False, "error": prog["error"]}
    return {"ok": False, "pending": True, "progress": prog, "pending_sources": [prog]}


def _http_pending(result, client: str, signature: str) -> dict | None:
    """When the engine worker answered that an http_lookup step needs responses that aren't
    cached (worker._http_pending), start fetching them in the background and answer pending."""
    if not (isinstance(result, dict) and "http_pending" in result):
        return None
    need = result["http_pending"]
    prog = http_lookup.start_job(client, signature, need["job"], f"step {need['step']}")
    return {"ok": False, "pending": True, "progress": prog, "pending_sources": [prog]}


def _client_gone(request: Request) -> Callable[[], bool]:
    """An EngineWorker.call `stale` check for a sync endpoint: true once the client stopped waiting
    for the answer. Loading another config aborts the last one's inspects (abortInspects in
    api.ts), so the ones still queued for the worker are skipped instead of run."""
    def gone() -> bool:
        try:
            return anyio.from_thread.run(request.is_disconnected)
        except Exception:
            return False
    return gone


@app.post("/api/inspect")
def inspect_source(req: InspectRequest, request: Request) -> dict:
    try:
        src = Source.model_validate(req.source)
    except Exception as e:
        return {"ok": False, "error": f"Invalid source config: {e}"}

    pending = _pending_response([src])
    if pending:
        return pending
    try:
        found = INSPECTOR.call("inspect", req.source, stale=_client_gone(request))
    except EngineSuperseded:
        return {"ok": False, "stale": True, "error": "no longer needed"}
    except Exception as e:
        return {"ok": False, "error": str(e), "crashed": isinstance(e, EngineCrashed)}
    return {
        "ok": True, **found,
        "reader_note": large_file_reader_note(src) or cached_read_note(src),
        "download": download_info(src),
    }


class ParseYamlRequest(BaseModel):
    yaml: str


@app.post("/api/parse_yaml")
def parse_yaml(req: ParseYamlRequest) -> dict:
    """Paste-to-import: same parse/validate path `/api/pipelines/{name}` GET already
    uses for a file on disk, just against pasted text instead of a saved YAML file."""
    try:
        raw = yaml.safe_load(req.yaml)
    except yaml.YAMLError as e:
        return {"ok": False, "error": f"invalid YAML: {e}"}
    if not isinstance(raw, dict):
        return {"ok": False, "error": "YAML must decode to a mapping (a pipeline config)"}
    try:
        cfg = load_config_dict(raw)
    except Exception as e:
        return {"ok": False, "error": str(e)}
    return {"ok": True, "config": cfg.model_dump(by_alias=True, exclude_none=True)}


class ValidateRequest(BaseModel):
    config: dict


@app.post("/api/validate")
def validate(req: ValidateRequest) -> dict:
    try:
        cfg = load_config_dict(req.config)
        return {"ok": True, "yaml": dump_config_yaml(cfg)}
    except Exception as e:
        return {"ok": False, "error": str(e)}


class RunRequest(BaseModel):
    config: dict
    # The saved config's name, which keys its run history; defaults to the config's own name.
    name: str | None = None
    # The pipeline folder that config is in ("": the project's own), see _pipeline_folder.
    folder: str = ""
    # Minutes: a remote file downloaded at most this long ago is used as it is instead of
    # being downloaded again (the Run Logs tab's "reuse downloads"). None: always download.
    reuse_downloads: float | None = None


@app.post("/api/run")
async def run(req: RunRequest) -> dict:
    try:
        cfg = load_config_dict(req.config)
    except Exception as e:
        raise HTTPException(422, f"invalid config: {e}")

    log_lines: list[str] = []
    written: list[dict] = []
    started = datetime.now(timezone.utc)

    run_name, run_file = _run_key((req.name or "").strip() or cfg.name, req.folder)

    def record(**result) -> None:
        history.record_run(
            RUNS_ROOT, run_name, trigger="editor", file=run_file,
            started=started, finished=datetime.now(timezone.utc),
            layers=written, log=log_lines, yaml_text=dump_config_yaml(cfg), **result,
        )

    cancel = threading.Event()
    writing = threading.Event()  # the run itself has started: the output may be half-written

    def execute() -> dict:
        # Remote files are downloaded here rather than in the engine worker, so their progress
        # shows and a download the editor already has in progress is shared; the worker then
        # reads those files instead of fetching them again (see run_config).
        max_age = req.reuse_downloads * 60 if req.reuse_downloads else None
        with fresh_downloads(max_age=max_age) as done:
            download_remote_sources([s for p in cfg.pipelines for s in p.sources], log_lines.append)
        if cancel.is_set():
            raise EngineCancelled()
        writing.set()
        return RUNNER.call(
            "run", req.config, log=log_lines.append, downloads=done,
            reuse_downloads=req.reuse_downloads,
        )

    _ACTIVE_RUNS.add(cancel)
    try:
        job = asyncio.ensure_future(asyncio.to_thread(execute))
        # Cancelling during the downloads answers at once: they finish in the background (and
        # are kept for the next read), then execute() stops before the run itself starts.
        while not job.done():
            await asyncio.wait({job}, timeout=0.25)
            if cancel.is_set() and not job.done():
                job.add_done_callback(lambda j: j.exception())  # retrieved: not an unhandled error
                raise EngineCancelled()
        result = job.result()
        written.extend(result["layers"])
        record(ok=True, output=result["output"])
        return {
            "ok": True,
            "output": result["output"],
            "log": log_lines,
            "layers": written,
            "stdout": result["stdout"],
        }
    except Exception as e:
        written.extend(getattr(e, "partial", {}).get("layers", []))
        cancelled = isinstance(e, EngineCancelled)
        error = str(e)
        if cancelled and writing.is_set():
            error += " The output may be incomplete: layers already written are kept, the one being written may be cut short."

        record(ok=False, error=error)
        return {
            "ok": False,
            "error": error,
            "crashed": isinstance(e, EngineCrashed),
            "cancelled": cancelled,
            "log": log_lines,
            "layers": written,
            "trace": _trace(e),
        }
    finally:
        _ACTIVE_RUNS.discard(cancel)


# The cancel events of the runs in progress (or waiting for RUNNER), see /api/run/cancel.
_ACTIVE_RUNS: set[threading.Event] = set()


@app.post("/api/run/cancel")
def cancel_run() -> dict:
    """Cancel every run in progress: the one in the run worker is stopped (killing it), one
    still downloading its sources stops before it starts."""
    runs = list(_ACTIVE_RUNS)
    for event in runs:
        event.set()
    RUNNER.cancel()
    return {"ok": True, "cancelled": len(runs)}


def _trace(e: Exception) -> str | None:
    """The traceback to show for an engine error: the worker's own for a task that failed
    there, none for a crash (there's no Python stack to show), else this one."""
    if isinstance(e, (EngineCrashed, EngineCancelled)):
        return None
    return getattr(e, "trace", None) or traceback.format_exc()


def _run_key(name: str, folder: str) -> tuple[str, str | None]:
    """The name (and file) a config's runs are recorded under, see history.run_key."""
    try:
        return history.run_key(_pipeline_path(name, folder), PIPELINE_DIR)
    except HTTPException:  # not a name a file can have: an unsaved config's
        return name, None


@app.get("/api/runs/{name:path}")
def list_runs(name: str, limit: int = 50, folder: str = "") -> dict:
    """The newest runs of a config, newest first: editor runs and scheduled CLI runs. With a
    run's id after the name, that run's full record. (One route for both: the name can hold
    slashes itself, `Birds/Mallards`.)"""
    config, _, run_id = name.rpartition("/")
    if config and history.is_run_id(run_id):
        record = history.get_run(RUNS_ROOT, _run_key(config, folder)[0], run_id)
        if record is None:
            raise HTTPException(404, f"no run '{run_id}' for '{config}'")
        return record
    key, file = _run_key(name, folder)
    limit = max(1, min(limit, history.MAX_RUNS))
    return {"runs": history.list_runs(RUNS_ROOT, key, limit=limit, file=file)}


class ExportScriptRequest(BaseModel):
    config: dict
    name: str = "pipeline"


def _render_export_script(name: str, yaml_text: str) -> str:
    """A standalone .py file that runs `yaml_text` via duck_soup, no UI/server needed."""
    embedded = yaml_text.replace('"""', '\\"\\"\\"')
    return f'''#!/usr/bin/env python3
"""{name} — Duck Soup pipeline, exported as a standalone script.

Run with:
    pip install duck-soup-etl   # or: pip install -e . from a duck_soup checkout
    python {name}.py

Relative source/output paths in the pipeline are resolved against the current working
directory when this script runs (not against this file's location) — same as
`duck_soup.cli run`.
"""
from __future__ import annotations

import sys

import yaml
from duck_soup.config import load_config_dict
from duck_soup.engine import run_config

PIPELINE_YAML = """\\
{embedded}
"""


def main() -> int:
    cfg = load_config_dict(yaml.safe_load(PIPELINE_YAML))
    out_path = run_config(cfg, log=lambda m: print(f"  {{m}}", flush=True))
    print(f"\\nWrote {{out_path}}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
'''


@app.post("/api/export_script")
def export_script(req: ExportScriptRequest) -> dict:
    try:
        cfg = load_config_dict(req.config)
    except Exception as e:
        raise HTTPException(422, f"invalid config: {e}")
    yaml_text = dump_config_yaml(cfg)
    name = req.name.replace("\\", "/").rstrip("/").rpartition("/")[2] or "pipeline"
    script = _render_export_script(name, yaml_text)
    return {"ok": True, "script": script, "filename": f"{name}.py"}


class PreviewRequest(BaseModel):
    config: dict
    pipeline_idx: int = 0
    # Which output layer to preview (index or layer name; defaults to 0).
    layer: int | str = 0
    # No upper bound: the editor warns above 20 000 features that a big GeoJSON
    # payload may make the browser slow or unresponsive, but lets the user go ahead.
    limit: int = Field(default=1000, ge=1)
    preview_until_step: int | None = None
    # Optional WGS84 bbox (west, south, east, north) — e.g. the current map viewport —
    # to restrict the preview to, instead of an arbitrary first-N-rows slice.
    bbox: tuple[float, float, float, float] | None = None
    # With preview_until_step: show that step's rejects instead of the rows it passes on.
    rejects: bool = False
    # Run the chain on the first `sample` base features only (the editor's live checks):
    # see Engine.preview.
    sample: int | None = Field(default=None, ge=1)
    # Who's asking (an editor tab): a newer preview from the same client makes this one
    # pointless, so it's skipped or interrupted (see _preview_ticket).
    client: str | None = None
    # An http_lookup step uses only cached responses and never asks for more (the editor's
    # live checks); otherwise missing ones are fetched in the background (_http_pending).
    cached_http: bool = False


# The newest preview ticket per client (PreviewRequest.client). Editing a slow pipeline
# sends a preview per pause in typing; without this they'd all run, one after another, each
# for as long as the pipeline takes, long after the editor stopped wanting them.
_PREVIEW_TICKETS: dict[str, int] = {}
_PREVIEW_TICKETS_LOCK = threading.Lock()
_preview_counter = itertools.count(1)


def _preview_ticket(client: str | None) -> Callable[[], bool] | None:
    """Make this the client's newest preview, and stop the one it was running. Returns a
    check for whether this preview has itself been superseded since (None: no client)."""
    if not client:
        return None
    with _PREVIEW_TICKETS_LOCK:
        ticket = next(_preview_counter)
        _PREVIEW_TICKETS[client] = ticket
    ENGINE.interrupt(("preview", client))
    return lambda: _PREVIEW_TICKETS.get(client) != ticket


@app.post("/api/preview")
def preview(req: PreviewRequest) -> dict:
    try:
        cfg = load_config_dict(req.config)
    except Exception as e:
        raise HTTPException(422, f"invalid config: {e}")

    stale = _preview_ticket(req.client)
    pending = _pending_response(cfg.pipelines[min(req.pipeline_idx, len(cfg.pipelines) - 1)].sources)
    if pending:
        return pending
    http_client = f"preview:{req.client or ''}"
    signature = http_lookup.request_signature(req.model_dump(exclude={"client"}))
    pending = _http_waiting(http_client, signature)
    if pending:
        return pending
    try:
        rows = ENGINE.call(
            "preview", req.config, pipeline_idx=req.pipeline_idx, limit=req.limit,
            preview_until_step=req.preview_until_step, bbox=req.bbox, rejects=req.rejects,
            sample=req.sample, layer=req.layer, http="cached" if req.cached_http else "pending",
            tag=("preview", req.client) if req.client else None, stale=stale, urgent=True,
        )
        pending = _http_pending(rows, http_client, signature)
        if pending:
            return pending
        # Sanitize values to ensure JSON serializability (handles non-UTF-8 strings, bytes, etc.)
        safe_rows = []
        for row in rows:
            safe_row = {}
            for k, v in row.items():
                if isinstance(v, (bytes, bytearray, memoryview)):
                    safe_row[k] = v.hex() if isinstance(v, (bytes, bytearray)) else bytes(v).hex()
                elif isinstance(v, str):
                    safe_row[k] = v.encode("utf-8", errors="replace").decode("utf-8")
                else:
                    safe_row[k] = v
            safe_rows.append(safe_row)
        return {"ok": True, "rows": safe_rows}
    except Exception as e:
        if isinstance(e, EngineSuperseded):
            return {"ok": False, "stale": True, "error": str(e)}
        return {
            "ok": False,
            "error": str(e),
            "crashed": isinstance(e, EngineCrashed),
            "trace": _trace(e),
        }


class PreviewCancelRequest(BaseModel):
    client: str


@app.post("/api/preview/cancel")
def cancel_preview(req: PreviewCancelRequest) -> dict:
    """Stop the client's preview (the editor's Stop button on a slow one): a new ticket makes
    one still waiting for the worker stale, and the running one is interrupted. Either answers
    `stale: true`; the worker stays up."""
    _preview_ticket(req.client)
    return {"ok": True}


@app.get("/api/progress")
def progress(client: str | None = None) -> dict:
    """How far along the client's preview and the run in progress are, in percent of their
    current query (EngineWorker.progress); null where there's nothing to report. The editor
    polls this while a preview or run takes more than a moment."""
    return {
        "preview": ENGINE.progress(("preview", client)) if client else None,
        "run": RUNNER.progress(),
    }


class HttpSampleRequest(BaseModel):
    config: dict
    pipeline_idx: int = 0
    step: int = Field(ge=1)  # 1-based, like preview_until_step


# How much of a response body /api/http_sample sends back (characters).
_HTTP_SAMPLE_MAX = 200_000


@app.post("/api/http_sample")
def http_sample(req: HttpSampleRequest) -> dict:
    """An http_lookup step's request for the first row reaching it, and its response (from
    the cache, or requested now), so the editor can show the JSON to pick fields from."""
    try:
        cfg = load_config_dict(req.config)
        step = cfg.pipelines[req.pipeline_idx].steps[req.step - 1]
    except Exception as e:
        return {"ok": False, "error": str(e)}
    pending = _pending_response(cfg.pipelines[req.pipeline_idx].sources)
    if pending:
        return pending
    try:
        url = ENGINE.call("http_sample", req.config, pipeline_idx=req.pipeline_idx, step=req.step)
        if url is None:
            return {"ok": False, "error": "No row reaching this step makes a request (no rows, or a NULL in the URL)."}
        found, missing = http_lookup.lookup([url], step.headers, None, preview=True)
        if missing:
            http_lookup.fetch(http_lookup.job_spec(step, [url]))
            found, _ = http_lookup.lookup([url], step.headers, None, preview=True)
        status, body = found.get(url, (0, "no response"))
        return {"ok": True, "url": url, "status": status, "body": body[:_HTTP_SAMPLE_MAX],
                "truncated": len(body) > _HTTP_SAMPLE_MAX}
    except Exception as e:
        return {"ok": False, "error": str(e), "crashed": isinstance(e, EngineCrashed)}


class PlanRequest(BaseModel):
    config: dict
    pipeline_idx: int = 0


@app.post("/api/plan")
def plan(req: PlanRequest) -> dict:
    """The SQL behind each view of one pipeline, for the editor's SQL tab. Reads no data."""
    try:
        cfg = load_config_dict(req.config)
        return {"ok": True, "plan": plan_config_pipeline(cfg, pipeline_idx=req.pipeline_idx)}
    except Exception as e:
        return {"ok": False, "error": str(e)}


class CountsRequest(BaseModel):
    config: dict
    pipeline_idx: int = 0
    # Count over the first N base features only; None counts all the data (about a run's cost).
    limit: int | None = Field(default=1000, ge=1, le=1_000_000)
    bbox: tuple[float, float, float, float] | None = None


@app.post("/api/counts")
def counts(req: CountsRequest) -> dict:
    """Row counts after each step of one pipeline, for the lineage diagram's connections."""
    try:
        cfg = load_config_dict(req.config)
    except Exception as e:
        raise HTTPException(422, f"invalid config: {e}")
    pending = _pending_response(cfg.pipelines[min(req.pipeline_idx, len(cfg.pipelines) - 1)].sources)
    if pending:
        return pending
    signature = http_lookup.request_signature(req.model_dump())
    pending = _http_waiting("counts", signature)
    if pending:
        return pending
    try:
        result = ENGINE.call(
            "counts", req.config, pipeline_idx=req.pipeline_idx, limit=req.limit, bbox=req.bbox,
            http="pending",
        )
        return _http_pending(result, "counts", signature) or {"ok": True, **result}
    except Exception as e:
        return {"ok": False, "error": str(e), "crashed": isinstance(e, EngineCrashed)}


# ---- file browser ----
# Paths inside ROOT are reported relative to it (so pipelines stay portable); anything
# outside is reported absolute. All paths use forward slashes.
_HIDDEN_DIRS = {".git", ".venv", "__pycache__", ".gemini", ".idea", ".vscode", "node_modules"}


def _display_path(p: Path) -> str:
    if p.is_relative_to(ROOT):
        rel = str(p.relative_to(ROOT)).replace("\\", "/")
        return "" if rel == "." else rel
    return str(p).replace("\\", "/")


def _resolve_browse_dir(subpath: str) -> Path:
    if not subpath:
        return ROOT
    p = Path(subpath)
    return (p if p.is_absolute() else ROOT / subpath).resolve()


def _file_entry(p: Path, is_dir: bool | None = None) -> dict:
    if is_dir is None:
        is_dir = p.is_dir()
    size = modified = None
    try:
        st = p.stat()
        modified = st.st_mtime
        if not is_dir:
            size = st.st_size
    except OSError:
        pass
    return {"name": p.name, "path": _display_path(p), "is_dir": is_dir, "size": size, "modified": modified}


def _crumbs(target: Path) -> list[dict]:
    # Breadcrumb trail: inside ROOT it starts at ROOT itself; outside, at the filesystem anchor.
    chain = []
    for d in [target, *target.parents]:
        chain.append(d)
        if d == ROOT:
            break
    out = []
    for d in reversed(chain):
        name = d.name or str(d).replace("\\", "/").rstrip("/") or "/"
        out.append({"name": name, "path": _display_path(d)})
    return out


@app.get("/api/files")
def list_files(subpath: str = "") -> dict:
    target_dir = _resolve_browse_dir(subpath)
    if not target_dir.exists() or not target_dir.is_dir():
        raise HTTPException(404, "Directory not found")
    entries = []
    try:
        for p in target_dir.iterdir():
            if p.name in _HIDDEN_DIRS:
                continue
            try:
                is_dir = p.is_dir()
            except OSError:
                continue
            entries.append(_file_entry(p, is_dir))
    except PermissionError:
        raise HTTPException(403, "Permission denied")
    except Exception as e:
        raise HTTPException(500, str(e))
    entries.sort(key=lambda x: (not x["is_dir"], x["name"].lower()))

    parent_dir = target_dir.parent
    parent = None if parent_dir == target_dir else _display_path(parent_dir)  # None at e.g. C:\
    return {
        "current": _display_path(target_dir),
        "parent": parent,
        "crumbs": _crumbs(target_dir),
        "entries": entries,
    }


@app.get("/api/files/places")
def file_places() -> dict:
    """Quick-access sidebar: the project folder and its usual subfolders, home, and drives."""
    places = [{"name": ROOT.name or str(ROOT), "path": "", "kind": "project"}]
    for sub in ("data", "pipelines", "output"):
        if (ROOT / sub).is_dir():
            places.append({"name": sub, "path": sub, "kind": sub})
    home = Path.home()
    if home != ROOT:
        places.append({"name": "home", "path": _display_path(home), "kind": "home"})
    if os.name == "nt":
        drives = [f"{c}:/" for c in "ABCDEFGHIJKLMNOPQRSTUVWXYZ" if os.path.exists(f"{c}:\\")]
    else:
        drives = ["/"]
    places += [{"name": d.rstrip("/") or "/", "path": d, "kind": "drive"} for d in drives]
    return {"places": places}


@app.get("/api/files/search")
def search_files(q: str, subpath: str = "", limit: int = 200) -> dict:
    """Case-insensitive name search below `subpath`, breadth-first so nearby matches come
    first. Bounded by entry count and time, so searching from e.g. a drive root returns
    partial results (`truncated`) instead of hanging."""
    needle = q.strip().lower()
    root = _resolve_browse_dir(subpath)
    if not needle or not root.is_dir():
        return {"results": [], "truncated": False}
    deadline = time.monotonic() + 3.0
    scanned, max_scan = 0, 50_000
    results: list[dict] = []
    queue = [root]
    truncated = False
    while queue:
        d = queue.pop(0)
        try:
            with os.scandir(d) as it:
                children = sorted(it, key=lambda e: e.name.lower())
        except OSError:
            continue
        for e in children:
            if e.name in _HIDDEN_DIRS:
                continue
            scanned += 1
            try:
                is_dir = e.is_dir()
            except OSError:
                continue
            if needle in e.name.lower():
                entry = _file_entry(Path(e.path), is_dir)
                entry["folder"] = _display_path(Path(e.path).parent)
                results.append(entry)
            # A File Geodatabase is a directory, but a leaf data source â€” not worth descending.
            if is_dir and not e.name.lower().endswith(".gdb") and not e.is_symlink():
                queue.append(Path(e.path))
        if len(results) >= limit or scanned >= max_scan or time.monotonic() > deadline:
            truncated = bool(queue) or len(results) >= limit
            break
    return {"results": results[:limit], "truncated": truncated}


_UPLOAD_DIR = Path(tempfile.gettempdir()) / "duck_soup_uploads"


@app.post("/api/upload")
async def upload_file(file: UploadFile = File(...), relpath: str = Form("")) -> dict:
    try:
        upload_dir = _UPLOAD_DIR
        upload_dir.mkdir(parents=True, exist_ok=True)
        # `relpath` lets a multi-file source (e.g. a File Geodatabase folder, uploaded as
        # many internal files by the frontend's directory-drop handler) land together under
        # one subdirectory instead of flat in the upload dir. It's client-supplied, so it's
        # resolved and checked against `upload_dir` rather than trusted outright — otherwise a
        # crafted relpath like "../../../etc/passwd" could write outside the upload directory.
        rel = Path(relpath.strip() or file.filename)
        if rel.is_absolute() or ".." in rel.parts:
            return {"ok": False, "error": "invalid relative path"}
        target_path = (upload_dir / rel).resolve()
        if not target_path.is_relative_to(upload_dir.resolve()):
            return {"ok": False, "error": "invalid relative path"}
        target_path.parent.mkdir(parents=True, exist_ok=True)
        with target_path.open("wb") as buffer:
            shutil.copyfileobj(file.file, buffer)
        return {"ok": True, "path": str(target_path)}
    except Exception as e:
        return {"ok": False, "error": str(e)}
class InspectFileRequest(BaseModel):
    uri: str
    format: str
    headers: dict[str, str] = {}
    member: str | None = None


@app.post("/api/inspect_file")
def inspect_file(req: InspectFileRequest, request: Request) -> dict:
    uri = req.uri.strip()
    fmt = req.format.strip()
    if not uri:
        return {"ok": True, "layers": [], "default_crs": None}
    gone = _client_gone(request)

    # Resolve local paths (postgres sources carry a libpq DSN, not a filesystem path)
    resolved_path = Path(uri) if fmt != "postgres" else None
    if fmt != "postgres" and not resolved_path.is_absolute() and not (
        uri.startswith("http://") or uri.startswith("https://") or uri.upper().startswith("WFS:")
    ):
        resolved_path = (ROOT / uri).resolve()

    try:
        if fmt == "postgres":
            layers, default_crs = INSPECTOR.call("layers", {"kind": "postgres", "path": uri}, stale=gone)
            return {"ok": True, "layers": layers, "default_crs": default_crs}

        fwd_path = str(resolved_path).replace("\\", "/")
        if fmt == "csv":
            # A csv has exactly one layer, named after the file; skip ST_Read_Meta, which
            # makes GDAL scan the whole file (seconds for a large one).
            # A remote one is named after its download (see sources.remote_file_name).
            local = fwd_path
            if should_download(uri, fmt):
                local = str(latest_download(uri, fmt) or remote_file_name(uri, fmt))
            return {"ok": True, "layers": [Path(local).stem], "default_crs": None}
        if fmt == "json":
            # Read with DuckDB's read_json (see sources.tabular), not GDAL: no layers, no CRS.
            return {"ok": True, "layers": [], "default_crs": None}
        if fmt == "parquet":
            # Native read_parquet(), not GDAL's ST_Read_Meta (no Parquet driver in the
            # bundled GDAL build — see the sources package docstring). No layer concept
            # for a single flat Parquet file, so just report the CRS if one is embedded.
            _, crs = INSPECTOR.call("layers", {"kind": "parquet", "path": fwd_path}, stale=gone)
            return {"ok": True, "layers": [], "default_crs": crs}
        elif fmt == "wfs" or uri.upper().startswith("WFS:"):
            layers, default_crs = list_wfs_layers(uri, req.headers)
            return {"ok": True, "layers": layers, "default_crs": default_crs}
        elif fmt == "oapif":
            # fetch_oapif() always requests the default CRS84 response.
            return {"ok": True, "layers": list_oapif_collections(uri, req.headers), "default_crs": "EPSG:4326"}
        elif fmt == "arcgis_rest":
            # fetch_arcgis_rest() always forces outSR=4326.
            return {"ok": True, "layers": list_arcgis_rest_layers(uri, req.headers), "default_crs": "EPSG:4326"}

        if should_download(uri, fmt):
            pending = _pending_response([Source(id="inspect", format=fmt, uri=uri, headers=req.headers)])
            if pending:
                return {**pending, "layers": [], "default_crs": None}
            target = fetch_remote_file(uri, fmt, headers=req.headers)  # ready: a cache hit, no download
        elif uri.startswith(("http://", "https://")):
            target = uri
        else:
            target = fwd_path
        if is_zipped_source(target, fmt):
            # Extracted in the background like a download (sources.prepare_source).
            pending = _pending_response([Source(id="inspect", format=fmt, uri=target, member=req.member)])
            if pending:
                return {**pending, "layers": [], "default_crs": None}
            names = archive_layers(extract_archive(target), fmt, req.member)
            if names:  # several shapefiles: each is a layer
                first = resolve_archive(target, fmt, req.member, names[0])
                _, default_crs = INSPECTOR.call("layers", {"kind": "gdal", "path": first}, stale=gone)
                return {"ok": True, "layers": names, "default_crs": default_crs}
            target = resolve_archive(target, fmt, req.member)
        layers, default_crs = INSPECTOR.call("layers", {"kind": "gdal", "path": target}, stale=gone)
        return {"ok": True, "layers": layers, "default_crs": default_crs}
    except EngineSuperseded:
        return {"ok": False, "stale": True, "error": "no longer needed", "layers": [], "default_crs": None}
    except Exception as e:
        return {
            "ok": False, "error": str(e), "crashed": isinstance(e, EngineCrashed),
            "layers": [], "default_crs": None,
        }


app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")
