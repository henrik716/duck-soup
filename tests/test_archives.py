"""Vector file sources in a .zip (sources/archive.py): found inside the archive by format,
extracted once, local or downloaded, and listed by the editor."""
from __future__ import annotations

import struct
import time
import zipfile
from pathlib import Path

import numpy as np
import pyogrio
import pytest
from fastapi.testclient import TestClient

import duck_soup.sources as sources_mod
from duck_soup.config import Source
from duck_soup.sources import archive, read_expr
from duck_soup.web.app import app


@pytest.fixture(autouse=True)
def _caches(monkeypatch, tmp_path):
    monkeypatch.setattr(sources_mod.settings, "ARCHIVE_CACHE_DIR", tmp_path / "archive_cache")
    monkeypatch.setattr(sources_mod.settings, "REMOTE_CACHE_DIR", tmp_path / "remote_cache")


@pytest.fixture()
def con():
    from duck_soup.derive import init_duckdb
    import duckdb

    c = duckdb.connect()
    init_duckdb(c)
    yield c
    c.close()


def _write(path: Path, driver: str, layer: str | None = None, n: int = 2, append: bool = False) -> None:
    """`n` points in EPSG:25833, written with pyogrio (no shapely needed)."""
    geom = np.array([struct.pack("<BIdd", 1, 1, float(i), float(i)) for i in range(n)], dtype=object)
    names = np.array([f"f{i}" for i in range(n)], dtype=object)
    pyogrio.raw.write(
        str(path), geom, [names], ["name"], geometry_type="Point", crs="EPSG:25833",
        driver=driver, layer=layer, append=append,
    )


def _zip(zip_path: Path, root: Path, *paths: Path, extra: dict[str, bytes] | None = None) -> Path:
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as zf:
        for p in paths:
            for f in ([p] if p.is_file() else sorted(q for q in p.rglob("*") if q.is_file())):
                zf.write(f, f.relative_to(root).as_posix())
        for name, data in (extra or {}).items():
            zf.writestr(name, data)
    return zip_path


def _shapefile(folder: Path, name: str, n: int = 2) -> list[Path]:
    folder.mkdir(parents=True, exist_ok=True)
    _write(folder / f"{name}.shp", "ESRI Shapefile", n=n)
    return sorted(folder.glob(f"{name}.*"))


def _count(con, src: Source, tmp_path: Path) -> int:
    return con.execute(f"SELECT count(*) FROM {read_expr(src, tmp_path, con=con)}").fetchone()[0]


@pytest.fixture()
def fgdb_zip(tmp_path) -> Path:
    """A zip named like NGU's downloads: a .gdb with two layers, and a readme beside it."""
    src = tmp_path / "build"
    gdb = src / "Mineralressurser.gdb"
    src.mkdir()
    _write(gdb, "OpenFileGDB", "MalmForekomst", n=3)
    _write(gdb, "OpenFileGDB", "Industrimineral", n=2, append=True)
    (src / "LESMEG.txt").write_text("about this dataset")
    return _zip(tmp_path / "Mineralressurser_FGDB.zip", src, gdb, src / "LESMEG.txt")


def test_fgdb_in_a_zip_is_read_by_layer(con, tmp_path, fgdb_zip):
    src = Source(id="m", format="fgdb", uri=str(fgdb_zip), layer="MalmForekomst")
    assert _count(con, src, tmp_path) == 3
    src = Source(id="i", format="fgdb", uri=str(fgdb_zip), layer="Industrimineral")
    assert _count(con, src, tmp_path) == 2


def test_a_zip_is_extracted_once(con, tmp_path, fgdb_zip, monkeypatch):
    calls = []
    real = zipfile.ZipFile.extract
    monkeypatch.setattr(zipfile.ZipFile, "extract", lambda self, *a, **k: calls.append(a) or real(self, *a, **k))
    for layer in ("MalmForekomst", "Industrimineral", "MalmForekomst"):
        _count(con, Source(id="m", format="fgdb", uri=str(fgdb_zip), layer=layer), tmp_path)
    first = len(calls)
    assert first > 0
    _count(con, Source(id="m", format="fgdb", uri=str(fgdb_zip), layer="MalmForekomst"), tmp_path)
    assert len(calls) == first


def test_a_changed_zip_is_extracted_again(tmp_path):
    folder = tmp_path / "shp"
    z = _zip(tmp_path / "roads.zip", folder, *_shapefile(folder, "roads", n=2))
    first = archive.extract_archive(str(z))
    _zip(z, folder, *_shapefile(folder, "roads", n=4))
    second = archive.extract_archive(str(z))
    assert second != first and second.is_dir()


def test_plain_zip_of_a_shapefile(con, tmp_path):
    # GDAL itself only opens a zipped shapefile named .shp.zip.
    folder = tmp_path / "shp"
    z = _zip(tmp_path / "roads.zip", folder, *_shapefile(folder, "roads", n=4),
             extra={"__MACOSX/._roads.shp": b"junk"})
    assert _count(con, Source(id="r", format="shp", uri=str(z)), tmp_path) == 4


def test_zip_of_several_shapefiles_reads_the_one_named_by_layer(con, tmp_path):
    folder = tmp_path / "shp"
    z = _zip(tmp_path / "N50.zip", folder, *_shapefile(folder, "roads", 2), *_shapefile(folder, "rails", 5))
    assert _count(con, Source(id="r", format="shp", uri=str(z), layer="rails"), tmp_path) == 5
    with pytest.raises(ValueError, match="several shapefiles .*rails.shp.*roads.shp.*pick one as the layer"):
        _count(con, Source(id="r", format="shp", uri=str(z)), tmp_path)
    assert archive.archive_layers(archive.extract_archive(str(z)), "shp") == ["rails", "roads"]


def test_zip_of_several_datasets_needs_member(con, tmp_path):
    folder = tmp_path / "build"
    (folder / "a").mkdir(parents=True)
    (folder / "b").mkdir()
    _write(folder / "a" / "x.gpkg", "GPKG", "x", n=1)
    _write(folder / "b" / "x.gpkg", "GPKG", "x", n=6)
    z = _zip(tmp_path / "two.zip", folder, folder / "a", folder / "b")
    with pytest.raises(ValueError, match=r"several gpkg datasets \(a/x.gpkg, b/x.gpkg\): set member"):
        _count(con, Source(id="g", format="gpkg", uri=str(z)), tmp_path)
    assert _count(con, Source(id="g", format="gpkg", uri=str(z), member="b/x.gpkg"), tmp_path) == 6
    with pytest.raises(ValueError, match="'c/x.gpkg' isn't in the archive; it holds: a/x.gpkg, b/x.gpkg"):
        _count(con, Source(id="g", format="gpkg", uri=str(z), member="c/x.gpkg"), tmp_path)
    with pytest.raises(ValueError, match="isn't in the archive"):
        _count(con, Source(id="g", format="gpkg", uri=str(z), member="../two.zip"), tmp_path)


def test_zip_without_the_format_says_what_it_holds(con, tmp_path, fgdb_zip):
    with pytest.raises(ValueError, match="holds no gpkg dataset; it holds: Mineralressurser.gdb"):
        _count(con, Source(id="g", format="gpkg", uri=str(fgdb_zip)), tmp_path)


def test_entries_cannot_escape_the_extraction_folder(tmp_path):
    z = tmp_path / "evil.zip"
    with zipfile.ZipFile(z, "w") as zf:
        zf.writestr("../../escaped.txt", b"x")
        zf.writestr("data.geojson", b'{"type": "FeatureCollection", "features": []}')
    folder = archive.extract_archive(str(z))
    assert not (tmp_path / "escaped.txt").exists() and not (tmp_path.parent / "escaped.txt").exists()
    assert all(p.resolve().is_relative_to(folder.resolve()) for p in folder.rglob("*"))


def test_not_zipped_sources_are_left_alone(tmp_path):
    gpkg = tmp_path / "x.gpkg"
    _write(gpkg, "GPKG", "x")
    assert archive.resolve_archive(str(gpkg), "gpkg") == str(gpkg)
    assert archive.resolve_archive("data/missing.gpkg", "gpkg") == "data/missing.gpkg"
    assert not archive.is_zipped_source(str(gpkg), "gpkg")


def test_member_only_on_archive_formats():
    Source(id="a", format="fgdb", uri="x.zip", member="a.gdb")
    with pytest.raises(ValueError, match="'member' only applies"):
        Source(id="a", format="csv", uri="x.zip", member="a.csv")


def test_local_gdb_folder_lists_its_layers(con, tmp_path):
    # ST_Read_Meta finds nothing in a .gdb folder; pyogrio does.
    gdb = tmp_path / "x.gdb"
    _write(gdb, "OpenFileGDB", "one")
    _write(gdb, "OpenFileGDB", "two", append=True)
    layers, crs = sources_mod.list_gdal_layers(con, str(gdb))
    assert sorted(layers) == ["one", "two"] and crs == "EPSG:25833"


# ---- remote zips ----

class _Resp:
    def __init__(self, body: bytes, headers: dict[str, str]):
        self._body, self.headers = body, headers

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def raise_for_status(self):
        pass

    def iter_content(self, chunk_size=1):
        yield self._body


def test_remote_zip_behind_a_url_without_a_file_name(con, tmp_path, fgdb_zip, monkeypatch):
    calls = []
    body = fgdb_zip.read_bytes()
    monkeypatch.setattr("requests.get", lambda url, **kw: calls.append(url) or _Resp(
        body, {"Content-Disposition": 'attachment; filename="Mineralressurser_FGDB.zip"'}))
    url = "https://nedlasting.example/api/fileproxy/5a887d78/ad13ae4a-36fe-455a"
    with sources_mod.fresh_downloads():
        for layer, n in (("MalmForekomst", 3), ("Industrimineral", 2)):
            assert _count(con, Source(id=layer, format="fgdb", uri=url, layer=layer), tmp_path) == n
    assert len(calls) == 1  # one download for both sources
    assert sources_mod.latest_download(url, "fgdb").name == "Mineralressurser_FGDB.zip"


def test_remote_zip_without_content_disposition_is_still_found(con, tmp_path, fgdb_zip, monkeypatch):
    monkeypatch.setattr("requests.get", lambda url, **kw: _Resp(fgdb_zip.read_bytes(), {}))
    url = "https://example.com/download/ad13ae4a"
    assert _count(con, Source(id="m", format="fgdb", uri=url, layer="MalmForekomst"), tmp_path) == 3
    assert sources_mod.latest_download(url, "fgdb").name == "ad13ae4a.fgdb"


@pytest.mark.parametrize("uri, disposition, name", [
    ("https://x/a/data.zip", 'attachment; filename="other.zip"', "data.zip"),  # the URL's name wins
    ("https://x/f/123", 'attachment; filename="roads.zip"', "roads.zip"),
    ("https://x/f/123", "attachment; filename*=UTF-8''Mineralforekomster%20%C3%A6.zip", "Mineralforekomster æ.zip"),
    ("https://x/f/123", 'attachment; filename="../../etc/passwd.zip"', "passwd.zip"),
    ("https://x/f/123", 'attachment; filename="C:\\temp\\x.gpkg"', "x.gpkg"),
    ("https://x/f/123", "inline", "123.fgdb"),
    ("https://x/f/123", None, "123.fgdb"),
])
def test_remote_file_name_from_content_disposition(uri, disposition, name):
    assert sources_mod.remote_file_name(uri, "fgdb", disposition) == name


# ---- the editor ----

def _settle(client, path: str, body: dict) -> dict:
    for _ in range(200):
        d = client.post(path, json=body).json()
        if not d.get("pending"):
            return d
        time.sleep(0.05)
    raise AssertionError("still pending")


def test_inspect_file_lists_layers_in_a_zip(tmp_path, fgdb_zip):
    with TestClient(app) as client:
        d = _settle(client, "/api/inspect_file", {"uri": str(fgdb_zip), "format": "fgdb"})
        assert d["ok"] is True, d
        assert sorted(d["layers"]) == ["Industrimineral", "MalmForekomst"]
        assert d["default_crs"] == "EPSG:25833"

        folder = tmp_path / "shp"
        z = _zip(tmp_path / "N50.zip", folder, *_shapefile(folder, "roads"), *_shapefile(folder, "rails"))
        d = _settle(client, "/api/inspect_file", {"uri": str(z), "format": "shp"})
        assert d["ok"] is True and d["layers"] == ["rails", "roads"] and d["default_crs"] == "EPSG:25833"

        src = {"id": "r", "format": "shp", "uri": str(z), "layer": "rails"}
        d = _settle(client, "/api/inspect", {"source": src})
        assert d["ok"] is True and "name" in [c["name"] for c in d["columns"]]
