"""FastAPI endpoint tests for the pipeline editor backend (duck_soup/web/app.py)."""
from __future__ import annotations

import tempfile
from pathlib import Path

import pytest
import yaml
from fastapi.testclient import TestClient

from duck_soup.config import Source
from duck_soup.web.app import app

REPO_ROOT = Path(__file__).resolve().parents[1]
PIPELINES_DIR = REPO_ROOT / "pipelines"


@pytest.fixture(autouse=True)
def _repo_root_cwd(monkeypatch):
    # Relative source `uri`s in configs are resolved by DuckDB against the
    # process cwd, same as the CLI's documented usage from the repo root.
    monkeypatch.chdir(REPO_ROOT)


@pytest.fixture()
def client():
    return TestClient(app)


def _test_config_dict() -> dict:
    return yaml.safe_load((PIPELINES_DIR / "test.yaml").read_text(encoding="utf-8"))


def test_meta_lists_formats_predicates_and_funcs(client):
    r = client.get("/api/meta")
    assert r.status_code == 200
    body = r.json()
    assert "gpkg" in body["formats"]
    assert "intersects" in body["predicates"]
    assert "mgrs" in body["funcs"]
    assert {"seq", "x", "y", "geohash", "wkt", "geom_type"} <= set(body["funcs"])
    # Read from the Step union, so a new step type shows up without touching the endpoint.
    assert body["step_types"][0] == "spatial_join" and {"snapshot", "attributes"} <= set(body["step_types"])
    assert len(body["step_types"]) == len(set(body["step_types"])) == 25
    assert body["tabular_geom_formats"] == ["xlsx", "csv", "json"]
    assert body["header_row_formats"] == ["xlsx", "csv"]


def test_list_pipelines_includes_fixtures(client):
    r = client.get("/api/pipelines")
    assert r.status_code == 200
    names = r.json()
    assert "test" in names
    assert "test_multi_layer" in names


def test_get_pipeline_returns_config(client):
    r = client.get("/api/pipelines/test")
    assert r.status_code == 200
    body = r.json()
    assert body["name"] == "test"
    assert body["config"]["pipelines"][0]["base"] == "places"


def test_get_pipeline_404_for_unknown_name(client):
    r = client.get("/api/pipelines/does_not_exist")
    assert r.status_code == 404


def test_validate_accepts_valid_config(client):
    r = client.post("/api/validate", json={"config": _test_config_dict()})
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is True
    assert "yaml" in body


def test_validate_rejects_config_with_unknown_base(client):
    cfg = _test_config_dict()
    cfg["pipelines"][0]["base"] = "does_not_exist"
    r = client.post("/api/validate", json={"config": cfg})
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is False
    assert "not among sources" in body["error"]


def test_parse_yaml_accepts_valid_pipeline_yaml(client):
    text = (PIPELINES_DIR / "test.yaml").read_text(encoding="utf-8")
    r = client.post("/api/parse_yaml", json={"yaml": text})
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is True
    assert body["config"]["pipelines"][0]["base"] == "places"


def test_parse_yaml_rejects_malformed_yaml(client):
    r = client.post("/api/parse_yaml", json={"yaml": "sources: [this is not: valid: yaml"})
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is False
    assert "invalid YAML" in body["error"]


def test_parse_yaml_rejects_non_mapping_yaml(client):
    r = client.post("/api/parse_yaml", json={"yaml": "- just\n- a\n- list\n"})
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is False
    assert "mapping" in body["error"]


def test_parse_yaml_rejects_semantically_invalid_config(client):
    cfg = _test_config_dict()
    cfg["pipelines"][0]["base"] = "does_not_exist"
    r = client.post("/api/parse_yaml", json={"yaml": yaml.dump(cfg)})
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is False
    assert "not among sources" in body["error"]


def test_preview_returns_rows_for_valid_config(client):
    r = client.post("/api/preview", json={"config": _test_config_dict(), "pipeline_idx": 0, "limit": 10})
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is True
    assert len(body["rows"]) == 5


def test_preview_with_blank_base_returns_readable_error(client):
    # `base` is intentionally allowed to be blank through config validation (a pipeline
    # can be saved mid-edit before a source is marked as base — see PipelineDef._check_refs),
    # but actually previewing it must fail with a readable message, not a bare
    # StopIteration (which stringifies to "") and a raw traceback.
    cfg = _test_config_dict()
    cfg["pipelines"][0]["base"] = ""
    r = client.post("/api/preview", json={"config": cfg, "pipeline_idx": 0, "limit": 10})
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is False
    assert body["error"] == "no base source selected"


def test_inspect_reads_source_schema(client):
    source = {"id": "places", "format": "geojson", "uri": "data/test.geojson", "layer": "test", "crs": "EPSG:4326"}
    r = client.post("/api/inspect", json={"source": source})
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is True
    col_names = {c["name"] for c in body["columns"]}
    assert {"name", "category"} <= col_names


def test_inspect_file_flatgeobuf_reads_layer_and_crs(client):
    # FlatGeobuf goes through the same generic ST_Read_Meta path as gpkg/shp (GDAL's
    # FlatGeobuf driver is bundled with the spatial extension) — no format-specific
    # branch needed, unlike parquet.
    r = client.post("/api/inspect_file", json={"uri": "data/test.fgb", "format": "flatgeobuf"})
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is True
    assert body["layers"] == ["test"]
    assert body["default_crs"] == "EPSG:4326"


def test_inspect_reads_flatgeobuf_source_schema(client):
    source = {"id": "pts", "format": "flatgeobuf", "uri": "data/test.fgb", "crs": "EPSG:4326"}
    r = client.post("/api/inspect", json={"source": source})
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is True
    col_names = {c["name"] for c in body["columns"]}
    assert {"name", "category", "geom"} <= col_names


_WFS_CAPABILITIES_XML = """<?xml version="1.0" encoding="UTF-8"?>
<wfs:WFS_Capabilities xmlns:wfs="http://www.opengis.net/wfs/2.0" xmlns:app="http://example.com/app">
  <wfs:FeatureTypeList>
    <wfs:FeatureType>
      <wfs:Name>app:Fylke</wfs:Name>
      <wfs:Title>Fylke</wfs:Title>
      <wfs:DefaultCRS>urn:ogc:def:crs:EPSG::4258</wfs:DefaultCRS>
      <wfs:OtherCRS>urn:ogc:def:crs:EPSG::25833</wfs:OtherCRS>
    </wfs:FeatureType>
  </wfs:FeatureTypeList>
</wfs:WFS_Capabilities>"""


class _FakeCapabilitiesResponse:
    content = _WFS_CAPABILITIES_XML.encode("utf-8")

    def raise_for_status(self):
        pass


def test_inspect_file_wfs_reads_default_crs_from_leaf_element(client, monkeypatch):
    # Regression test: `find(...) or find(...)` on a leaf element like <DefaultCRS> (no
    # child elements) is always falsy under ElementTree's __bool__, so the old code fell
    # through to <DefaultSRS> (absent on any WFS 2.0 server) and always returned None here.
    monkeypatch.setattr("requests.get", lambda *a, **k: _FakeCapabilitiesResponse())

    r = client.post("/api/inspect_file", json={
        "uri": "https://host/wfs?service=WFS",
        "format": "wfs",
    })
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is True
    assert body["layers"] == ["app:Fylke"]
    assert body["default_crs"] == "EPSG:4258"


class _FakeJsonResponse:
    def __init__(self, payload):
        self._payload = payload

    def raise_for_status(self):
        pass

    def json(self):
        return self._payload


def test_inspect_file_oapif_lists_collection_ids(client, monkeypatch):
    captured = {}

    def fake_get(url, **kwargs):
        captured["url"] = url
        captured["headers"] = kwargs.get("headers")
        return _FakeJsonResponse({"collections": [
            {"id": "fylke"}, {"id": "kommune"}, {"title": "no id here"},
        ]})

    monkeypatch.setattr("requests.get", fake_get)

    r = client.post("/api/inspect_file", json={"uri": "https://host/oapif/", "format": "oapif"})
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is True
    assert body["layers"] == ["fylke", "kommune"]
    assert body["default_crs"] == "EPSG:4326"
    # The bare URL returns the server's HTML front-end, so the JSON Accept header matters.
    assert captured["url"] == "https://host/oapif/collections"
    assert captured["headers"]["Accept"] == "application/json"
    assert captured["headers"]["User-Agent"].startswith("duck-soup/")


def test_inspect_file_sends_the_sources_headers(client, monkeypatch):
    captured = {}

    def fake_get(url, **kwargs):
        captured.update(kwargs.get("headers") or {})
        return _FakeJsonResponse({"collections": [{"id": "fylke"}]})

    monkeypatch.setattr("requests.get", fake_get)
    r = client.post("/api/inspect_file", json={
        "uri": "https://host/oapif/", "format": "oapif", "headers": {"X-Key": "1"},
    })
    assert r.json()["layers"] == ["fylke"]
    assert captured["X-Key"] == "1" and captured["Accept"] == "application/json"


def test_inspect_file_arcgis_rest_lists_layers_and_tables(client, monkeypatch):
    monkeypatch.setattr("requests.get", lambda *a, **k: _FakeJsonResponse({
        "layers": [{"id": 0, "name": "Roads"}, {"id": 1}],
        "tables": [{"id": 7, "name": "Lookup"}, {"name": "no id — skipped"}],
    }))

    r = client.post("/api/inspect_file", json={
        "uri": "https://host/FeatureServer", "format": "arcgis_rest",
    })
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is True
    assert body["layers"] == [
        {"value": "0", "label": "0 - Roads"},
        {"value": "1", "label": "1"},
        {"value": "7", "label": "7 - Lookup"},
    ]
    assert body["default_crs"] == "EPSG:4326"


def test_inspect_file_arcgis_rest_surfaces_error_payload(client, monkeypatch):
    # ArcGIS REST answers a bad url with HTTP 200 and an {"error": {...}} body, so
    # raise_for_status() alone would report success with an empty layer list.
    monkeypatch.setattr("requests.get", lambda *a, **k: _FakeJsonResponse({
        "error": {"code": 400, "message": "Invalid URL"},
    }))

    r = client.post("/api/inspect_file", json={
        "uri": "https://host/bogus", "format": "arcgis_rest",
    })
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is False
    assert "Invalid URL" in body["error"]


def test_inspect_file_parquet_reads_embedded_crs_without_gdal(client):
    # Regression test: /api/inspect_file used to fall through to GDAL's ST_Read_Meta for
    # every format, which has no Parquet driver in the bundled GDAL build and always
    # errored for parquet sources (surfaced as a permanent "could not read this file"
    # badge on the source card). data/test.parquet is GeoParquet with its CRS embedded.
    r = client.post("/api/inspect_file", json={"uri": "data/test.parquet", "format": "parquet"})
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is True
    assert body["layers"] == []
    assert body["default_crs"] == "EPSG:4326"


def test_inspect_file_parquet_normalizes_crs84_to_a_valid_crs(client):
    # Regression test: a GeoParquet file with no explicit CRS (defaults to OGC:CRS84 per
    # the spec) used to hand "OGC:CRS84" back as default_crs, which the editor writes
    # straight into the source's `crs` field — a value config.CRSStr rejects outright,
    # crashing pipeline validation. Must come back as something Source(...) accepts.
    r = client.post("/api/inspect_file", json={"uri": "data/test_crs84.parquet", "format": "parquet"})
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is True
    assert body["default_crs"] == "EPSG:4326"
    Source.model_validate({"id": "pts", "format": "parquet", "uri": "data/test_crs84.parquet", "crs": body["default_crs"]})


def test_inspect_reads_parquet_source_schema(client):
    source = {"id": "pts", "format": "parquet", "uri": "data/test.parquet", "crs": "EPSG:4326"}
    r = client.post("/api/inspect", json={"source": source})
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is True
    col_names = {c["name"] for c in body["columns"]}
    assert {"name", "category", "geom"} <= col_names


def test_run_endpoint_writes_geopackage(client, tmp_path):
    cfg = _test_config_dict()
    cfg["output"] = str(tmp_path / "web_run.gpkg")
    r = client.post("/api/run", json={"config": cfg})
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is True
    assert Path(body["output"]) == tmp_path / "web_run.gpkg"
    assert (tmp_path / "web_run.gpkg").exists()


def test_export_script_endpoint_returns_runnable_script(client):
    cfg = _test_config_dict()
    r = client.post("/api/export_script", json={"config": cfg, "name": "my_pipeline"})
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is True
    assert body["filename"] == "my_pipeline.py"
    script = body["script"]
    assert "run_config" in script
    assert f"name: {cfg['name']}" in script
    compile(script, "<export>", "exec")  # the template itself must be valid Python


def test_export_script_endpoint_rejects_invalid_config(client):
    r = client.post("/api/export_script", json={"config": {"not": "a valid pipeline"}})
    assert r.status_code == 422


def test_files_endpoint_lists_data_directory(client):
    r = client.get("/api/files", params={"subpath": "data"})
    assert r.status_code == 200
    body = r.json()
    names = {e["name"] for e in body["entries"]}
    assert "test.geojson" in names


def test_files_endpoint_reports_metadata_and_crumbs(client):
    body = client.get("/api/files", params={"subpath": "data"}).json()
    assert body["current"] == "data"
    assert body["parent"] == ""
    assert [c["path"] for c in body["crumbs"]][-2:] == ["", "data"]
    geojson = next(e for e in body["entries"] if e["name"] == "test.geojson")
    assert geojson["size"] > 0 and geojson["modified"] is not None


def test_files_endpoint_missing_directory_is_404(client):
    assert client.get("/api/files", params={"subpath": "no/such/dir"}).status_code == 404


def test_files_places_include_project_root(client):
    places = client.get("/api/files/places").json()["places"]
    assert places[0] == {"name": places[0]["name"], "path": "", "kind": "project"}
    assert any(p["kind"] == "drive" for p in places)


def test_files_search_finds_nested_files(client):
    body = client.get("/api/files/search", params={"q": "TEST.GEO", "subpath": ""}).json()
    hit = next(r for r in body["results"] if r["name"] == "test.geojson")
    assert hit["folder"] == "data" and hit["path"] == "data/test.geojson"
    assert client.get("/api/files/search", params={"q": " "}).json()["results"] == []


def test_upload_with_relpath_lands_under_subdirectory(client):
    # A File Geodatabase drop uploads each of its internal files individually, with
    # `relpath` set so they all land together under one folder instead of flat in the
    # upload dir.
    target = Path(tempfile.gettempdir()) / "duck_soup_uploads" / "test_gdb_upload"
    try:
        r = client.post(
            "/api/upload",
            files={"file": ("a00000001.gdbtable", b"fake gdb bytes")},
            data={"relpath": "test_gdb_upload/a00000001.gdbtable"},
        )
        assert r.status_code == 200
        body = r.json()
        assert body["ok"] is True
        assert body["path"] == str(target / "a00000001.gdbtable")
        assert (target / "a00000001.gdbtable").read_bytes() == b"fake gdb bytes"
    finally:
        if target.exists():
            for f in target.iterdir():
                f.unlink()
            target.rmdir()


@pytest.mark.parametrize("bad_relpath", ["../escaped_upload_test.txt", "/etc/escaped_upload_test.txt"])
def test_upload_rejects_relpath_escaping_data_dir(client, bad_relpath):
    escapee = REPO_ROOT / "escaped_upload_test.txt"
    try:
        r = client.post(
            "/api/upload",
            files={"file": ("f.txt", b"nope")},
            data={"relpath": bad_relpath},
        )
        assert r.status_code == 200
        body = r.json()
        assert body["ok"] is False
        assert not escapee.exists()
    finally:
        if escapee.exists():
            escapee.unlink()


def test_inspect_reports_reader_note_only_for_large_files(client, monkeypatch):
    import duck_soup.sources as sources_mod

    source = {"id": "places", "format": "flatgeobuf", "uri": "data/test.fgb", "crs": "EPSG:4326"}
    body = client.post("/api/inspect", json={"source": source}).json()
    assert body["ok"] is True
    assert body["reader_note"] is None

    # Pretend the fixture is over the size limit, as a 2 GiB+ file would be on Windows.
    monkeypatch.setattr(sources_mod.settings, "ST_READ_MAX_BYTES", 1)
    body = client.post("/api/inspect", json={"source": source}).json()
    assert body["ok"] is True
    assert "pyogrio" in body["reader_note"]
    assert {"name", "category"} <= {c["name"] for c in body["columns"]}


def test_inspect_answers_pending_while_a_remote_source_downloads(client, monkeypatch, tmp_path):
    import threading
    import duck_soup.sources as sources_mod

    monkeypatch.setattr(sources_mod.settings, "REMOTE_CACHE_DIR", tmp_path / "remote")
    release = threading.Event()

    class _Resp:
        headers = {}
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def raise_for_status(self): pass
        def iter_content(self, chunk_size=1):
            release.wait(5)
            yield b"id,name\n1,A\n"

    monkeypatch.setattr("requests.get", lambda url, **kw: _Resp())
    src = {"id": "r", "format": "csv", "uri": "https://example.com/slow.csv"}
    d = client.post("/api/inspect", json={"source": src}).json()
    assert d["ok"] is False and d["pending"] is True
    assert d["progress"]["source"] == "r"

    # The layer name comes from the URL, without waiting for the download.
    f = client.post("/api/inspect_file", json={"uri": src["uri"], "format": "csv"}).json()
    assert f["layers"] == ["slow"]

    release.set()
    import time
    for _ in range(100):
        d = client.post("/api/inspect", json={"source": src}).json()
        if not d.get("pending"):
            break
        time.sleep(0.05)
    assert d["ok"] is True and [c["name"] for c in d["columns"]][-2:] == ["id", "name"]
    assert d["download"]["bytes"] == 12 and d["download"]["age"] < 60

    # Refresh: answers pending at once, then the source is ready again.
    r = client.post("/api/refresh_source", json={"source": src}).json()
    assert r.get("pending") is True or r.get("ok") is True
    for _ in range(100):
        d = client.post("/api/inspect", json={"source": src}).json()
        if not d.get("pending"):
            break
        time.sleep(0.05)
    assert d["ok"] is True


def test_preview_reports_every_pending_source(client, monkeypatch, tmp_path):
    import threading
    import time
    import duck_soup.sources as sources_mod

    monkeypatch.setattr(sources_mod.settings, "REMOTE_CACHE_DIR", tmp_path / "remote")
    release = threading.Event()

    class _Resp:
        headers = {}
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def raise_for_status(self): pass
        def iter_content(self, chunk_size=1):
            release.wait(5)
            yield b"id,name\n1,A\n"

    monkeypatch.setattr("requests.get", lambda url, **kw: _Resp())
    sources = [
        {"id": "a", "format": "csv", "uri": "https://example.com/a.csv", "geometry": False},
        {"id": "b", "format": "csv", "uri": "https://example.com/b.csv", "geometry": False},
    ]
    cfg = {"name": "t", "output": str(tmp_path / "o.gpkg"), "pipelines": [{
        "name": "t", "sources": sources, "base": "a", "steps": [],
        "mapping": [{"to": "name", "from": "name"}], "layers": [{"layer": "o"}],
    }]}
    try:
        d = client.post("/api/preview", json={"config": cfg, "limit": 5}).json()
        assert d["pending"] is True
        assert [p["source"] for p in d["pending_sources"]] == ["a", "b"]
        assert d["progress"]["source"] == "a"
    finally:
        release.set()
    for _ in range(100):
        d = client.post("/api/preview", json={"config": cfg, "limit": 5}).json()
        if not d.get("pending"):
            break
        time.sleep(0.05)
    assert d["ok"] is True and d["rows"][0]["name"] == "A"


def test_server_works_in_its_project_folder(tmp_path):
    """Relative pipeline paths resolve against DUCK_SOUP_ROOT, not the folder the server was
    started from (the editor's own file browser hands out paths relative to the project folder)."""
    import os
    import subprocess
    import sys

    project, elsewhere = tmp_path / "project", tmp_path / "elsewhere"
    project.mkdir()
    elsewhere.mkdir()
    env = {**os.environ, "DUCK_SOUP_ROOT": str(project), "PYTHONPATH": str(REPO_ROOT)}
    out = subprocess.run(
        [sys.executable, "-c", "import os, duck_soup.web.app; print(os.getcwd())"],
        cwd=elsewhere, env=env, capture_output=True, text=True, check=True,
    ).stdout.strip().splitlines()[-1]
    assert Path(out).resolve() == project.resolve()
