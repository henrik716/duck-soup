"""Web services fetched over HTTP to a local file ST_Read can open (WFS, ArcGIS REST,
OGC API - Features), and listing the layers each one offers."""
from __future__ import annotations

import json
import re
import threading
import time
from pathlib import Path

from typing import Callable

import requests

from ..config import Source
from ..http_headers import http_get_with_retry, request_headers

# Short-lived in-memory caches for fetch_oapif and fetch_arcgis_rest, keyed by request parameters.
# The web editor's schema-inspection sample and its live preview are two independent network round
# trips against the same collection fired moments apart, and every further edit/pan re-previews
# again. Entry value is (written_at, features fetched so far, whether paging ran to completion)
# so a later call needing fewer rows (or the same/fewer) can be served straight from memory.
_OAPIF_FETCH_CACHE: dict[tuple, tuple[float, list[dict], bool]] = {}
_OAPIF_CACHE_LOCK = threading.Lock()
_OAPIF_CACHE_TTL = 20.0  # seconds

_ARCGIS_FETCH_CACHE: dict[tuple, tuple[float, list[dict], bool]] = {}
_ARCGIS_CACHE_LOCK = threading.Lock()
_ARCGIS_CACHE_TTL = 20.0  # seconds

OAPIF_ITEMS_ACCEPT = "application/geo+json, application/json;q=0.9"

# The root element of an OWS (WFS 1.1/2.0) or WFS 1.0 exception report.
_EXCEPTION_REPORT = re.compile(rb"<(?:\w+:)?(?:Service)?ExceptionReport\b")


def fetch_wfs(
    src: Source,
    workdir: Path,
    max_features: int | None = None,
    log: Callable[[str], None] | None = None,
) -> str:
    """Fetch a WFS typename via GetFeature (GML) and write a temp .gml file.

    WFS returns GML/XML. Fetches all features in a single request (or up to `max_features`
    using COUNT in WFS 2.0 / MAXFEATURES in WFS 1.x when set) and lets GDAL/ST_Read parse
    the GML file. For very large layers consider the 'oapif' format instead (see
    fetch_oapif), which paginates and natively returns GeoJSON.

    Without an explicit SRSNAME, a WFS server picks its own default response CRS —
    which may not match `src.crs` (the CRS engine.py's reprojection assumes the fetched
    geometry is already in). That mismatch doesn't just pick the wrong CRS, it silently
    corrupts the geometry: e.g. requesting no SRS gets back EPSG:4258 lon/lat degrees,
    but if `src.crs` says EPSG:25833, those small degree values get treated as UTM33N
    easting/northing metres and reprojected into nonsense (typically landing the data
    near the UTM zone's equator/central-meridian origin, off in the Gulf of Guinea).
    Pinning SRSNAME to `src.crs` (when set) makes the server actually return data in
    the CRS the rest of the pipeline assumes.

    The request is WFS 2.0.0. A server that rejects it (HTTP 400, or an exception report)
    is asked again in WFS 1.1.0, which some servers (e.g. dirmin.no) only speak. A
    `VERSION=` in the uri picks the version and turns that retry off.
    """
    from urllib.parse import urlparse, urlencode, parse_qsl

    base = src.uri
    if base.upper().startswith("WFS:"):
        base = base[4:]

    p = urlparse(base)
    query = parse_qsl(p.query)
    asked = next((v.strip() for k, v in query if k.lower() == "version" and v.strip()), None)
    qs_base = [(k, v) for k, v in query
               if k.lower() not in ("request", "service", "version", "typenames", "typename",
                                    "count", "maxfeatures", "startindex", "outputformat", "srsname")]

    problems: list[str] = []
    for version in [asked] if asked else ["2.0.0", "1.1.0"]:
        params = qs_base + _wfs_getfeature_params(version, src.layer or "", src.crs, max_features)
        url = p._replace(query=urlencode(params)).geturl()
        resp = http_get_with_retry(url, headers=request_headers(src.headers), timeout=300, log=log)
        problem = _wfs_rejection(resp)
        if problem is None:
            out_path = workdir / f"{src.id}.gml"
            out_path.write_bytes(resp.content)
            return str(out_path)
        problems.append(f"WFS {version}: {problem}")
        if resp.status_code not in (200, 400):
            break  # not about the version (auth, missing service, server error)
    raise RuntimeError(f"The WFS server refused GetFeature for '{src.layer}': " + "; ".join(problems))


def _wfs_getfeature_params(
    version: str, layer: str, crs: str | None, max_features: int | None = None,
) -> list[tuple[str, str]]:
    """GetFeature's query parameters in `version`'s spelling: 2.0 says TYPENAMES/COUNT, 1.x
    TYPENAME/MAXFEATURES; 1.0.0 knows only `EPSG:code` SRS names, later versions the URN form."""
    is_v2 = version.startswith("2")
    params = [
        ("SERVICE", "WFS"), ("VERSION", version), ("REQUEST", "GetFeature"),
        ("TYPENAMES" if is_v2 else "TYPENAME", layer),
    ]
    if crs:
        authority, code = crs.split(":", 1)
        srs = (f"{authority.upper()}:{code}" if version == "1.0.0"
               else f"urn:ogc:def:crs:{authority.upper()}::{code}")
        params.append(("SRSNAME", srs))
    if max_features is not None:
        params.append(("COUNT" if is_v2 else "MAXFEATURES", str(int(max_features))))
    return params


def _wfs_rejection(resp: requests.Response) -> str | None:
    """Why a WFS answer isn't features, or None if it is. Servers report errors as an
    HTTP error or as an exception report with HTTP 200; quote the report's text."""
    if resp.status_code < 400 and not _EXCEPTION_REPORT.search(resp.content[:4096]):
        return None
    text = resp.content[:8192].decode("utf-8", errors="replace")
    text = text.replace("<![CDATA[", "").replace("]]>", "")
    found = re.findall(r"<(?:\w+:)?(?:ExceptionText|ServiceException)\b[^>]*>(.*?)</", text, re.S)
    detail = " ".join(" ".join(f.split()) for f in found if f.strip())
    status = f"HTTP {resp.status_code}"
    return f"{status}: {detail[:300]}" if detail else status


def _arcgis_has_more(payload: dict) -> bool | None:
    """A query response's `exceededTransferLimit` (there are more features than were sent), at
    the top level or, from some versions, under `properties`; None when it isn't there."""
    for holder in (payload, payload.get("properties") or {}):
        if (flag := holder.get("exceededTransferLimit")) is not None:
            return bool(flag)
    return None


def _arcgis_error(src: Source, error: object, fetched: int) -> str:
    """An ArcGIS error payload ({code, message, details}) in one line."""
    if isinstance(error, dict):
        parts = [str(error.get("message") or ""), *map(str, error.get("details") or [])]
        text = "; ".join(p for p in parts if p) or "no message"
        text = f"{text} (code {error['code']})" if error.get("code") else text
    else:
        text = str(error)
    after = f" after {fetched} features" if fetched else ""
    return f"source '{src.id}': the ArcGIS server answered with an error{after}: {text}"


def fetch_arcgis_rest(
    src: Source,
    workdir: Path,
    bbox: tuple[float, float, float, float] | None = None,
    sample: bool = False,
    max_features: int | None = None,
    log: Callable[[str], None] | None = None,
) -> str:
    """Page through an ArcGIS REST query endpoint and write a GeoJSON file.

    `src.uri` is normally the service root, e.g.
    https://host/arcgis/rest/services/Foo/MapServer, with `src.layer` set to
    the sublayer id (e.g. "0"). For back-compat, `uri` may instead already be
    the full layer endpoint (.../MapServer/0) with `layer` left unset.
    Returns the path to the written GeoJSON file (CRS is forced to EPSG:4326).

    `bbox` (west, south, east, north in WGS84) is pushed down as an ArcGIS envelope
    spatial filter. `sample` returns after the first page. `max_features` caps the per-page
    request size and stops paging once that many features have been collected.

    A server never sends more than its own `maxRecordCount` features (often 1000), however
    many `page_size` asks for, and says there are more with `exceededTransferLimit`. So a
    page shorter than asked for is only the last one when the server doesn't say so.
    """
    root = src.uri.rstrip("/")
    base_url = f"{root}/{src.layer}" if src.layer else root
    query_url = base_url + "/query"
    out_path = workdir / f"{src.id}.geojson"

    needed = None if (max_features is None and not sample) else (max_features or src.page_size)
    cache_key = (base_url, src.where, bbox, src.page_size, tuple(sorted(src.headers.items())))
    now = time.time()
    with _ARCGIS_CACHE_LOCK:
        cached = _ARCGIS_FETCH_CACHE.get(cache_key)
        if cached and now - cached[0] < _ARCGIS_CACHE_TTL:
            _cached_at, cached_features, complete = cached
            if complete or (needed is not None and len(cached_features) >= needed):
                sliced = cached_features if needed is None else cached_features[:needed]
                out_path.write_text(
                    json.dumps({"type": "FeatureCollection", "features": sliced}), encoding="utf-8"
                )
                return str(out_path)

    features: list[dict] = []
    offset = 0
    complete = False
    while True:
        req_count = src.page_size
        if max_features is not None:
            remaining = max_features - len(features)
            if remaining <= 0:
                break
            req_count = min(src.page_size, remaining)
        params: dict = {
            "where": src.where,
            "outFields": "*",
            "f": "geojson",
            "outSR": 4326,
            "resultOffset": offset,
            "resultRecordCount": req_count,
            "returnGeometry": "true",
        }
        if bbox:
            west, south, east, north = bbox
            params.update({
                "geometry": f"{west},{south},{east},{north}",
                "geometryType": "esriGeometryEnvelope",
                "inSR": 4326,
                "spatialRel": "esriSpatialRelIntersects",
            })
        resp = http_get_with_retry(
            query_url, params=params, headers=request_headers(src.headers), timeout=120, log=log,
        )
        resp.raise_for_status()
        payload = resp.json()
        # ArcGIS reports errors with HTTP 200. Read as an empty page, one would end the
        # paging as if every feature had been read.
        if error := payload.get("error"):
            raise RuntimeError(_arcgis_error(src, error, len(features)))
        batch = payload.get("features", [])
        if batch and batch == features[-len(batch):]:
            raise RuntimeError(
                f"source '{src.id}': the ArcGIS server sent the same {len(batch)} features again "
                f"when asked for the ones after them, so it can't be read past the first "
                f"{len(features)}. Narrow the source down with 'where'"
            )
        features.extend(batch)
        more = _arcgis_has_more(payload)
        if not batch or more is False or (more is None and len(batch) < req_count):
            complete = True
            break
        if sample or (max_features is not None and len(features) >= max_features):
            break
        offset += len(batch)

    with _ARCGIS_CACHE_LOCK:
        for k, v in list(_ARCGIS_FETCH_CACHE.items()):
            if now - v[0] >= _ARCGIS_CACHE_TTL:
                del _ARCGIS_FETCH_CACHE[k]
        _ARCGIS_FETCH_CACHE[cache_key] = (now, features, complete)

    fc = {"type": "FeatureCollection", "features": features}
    out_path.write_text(json.dumps(fc), encoding="utf-8")
    return str(out_path)


def fetch_oapif(
    src: Source,
    workdir: Path,
    bbox: tuple[float, float, float, float] | None = None,
    sample: bool = False,
    max_features: int | None = None,
    log: Callable[[str], None] | None = None,
) -> str:
    """Page through an OGC API - Features collection's /items endpoint and write a GeoJSON file.

    `src.uri` should be the API root (landing page), e.g.
    https://host/ogcapi — not an /items URL. `src.layer` is the collection id.
    Always fetches the default CRS84 (EPSG:4326) response; see Source._check_oapif_crs.

    `bbox` (west, south, east, north in WGS84, matching CRS84) is pushed down as the OGC API
    `bbox` query param on the first request, so the server does the filtering instead of us
    downloading out-of-viewport features and throwing them away locally afterwards. The
    server's `next` link already carries it forward on subsequent pages.

    `sample`, if true, returns after the first page (does not follow `next`) — for callers
    that just need a representative page of features (e.g. schema inspection), not the whole
    collection.

    `max_features`, if set, stops paging as soon as at least that many features have been
    collected — for callers (e.g. preview) that only need a bounded number of rows and would
    otherwise page through an entire large collection only to discard most of it locally.

    A short-lived in-memory cache (see _OAPIF_FETCH_CACHE) serves repeat calls for the same
    collection/bbox/page_size that need no more rows than an earlier call already fetched,
    without hitting the network again.
    """
    root = src.uri.rstrip("/")
    needed = None if (max_features is None and not sample) else (max_features or src.page_size)
    cache_key = (root, src.layer, bbox, src.page_size, tuple(sorted(src.headers.items())))

    now = time.time()
    with _OAPIF_CACHE_LOCK:
        cached = _OAPIF_FETCH_CACHE.get(cache_key)
        if cached and now - cached[0] < _OAPIF_CACHE_TTL:
            cached_at, cached_features, complete = cached
            if complete or (needed is not None and len(cached_features) >= needed):
                features = cached_features if needed is None else cached_features[:needed]
                out_path = workdir / f"{src.id}.geojson"
                out_path.write_text(
                    json.dumps({"type": "FeatureCollection", "features": features}), encoding="utf-8"
                )
                return str(out_path)

    url = f"{root}/collections/{src.layer}/items"
    page_limit = min(src.page_size, max_features) if max_features is not None else src.page_size
    params: dict | None = {"limit": page_limit}
    if bbox:
        west, south, east, north = bbox
        params["bbox"] = f"{west},{south},{east},{north}"
    # /items answers in GeoJSON, whose media type is application/geo+json; strict servers
    # (ldproxy, e.g. geo.ngu.no) answer a plain application/json with 406 Not Acceptable.
    # A source's own Accept header, in any case, replaces this one.
    accept = {} if any(k.lower() == "accept" for k in src.headers) else {"Accept": OAPIF_ITEMS_ACCEPT}
    headers = request_headers({**accept, **src.headers})
    out_path = workdir / f"{src.id}.geojson"

    features = []
    complete = False
    with requests.Session() as session:
        while url:
            resp = http_get_with_retry(
                url, session=session, params=params, headers=headers, timeout=120, log=log,
            )
            resp.raise_for_status()
            payload = resp.json()
            features.extend(payload.get("features", []))
            if sample:
                break
            if max_features is not None and len(features) >= max_features:
                break
            url = next(
                (link["href"] for link in payload.get("links", []) if link.get("rel") == "next"),
                None,
            )
            params = None  # the `next` link already carries its own query params
        else:
            complete = True

    with _OAPIF_CACHE_LOCK:
        # Prune expired entries opportunistically so the cache doesn't grow unbounded
        # over a long editing session that pans across many distinct bboxes.
        for k, v in list(_OAPIF_FETCH_CACHE.items()):
            if now - v[0] >= _OAPIF_CACHE_TTL:
                del _OAPIF_FETCH_CACHE[k]
        _OAPIF_FETCH_CACHE[cache_key] = (now, features, complete)

    fc = {"type": "FeatureCollection", "features": features}
    out_path.write_text(json.dumps(fc), encoding="utf-8")
    return str(out_path)


def list_wfs_layers(uri: str, headers: dict[str, str] | None = None) -> tuple[list[str], str | None]:
    """WFS feature types via GetCapabilities — more reliable than GDAL's WFS driver."""
    from urllib.parse import urlparse, urlencode, parse_qsl
    from xml.etree import ElementTree

    layers: list[str] = []
    default_crs: str | None = None
    raw = uri[4:] if uri.upper().startswith("WFS:") else uri
    p = urlparse(raw)
    qs_clean = [(k, v) for k, v in parse_qsl(p.query)
                if k.lower() not in ("request", "service", "version")]
    qs_caps = urlencode(qs_clean + [("SERVICE", "WFS"), ("REQUEST", "GetCapabilities")])
    caps_url = p._replace(query=qs_caps).geturl()
    resp = requests.get(caps_url, headers=request_headers(headers), timeout=30)
    resp.raise_for_status()
    root = ElementTree.fromstring(resp.content)
    for ns in ("http://www.opengis.net/wfs/2.0", "http://www.opengis.net/wfs"):
        for ft in root.iter(f"{{{ns}}}FeatureType"):
            name_el = ft.find(f"{{{ns}}}Name")
            if name_el is not None and name_el.text:
                layers.append(name_el.text.strip())
            if not default_crs:
                # NB: `find(...) or find(...)` is wrong here — Element.__bool__ is
                # based on child-element count, not identity, so a real match on a
                # leaf element like <DefaultCRS>EPSG::4258</DefaultCRS> (no children)
                # is falsy and silently discarded in favor of the second find().
                crs_el = ft.find(f"{{{ns}}}DefaultCRS")
                if crs_el is None:
                    crs_el = ft.find(f"{{{ns}}}DefaultSRS")
                if crs_el is not None and crs_el.text:
                    raw_crs = crs_el.text.strip()
                    # Normalise urn:ogc:def:crs:EPSG::4258 → EPSG:4258
                    m = re.search(r"EPSG[:_]+([\w]+)$", raw_crs, re.IGNORECASE)
                    if m:
                        default_crs = f"EPSG:{m.group(1)}"
        if layers:
            break
    return layers, default_crs


def list_oapif_collections(uri: str, headers: dict[str, str] | None = None) -> list[str]:
    """Collection ids from an OGC API - Features endpoint.

    The plain URL without an Accept header returns the server's HTML front-end, not data.
    """
    resp = requests.get(
        f"{uri.rstrip('/')}/collections",
        headers=request_headers({"Accept": "application/json", **(headers or {})}),
        timeout=30,
    )
    resp.raise_for_status()
    data = resp.json()
    return [c["id"] for c in data.get("collections", []) if c.get("id")]


def list_arcgis_rest_layers(uri: str, headers: dict[str, str] | None = None) -> list[dict]:
    """Sublayers (and standalone tables) from ArcGIS REST's service-info endpoint."""
    resp = requests.get(f"{uri.rstrip('/')}?f=json", headers=request_headers(headers), timeout=30)
    resp.raise_for_status()
    data = resp.json()
    if "error" in data:
        # ArcGIS REST returns HTTP 200 with {"error": {...}} for a bad url.
        raise RuntimeError(data["error"].get("message", "ArcGIS REST service error"))
    layers = []
    for entry in (data.get("layers") or []) + (data.get("tables") or []):
        lid = entry.get("id")
        if lid is None:
            continue
        name = entry.get("name")
        layers.append({"value": str(lid), "label": f"{lid} - {name}" if name else str(lid)})
    return layers
