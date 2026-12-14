"""Vector file sources in a .zip: extracted once to a cache folder, then read like any other
file.

GDAL can read some zips in place (`.gdb.zip`, `.shp.zip`, or `/vsizip/<zip>/<inner>`), but
not the common shapes downloads come in (`Mineralressurser_FGDB.zip` holding one `.gdb`, a
plain `roads.zip` holding a shapefile), and the rest of read_expr wants a path on disk: the
large-file check and the curve cache both stat it. So a zip is extracted, once per zip
version, to settings.ARCHIVE_CACHE_DIR, and the dataset inside it is found by the source's
format (see resolve_archive_member).

Whether a file is a zip is decided by its first bytes, not its name: a download from a URL
without a file name (`.../fileproxy/<uuid>`) is still recognised."""
from __future__ import annotations

import hashlib
import shutil
import threading
import time
import zipfile
from pathlib import Path, PurePosixPath
from typing import Callable

from ..config import ARCHIVE_FORMATS
from . import settings
from .formats import GDAL_VECTOR
from .remote import _clear_progress, _set_progress

# What each format's dataset looks like inside an archive. A .gdb is a folder.
_MEMBER_SUFFIXES: dict[str, tuple[str, ...]] = {
    "fgdb": (".gdb",),
    "shp": (".shp",),
    "gpkg": (".gpkg",),
    "geojson": (".geojson", ".json"),
    "gml": (".gml",),
    "flatgeobuf": (".fgb",),
}
assert set(_MEMBER_SUFFIXES) == set(ARCHIVE_FORMATS) == set(GDAL_VECTOR)

# Folders zip tools add that never hold the dataset.
_IGNORED_DIRS = ("__MACOSX",)

# How old a superseded extraction must be before it's deleted (see remote._SUPERSEDED_GRACE:
# a long run in another process may still be reading it).
_SUPERSEDED_GRACE = 3600.0  # seconds

_LOCKS: dict[str, threading.Lock] = {}
_LOCKS_GUARD = threading.Lock()


def _lock(key: str) -> threading.Lock:
    with _LOCKS_GUARD:
        return _LOCKS.setdefault(key, threading.Lock())


def is_zip(path: str) -> bool:
    """Whether `path` is a local zip file, by its first bytes. A .gdb folder, a URL or a
    missing file isn't."""
    try:
        with open(path, "rb") as f:
            return f.read(4) in (b"PK\x03\x04", b"PK\x05\x06")
    except OSError:
        return False


def is_zipped_source(uri: str, fmt: str) -> bool:
    """Whether a source with this (local) `uri` is read from an archive."""
    return fmt in ARCHIVE_FORMATS and is_zip(uri)


def _cache_dirs(zip_path: Path) -> tuple[Path, Path]:
    """(the zip's folder, this version's folder): `<path hash>/<mtime + size hash>`, so a zip
    that changes (a new download, an edited file) gets a new extraction."""
    st = zip_path.stat()
    root = settings.ARCHIVE_CACHE_DIR / hashlib.sha1(str(zip_path.resolve()).encode()).hexdigest()[:16]
    version = hashlib.sha1(f"{st.st_mtime_ns}|{st.st_size}".encode()).hexdigest()[:12]
    return root, root / version


def extracted_dir(zip_path: str) -> Path | None:
    """The folder `zip_path` is extracted to when that's done already, else None."""
    try:
        _root, out = _cache_dirs(Path(zip_path))
    except OSError:
        return None
    return out if out.is_dir() else None


def _remove_superseded(root: Path, keep: Path) -> None:
    """Earlier extractions of this zip, and those of zips that no longer exist (a download
    replaced by a newer one), once they're _SUPERSEDED_GRACE old. One still open elsewhere
    (Windows) is left for the next extraction to remove."""
    def old(p: Path) -> bool:
        try:
            return time.time() - p.stat().st_mtime > _SUPERSEDED_GRACE
        except OSError:
            return False

    stale = [p for p in root.iterdir() if p.is_dir() and p != keep and old(p)]
    for other in settings.ARCHIVE_CACHE_DIR.iterdir():
        source = other / "source.txt"
        if other != root and source.is_file() and old(other):
            try:
                if not Path(source.read_text(encoding="utf-8")).exists():
                    stale.append(other)
            except OSError:
                pass
    for p in stale:
        shutil.rmtree(p, ignore_errors=True)


def extract_archive(
    zip_path: str,
    log: Callable[[str], None] | None = None,
    progress_key: str | None = None,
) -> Path:
    """Extract `zip_path` to the archive cache (once per version of the zip, shared by every
    source and process reading it) and return the folder.

    Extracted to a `.part` folder first and renamed into place, so a reader never sees half
    an archive. Member names can't escape the folder: zipfile drops absolute paths, drive
    letters and `..`. Fails up front when the disk hasn't room for what the zip unpacks to."""
    path = Path(zip_path)
    root, out = _cache_dirs(path)
    with _lock(str(out)):
        if out.is_dir():
            return out
        root.mkdir(parents=True, exist_ok=True)
        (root / "source.txt").write_text(str(path.resolve()), encoding="utf-8")
        with zipfile.ZipFile(path) as zf:
            members = [m for m in zf.infolist() if PurePosixPath(m.filename).parts[0] not in _IGNORED_DIRS]
            total = sum(m.file_size for m in members)
            free = shutil.disk_usage(root).free
            if total > free:
                raise ValueError(
                    f"{path.name} unpacks to {total / 2**30:.1f} GiB, more than the "
                    f"{free / 2**30:.1f} GiB free in {settings.ARCHIVE_CACHE_DIR}"
                )
            if log:
                log(f"Extracting {path.name} ({total / 2**20:.1f} MiB)")
            part = root / f"{out.name}.part{threading.get_ident()}"
            shutil.rmtree(part, ignore_errors=True)
            done = 0
            try:
                for m in members:
                    zf.extract(m, part)
                    done += m.file_size
                    _set_progress(progress_key, "extract", bytes=done, total=total or None)
            finally:
                _clear_progress(progress_key, "extract")
        try:
            part.rename(out)
        except OSError:  # another process got there first
            shutil.rmtree(part, ignore_errors=True)
            if not out.is_dir():
                raise
        _remove_superseded(root, out)
        return out


def _candidates(folder: Path, fmt: str) -> list[Path]:
    """The datasets of format `fmt` in an extracted archive, without looking inside a .gdb."""
    suffixes = _MEMBER_SUFFIXES[fmt]
    found: list[Path] = []

    def walk(d: Path) -> None:
        for p in sorted(d.iterdir()):
            if p.name in _IGNORED_DIRS:
                continue
            if p.suffix.lower() in suffixes and (p.is_dir() == (fmt == "fgdb")):
                found.append(p)
            elif p.is_dir() and p.suffix.lower() != ".gdb":
                walk(p)

    walk(folder)
    return found


def resolve_archive_member(folder: Path, fmt: str, member: str | None = None, layer: str | None = None) -> Path:
    """The dataset to read in an extracted archive: `member` (a path inside the zip) when
    given, else the only dataset of format `fmt`. A zip of several shapefiles is read one at
    a time: the one named by `layer` (a shapefile's layer is its file name)."""
    if member:
        target = (folder / member).resolve()
        if not target.is_relative_to(folder.resolve()) or not target.exists():
            raise ValueError(f"'{member}' isn't in the archive; it holds: {_listing(folder, fmt)}")
        return target
    found = _candidates(folder, fmt)
    if len(found) == 1:
        return found[0]
    if fmt == "shp" and layer:
        named = [p for p in found if p.stem.lower() == layer.lower()]
        if len(named) == 1:
            return named[0]
    if not found:
        raise ValueError(f"the archive holds no {fmt} dataset; it holds: {_listing(folder, None)}")
    names = ", ".join(_rel(folder, p) for p in found)
    if fmt == "shp":
        raise ValueError(f"the archive holds several shapefiles ({names}): pick one as the layer")
    raise ValueError(f"the archive holds several {fmt} datasets ({names}): set member to one of them")


def archive_layers(folder: Path, fmt: str, member: str | None = None) -> list[str] | None:
    """For a zip of several shapefiles (and no `member`), its shapefiles' names, which are
    the source's layers. None otherwise: the dataset's own layers apply."""
    if fmt != "shp" or member:
        return None
    found = _candidates(folder, fmt)
    return [p.stem for p in found] if len(found) > 1 else None


def _rel(folder: Path, p: Path) -> str:
    return p.relative_to(folder).as_posix()


def _listing(folder: Path, fmt: str | None, limit: int = 8) -> str:
    """What an archive holds, briefly, for an error message: its datasets of any format we
    read, else its first files."""
    fmts = [fmt] if fmt else list(_MEMBER_SUFFIXES)
    found = sorted({_rel(folder, p) for f in fmts for p in _candidates(folder, f)})
    if not found:
        found = sorted(_rel(folder, p) for p in folder.rglob("*") if p.is_file())
    if not found:
        return "nothing"
    more = f" and {len(found) - limit} more" if len(found) > limit else ""
    return ", ".join(found[:limit]) + more


def resolve_archive(
    uri: str,
    fmt: str,
    member: str | None = None,
    layer: str | None = None,
    log: Callable[[str], None] | None = None,
    progress_key: str | None = None,
) -> str:
    """`uri` itself unless it's a zip of a vector format; then the dataset inside it, extracted
    (see extract_archive and resolve_archive_member)."""
    if not is_zipped_source(uri, fmt):
        return uri
    folder = extract_archive(uri, log, progress_key)
    return str(resolve_archive_member(folder, fmt, member, layer))
