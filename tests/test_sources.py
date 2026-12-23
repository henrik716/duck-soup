"""fetch_oapif()/fetch_arcgis_rest(): paginated fetches, mocked over HTTP.

Also covers read_expr()'s `parquet` branch (see test_read_expr_parquet_*): Parquet is read
with DuckDB's native read_parquet(), not ST_Read/GDAL (no Parquet driver in the bundled GDAL
build), so it has its own geometry-column-detection path worth testing directly.
"""
from __future__ import annotations

import json
import os
from pathlib import Path

import duckdb
import pytest

import duck_soup.sources as sources_mod
from duck_soup.config import Source
from duck_soup.derive import init_duckdb
from duck_soup.http_headers import http_get_with_retry
from duck_soup.sources import fetch_arcgis_rest, fetch_oapif, fetch_wfs, read_expr

REPO_ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture(autouse=True)
def _repo_root_cwd(monkeypatch):
    # data/test.parquet is referenced by relative path, resolved by DuckDB against the
    # process cwd (same reasoning as test_engine.py's fixture of the same name).
    monkeypatch.chdir(REPO_ROOT)


@pytest.fixture()
def spatial_con():
    con = duckdb.connect()
    con.execute("INSTALL spatial; LOAD spatial;")
    try:
        yield con
    finally:
        con.close()


def test_read_expr_parquet_aliases_geometry_column_to_geom(spatial_con):
    # data/test.parquet mirrors data/test.geojson (same 5 features) but, like real-world
    # GeoParquet (e.g. GeoPandas output), names its geometry column "geometry" rather than
    # "geom" — exercising the same EXCLUDE/alias rename ST_Read-based formats get from
    # _read_expr_normalized, just built on read_parquet() instead.
    src = Source(id="pts", format="parquet", uri="data/test.parquet", crs="EPSG:4326")
    read = read_expr(src, REPO_ROOT, con=spatial_con)

    cols = [c[0] for c in spatial_con.execute(f"DESCRIBE SELECT * FROM {read}").fetchall()]
    assert "geom" in cols
    assert "geometry" not in cols

    rows = spatial_con.execute(f"SELECT name, category FROM {read} ORDER BY name").fetchall()
    assert len(rows) == 5
    assert ("Operahuset", "culture") in rows


def test_read_expr_flatgeobuf_reads_expected_rows(spatial_con):
    # data/test.fgb mirrors data/test.geojson (same 5 features). Unlike parquet, FlatGeobuf
    # goes through the ordinary ST_Read/_read_expr_normalized path (GDAL's FlatGeobuf driver
    # is bundled with the spatial extension) — this just confirms it's wired into read_expr's
    # generic GDAL-format branch and returns a usable `geom` column, same as any other format.
    src = Source(id="pts", format="flatgeobuf", uri="data/test.fgb", crs="EPSG:4326")
    read = read_expr(src, REPO_ROOT, con=spatial_con)

    cols = [c[0] for c in spatial_con.execute(f"DESCRIBE SELECT * FROM {read}").fetchall()]
    assert "geom" in cols

    rows = spatial_con.execute(f"SELECT name, category FROM {read} ORDER BY name").fetchall()
    assert len(rows) == 5
    assert ("Operahuset", "culture") in rows


def test_read_expr_csv_x_y_fields_build_point_geometry(spatial_con):
    src = Source(id="pts", format="csv", uri="data/test_xy.csv", crs="EPSG:4326", x_field="lon", y_field="lat")
    read = read_expr(src, REPO_ROOT, con=spatial_con)

    cols = [c[0] for c in spatial_con.execute(f"DESCRIBE SELECT * FROM {read}").fetchall()]
    assert "geom" in cols
    # x_field/y_field are consumed into geom, not duplicated as attributes (_apply_tabular_geometry).
    assert "lon" not in cols and "lat" not in cols

    rows = spatial_con.execute(f"SELECT name, ST_AsText(geom) FROM {read} ORDER BY name").fetchall()
    assert ("Operahuset", "POINT (10.7527 59.9075)") in rows


def test_read_expr_xlsx_x_y_fields_build_point_geometry(spatial_con):
    # Geometry-from-columns isn't a GDAL open option here (the XLSX driver has none at all) —
    # _apply_tabular_geometry builds it in SQL, so it works identically for xlsx as for csv.
    src = Source(id="pts", format="xlsx", uri="data/test_xy.xlsx", crs="EPSG:4326", x_field="lon", y_field="lat")
    read = read_expr(src, REPO_ROOT, con=spatial_con)

    cols = [c[0] for c in spatial_con.execute(f"DESCRIBE SELECT * FROM {read}").fetchall()]
    assert "geom" in cols
    assert "lon" not in cols and "lat" not in cols

    # xlsx round-trips coordinates through IEEE754 binary floats (unlike csv's plain text),
    # so compare numerically rather than the exact WKT string.
    rows = spatial_con.execute(
        f"SELECT name, round(ST_X(geom), 4), round(ST_Y(geom), 4) FROM {read} ORDER BY name"
    ).fetchall()
    assert ("Operahuset", 10.7527, 59.9075) in rows


def test_read_expr_csv_geom_field_builds_geometry_from_wkt(spatial_con):
    src = Source(id="pts", format="csv", uri="data/test_wkt.csv", crs="EPSG:4326", geom_field="geom_col")
    read = read_expr(src, REPO_ROOT, con=spatial_con)

    cols = [c[0] for c in spatial_con.execute(f"DESCRIBE SELECT * FROM {read}").fetchall()]
    assert "geom" in cols
    assert "geom_col" not in cols

    rows = spatial_con.execute(f"SELECT name, ST_AsText(geom) FROM {read} ORDER BY name").fetchall()
    assert ("Operahuset", "POINT (10.7527 59.9075)") in rows


def test_read_expr_csv_geom_field_unparseable_values_become_null(spatial_con, tmp_path):
    # A malformed WKT/WKB value doesn't fail the read: that row just gets a NULL geometry.
    csv = tmp_path / "bad.csv"
    csv.write_text('name,geom_text\nok,POINT(1 2)\nbad_wkt,POINT(1 x\nbad_wkb,ABCD\n', encoding="utf-8")
    uri = str(csv).replace("\\", "/")
    src = Source(id="pts", format="csv", uri=uri, crs="EPSG:4326", geom_field="geom_text")
    read = read_expr(src, tmp_path, con=spatial_con)
    rows = spatial_con.execute(f"SELECT name, ST_AsText(geom) FROM {read} ORDER BY name").fetchall()
    assert rows == [("bad_wkb", None), ("bad_wkt", None), ("ok", "POINT (1 2)")]


@pytest.mark.parametrize("col", ["WKT", "wkt"])
def test_read_expr_csv_geom_field_named_wkt_gives_one_geometry_column(spatial_con, tmp_path, col):
    # GDAL's CSV driver turns a column named WKT into a geometry field (`geom`) of its own;
    # the computed geom replaces it rather than ending up next to it as geom_1.
    csv = tmp_path / "pts.csv"
    csv.write_text(f"name,{col}\nok,POINT(1 2)\n", encoding="utf-8")
    uri = str(csv).replace("\\", "/")
    src = Source(id="pts", format="csv", uri=uri, crs="EPSG:4326", geom_field=col)
    read = read_expr(src, tmp_path, con=spatial_con)
    types = dict((r[0], r[1]) for r in spatial_con.execute(f"DESCRIBE SELECT * FROM {read}").fetchall())
    assert [c for c, t in types.items() if t.startswith("GEOMETRY")] == ["geom"]
    assert col not in types
    assert spatial_con.execute(f"SELECT name, ST_AsText(geom) FROM {read}").fetchall() == [("ok", "POINT (1 2)")]


def test_read_expr_json_geom_field_only_column(spatial_con, tmp_path):
    # A record holding nothing but its geometry still reads (the column filter isn't left empty).
    uri = _write_json(tmp_path, "t.json", [{"g": "POINT(1 2)"}])
    src = Source(id="j", format="json", uri=uri, crs="EPSG:4326", geom_field="g")
    read = read_expr(src, tmp_path, con=spatial_con)
    assert spatial_con.execute(f"SELECT * EXCLUDE (geom), ST_AsText(geom) FROM {read}").fetchall() == [("POINT (1 2)",)]


def test_read_expr_xlsx_geom_field_builds_geometry_from_wkt(spatial_con):
    # data/test_wkt.xlsx has only string columns ("name", "geom_col"), which is exactly the
    # case GDAL's own AUTO header heuristic gets wrong for xlsx (a header row of plain text
    # looks structurally identical to a data row of plain text) — confirmed empirically: read
    # without header_row=True, GDAL treats the header itself as the first data row instead.
    # So this exercises header_row and geom_field together, the way a real file would need.
    src = Source(
        id="pts", format="xlsx", uri="data/test_wkt.xlsx", crs="EPSG:4326",
        header_row=True, geom_field="geom_col",
    )
    read = read_expr(src, REPO_ROOT, con=spatial_con)

    cols = [c[0] for c in spatial_con.execute(f"DESCRIBE SELECT * FROM {read}").fetchall()]
    assert "geom" in cols
    assert "geom_col" not in cols

    rows = spatial_con.execute(f"SELECT name, ST_AsText(geom) FROM {read} ORDER BY name").fetchall()
    assert ("Operahuset", "POINT (10.7527 59.9075)") in rows


def test_read_expr_csv_header_row_false_treats_first_row_as_data(spatial_con):
    src = Source(id="pts", format="csv", uri="data/test_noheader.csv", header_row=False)
    read = read_expr(src, REPO_ROOT, con=spatial_con)

    rows = spatial_con.execute(f"SELECT * FROM {read} ORDER BY field_1").fetchall()
    assert rows == [(1, "1", "apple"), (2, "2", "banana"), (3, "3", "cherry")]


def test_read_expr_xlsx_header_row_false_treats_first_row_as_data(spatial_con):
    # data/test_xy.xlsx has a genuine header row ("name", "lon", "lat") that GDAL's AUTO
    # heuristic correctly picks up on its own (see the "none" test below) — header_row=False
    # forces it to be read as a literal data row instead, proving the override actually
    # takes effect rather than just matching what AUTO would have done anyway.
    src = Source(id="pts", format="xlsx", uri="data/test_xy.xlsx", header_row=False)
    read = read_expr(src, REPO_ROOT, con=spatial_con)

    rows = {r[0] for r in spatial_con.execute(f"SELECT Field1 FROM {read}").fetchall()}
    # The real header row ("name", "lon", "lat") shows up as an ordinary data value now,
    # alongside the two actual data rows — proving the override actually took effect rather
    # than just matching what AUTO would have picked anyway.
    assert rows == {"name", "Operahuset", "Akershus Festning"}


def test_read_expr_csv_header_row_none_leaves_gdal_auto_detection(spatial_con):
    # Baseline: without an explicit override, GDAL's own AUTO heuristic decides — for this
    # file (a genuine header row followed by non-numeric-looking data) it picks up "name" as
    # a real header rather than a data value.
    src = Source(id="pts", format="csv", uri="data/test_xy.csv", crs="EPSG:4326")
    read = read_expr(src, REPO_ROOT, con=spatial_con)
    cols = [c[0] for c in spatial_con.execute(f"DESCRIBE SELECT * FROM {read}").fetchall()]
    assert "name" in cols


def test_read_expr_xlsx_header_row_none_leaves_gdal_auto_detection(spatial_con):
    src = Source(id="pts", format="xlsx", uri="data/test_xy.xlsx", crs="EPSG:4326")
    read = read_expr(src, REPO_ROOT, con=spatial_con)
    cols = [c[0] for c in spatial_con.execute(f"DESCRIBE SELECT * FROM {read}").fetchall()]
    assert "name" in cols


def test_read_expr_falls_back_to_describe_when_st_read_meta_finds_no_geometry_field(spatial_con, tmp_path, monkeypatch):
    # Regression test: ST_Read_Meta isn't reliable for every format ST_Read itself opens fine
    # — confirmed empirically against a real File Geodatabase export, where ST_Read_Meta
    # returned zero rows outright even though ST_Read opened its layer and read rows without
    # complaint. When that happened, _layer_geometry_field came back empty and the rename used
    # to be silently skipped, so engine.py's hard-coded `EXCLUDE (geom)` blew up on the real
    # column name (Esri's `SHAPE`) with a binder error. Reproduced here by forcing
    # _layer_geometry_field to come back empty (rather than depending on an actual gdb
    # fixture) against a gpkg whose geometry column is deliberately not named "geom".
    gpkg_path = tmp_path / "shape_col.gpkg"
    spatial_con.execute("CREATE TABLE t AS SELECT 1 AS id, ST_Point(10.75, 59.90) AS shape")
    spatial_con.execute(
        f"COPY t TO '{gpkg_path}' (FORMAT GDAL, DRIVER 'GPKG', LAYER_CREATION_OPTIONS 'GEOMETRY_NAME=shape')"
    )
    monkeypatch.setattr(sources_mod.gdal, "_layer_geometry_field", lambda con, uri, layer: None)

    src = Source(id="pts", format="gpkg", uri=str(gpkg_path))
    read = read_expr(src, tmp_path, con=spatial_con)

    cols = [c[0] for c in spatial_con.execute(f"DESCRIBE SELECT * FROM {read}").fetchall()]
    assert "geom" in cols
    assert "shape" not in cols


def test_read_expr_parquet_without_connection_returns_bare_read_parquet():
    # Mirrors _read_expr_normalized's con=None short-circuit for GDAL formats: without a
    # connection there's no way to inspect the schema, so no renaming is attempted.
    src = Source(id="pts", format="parquet", uri="data/test.parquet", crs="EPSG:4326")
    assert read_expr(src, REPO_ROOT) == "read_parquet('data/test.parquet')"


def test_parquet_geometry_info_reports_column_name_and_embedded_crs(spatial_con):
    name, crs = sources_mod.parquet_geometry_info(spatial_con, "data/test.parquet")
    assert name == "geometry"
    assert crs == "EPSG:4326"


def test_parquet_geometry_info_normalizes_ogc_crs84_to_epsg_4326(spatial_con):
    # Regression test: GeoParquet files that omit an explicit CRS default to OGC:CRS84 per
    # the spec (data/test_crs84.parquet has no CRS set on its geometry column at all), and
    # DuckDB reports that verbatim as GEOMETRY('OGC:CRS84'). Handing "OGC:CRS84" straight
    # to the editor as default_crs used to save straight into the pipeline YAML's `crs`
    # field, which config.CRSStr rejects (it requires a numeric EPSG-style code) — crashing
    # pipeline validation with a raw pydantic error. It's WGS84 lon/lat, so EPSG:4326.
    name, crs = sources_mod.parquet_geometry_info(spatial_con, "data/test_crs84.parquet")
    assert name == "geometry"
    assert crs == "EPSG:4326"


def test_read_expr_postgres_without_connection_raises():
    # Unlike parquet, postgres has no con=None fallback — ATTACHing a database and reading
    # its catalog both require a live DuckDB connection, so this should fail clearly rather
    # than produce a SQL string that can never actually be executed.
    src = Source(id="parcels", format="postgres", uri="postgresql://user:pass@host/db", layer="parcels")
    with pytest.raises(ValueError, match="live DuckDB connection"):
        read_expr(src, REPO_ROOT)


# The tests below need a real PostGIS database to ATTACH to — there's no local-fixture-file
# equivalent for a running database. CI runs them against a PostGIS service container seeded
# with tests/postgis_seed.sql; locally, point DUCK_SOUP_TEST_PG_DSN at a libpq connection
# string for a scratch PostGIS database seeded the same way. They're skipped otherwise.
_PG_DSN = os.environ.get("DUCK_SOUP_TEST_PG_DSN")
_pg_skip = pytest.mark.skipif(not _PG_DSN, reason="set DUCK_SOUP_TEST_PG_DSN to run postgres source tests")


@pytest.fixture()
def postgres_con():
    # Set up like the engine's connections: with spatial loaded, the postgres extension
    # hands PostGIS geometry over as GEOMETRY rather than text (the 1.8.7 fix).
    con = duckdb.connect()
    init_duckdb(con)
    try:
        yield con
    finally:
        con.close()


@_pg_skip
def test_read_expr_postgres_reads_expected_rows_and_geometry(postgres_con):
    src = Source(id="pts", format="postgres", uri=_PG_DSN, layer="duck_soup_test_pts", crs="EPSG:4326")
    read = read_expr(src, REPO_ROOT, con=postgres_con)

    cols = [c[0] for c in postgres_con.execute(f"DESCRIBE SELECT * FROM {read}").fetchall()]
    assert "geom" in cols

    rows = postgres_con.execute(f"SELECT name FROM {read} WHERE name = 'Operahuset'").fetchall()
    assert len(rows) == 1


@_pg_skip
def test_read_expr_postgres_geometry_is_plain_geometry_with_its_coordinates(postgres_con):
    # The geometry reaches the chain as plain GEOMETRY (the source's `crs` decides the CRS,
    # not the column's SRID), with its coordinates intact and NULL kept NULL.
    src = Source(id="pts", format="postgres", uri=_PG_DSN, layer="duck_soup_test_pts", crs="EPSG:4326")
    read = read_expr(src, REPO_ROOT, con=postgres_con)
    types = {r[0]: str(r[1]) for r in postgres_con.execute(f"DESCRIBE SELECT * FROM {read}").fetchall()}
    assert types["geom"] == "GEOMETRY"
    rows = dict(postgres_con.execute(f"SELECT name, ST_AsText(geom) FROM {read}").fetchall())
    assert rows == {"Operahuset": "POINT (10.7525 59.9075)", "Nowhere": None}


@_pg_skip
def test_read_expr_postgres_schema_table_with_own_geometry_column_name(postgres_con):
    # A schema-qualified table whose geometry column has its own name (like FKB's
    # `senterlinje`) comes out with that column as `geom`, and the original name gone.
    src = Source(id="tracks", format="postgres", uri=_PG_DSN, layer="duck_soup_test.tracks", crs="EPSG:25833")
    read = read_expr(src, REPO_ROOT, con=postgres_con)
    cols = [c[0] for c in postgres_con.execute(f"DESCRIBE SELECT * FROM {read}").fetchall()]
    assert cols == ["id", "geom"]
    wkt = postgres_con.execute(f"SELECT ST_AsText(geom) FROM {read}").fetchone()[0]
    assert wkt == "LINESTRING (597000 6643000, 598000 6644000)"


@_pg_skip
def test_postgres_geometry_info_reports_column_and_srid(postgres_con):
    alias = sources_mod.attach_postgres(postgres_con, _PG_DSN, "pts")
    name, crs = sources_mod.postgres_geometry_info(postgres_con, alias, "public", "duck_soup_test_pts")
    assert name == "geom"
    assert crs == "EPSG:4326"


@_pg_skip
def test_read_expr_postgres_schema_qualified_layer_matches_unqualified(postgres_con):
    # "public.duck_soup_test_pts" should resolve the same table as bare "duck_soup_test_pts".
    src_qualified = Source(id="pts", format="postgres", uri=_PG_DSN, layer="public.duck_soup_test_pts")
    src_bare = Source(id="pts2", format="postgres", uri=_PG_DSN, layer="duck_soup_test_pts")
    read_q = read_expr(src_qualified, REPO_ROOT, con=postgres_con)
    read_b = read_expr(src_bare, REPO_ROOT, con=postgres_con)
    assert (
        postgres_con.execute(f"SELECT count(*) FROM {read_q}").fetchone()
        == postgres_con.execute(f"SELECT count(*) FROM {read_b}").fetchone()
    )


@pytest.fixture(autouse=True)
def _clear_fetch_caches():
    # The short-lived cache of fetch_oapif (and fetch_arcgis_rest's, just like it) is a module-level global keyed by
    # (uri, layer, bbox, page_size) — several tests here share the same fake uri/layer/page_size
    # and would otherwise leak cached results (and skipped HTTP calls) across each other.
    sources_mod.services._OAPIF_FETCH_CACHE.clear()
    sources_mod.services._ARCGIS_FETCH_CACHE.clear()
    yield
    sources_mod.services._OAPIF_FETCH_CACHE.clear()
    sources_mod.services._ARCGIS_FETCH_CACHE.clear()


class _FakeResponse:
    def __init__(self, payload: dict):
        self._payload = payload

    def raise_for_status(self):
        pass

    def json(self):
        return self._payload


class _FakeSession:
    """Records calls and hands back canned pages, standing in for requests.Session()."""

    def __init__(self, pages: list[dict]):
        self._pages = pages
        self.calls: list[tuple[str, dict | None]] = []

    def get(self, url, params=None, headers=None, timeout=None):
        self.calls.append((url, params))
        return _FakeResponse(self._pages[len(self.calls) - 1])

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def _patch_session(monkeypatch, pages: list[dict]) -> _FakeSession:
    session = _FakeSession(pages)
    monkeypatch.setattr("requests.Session", lambda: session)
    return session


def test_fetch_oapif_follows_next_link_until_absent(tmp_path: Path, monkeypatch):
    pages = [
        {
            "type": "FeatureCollection",
            "features": [{"type": "Feature", "properties": {"nr": "03"}, "geometry": None}],
            "links": [{"rel": "next", "href": "https://host/ogcapi/collections/fylker/items?offset=1&limit=1"}],
        },
        {
            "type": "FeatureCollection",
            "features": [{"type": "Feature", "properties": {"nr": "11"}, "geometry": None}],
            "links": [],
        },
    ]
    session = _patch_session(monkeypatch, pages)

    src = Source(id="fylker", format="oapif", uri="https://host/ogcapi", layer="fylker", page_size=1)
    out_path = fetch_oapif(src, tmp_path)

    data = json.loads(Path(out_path).read_text(encoding="utf-8"))
    assert [f["properties"]["nr"] for f in data["features"]] == ["03", "11"]
    assert len(session.calls) == 2
    # First request hits the constructed items URL with our own params; the second
    # follows the server's `next` link verbatim (no params re-added).
    assert session.calls[0][0] == "https://host/ogcapi/collections/fylker/items"
    assert session.calls[0][1] == {"limit": 1}
    assert session.calls[1][0] == "https://host/ogcapi/collections/fylker/items?offset=1&limit=1"
    assert session.calls[1][1] is None


def test_fetch_oapif_pushes_bbox_down_on_first_request_only(tmp_path: Path, monkeypatch):
    pages = [
        {
            "type": "FeatureCollection",
            "features": [{"type": "Feature", "properties": {"nr": "03"}, "geometry": None}],
            "links": [{"rel": "next", "href": "https://host/ogcapi/collections/fylker/items?offset=1&limit=1"}],
        },
        {
            "type": "FeatureCollection",
            "features": [{"type": "Feature", "properties": {"nr": "11"}, "geometry": None}],
            "links": [],
        },
    ]
    session = _patch_session(monkeypatch, pages)

    src = Source(id="fylker", format="oapif", uri="https://host/ogcapi", layer="fylker", page_size=1)
    fetch_oapif(src, tmp_path, bbox=(4.0, 58.0, 6.0, 60.0))

    assert session.calls[0][1] == {"limit": 1, "bbox": "4.0,58.0,6.0,60.0"}
    # next link already encodes the bbox server-side, so it isn't re-added locally.
    assert session.calls[1][1] is None


class _FakeGetResponse:
    def __init__(self, payload: dict):
        self._payload = payload

    def raise_for_status(self):
        pass

    def json(self):
        return self._payload


class _FakeWfsResponse:
    def __init__(self, content: bytes = b"<wfs:FeatureCollection/>", status_code: int = 200):
        self.content = content
        self.status_code = status_code

    def raise_for_status(self):
        pass


_TYPENAME_MANDATORY = (
    b'<?xml version="1.0"?><ows:ExceptionReport xmlns:ows="http://www.opengis.net/ows" '
    b'version="1.1.0"><ows:Exception exceptionCode="MissingParameterValue">'
    b"<ows:ExceptionText>TYPENAME is mandatory</ows:ExceptionText></ows:Exception>"
    b"</ows:ExceptionReport>"
)


def _record_wfs_gets(monkeypatch, answers: list[_FakeWfsResponse]) -> list[str]:
    calls: list[str] = []

    def fake_get(url, timeout=None, **kw):
        calls.append(url)
        return answers[len(calls) - 1]

    monkeypatch.setattr("requests.get", fake_get)
    return calls


@pytest.mark.parametrize("rejection", [
    _FakeWfsResponse(_TYPENAME_MANDATORY, status_code=400),
    _FakeWfsResponse(_TYPENAME_MANDATORY, status_code=200),  # an exception report as "OK"
])
def test_fetch_wfs_retries_in_1_1_0_when_2_0_0_is_refused(tmp_path: Path, monkeypatch, rejection):
    calls = _record_wfs_gets(monkeypatch, [rejection, _FakeWfsResponse()])

    src = Source(id="a", format="wfs", uri="https://host/wfs", layer="app:Fylke", crs="EPSG:25833")
    out = fetch_wfs(src, tmp_path)

    assert "VERSION=2.0.0" in calls[0] and "TYPENAMES=app%3AFylke" in calls[0]
    assert "VERSION=1.1.0" in calls[1] and "TYPENAME=app%3AFylke" in calls[1]
    assert "TYPENAMES" not in calls[1]
    assert "SRSNAME=urn%3Aogc%3Adef%3Acrs%3AEPSG%3A%3A25833" in calls[1]
    assert Path(out).read_bytes() == b"<wfs:FeatureCollection/>"


def test_fetch_wfs_uses_the_version_in_the_uri_without_retrying(tmp_path: Path, monkeypatch):
    calls = _record_wfs_gets(monkeypatch, [_FakeWfsResponse()])

    src = Source(id="a", format="wfs", uri="https://host/wfs?VERSION=1.0.0", layer="x", crs="EPSG:4258")
    fetch_wfs(src, tmp_path)

    assert len(calls) == 1
    assert "VERSION=1.0.0" in calls[0] and "TYPENAME=x" in calls[0]
    assert "SRSNAME=EPSG%3A4258" in calls[0]


def test_fetch_wfs_reports_the_servers_exception_text(tmp_path: Path, monkeypatch):
    refused = _FakeWfsResponse(_TYPENAME_MANDATORY, status_code=400)
    _record_wfs_gets(monkeypatch, [refused, refused])

    src = Source(id="a", format="wfs", uri="https://host/wfs", layer="x")
    with pytest.raises(RuntimeError, match="WFS 1.1.0: HTTP 400: TYPENAME is mandatory"):
        fetch_wfs(src, tmp_path)


def test_fetch_wfs_does_not_retry_an_authorisation_error(tmp_path: Path, monkeypatch):
    calls = _record_wfs_gets(monkeypatch, [_FakeWfsResponse(b"denied", status_code=403)])

    src = Source(id="a", format="wfs", uri="https://host/wfs", layer="x")
    with pytest.raises(RuntimeError, match="HTTP 403"):
        fetch_wfs(src, tmp_path)
    assert len(calls) == 1


def test_fetch_oapif_asks_for_geojson(tmp_path: Path, monkeypatch):
    # ldproxy answers `Accept: application/json` on /items with 406 Not Acceptable.
    sent: list[dict] = []
    page = {"type": "FeatureCollection", "features": [], "links": []}

    class _Session(_FakeSession):
        def get(self, url, params=None, headers=None, timeout=None):
            sent.append(headers)
            return super().get(url, params, headers, timeout)

    session = _Session([page, page])
    monkeypatch.setattr("requests.Session", lambda: session)

    fetch_oapif(Source(id="a", format="oapif", uri="https://h/api", layer="c"), tmp_path)
    assert sent[0]["Accept"] == "application/geo+json, application/json;q=0.9"

    sources_mod.services._OAPIF_FETCH_CACHE.clear()
    session.calls.clear()
    fetch_oapif(Source(id="a", format="oapif", uri="https://h/api", layer="c",
                       headers={"accept": "text/plain"}), tmp_path)
    assert {k.lower(): v for k, v in sent[1].items()}["accept"] == "text/plain"
    assert "Accept" not in sent[1]


def test_fetch_wfs_requests_srsname_matching_source_crs(tmp_path: Path, monkeypatch):
    # Regression test: without an explicit SRSNAME, the server picks its own default
    # response CRS, which may not match `src.crs` — engine.py then reprojects the fetched
    # geometry assuming it's already in `src.crs`, silently corrupting coordinates when the
    # two disagree (e.g. treating raw lon/lat degrees as UTM33N metres).
    calls: list[str] = []

    def fake_get(url, timeout=None, **kw):
        calls.append(url)
        return _FakeWfsResponse()

    monkeypatch.setattr("requests.get", fake_get)

    src = Source(id="a", format="wfs", uri="https://host/wfs", layer="app:Fylke", crs="EPSG:25833")
    fetch_wfs(src, tmp_path)

    assert "SRSNAME=urn%3Aogc%3Adef%3Acrs%3AEPSG%3A%3A25833" in calls[0]


def test_fetch_wfs_omits_srsname_when_source_crs_unset(tmp_path: Path, monkeypatch):
    calls: list[str] = []

    def fake_get(url, timeout=None, **kw):
        calls.append(url)
        return _FakeWfsResponse()

    monkeypatch.setattr("requests.get", fake_get)

    src = Source(id="a", format="wfs", uri="https://host/wfs", layer="app:Fylke")
    fetch_wfs(src, tmp_path)

    assert "SRSNAME" not in calls[0]


def test_fetch_arcgis_rest_joins_service_root_and_layer(tmp_path: Path, monkeypatch):
    calls: list[tuple[str, dict]] = []

    def fake_get(url, params=None, timeout=None, **kw):
        calls.append((url, params))
        return _FakeGetResponse({"features": []})

    monkeypatch.setattr("requests.get", fake_get)

    src = Source(id="a", format="arcgis_rest", uri="https://host/arcgis/rest/services/Foo/MapServer", layer="0")
    fetch_arcgis_rest(src, tmp_path)

    assert calls[0][0] == "https://host/arcgis/rest/services/Foo/MapServer/0/query"


def test_fetch_arcgis_rest_full_endpoint_without_layer_unchanged(tmp_path: Path, monkeypatch):
    calls: list[tuple[str, dict]] = []

    def fake_get(url, params=None, timeout=None, **kw):
        calls.append((url, params))
        return _FakeGetResponse({"features": []})

    monkeypatch.setattr("requests.get", fake_get)

    src = Source(id="a", format="arcgis_rest", uri="https://host/arcgis/rest/services/Foo/MapServer/0")
    fetch_arcgis_rest(src, tmp_path)

    assert calls[0][0] == "https://host/arcgis/rest/services/Foo/MapServer/0/query"


def test_fetch_arcgis_rest_pages_until_short_batch(tmp_path: Path, monkeypatch):
    pages = [
        {
            "features": [
                {"type": "Feature", "properties": {"nr": "03"}, "geometry": None},
                {"type": "Feature", "properties": {"nr": "07"}, "geometry": None},
            ],
            "exceededTransferLimit": True,
        },
        {"features": [{"type": "Feature", "properties": {"nr": "11"}, "geometry": None}]},
    ]
    calls: list[dict] = []

    def fake_get(url, params=None, timeout=None, **kw):
        calls.append(params)
        return _FakeGetResponse(pages[len(calls) - 1])

    monkeypatch.setattr("requests.get", fake_get)

    src = Source(id="a", format="arcgis_rest", uri="https://host/arcgis/rest/services/Foo/MapServer", layer="0", page_size=2)
    out_path = fetch_arcgis_rest(src, tmp_path)

    data = json.loads(Path(out_path).read_text(encoding="utf-8"))
    assert [f["properties"]["nr"] for f in data["features"]] == ["03", "07", "11"]
    assert len(calls) == 2
    assert calls[0]["resultOffset"] == 0
    assert calls[1]["resultOffset"] == 2


def test_fetch_arcgis_rest_sample_stops_after_first_page(tmp_path: Path, monkeypatch):
    # A layer with far more rows than fit on one page: without `sample`, fetch_arcgis_rest
    # would keep paging (exceededTransferLimit True) until it downloaded everything, which
    # makes something as cheap as a schema preview take as long as a full run.
    pages = [
        {
            "features": [
                {"type": "Feature", "properties": {"nr": "03"}, "geometry": None},
                {"type": "Feature", "properties": {"nr": "07"}, "geometry": None},
            ],
            "exceededTransferLimit": True,
        },
        {"features": [{"type": "Feature", "properties": {"nr": "11"}, "geometry": None}]},
    ]
    calls: list[dict] = []

    def fake_get(url, params=None, timeout=None, **kw):
        calls.append(params)
        return _FakeGetResponse(pages[len(calls) - 1])

    monkeypatch.setattr("requests.get", fake_get)

    src = Source(id="a", format="arcgis_rest", uri="https://host/arcgis/rest/services/Foo/MapServer", layer="0", page_size=2)
    out_path = fetch_arcgis_rest(src, tmp_path, sample=True)

    data = json.loads(Path(out_path).read_text(encoding="utf-8"))
    assert [f["properties"]["nr"] for f in data["features"]] == ["03", "07"]
    assert len(calls) == 1


def test_fetch_oapif_sample_stops_after_first_page(tmp_path: Path, monkeypatch):
    pages = [
        {
            "type": "FeatureCollection",
            "features": [{"type": "Feature", "properties": {"nr": "03"}, "geometry": None}],
            "links": [{"rel": "next", "href": "https://host/ogcapi/collections/fylker/items?offset=1&limit=1"}],
        },
    ]
    session = _patch_session(monkeypatch, pages)

    src = Source(id="fylker", format="oapif", uri="https://host/ogcapi", layer="fylker", page_size=1)
    out_path = fetch_oapif(src, tmp_path, sample=True)

    data = json.loads(Path(out_path).read_text(encoding="utf-8"))
    assert [f["properties"]["nr"] for f in data["features"]] == ["03"]
    assert len(session.calls) == 1


def test_fetch_oapif_max_features_stops_paging_once_reached(tmp_path: Path, monkeypatch):
    # Three pages available, but a preview only needs the first two features worth of pages —
    # without max_features, fetch_oapif would keep following `next` until page 3.
    pages = [
        {
            "type": "FeatureCollection",
            "features": [{"type": "Feature", "properties": {"nr": "03"}, "geometry": None}],
            "links": [{"rel": "next", "href": "https://host/ogcapi/collections/fylker/items?offset=1&limit=1"}],
        },
        {
            "type": "FeatureCollection",
            "features": [{"type": "Feature", "properties": {"nr": "11"}, "geometry": None}],
            "links": [{"rel": "next", "href": "https://host/ogcapi/collections/fylker/items?offset=2&limit=1"}],
        },
        {
            "type": "FeatureCollection",
            "features": [{"type": "Feature", "properties": {"nr": "15"}, "geometry": None}],
            "links": [],
        },
    ]
    session = _patch_session(monkeypatch, pages)

    src = Source(id="fylker", format="oapif", uri="https://host/ogcapi", layer="fylker", page_size=1)
    out_path = fetch_oapif(src, tmp_path, max_features=2)

    data = json.loads(Path(out_path).read_text(encoding="utf-8"))
    assert [f["properties"]["nr"] for f in data["features"]] == ["03", "11"]
    assert len(session.calls) == 2


def test_fetch_oapif_second_call_reuses_cached_fetch(tmp_path: Path, monkeypatch):
    # Mirrors the web editor's real sequence: selecting a collection triggers a sample
    # fetch (schema inspection), which immediately triggers a live preview fetch for the
    # same collection/bbox/page_size. The second call shouldn't need the network at all —
    # the first call's page already covers what the second one needs.
    pages = [
        {
            "type": "FeatureCollection",
            "features": [
                {"type": "Feature", "properties": {"nr": "03"}, "geometry": None},
                {"type": "Feature", "properties": {"nr": "07"}, "geometry": None},
            ],
            "links": [{"rel": "next", "href": "https://host/ogcapi/collections/fylker/items?offset=2&limit=2"}],
        },
    ]
    session = _patch_session(monkeypatch, pages)

    src = Source(id="fylker", format="oapif", uri="https://host/ogcapi", layer="fylker", page_size=2)
    fetch_oapif(src, tmp_path, sample=True)  # schema inspection sample
    assert len(session.calls) == 1

    out_path = fetch_oapif(src, tmp_path, max_features=1)  # immediate preview, needs <= what's cached
    data = json.loads(Path(out_path).read_text(encoding="utf-8"))
    assert [f["properties"]["nr"] for f in data["features"]] == ["03"]
    assert len(session.calls) == 1  # no second HTTP call


def test_fetch_oapif_cache_expires_after_ttl(tmp_path: Path, monkeypatch):
    pages = [
        {
            "type": "FeatureCollection",
            "features": [{"type": "Feature", "properties": {"nr": "03"}, "geometry": None}],
            "links": [],
        },
        {
            "type": "FeatureCollection",
            "features": [{"type": "Feature", "properties": {"nr": "99"}, "geometry": None}],
            "links": [],
        },
    ]
    session = _patch_session(monkeypatch, pages)

    fake_now = [1_000_000.0]
    monkeypatch.setattr(sources_mod.services.time, "time", lambda: fake_now[0])

    src = Source(id="fylker", format="oapif", uri="https://host/ogcapi", layer="fylker", page_size=1)
    fetch_oapif(src, tmp_path, sample=True)
    assert len(session.calls) == 1

    fake_now[0] += sources_mod.services._OAPIF_CACHE_TTL + 1
    out_path = fetch_oapif(src, tmp_path, sample=True)
    data = json.loads(Path(out_path).read_text(encoding="utf-8"))
    assert [f["properties"]["nr"] for f in data["features"]] == ["99"]
    assert len(session.calls) == 2


# -- pyogrio fallback for files ST_Read can't handle (>= 2 GiB on Windows) -------------
# _ST_READ_MAX_BYTES is patched down to 1 byte so the small committed fixtures take the
# pyogrio path; the real trigger is a 2 GiB+ file, far too big to commit.


@pytest.fixture()
def force_pyogrio(monkeypatch):
    monkeypatch.setattr(sources_mod.settings, "ST_READ_MAX_BYTES", 1)


def _describe(con, expr: str) -> list[tuple[str, str]]:
    return [(r[0], str(r[1])) for r in con.execute(f"DESCRIBE SELECT * FROM {expr}").fetchall()]


@pytest.mark.parametrize("fmt,uri", [
    ("flatgeobuf", "data/test.fgb"),
    ("gpkg", "data/castles_and_parks.gpkg"),
])
def test_read_expr_pyogrio_matches_st_read_schema_and_rows(
    spatial_con, tmp_path: Path, monkeypatch, fmt, uri
):
    src = Source(id="s", format=fmt, uri=uri)
    st_read = read_expr(src, tmp_path, con=spatial_con)

    monkeypatch.setattr(sources_mod.settings, "ST_READ_MAX_BYTES", 1)
    via_pyogrio = read_expr(src, tmp_path, con=spatial_con)

    assert not via_pyogrio.startswith(("ST_Read", "(SELECT"))  # a temp table, not ST_Read
    assert _describe(spatial_con, via_pyogrio) == _describe(spatial_con, st_read)
    count = "SELECT count(*), sum(ST_Area(geom) + ST_Length(geom)) FROM {}"
    assert (
        spatial_con.execute(count.format(via_pyogrio)).fetchone()
        == pytest.approx(spatial_con.execute(count.format(st_read)).fetchone())
    )


def test_read_expr_pyogrio_pushes_down_bbox_in_layer_crs(spatial_con, tmp_path: Path, force_pyogrio):
    # castles_and_parks is EPSG:3857, so the WGS84 preview bbox has to be transformed into
    # the layer's CRS before it can be used as GDAL's spatial filter.
    bbox = (10.0, 59.0, 12.0, 61.0)
    src = Source(id="s", format="gpkg", uri="data/castles_and_parks.gpkg")
    table = read_expr(src, tmp_path, con=spatial_con, bbox=bbox)

    env = (
        "ST_Transform(ST_MakeEnvelope(10.0, 59.0, 12.0, 61.0), 'EPSG:4326', 'EPSG:3857', "
        "always_xy := true)"
    )
    (read,) = spatial_con.execute(f"SELECT count(*) FROM {table}").fetchone()
    (exact,) = spatial_con.execute(
        f"SELECT count(*) FROM {table} WHERE ST_Intersects(geom, {env})"
    ).fetchone()
    (total,) = spatial_con.execute(
        "SELECT count(*) FROM ST_Read('data/castles_and_parks.gpkg')"
    ).fetchone()
    (expected,) = spatial_con.execute(
        f"SELECT count(*) FROM ST_Read('data/castles_and_parks.gpkg') WHERE ST_Intersects(geom, {env})"
    ).fetchone()
    assert 0 < exact == expected  # nothing the engine's exact filter would keep is lost
    assert read < total  # ...and the read really was narrowed down


def test_read_expr_pyogrio_honors_max_features_and_sample(spatial_con, tmp_path: Path, force_pyogrio):
    src = Source(id="s", format="gpkg", uri="data/castles_and_parks.gpkg")
    limited = read_expr(src, tmp_path, con=spatial_con, max_features=3)
    assert spatial_con.execute(f"SELECT count(*) FROM {limited}").fetchone() == (3,)

    sampled = read_expr(src, tmp_path, con=spatial_con, sample=True)
    assert spatial_con.execute(f"SELECT count(*) FROM {sampled}").fetchone() == (
        sources_mod.settings.PYOGRIO_SAMPLE_ROWS,
    )


def test_needs_pyogrio_reader_only_above_threshold(tmp_path: Path, monkeypatch):
    f = tmp_path / "x.gpkg"
    f.write_bytes(b"0" * 10)
    gdb = tmp_path / "x.gdb"
    gdb.mkdir()
    (gdb / "a0000000a.gdbtable").write_bytes(b"0" * 10)

    monkeypatch.setattr(sources_mod.settings, "ST_READ_MAX_BYTES", None)  # non-Windows
    assert not sources_mod.needs_pyogrio_reader(str(f))

    monkeypatch.setattr(sources_mod.settings, "ST_READ_MAX_BYTES", 10)
    assert sources_mod.needs_pyogrio_reader(str(f))
    assert sources_mod.needs_pyogrio_reader(str(gdb))  # largest file inside the folder
    assert not sources_mod.needs_pyogrio_reader("https://example.com/x.gpkg")

    monkeypatch.setattr(sources_mod.settings, "ST_READ_MAX_BYTES", 11)
    assert not sources_mod.needs_pyogrio_reader(str(f))


# ---- json (plain records via read_json) ----

def _write_json(tmp_path: Path, name: str, data) -> str:
    p = tmp_path / name
    p.write_text(json.dumps(data), encoding="utf-8")
    return str(p).replace("\\", "/")


def test_read_expr_json_array_of_records(spatial_con, tmp_path):
    uri = _write_json(tmp_path, "a.json", [{"id": 1, "name": "A"}, {"id": 2, "name": "B"}])
    read = read_expr(Source(id="j", format="json", uri=uri), tmp_path, con=spatial_con)
    assert spatial_con.execute(f"SELECT id, name FROM {read} ORDER BY id").fetchall() == [
        (1, "A"), (2, "B"),
    ]


def test_read_expr_json_records_path_unnests_nested_array(spatial_con, tmp_path):
    uri = _write_json(tmp_path, "n.json", {"meta": {"count": 2}, "data": {"items": [
        {"id": 1, "address": {"city": "Oslo"}},
        {"id": 2, "address": {"city": "Bergen"}},
    ]}})
    src = Source(id="j", format="json", uri=uri, records="data.items")
    read = read_expr(src, tmp_path, con=spatial_con)
    cols = [c[0] for c in spatial_con.execute(f"DESCRIBE SELECT * FROM {read}").fetchall()]
    assert cols == ["id", "address"]
    rows = spatial_con.execute(f"SELECT id, address.city FROM {read} ORDER BY id").fetchall()
    assert rows == [(1, "Oslo"), (2, "Bergen")]


def test_read_expr_json_xy_fields_handle_mixed_type_values(spatial_con, tmp_path):
    # "5.3" as a string in one record and a number in the other makes read_json type the
    # column JSON, which a plain TRY_CAST(... AS DOUBLE) turns into NULL.
    uri = _write_json(tmp_path, "xy.json", [
        {"id": 1, "lon": 10.7, "lat": 59.9},
        {"id": 2, "lon": "5.3", "lat": 60.4},
    ])
    src = Source(id="j", format="json", uri=uri, crs="EPSG:4326", x_field="lon", y_field="lat")
    read = read_expr(src, tmp_path, con=spatial_con)
    rows = spatial_con.execute(f"SELECT id, ST_AsText(geom) FROM {read} ORDER BY id").fetchall()
    assert rows == [(1, "POINT (10.7 59.9)"), (2, "POINT (5.3 60.4)")]


def test_read_expr_json_geom_field_nested_geojson_object(spatial_con, tmp_path):
    uri = _write_json(tmp_path, "g.json", {"items": [
        {"id": 1, "geometry": {"type": "Point", "coordinates": [10.7, 59.9]}},
        {"id": 2, "geometry": {"type": "LineString", "coordinates": [[0, 0], [1, 1]]}},
        {"id": 3, "geometry": None},
    ]})
    src = Source(id="j", format="json", uri=uri, records="items", crs="EPSG:4326", geom_field="geometry")
    read = read_expr(src, tmp_path, con=spatial_con)
    rows = spatial_con.execute(f"SELECT id, ST_AsText(geom) FROM {read} ORDER BY id").fetchall()
    assert rows == [(1, "POINT (10.7 59.9)"), (2, "LINESTRING (0 0, 1 1)"), (3, None)]


def test_read_expr_json_geom_field_text_wkt_and_geojson(spatial_con, tmp_path):
    uri = _write_json(tmp_path, "t.json", [
        {"id": 1, "g": "POINT(1 2)"},
        {"id": 2, "g": '{"type": "Point", "coordinates": [3, 4]}'},
    ])
    src = Source(id="j", format="json", uri=uri, crs="EPSG:4326", geom_field="g")
    read = read_expr(src, tmp_path, con=spatial_con)
    rows = spatial_con.execute(f"SELECT id, ST_AsText(geom) FROM {read} ORDER BY id").fetchall()
    assert rows == [(1, "POINT (1 2)"), (2, "POINT (3 4)")]


def test_read_expr_json_geom_field_unparseable_geojson_becomes_null(spatial_con, tmp_path):
    uri = _write_json(tmp_path, "t.json", [
        {"id": 1, "g": '{"type": "Point", "coordinates": [3, 4]}'},
        {"id": 2, "g": '{"type": "Point"'},
    ])
    src = Source(id="j", format="json", uri=uri, crs="EPSG:4326", geom_field="g")
    read = read_expr(src, tmp_path, con=spatial_con)
    rows = spatial_con.execute(f"SELECT id, ST_AsText(geom) FROM {read} ORDER BY id").fetchall()
    assert rows == [(1, "POINT (3 4)"), (2, None)]


def test_json_plan_expr_needs_no_connection():
    src = Source(id="j", format="json", uri="https://example.com/x.json", records="data.items")
    expr = read_expr(src, REPO_ROOT, con=None)
    assert "read_json('https://example.com/x.json'" in expr
    assert '"data"."items"' in expr


# ---- remote file download (fetch_remote_file) ----

class _FakeStreamResponse:
    def __init__(self, body: bytes):
        self._body = body

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def raise_for_status(self):
        pass

    def iter_content(self, chunk_size=1):
        yield self._body


@pytest.fixture()
def _remote_cache(monkeypatch, tmp_path):
    monkeypatch.setattr(sources_mod.settings, "REMOTE_CACHE_DIR", tmp_path / "remote")


def test_fetch_remote_file_keeps_url_name_and_caches(monkeypatch, _remote_cache):
    calls = []

    def fake_get(url, **kwargs):
        calls.append(url)
        return _FakeStreamResponse(b"id;name\n1;A\n")

    monkeypatch.setattr("requests.get", fake_get)
    url = "https://example.com/export/segmentert.csv?fylke=56"
    path = sources_mod.fetch_remote_file(url, "csv")
    assert Path(path).name == "segmentert.csv"
    assert Path(path).read_bytes() == b"id;name\n1;A\n"
    assert sources_mod.fetch_remote_file(url, "csv") == path
    assert calls == [url]  # reused: previews keep the download until refreshed

    refreshed = sources_mod.fetch_remote_file(url, "csv", fresh=True)
    assert len(calls) == 2 and refreshed != path
    assert sources_mod.fetch_remote_file(url, "csv") == refreshed  # the newest one wins


def test_fresh_downloads_fetches_once_per_run(monkeypatch, _remote_cache):
    calls = []
    monkeypatch.setattr(
        "requests.get",
        lambda url, **kw: calls.append(url) or _FakeStreamResponse(b"a\n1\n"),
    )
    url = "https://example.com/x.csv"
    sources_mod.fetch_remote_file(url, "csv")  # an earlier preview's download
    with sources_mod.fresh_downloads():
        first = sources_mod.fetch_remote_file(url, "csv")  # a run: fetched again...
        second = sources_mod.fetch_remote_file(url, "csv")  # ...once, however often it's read
    assert len(calls) == 2 and first == second


def test_fresh_downloads_max_age_reuses_a_recent_download(monkeypatch, _remote_cache):
    calls = []
    monkeypatch.setattr(
        "requests.get",
        lambda url, **kw: calls.append(url) or _FakeStreamResponse(b"a\n1\n"),
    )
    url = "https://example.com/x.csv"
    earlier = Path(sources_mod.fetch_remote_file(url, "csv"))  # a preview's download
    os.utime(earlier, (earlier.stat().st_atime - 600, earlier.stat().st_mtime - 600))  # 10 min ago
    log: list[str] = []
    with sources_mod.fresh_downloads(max_age=3600):
        assert sources_mod.fetch_remote_file(url, "csv", log.append) == str(earlier)
    assert len(calls) == 1
    assert log == [f"Using the download of {url} from 10 min ago"]
    with sources_mod.fresh_downloads(max_age=300):  # older than 5 min: fetched again
        assert sources_mod.fetch_remote_file(url, "csv") != str(earlier)
    assert len(calls) == 2


def test_fetch_remote_file_adds_format_extension(monkeypatch, _remote_cache):
    monkeypatch.setattr(
        "requests.get", lambda url, **kw: _FakeStreamResponse(b"[]")
    )
    path = sources_mod.fetch_remote_file("https://example.com/api/export?id=5", "json")
    assert Path(path).name == "export.json"


def test_should_download():
    assert sources_mod.should_download("https://x/a.csv", "csv")
    assert sources_mod.should_download("https://x/a.shp.zip", "shp")
    assert not sources_mod.should_download("https://x/a.shp", "shp")  # sidecars need /vsicurl/
    assert not sources_mod.should_download("data/a.csv", "csv")


def test_read_expr_remote_json_is_downloaded(monkeypatch, spatial_con, tmp_path, _remote_cache):
    body = json.dumps({"results": [{"id": 1}, {"id": 2}]}).encode()
    monkeypatch.setattr(
        "requests.get", lambda url, **kw: _FakeStreamResponse(body)
    )
    src = Source(id="j", format="json", uri="https://example.com/places?x=1", records="results")
    read = read_expr(src, tmp_path, con=spatial_con)
    assert spatial_con.execute(f"SELECT count(*) FROM {read}").fetchone() == (2,)


def test_fetch_remote_file_new_download_does_not_overwrite_previous(monkeypatch, _remote_cache):
    # On Windows a file still open elsewhere can't be replaced, so each download gets its
    # own folder; the older one is removed once nothing can still be using it.
    monkeypatch.setattr(
        "requests.get", lambda url, **kw: _FakeStreamResponse(b"a\n1\n")
    )
    first = Path(sources_mod.fetch_remote_file("https://example.com/x.csv", "csv"))
    second = Path(sources_mod.fetch_remote_file("https://example.com/x.csv", "csv", fresh=True))
    assert first != second and first.name == second.name == "x.csv"
    # A query already running against the first (a long run, in another process) may still
    # re-open it, so it's kept for _SUPERSEDED_GRACE...
    assert first.exists() and second.exists()
    old = first.parent
    os.utime(old, (old.stat().st_atime - 7200, old.stat().st_mtime - 7200))
    third = Path(sources_mod.fetch_remote_file("https://example.com/x.csv", "csv", fresh=True))
    # ...and then removed; the recent second one survives.
    assert third.exists() and second.exists() and not first.exists()


def test_two_processes_do_not_delete_each_others_parquet_copy(
    monkeypatch, spatial_con, tmp_path, _remote_cache, _tabular_cache
):
    monkeypatch.setattr(
        "requests.get", lambda url, **kw: _FakeStreamResponse(b"id\n1\n2\n")
    )
    src = Source(id="r", format="csv", uri="https://example.com/r.csv")
    read_a = read_expr(src, tmp_path, con=spatial_con)  # the editor's preview
    with sources_mod.fresh_downloads():  # a run, e.g. `duck-soup run` alongside it
        read_b = read_expr(src, tmp_path, con=spatial_con)
    assert read_a != read_b
    # Process A's copy is still there for it to keep reading.
    assert spatial_con.execute(f"SELECT count(*) FROM {read_a}").fetchone() == (2,)
    assert len(list((tmp_path / "tabular").glob("*.parquet"))) == 2


@pytest.fixture()
def _tabular_cache(monkeypatch, tmp_path):
    monkeypatch.setattr(sources_mod.settings, "TABULAR_CACHE_DIR", tmp_path / "tabular")
    monkeypatch.setattr(sources_mod.settings, "TABULAR_CACHE_MIN_BYTES", 0)


def test_read_expr_large_csv_reads_from_parquet_copy(spatial_con, _tabular_cache):
    src = Source(id="pts", format="csv", uri="data/test_wkt.csv", crs="EPSG:4326", geom_field="geom_col")
    read = read_expr(src, REPO_ROOT, con=spatial_con)
    assert "read_parquet(" in read and "ST_Read(" not in read
    rows = spatial_con.execute(f"SELECT name, ST_AsText(geom) FROM {read} ORDER BY name").fetchall()
    assert ("Operahuset", "POINT (10.7527 59.9075)") in rows


def test_tabular_parquet_copy_matches_st_read_and_follows_file_changes(
    spatial_con, tmp_path, _tabular_cache
):
    csv = tmp_path / "t.csv"
    csv.write_text("id,name\n1,A\n2,B\n", encoding="utf-8")
    uri = str(csv).replace("\\", "/")
    direct = spatial_con.execute(f"SELECT * FROM ST_Read('{uri}') ORDER BY 1").fetchall()
    read = read_expr(Source(id="t", format="csv", uri=uri), tmp_path, con=spatial_con)
    assert spatial_con.execute(f"SELECT * FROM {read} ORDER BY 1").fetchall() == direct

    csv.write_text("id,name\n1,A\n2,B\n3,C\n", encoding="utf-8")
    os.utime(csv, ns=(csv.stat().st_atime_ns, csv.stat().st_mtime_ns + 10**9))
    read2 = read_expr(Source(id="t", format="csv", uri=uri), tmp_path, con=spatial_con)
    assert read2 != read
    assert spatial_con.execute(f"SELECT count(*) FROM {read2}").fetchone() == (3,)
    assert len(list((tmp_path / "tabular").glob("*.parquet"))) == 1  # old copy removed


# ---- background preparation for the editor (prepare_source) ----

def _wait_prepared(src, timeout=20.0):
    import time as _t
    end = _t.monotonic() + timeout
    while _t.monotonic() < end:
        prog = sources_mod.prepare_source(src)
        if prog is None or prog["stage"] == "error":
            return prog
        _t.sleep(0.05)
    raise AssertionError("prepare_source never finished")


def test_prepare_source_local_small_file_is_ready():
    assert sources_mod.prepare_source(Source(id="p", format="csv", uri="data/test_wkt.csv")) is None


def test_prepare_source_downloads_and_converts_in_background(
    monkeypatch, spatial_con, tmp_path, _remote_cache, _tabular_cache
):
    import threading as _th

    release = _th.Event()

    class _SlowResponse(_FakeStreamResponse):
        def iter_content(self, chunk_size=1):
            release.wait(5)
            yield self._body

    monkeypatch.setattr(
        "requests.get",
        lambda url, **kw: _SlowResponse(b"id,name\n1,A\n2,B\n"),
    )
    src = Source(id="r", format="csv", uri="https://example.com/r.csv")
    first = sources_mod.prepare_source(src)
    assert first is not None and first["stage"] in ("queued", "download")  # answered at once
    release.set()
    assert _wait_prepared(src) is None

    # Ready now: read_expr finds both the download and the Parquet copy, no new work.
    read = read_expr(src, tmp_path, con=spatial_con)
    assert "read_parquet(" in read
    assert spatial_con.execute(f"SELECT count(*) FROM {read}").fetchone() == (2,)


def test_failed_download_stays_reported_until_retried(monkeypatch, _remote_cache):
    calls = []

    def boom(url, **kw):
        calls.append(url)
        raise ConnectionError("server unreachable")

    monkeypatch.setattr("requests.get", boom)
    src = Source(id="r", format="csv", uri="https://example.com/fail.csv")
    sources_mod.prepare_source(src)
    assert _wait_prepared(src) == {"stage": "error", "error": "server unreachable"}
    # Every request asking again (inspect, preview, counts) gets the same error, no new attempt.
    for _ in range(3):
        assert sources_mod.prepare_source(src) == {"stage": "error", "error": "server unreachable"}
    assert len(calls) == 1

    # Refresh retries...
    assert sources_mod.prepare_source(src, refresh=True)["stage"] != "error"
    assert _wait_prepared(src)["stage"] == "error"
    assert len(calls) == 2
    # ...and so do changed settings, or the error getting old.
    changed = Source(id="r", format="csv", uri=src.uri, header_row=True)
    assert sources_mod.prepare_source(changed)["stage"] != "error"
    assert _wait_prepared(changed)["stage"] == "error"
    monkeypatch.setattr(sources_mod.prepare, "_PREPARE_ERROR_TTL", 0.0)
    assert sources_mod.prepare_source(changed)["stage"] != "error"
    monkeypatch.setattr(sources_mod.prepare, "_PREPARE_ERROR_TTL", 60.0)
    _wait_prepared(changed)
    assert len(calls) == 4


def test_different_urls_download_in_parallel(monkeypatch, _remote_cache):
    import threading as _th

    release_slow = _th.Event()

    def fake_get(url, **kw):
        class _R(_FakeStreamResponse):
            def iter_content(self, chunk_size=1):
                if "slow" in url:
                    release_slow.wait(5)
                yield self._body
        return _R(b"a\n1\n")

    monkeypatch.setattr("requests.get", fake_get)
    slow = _th.Thread(target=sources_mod.fetch_remote_file, args=("https://example.com/slow.csv", "csv"))
    slow.start()
    try:
        # Finishes while the other URL is still downloading (one shared lock made it wait).
        done = _th.Thread(target=sources_mod.fetch_remote_file, args=("https://example.com/fast.csv", "csv"))
        done.start()
        done.join(3)
        assert not done.is_alive()
        assert slow.is_alive()
    finally:
        release_slow.set()
        slow.join(5)


def test_run_reuses_a_download_in_progress(monkeypatch, _remote_cache):
    import threading as _th

    release = _th.Event()
    calls = []

    def fake_get(url, **kw):
        calls.append(url)

        class _R(_FakeStreamResponse):
            def iter_content(self, chunk_size=1):
                release.wait(5)
                yield self._body
        return _R(b"a\n1\n")

    monkeypatch.setattr("requests.get", fake_get)
    url = "https://example.com/r.csv"
    preview = _th.Thread(target=sources_mod.fetch_remote_file, args=(url, "csv"))
    preview.start()
    import time as _t
    _t.sleep(0.2)  # the preview's download is under way
    result = {}

    def run():
        with sources_mod.fresh_downloads():
            result["path"] = sources_mod.fetch_remote_file(url, "csv")

    runner = _th.Thread(target=run)
    runner.start()
    _t.sleep(0.2)
    release.set()
    preview.join(5)
    runner.join(5)
    # The run waited for that download (it finished after the run started) instead of
    # fetching the file a second time.
    assert len(calls) == 1
    assert result["path"] == str(sources_mod.latest_download(url, "csv"))


def test_csv_parquet_copy_ignores_layer_and_geometry_settings(spatial_con, tmp_path, _tabular_cache):
    csv = tmp_path / "pts.csv"
    csv.write_text("name,wkt\nA,POINT(1 2)\n", encoding="utf-8")
    uri = str(csv).replace("\\", "/")
    reads = [
        read_expr(Source(id="p", format="csv", uri=uri), tmp_path, con=spatial_con),
        read_expr(Source(id="p", format="csv", uri=uri, layer="pts"), tmp_path, con=spatial_con),
        read_expr(Source(id="p", format="csv", uri=uri, crs="EPSG:4326", geom_field="wkt"), tmp_path, con=spatial_con),
    ]
    assert len(list((tmp_path / "tabular").glob("*.parquet"))) == 1  # one conversion for all three
    assert spatial_con.execute(f"SELECT ST_AsText(geom) FROM {reads[2]}").fetchone() == ("POINT (1 2)",)


def test_refresh_downloads_again_and_converts_in_background(
    monkeypatch, spatial_con, tmp_path, _remote_cache, _tabular_cache
):
    bodies = iter([b"id\n1\n", b"id\n1\n2\n3\n"])
    monkeypatch.setattr(
        "requests.get", lambda url, **kw: _FakeStreamResponse(next(bodies))
    )
    src = Source(id="r", format="csv", uri="https://example.com/r.csv")
    assert _wait_prepared(src) is None
    info = sources_mod.download_info(src)
    assert info["bytes"] == 5 and info["age"] < 60 and info["parquet"] is True

    assert sources_mod.prepare_source(src) is None  # downloaded: nothing to do
    assert sources_mod.prepare_source(src, refresh=True) is not None  # refresh: a new job
    assert _wait_prepared(src) is None
    read = read_expr(src, tmp_path, con=spatial_con)
    assert spatial_con.execute(f"SELECT count(*) FROM {read}").fetchone() == (3,)


def test_download_info_only_for_downloaded_sources(_remote_cache):
    assert sources_mod.download_info(Source(id="l", format="csv", uri="data/test_wkt.csv")) is None
    assert sources_mod.download_info(Source(id="r", format="csv", uri="https://example.com/none.csv")) is None


def test_crs_extent_warning_accepts_geographic_crs_other_than_4326():
    # ETRS89 (EPSG:4258) is lon/lat degrees too: Norwegian data in it isn't a mismatch.
    warn = sources_mod.crs_extent_warning
    assert warn("EPSG:4258", 9.0, 22.1, 59.1, 69.8) is None
    assert warn("EPSG:4326", 9.0, 22.1, 59.1, 69.8) is None
    assert "EPSG:4326" in warn("EPSG:25833", 9.0, 22.1, 59.1, 69.8)
    assert "too large" in warn("EPSG:4258", 250000, 260000, 6640000, 6650000)
    assert warn("EPSG:25833", 250000, 260000, 6640000, 6650000) is None


@pytest.mark.parametrize("crs,expected", [
    ("EPSG:4326", True), ("EPSG:4619", True), ("EPSG:4807", True), ("IGNF:WGS84G", True),
    ("OGC:CRS84", True), ("EPSG:25833", False), ("EPSG:2263", False), ("EPSG:3413", False),
    ("EPSG:3031", False), ("IGNF:LAMB93", False), ("ESRI:54009", False),
    ("EPSG:999999", None), ("FOO:1", None),
])
def test_probe_crs_tells_geographic_projected_and_unknown(spatial_con, crs, expected):
    # 4807 is in grads, 2263 in feet, 3413/3031 polar stereographic (their origin is a pole).
    assert sources_mod.probe_crs(spatial_con, crs) is expected


def test_remote_download_sends_duck_soups_user_agent(monkeypatch, _remote_cache):
    # overpass-api.de answers the default python-requests agent with a 200 "banned" body.
    sent = {}
    monkeypatch.setattr(
        "requests.get",
        lambda url, **kw: sent.update(kw.get("headers") or {}) or _FakeStreamResponse(b"a\n1\n"),
    )
    sources_mod.fetch_remote_file("https://example.com/ua.csv", "csv", fresh=True)
    assert sent["User-Agent"].startswith("duck-soup/")


def test_with_user_agent_keeps_one_the_headers_already_name():
    from duck_soup.http_headers import USER_AGENT, with_user_agent
    assert with_user_agent() == {"User-Agent": USER_AGENT}
    assert with_user_agent({"Accept": "x"}) == {"Accept": "x", "User-Agent": USER_AGENT}
    assert with_user_agent({"user-agent": "mine"}) == {"user-agent": "mine"}


def test_fetch_wfs_forwards_count_and_maxfeatures(tmp_path: Path, monkeypatch):
    seen_urls: list[str] = []

    class _Resp:
        status_code = 200
        content = b"<wfs:FeatureCollection/>"

    def fake_get(url, **kw):
        seen_urls.append(url)
        return _Resp()

    monkeypatch.setattr("requests.get", fake_get)
    src = Source(id="s", format="wfs", uri="https://host/wfs", layer="app:Pts", crs="EPSG:25833")
    fetch_wfs(src, tmp_path, max_features=15)
    assert "COUNT=15" in seen_urls[0]

    src_11 = Source(id="s11", format="wfs", uri="https://host/wfs?VERSION=1.1.0", layer="Pts")
    fetch_wfs(src_11, tmp_path, max_features=7)
    assert "MAXFEATURES=7" in seen_urls[1]


def test_fetch_arcgis_rest_honors_max_features_and_bbox(tmp_path: Path, monkeypatch):
    sources_mod.services._ARCGIS_FETCH_CACHE.clear()
    calls: list[dict] = []

    class _Resp:
        status_code = 200

        def __init__(self, features):
            self._features = features

        def raise_for_status(self):
            pass

        def json(self):
            return {"type": "FeatureCollection", "features": self._features, "exceededTransferLimit": True}

    def fake_get(url, **kw):
        p = dict(kw.get("params") or {})
        calls.append(p)
        n = p["resultRecordCount"]
        off = p["resultOffset"]
        feats = [{"type": "Feature", "properties": {"id": off + i}, "geometry": None} for i in range(n)]
        return _Resp(feats)

    monkeypatch.setattr("requests.get", fake_get)
    src = Source(id="a", format="arcgis_rest", uri="https://host/MapServer", layer="0", page_size=100)
    out = fetch_arcgis_rest(src, tmp_path, bbox=(10.0, 59.0, 11.0, 60.0), max_features=12)
    data = json.loads(Path(out).read_text(encoding="utf-8"))
    assert len(calls) == 1
    assert calls[0]["resultRecordCount"] == 12
    assert calls[0]["geometry"] == "10.0,59.0,11.0,60.0"
    assert len(data["features"]) == 12


def test_fetch_oapif_caps_limit_to_max_features(tmp_path: Path, monkeypatch):
    sources_mod.services._OAPIF_FETCH_CACHE.clear()
    seen_params: list[dict | None] = []

    class _Resp:
        status_code = 200

        def raise_for_status(self):
            pass

        def json(self):
            return {"type": "FeatureCollection", "features": [{"type": "Feature", "properties": {"id": 1}, "geometry": None}], "links": []}

    class _Sess:
        def __enter__(self): return self
        def __exit__(self, *a): return False
        def get(self, url, **kw):
            seen_params.append(kw.get("params"))
            return _Resp()

    monkeypatch.setattr("requests.Session", _Sess)
    src = Source(id="o", format="oapif", uri="https://host/api", layer="items", page_size=2000)
    fetch_oapif(src, tmp_path, max_features=15)
    assert seen_params[0]["limit"] == 15


def test_http_get_with_retry_recovers_from_502(monkeypatch):
    monkeypatch.setattr("time.sleep", lambda _s: None)
    attempts = {"n": 0}

    class _Resp:
        def __init__(self, status_code):
            self.status_code = status_code
            self.headers = {}
            self.closed = False

        def close(self):
            self.closed = True

    def fake_get(url, **kw):
        attempts["n"] += 1
        return _Resp(502 if attempts["n"] < 3 else 200)

    monkeypatch.setattr("requests.get", fake_get)
    resp = http_get_with_retry("https://overpass-api.de/api/interpreter", retries=3, backoff=0.01)
    assert resp.status_code == 200
    assert attempts["n"] == 3


def _write_features(path: Path, features: list[dict]) -> str:
    fc = {"type": "FeatureCollection", "features": features}
    path.write_text(json.dumps(fc), encoding="utf-8")
    return str(path).replace("\\", "/")


def _pt_feature(lon: float, lat: float, props: dict, fid=None) -> dict:
    f = {
        "type": "Feature",
        "properties": props,
        "geometry": {"type": "Point", "coordinates": [lon, lat]},
    }
    if fid is not None:
        f["id"] = fid
    return f


def test_read_expr_handles_duplicate_ogc_fid_property(tmp_path: Path):
    uri = _write_features(
        tmp_path / "dup_fid.geojson",
        [_pt_feature(10.75, 59.91, {"ogc_fid": 42, "name": "Halden"}, fid=0)],
    )
    con = duckdb.connect()
    try:
        con.execute("INSTALL spatial; LOAD spatial;")
        src = Source(id="tett", format="geojson", uri=uri, crs="EPSG:4326")
        expr = read_expr(src, tmp_path, con=con)
        rows = con.execute(f"SELECT ogc_fid, name FROM {expr}").fetchall()
        assert rows == [(42, "Halden")]
    finally:
        con.close()


def test_wfs_preview_of_the_map_view_isnt_capped_before_the_view_is_applied(tmp_path: Path, monkeypatch):
    # The bbox isn't sent to a WFS server, so the first N features of the whole dataset could
    # all lie outside the view: a capped request would then show an empty map.
    urls = _record_wfs_gets(monkeypatch, [_FakeWfsResponse(b"<wfs:FeatureCollection/>")] * 2)
    src = Source(id="s", format="wfs", uri="https://host/wfs", layer="app:Pts", crs="EPSG:25833")
    read_expr(src, tmp_path, bbox=(18.0, 69.0, 20.0, 70.0), max_features=100)
    read_expr(src, tmp_path, max_features=100)
    assert "COUNT=" not in urls[0]
    assert "COUNT=100" in urls[1]


def _arcgis_server(monkeypatch, total: int, cap: int, flag: str | None = "top"):
    """An ArcGIS layer of `total` features that sends at most `cap` at a time and says there
    are more at the top level, under `properties`, or (None) not at all."""
    calls: list[tuple[int, int]] = []

    def get(url, params=None, **kw):
        offset, count = params["resultOffset"], min(params["resultRecordCount"], cap)
        calls.append((offset, params["resultRecordCount"]))
        end = min(offset + count, total)
        payload = {"type": "FeatureCollection", "features": [
            {"type": "Feature", "properties": {"nr": i}, "geometry": None} for i in range(offset, end)
        ]}
        if end < total and flag:
            holder = payload if flag == "top" else payload.setdefault("properties", {})
            holder["exceededTransferLimit"] = True
        return _FakeResponse(payload)

    monkeypatch.setattr("requests.get", get)
    return calls


def _numbers(path: str) -> list[int]:
    return [f["properties"]["nr"] for f in json.loads(Path(path).read_text(encoding="utf-8"))["features"]]


@pytest.mark.parametrize("flag", ["top", "properties"])
def test_fetch_arcgis_rest_reads_past_the_servers_own_page_limit(tmp_path: Path, monkeypatch, flag):
    # The server's maxRecordCount (3) is below page_size (5): a page shorter than asked for
    # isn't the last one when the server says there's more.
    calls = _arcgis_server(monkeypatch, total=8, cap=3, flag=flag)
    src = Source(id="a", format="arcgis_rest", uri="https://host/MapServer", layer="0", page_size=5)
    assert _numbers(fetch_arcgis_rest(src, tmp_path)) == list(range(8))
    assert [offset for offset, _ in calls] == [0, 3, 6]


def test_fetch_arcgis_rest_max_features_across_the_servers_page_limit(tmp_path: Path, monkeypatch):
    calls = _arcgis_server(monkeypatch, total=20, cap=3)
    src = Source(id="a", format="arcgis_rest", uri="https://host/MapServer", layer="0", page_size=5)
    assert _numbers(fetch_arcgis_rest(src, tmp_path, max_features=7)) == list(range(7))
    assert calls == [(0, 5), (3, 4), (6, 1)]
    # Those 7 aren't the whole layer, so a full read right after doesn't take them from the cache.
    assert _numbers(fetch_arcgis_rest(src, tmp_path)) == list(range(20))


def test_fetch_arcgis_rest_error_payload_is_an_error_not_the_last_page(tmp_path: Path, monkeypatch):
    # ArcGIS sends errors with HTTP 200.
    pages = [
        {"features": [{"type": "Feature", "properties": {"nr": 1}, "geometry": None}], "exceededTransferLimit": True},
        {"error": {"code": 500, "message": "Error performing query operation", "details": ["timed out"]}},
    ]
    monkeypatch.setattr("requests.get", lambda *a, **kw: _FakeResponse(pages.pop(0)))
    src = Source(id="a", format="arcgis_rest", uri="https://host/MapServer", layer="0", page_size=1)
    with pytest.raises(RuntimeError, match=r"after 1 features: Error performing query operation; timed out \(code 500\)"):
        fetch_arcgis_rest(src, tmp_path)


def test_fetch_arcgis_rest_stops_when_the_server_ignores_the_offset(tmp_path: Path, monkeypatch):
    page = {"features": [{"type": "Feature", "properties": {"nr": 1}, "geometry": None}], "exceededTransferLimit": True}
    monkeypatch.setattr("requests.get", lambda *a, **kw: _FakeResponse(json.loads(json.dumps(page))))
    src = Source(id="a", format="arcgis_rest", uri="https://host/MapServer", layer="0", page_size=1)
    with pytest.raises(RuntimeError, match="same 1 features again"):
        fetch_arcgis_rest(src, tmp_path)
