"""A source's `headers`: which sources take them, what is sent, and how downloads are kept
apart per headers without a secret in the cache."""
from __future__ import annotations

from pathlib import Path

import pytest
from pydantic import ValidationError

import duck_soup.sources as sources_mod
from duck_soup.config import Source
from duck_soup.http_headers import USER_AGENT
from duck_soup.sources import fetch_wfs


class _Stream:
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
    return tmp_path / "remote"


@pytest.fixture()
def sent(monkeypatch):
    """The headers of each requests.get call, in order."""
    calls: list[dict] = []

    def fake_get(url, **kw):
        calls.append(dict(kw.get("headers") or {}))
        return _Stream(b"a\n1\n")

    monkeypatch.setattr("requests.get", fake_get)
    return calls


@pytest.mark.parametrize("fmt,uri", [
    ("wfs", "https://host/wfs"),
    ("oapif", "https://host/ogc"),
    ("arcgis_rest", "https://host/arcgis/rest/services/x/FeatureServer/0"),
    ("csv", "https://host/x.csv"),
    ("shp", "https://host/x.zip"),
])
def test_headers_accepted_on_sources_read_over_http(fmt, uri):
    assert Source(id="s", format=fmt, uri=uri, headers={"X-Key": "1"}).headers == {"X-Key": "1"}


@pytest.mark.parametrize("fmt,uri,says", [
    ("csv", "data/x.csv", "only sent when a source is read over HTTP"),
    ("postgres", "postgresql://u@h/db", "only sent when a source is read over HTTP"),
    ("parquet", "https://host/x.parquet", "only sent when a source is read over HTTP"),
    ("shp", "https://host/x.shp", ".zip of the shapefile"),
])
def test_headers_refused_where_they_would_not_be_sent(fmt, uri, says):
    with pytest.raises(ValidationError, match=says.replace(".", r"\.")):
        Source(id="s", format=fmt, uri=uri, headers={"X-Key": "1"})


def test_download_sends_headers_with_env_vars_read(monkeypatch, sent, _remote_cache):
    monkeypatch.setenv("DS_TEST_KEY", "s3cret")
    sources_mod.fetch_remote_file("https://h/x.csv", "csv", headers={"X-Key": "${DS_TEST_KEY}"})
    assert sent == [{"X-Key": "s3cret", "User-Agent": USER_AGENT}]


def test_a_user_agent_in_headers_replaces_duck_soups(sent, _remote_cache):
    sources_mod.fetch_remote_file("https://h/x.csv", "csv", headers={"user-agent": "me/1"})
    assert sent == [{"user-agent": "me/1"}]


def test_unset_env_var_in_headers_names_it(monkeypatch, sent, _remote_cache):
    monkeypatch.delenv("DS_TEST_UNSET", raising=False)
    with pytest.raises(ValueError, match=r"\$\{DS_TEST_UNSET\}"):
        sources_mod.fetch_remote_file("https://h/x.csv", "csv", headers={"X-Key": "${DS_TEST_UNSET}"})


def test_downloads_are_kept_per_headers_and_never_hold_the_secret(monkeypatch, sent, _remote_cache):
    monkeypatch.setenv("DS_TEST_KEY", "s3cret")
    url = "https://h/x.csv"
    plain = sources_mod.fetch_remote_file(url, "csv")
    keyed = sources_mod.fetch_remote_file(url, "csv", headers={"X-Key": "${DS_TEST_KEY}"})
    assert len(sent) == 2 and plain != keyed  # another key may get another file
    assert sources_mod.fetch_remote_file(url, "csv", headers={"X-Key": "${DS_TEST_KEY}"}) == keyed
    assert len(sent) == 2  # same headers: the download is reused
    assert sources_mod.latest_download(url, "csv", {"X-Key": "${DS_TEST_KEY}"}) == Path(keyed)
    assert "s3cret" not in sources_mod.download_key(url, {"X-Key": "${DS_TEST_KEY}"})
    assert not any("s3cret" in str(p) for p in _remote_cache.rglob("*"))


def test_run_downloads_pass_each_sources_headers(sent, _remote_cache):
    src = Source(id="s", format="csv", uri="https://h/x.csv", headers={"X-Key": "1"})
    with sources_mod.fresh_downloads() as done:
        sources_mod.download_remote_sources([src])
    assert sent[0]["X-Key"] == "1"
    assert list(done) == [sources_mod.download_key(src.uri, src.headers)]


class _Wfs:
    content = b"<x/>"

    def raise_for_status(self):
        pass


def test_wfs_fetch_sends_the_sources_headers(tmp_path, monkeypatch):
    seen = {}
    monkeypatch.setattr("requests.get", lambda url, **kw: seen.update(kw["headers"]) or _Wfs())
    fetch_wfs(Source(id="a", format="wfs", uri="https://h/wfs", layer="x", headers={"X-Key": "1"}), tmp_path)
    assert seen == {"X-Key": "1", "User-Agent": USER_AGENT}
