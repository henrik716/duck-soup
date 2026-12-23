"""The merge step: one source or several, the column saying which one a row came from, and
sources that may be missing (`optional`)."""
from __future__ import annotations

import json
from pathlib import Path

import pytest
from pydantic import ValidationError

from duck_soup.config import load_config_dict
from duck_soup.engine import (
    Engine, count_config_pipeline, plan_config_pipeline, preview_config_pipeline, run_config,
)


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


def test_merge_multi_sources_with_source_field(tmp_path: Path):
    a = _write_features(tmp_path / "a.geojson", [_pt_feature(10.0, 59.0, {"n": "A1"})])
    b = _write_features(tmp_path / "b.geojson", [_pt_feature(10.1, 59.1, {"n": "B1"})])
    c = _write_features(tmp_path / "c.geojson", [_pt_feature(10.2, 59.2, {"n": "C1"})])
    cfg = load_config_dict({
        "name": "m",
        "output": str(tmp_path / "out.gpkg"),
        "pipelines": [{
            "name": "p",
            "sources": [
                {"id": "sa", "format": "geojson", "uri": a, "crs": "EPSG:4326"},
                {"id": "sb", "format": "geojson", "uri": b, "crs": "EPSG:4326"},
                {"id": "sc", "format": "geojson", "uri": c, "crs": "EPSG:4326"},
            ],
            "base": "sa",
            "steps": [{"type": "merge", "sources": ["sb", "sc"], "source_field": "_src"}],
            "mapping": [{"to": "n", "from": "n"}, {"to": "src", "from": "_src"}],
            "layers": [{"layer": "all", "crs": "EPSG:25833"}],
        }],
    })
    rows = preview_config_pipeline(cfg)
    assert sorted((r["n"], r["src"]) for r in rows) == [("A1", "sa"), ("B1", "sb"), ("C1", "sc")]


def test_optional_missing_merge_source_is_skipped(tmp_path: Path):
    live = _write_features(tmp_path / "live.geojson", [_pt_feature(10.0, 59.0, {"name": "Hydro 1"})])
    missing = str(tmp_path / "does_not_exist.geojson").replace("\\", "/")
    cfg = load_config_dict({
        "name": "opt",
        "output": str(tmp_path / "out.gpkg"),
        "pipelines": [{
            "name": "p",
            "sources": [
                {"id": "hydro", "format": "geojson", "uri": live, "crs": "EPSG:4326"},
                {"id": "thermal", "format": "geojson", "uri": missing, "crs": "EPSG:4326", "optional": True},
            ],
            "base": "hydro",
            "steps": [{"type": "merge", "source": "thermal", "source_field": "_src"}],
            "mapping": [{"to": "name", "from": "name"}, {"to": "src", "from": "_src"}],
            "layers": [{"layer": "out", "crs": "EPSG:25833"}],
        }],
    })
    logs: list[str] = []
    rows = preview_config_pipeline(cfg, log=logs.append)
    assert rows == [{"name": "Hydro 1", "src": "hydro", "__geojson": rows[0]["__geojson"]}]
    assert any("optional" in m for m in logs)

    # Optional source on base must be rejected by config validation.
    with pytest.raises(ValidationError, match="optional"):
        load_config_dict({
            "name": "bad_opt",
            "output": "out.gpkg",
            "pipelines": [{
                "name": "p",
                "sources": [{"id": "s", "format": "geojson", "uri": missing, "optional": True}],
                "base": "s",
                "mapping": [{"to": "a", "from": "a"}],
                "layers": [{"layer": "l", "crs": "EPSG:25833"}],
            }],
        })


def _merge_config(tmp_path: Path, sources: dict[str, dict], steps: list[dict], **source_opts):
    """A pipeline over one-row sources (`{id: properties}`, the first one the base) that keeps
    every column."""
    return load_config_dict({
        "name": "m", "output": str(tmp_path / "out.gpkg"),
        "pipelines": [{
            "name": "p", "base": next(iter(sources)), "steps": steps, "mapping": [],
            "sources": [{
                "id": sid, "format": "geojson", "crs": "EPSG:4326",
                "uri": _write_features(tmp_path / f"{sid}.geojson", [_pt_feature(10.0, 59.0, props)]),
            } for sid, props in sources.items()],
            "layers": [{"layer": "out", "crs": "EPSG:25833"}],
        }],
    })


def _tags(cfg, field="src") -> dict:
    return {r["n"]: r[field] for r in preview_config_pipeline(cfg)}


def test_source_field_replaces_a_column_of_that_name(tmp_path):
    # In any case, and on both sides: UNION ALL BY NAME refuses the same name twice.
    cfg = _merge_config(
        tmp_path, {"a": {"n": "A", "SRC": "own"}, "b": {"n": "B", "src": "own"}},
        [{"type": "merge", "source": "b", "source_field": "src"}],
    )
    assert _tags(cfg) == {"A": "a", "B": "b"}


def test_source_field_shared_by_two_merges(tmp_path):
    cfg = _merge_config(
        tmp_path, {"a": {"n": "A"}, "b": {"n": "B"}, "c": {"n": "C"}},
        [{"type": "merge", "source": sid, "source_field": "src"} for sid in ("b", "c")],
    )
    assert _tags(cfg) == {"A": "a", "B": "b", "C": "c"}
    # The SQL tab reads no data, and still shows what a run does: the second merge leaves the
    # first one's tags alone.
    ran = Engine(cfg.pipelines[0])
    ran.preview()
    sql = [[v["sql"] for v in plan if v.get("step") == 2] for plan in (plan_config_pipeline(cfg), ran.plan)]
    assert sql[0] == sql[1]


def test_source_field_on_a_branch_doesnt_count_as_the_main_chains(tmp_path):
    cfg = _merge_config(tmp_path, {"a": {"n": "A"}, "b": {"n": "B"}, "c": {"n": "C"}}, [
        {"type": "snapshot", "id": "side"},
        {"type": "merge", "source": "b", "source_field": "src", "branch": "side"},
        {"type": "merge", "source": "c", "source_field": "src"},
    ])
    assert _tags(cfg) == {"A": "a", "C": "c"}


def test_missing_optional_source_in_counts_and_runs(tmp_path):
    cfg = _merge_config(tmp_path, {"a": {"n": "A"}, "b": {"n": "B"}}, [{"type": "merge", "source": "b"}])
    cfg.pipelines[0].source("b").optional = True
    assert count_config_pipeline(cfg)["sources"] == {"a": 1, "b": 1}
    (tmp_path / "b.geojson").unlink()
    counts = count_config_pipeline(cfg)
    assert counts["steps"] == {1: 1}
    assert counts["sources"] == {"a": 1}
    written: list[dict] = []
    run_config(cfg, written=written)
    assert [w["rows"] for w in written] == [1]


def test_merge_still_missing_its_source_doesnt_run(tmp_path):
    # The editor sends `source: ""` for a step just added.
    cfg = _merge_config(tmp_path, {"a": {"n": "A"}}, [{"type": "merge", "source": ""}])
    with pytest.raises(ValueError, match=r"step 1 \(merge\) has no source.*\npipelines\.0\.steps\.0\.source"):
        preview_config_pipeline(cfg)


def test_every_fourth_merge_is_stored_in_a_preview(tmp_path):
    # Long chains of UNION ALL BY NAME views over nested columns run DuckDB out of memory.
    ids = [f"s{i}" for i in range(7)]
    cfg = _merge_config(
        tmp_path, {sid: {"n": sid} for sid in ids}, [{"type": "merge", "source": sid} for sid in ids[1:]],
    )
    stored: list[str] = []
    engine = Engine(cfg.pipelines[0])
    emit = engine._emit
    engine._emit = lambda con, view, *a, **kw: (kw.get("table") and stored.append(view), emit(con, view, *a, **kw))[1]
    assert sorted(r["n"] for r in engine.preview()) == ids
    assert stored == ["step_4"]
