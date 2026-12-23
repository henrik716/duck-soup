"""Pydantic schema validation: valid fixture configs, legacy upgrade, and
the cross-reference / shape checks that should reject a bad pipeline.
"""
from __future__ import annotations

from pathlib import Path

import pytest
from pydantic import ValidationError

from duck_soup.config import (
    CodeCase,
    CodeList,
    Config,
    MapItem,
    Merge,
    Source,
    load_config,
    load_config_dict,
)

REPO_ROOT = Path(__file__).resolve().parents[1]
PIPELINES_DIR = REPO_ROOT / "pipelines"


def test_load_single_pipeline_fixture():
    cfg = load_config(PIPELINES_DIR / "test.yaml")
    assert cfg.name == "test"
    assert len(cfg.pipelines) == 1
    pdef = cfg.pipelines[0]
    assert pdef.base == "places"
    assert {s.id for s in pdef.sources} == {"places", "fylke"}
    assert len(pdef.layers) == 1
    assert pdef.layers[0].layer == "output"


def test_load_multi_layer_fixture():
    cfg = load_config(PIPELINES_DIR / "test_multi_layer.yaml")
    assert len(cfg.pipelines) == 1
    layers = {l.layer for l in cfg.pipelines[0].layers}
    assert layers == {"matched", "unmatched"}


def test_load_multi_pipeline_shared_output_fixture():
    cfg = load_config(PIPELINES_DIR / "test_multi_pipeline_shared_output.yaml")
    assert len(cfg.pipelines) == 2
    names = {p.name for p in cfg.pipelines}
    assert names == {"places_layer", "fylke_layer"}


def test_legacy_single_pipeline_format_upgrades_to_config():
    legacy = {
        "name": "legacy_test",
        "sources": [
            {"id": "places", "format": "geojson", "uri": "data/test.geojson", "layer": "test", "crs": "EPSG:4326"},
        ],
        "base": "places",
        "mapping": [{"to": "name", "from": "name"}],
        "output": {"path": "output/legacy.gpkg", "layer": "output", "crs": "EPSG:25833"},
    }
    cfg = load_config_dict(legacy)
    assert isinstance(cfg, Config)
    assert cfg.output == "output/legacy.gpkg"
    assert len(cfg.pipelines) == 1
    assert cfg.pipelines[0].name == "legacy_test"
    assert cfg.pipelines[0].layers[0].layer == "output"


def _legacy(**output_keys):
    return {
        "name": "legacy_test",
        "working_crs": "EPSG:25833",
        "sources": [
            {"id": "places", "format": "geojson", "uri": "data/test.geojson", "layer": "test", "crs": "EPSG:4326"},
        ],
        "base": "places",
        "steps": [{"type": "buffer", "distance": 10}],
        "mapping": [{"to": "name", "from": "name"}],
        **output_keys,
    }


def test_legacy_outputs_list_upgrades_with_layers_and_overwrite():
    cfg = load_config_dict(_legacy(outputs=[{
        "path": "output/legacy.gpkg", "overwrite": False,
        "layers": [{"layer": "a", "crs": "EPSG:4326"}, {"layer": "b"}],
    }]))
    assert cfg.output == "output/legacy.gpkg"
    assert cfg.overwrite is False
    pdef = cfg.pipelines[0]
    assert [(l.layer, l.crs) for l in pdef.layers] == [("a", "EPSG:4326"), ("b", "EPSG:25833")]
    assert pdef.working_crs == "EPSG:25833"
    assert pdef.steps[0].type == "buffer"


def test_legacy_output_shorthand_keeps_its_mapping_override():
    cfg = load_config_dict(_legacy(output={
        "path": "output/legacy.gpkg", "layer": "out", "filter": "name IS NOT NULL",
        "mapping": [{"to": "label", "from": "name"}],
    }))
    (layer,) = cfg.pipelines[0].layers
    assert layer.layer == "out"
    assert layer.filter == "name IS NOT NULL"
    assert [m.to for m in layer.mapping] == ["label"]
    assert [m.to for m in cfg.pipelines[0].mapping] == ["name"]


@pytest.mark.parametrize("output_keys, message", [
    ({"outputs": [{"path": "a.gpkg", "layer": "a"}, {"path": "b.gpkg", "layer": "b"}]}, "lists 2"),
    ({"output": {"path": "a.gpkg", "layer": "a"}, "outputs": [{"path": "a.gpkg", "layer": "a"}]}, "not both"),
    ({}, "at least one output"),
    ({"output": {"layer": "a"}}, "needs a 'path'"),
])
def test_legacy_output_errors(output_keys, message):
    with pytest.raises(ValueError, match=message):
        load_config_dict(_legacy(**output_keys))


def test_invalid_crs_format_rejected():
    with pytest.raises(ValidationError, match="invalid CRS"):
        Source(id="a", format="geojson", uri="x.geojson", crs="not-a-crs")


@pytest.mark.parametrize("crs", ["EPSG:25833", "ESRI:54009", "IGNF:LAMB93", "OGC:CRS84"])
def test_crs_codes_with_letters_accepted(crs):
    assert Source(id="a", format="geojson", uri="x.geojson", crs=crs).crs == crs


def test_oapif_source_accepted():
    src = Source(id="fylker", format="oapif", uri="https://host/ogcapi", layer="fylker")
    assert src.has_geometry


def test_flatgeobuf_source_accepted():
    src = Source(id="pts", format="flatgeobuf", uri="data/test.fgb", crs="EPSG:4326")
    assert src.has_geometry


def test_postgres_source_accepted():
    src = Source(
        id="parcels",
        format="postgres",
        uri="postgresql://user:pass@host:5432/dbname",
        layer="public.parcels",
        crs="EPSG:25833",
    )
    assert src.has_geometry


def test_postgres_source_schemaless_layer_accepted():
    src = Source(id="parcels", format="postgres", uri="postgresql://user:pass@host:5432/dbname", layer="parcels")
    assert src.has_geometry


def test_oapif_non_default_crs_rejected():
    with pytest.raises(ValidationError, match="always fetched in the default CRS84"):
        Source(id="fylker", format="oapif", uri="https://host/ogcapi", layer="fylker", crs="EPSG:25833")


def test_arcgis_rest_service_root_with_layer_accepted():
    src = Source(id="a", format="arcgis_rest", uri="https://host/arcgis/rest/services/Foo/MapServer", layer="0")
    assert src.has_geometry


def test_arcgis_rest_full_endpoint_without_layer_accepted():
    src = Source(id="a", format="arcgis_rest", uri="https://host/arcgis/rest/services/Foo/MapServer/0")
    assert src.has_geometry


def test_arcgis_rest_ambiguous_uri_and_layer_rejected():
    with pytest.raises(ValidationError, match="ambiguous|already ends in a sublayer id"):
        Source(id="a", format="arcgis_rest", uri="https://host/arcgis/rest/services/Foo/MapServer/0", layer="0")


def test_unknown_base_reference_rejected():
    bad = {
        "name": "bad",
        "output": "output/bad.gpkg",
        "pipelines": [{
            "name": "p1",
            "sources": [{"id": "a", "format": "geojson", "uri": "x.geojson"}],
            "base": "does_not_exist",
            "mapping": [{"to": "name", "from": "name"}],
            "layers": [{"layer": "out", "crs": "EPSG:25833"}],
        }],
    }
    with pytest.raises(ValidationError, match="not among sources"):
        load_config_dict(bad)


def test_step_referencing_unknown_branch_rejected():
    bad = {
        "name": "bad",
        "output": "output/bad.gpkg",
        "pipelines": [{
            "name": "p1",
            "sources": [{"id": "a", "format": "geojson", "uri": "x.geojson"}],
            "base": "a",
            "steps": [{"type": "buffer", "distance": 1, "branch": "nope"}],
            "mapping": [{"to": "name", "from": "name"}],
            "layers": [{"layer": "out", "crs": "EPSG:25833"}],
        }],
    }
    with pytest.raises(ValidationError, match="unknown branch"):
        load_config_dict(bad)


def test_mapping_to_geom_rejected_when_base_has_geometry():
    bad = {
        "name": "bad",
        "output": "output/bad.gpkg",
        "pipelines": [{
            "name": "p1",
            "sources": [{"id": "a", "format": "geojson", "uri": "x.geojson"}],
            "base": "a",
            "mapping": [{"to": "geom", "from": "geom"}],
            "layers": [{"layer": "out", "crs": "EPSG:25833"}],
        }],
    }
    with pytest.raises(ValidationError, match="reserved"):
        load_config_dict(bad)


def test_mapping_to_geom_rejected_in_layer_override():
    bad = {
        "name": "bad",
        "output": "output/bad.gpkg",
        "pipelines": [{
            "name": "p1",
            "sources": [{"id": "a", "format": "geojson", "uri": "x.geojson"}],
            "base": "a",
            "mapping": [{"to": "name", "from": "name"}],
            "layers": [{
                "layer": "out",
                "crs": "EPSG:25833",
                "mapping": [{"to": "geom", "from": "geom"}],
            }],
        }],
    }
    with pytest.raises(ValidationError, match="reserved"):
        load_config_dict(bad)


def test_mapping_to_geom_allowed_when_base_has_no_geometry():
    cfg = load_config_dict({
        "name": "ok",
        "output": "output/ok.gpkg",
        "pipelines": [{
            "name": "p1",
            "sources": [{"id": "a", "format": "csv", "uri": "x.csv"}],
            "base": "a",
            "mapping": [{"to": "geom", "from": "geom"}],
            "layers": [{"layer": "out", "crs": "EPSG:25833"}],
        }],
    })
    assert cfg.pipelines[0].mapping[0].to == "geom"


def test_codelist_requires_exactly_one_of_cases_or_file():
    with pytest.raises(ValidationError, match="cases.*or.*file|either inline"):
        CodeList(source="category")


def test_codelist_rejects_both_cases_and_file():
    with pytest.raises(ValidationError):
        CodeList(
            source="category",
            cases=[{"match": "x", "value": "y"}],
            file="lookup.csv",
            file_match_col="a",
            file_value_col="b",
        )


def test_codelist_with_only_cases_is_valid():
    cl = CodeList(source="category", cases=[{"match": "x", "value": "y"}])
    assert cl.cases[0].value == "y"


def test_mapitem_requires_exactly_one_source():
    with pytest.raises(ValidationError, match="exactly one of"):
        MapItem(to="col")


def test_mapitem_rejects_multiple_sources():
    with pytest.raises(ValidationError, match="exactly one of"):
        MapItem(to="col", **{"from": "a"}, const="b")


def test_mapitem_from_alias_accepted():
    m = MapItem(to="col", **{"from": "source_col"})
    assert m.from_ == "source_col"


def test_mapitem_blank_from_treated_as_unset():
    # The editor writes `from: ""` (not omitted) for a row still mid-edit. That must
    # surface as the normal "needs exactly one of" validation error, not silently pass
    # through as a real (empty) column reference that then breaks SQL generation.
    with pytest.raises(ValidationError, match="exactly one of"):
        MapItem(to="origin", **{"from": ""})


def test_mapitem_blank_from_does_not_shadow_func():
    m = MapItem(to="origin", **{"from": "", "func": "mgrs"})
    assert m.from_ is None
    assert m.func == "mgrs"


def test_mapitem_blank_expr_treated_as_unset():
    with pytest.raises(ValidationError, match="exactly one of"):
        MapItem(to="origin", expr="")


def test_codecase_is_blank_alone_is_valid():
    c = CodeCase(is_blank=True, value="Unknown")
    assert c.is_blank is True
    assert c.match is None


def test_codecase_rejects_is_blank_with_other_pattern():
    with pytest.raises(ValidationError, match="exactly one of"):
        CodeCase(is_blank=True, match="x", value="Unknown")


def test_codecase_rejects_no_pattern():
    with pytest.raises(ValidationError, match="exactly one of"):
        CodeCase(value="Unknown")


def test_header_row_accepted_on_csv_and_xlsx():
    assert Source(id="a", format="csv", uri="data/test_xy.csv", header_row=True).header_row is True
    assert Source(id="a", format="xlsx", uri="data/places.xlsx", header_row=False).header_row is False


def test_header_row_rejected_on_other_formats():
    with pytest.raises(ValidationError, match="only applies to xlsx/csv"):
        Source(id="a", format="geojson", uri="data/test.geojson", header_row=True)


def test_csv_x_y_fields_imply_geometry():
    src = Source(id="a", format="csv", uri="data/test_xy.csv", crs="EPSG:4326", x_field="lon", y_field="lat")
    assert src.has_geometry


def test_xlsx_x_y_fields_imply_geometry():
    src = Source(id="a", format="xlsx", uri="data/test_xy.xlsx", crs="EPSG:4326", x_field="lon", y_field="lat")
    assert src.has_geometry


def test_csv_geom_field_implies_geometry():
    src = Source(id="a", format="csv", uri="data/test_wkt.csv", crs="EPSG:4326", geom_field="geom_col")
    assert src.has_geometry


def test_plain_csv_has_no_geometry_by_default():
    assert Source(id="a", format="csv", uri="data/test_noheader.csv").has_geometry is False


def test_geometry_fields_rejected_on_non_xlsx_csv_format():
    with pytest.raises(ValidationError, match="only apply to xlsx/csv"):
        Source(id="a", format="geojson", uri="data/test.geojson", x_field="lon", y_field="lat")


def test_x_field_without_y_field_rejected():
    with pytest.raises(ValidationError, match="must be set together"):
        Source(id="a", format="csv", uri="data/test_xy.csv", x_field="lon")


def test_geom_field_combined_with_x_y_fields_rejected():
    with pytest.raises(ValidationError, match="not both"):
        Source(id="a", format="csv", uri="data/test_xy.csv", x_field="lon", y_field="lat", geom_field="wkt")


def test_records_only_on_json():
    with pytest.raises(ValidationError, match="only applies to json"):
        Source(id="a", format="csv", uri="data/x.csv", records="data.items")


def test_records_rejects_empty_path_segment():
    with pytest.raises(ValidationError, match="dot path"):
        Source(id="a", format="json", uri="x.json", records="data..items")


def test_json_geometry_fields_allowed_and_imply_geometry():
    src = Source(id="a", format="json", uri="x.json", x_field="lon", y_field="lat")
    assert src.has_geometry
    assert Source(id="b", format="json", uri="x.json").has_geometry is False


def test_shared_codelist_unknown_ref_rejected():
    with pytest.raises(ValidationError, match="unknown shared codelist"):
        load_config_dict({
            "name": "bad",
            "output": "out.gpkg",
            "pipelines": [{
                "name": "p",
                "sources": [{"id": "s", "format": "csv", "uri": "a.csv"}],
                "base": "s",
                "mapping": [{"to": "x", "codelist": {"source": "a", "ref": "missing"}}],
                "layers": [{"layer": "l", "crs": "EPSG:25833"}],
            }],
        })


def test_legacy_shorthand_keeps_shared_codelists():
    cfg = load_config_dict({
        "name": "t",
        "codelists": {"kinds": {"cases": [{"match": "a", "value": "A"}]}},
        "sources": [{"id": "s", "format": "csv", "uri": "a.csv"}],
        "base": "s",
        "mapping": [{"to": "x", "codelist": {"source": "a", "ref": "kinds"}}],
        "output": {"path": "out.gpkg", "layer": "l", "crs": "EPSG:25833"},
    })
    assert list(cfg.codelists) == ["kinds"]


@pytest.mark.parametrize("fields", [{}, {"src": "b"}, {"sources": []}, {"source": None}])
def test_merge_without_a_source_rejected(fields):
    # A misspelled key would otherwise merge nothing and leave the rows out without a word.
    with pytest.raises(ValidationError, match="set 'source'"):
        Merge(**fields)


def test_merge_takes_one_source_or_several():
    assert Merge(source="b").all_sources == ["b"]
    assert Merge(source="", sources=["b", " ", "c"]).all_sources == ["b", "c"]
    assert Merge(source="").all_sources == []  # not picked yet, in the editor
    with pytest.raises(ValidationError, match="not both"):
        Merge(source="b", sources=["c"])
