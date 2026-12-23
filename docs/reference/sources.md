# Source formats

## Common fields

| Key | Type | Default | Meaning |
|---|---|---|---|
| `id` | string | **required** | Unique handle for this source. |
| `format` | enum | **required** | One of the formats below. |
| `uri` | string | **required** | File path, `.gdb` folder, service URL or Postgres connection string. |
| `layer` | string | — | Layer / WFS typename / sheet / collection / ArcGIS sublayer id / Postgres table. |
| `crs` | CRS | — | The source's CRS, e.g. `EPSG:4326`. |
| `geometry` | bool | by format | Force the source to be treated as spatial (`true`) or tabular (`false`). |
| `make_valid` | bool | `true` | Repair invalid geometry with `ST_MakeValid` when loading. |
| `force_2d` | bool | `false` | Drop Z (height) and M values with `ST_Force2D` when loading. See [3D geometry](#3d-geometry). |

### 3D geometry

Z and M values are kept by default and flow through to the output; `line_overlay`, for
instance, keeps the heights of the lines it cuts. Set
`force_2d: true` to flatten a source when loading it. This is worth doing when:

- the output should be 2D, or your target schema expects 2D;
- 3D and 2D sources end up in the same layer (through `merge`, or overlays that build new
  geometry). GeoPackage readers expect one geometry type per layer;
- the heights don't survive processing in a meaningful way. `intersect_overlay`, `dissolve`
  and `erase` build new geometry, and their Z values are interpolated or dropped.

```yaml
- id: roads
  format: csv
  uri: https://nvdb-eksport.atlas.vegvesen.no/vegnett/veglenkesekvenser/segmentert.csv?fylke=03
  crs: EPSG:25833
  geom_field: GEO.WKT
  force_2d: true
```

Derived sources take their geometry from their source, so flatten that source.

## Format-specific fields

| Key | Formats | Default | Meaning |
|---|---|---|---|
| `header_row` | `csv`, `xlsx` | auto-detect | `true` = first row is headers, `false` = no header row. See [CSV and Excel](#csv-and-excel). |
| `records` | `json` | — | Dot path to the array of records inside the document, e.g. `data.items`. See [JSON](#json). |
| `x_field`, `y_field` | `csv`, `xlsx`, `json` | — | Build point geometry from two numeric columns. |
| `geom_field` | `csv`, `xlsx`, `json` | — | Build geometry from a WKT, hex-WKB or GeoJSON column. |
| `where` | `arcgis_rest` | `1=1` | Filter evaluated by the ArcGIS server. See [ArcGIS REST](#arcgis-rest). |
| `page_size` | `arcgis_rest`, `oapif` | `2000` | Features per request while paging. A server with a lower limit of its own sends fewer at a time, and is asked for the rest. |
| `member` | `gpkg`, `geojson`, `shp`, `flatgeobuf`, `gml`, `fgdb` | — | The dataset to read inside a `.zip`, as a path in the archive. Only needed when it holds several. See [Zipped files](#zipped-files). |
| `flatten_nested` | `geojson` | `false` | Flatten nested JSON objects inside `properties` into separate columns (`FLATTEN_NESTED_ATTRIBUTES=YES`). |
| `optional` | local files | `false` | Leave this source out instead of failing when its file isn't there. Only for a source used in a [`merge`](steps.md#merge) step, and not the base. |
| `headers` | `wfs`, `oapif`, `arcgis_rest`, remote files | — | Request headers, e.g. an API key. See [Request headers](#request-headers). |

Other formats ignore these keys.

## Formats at a glance

| `format` | Reads | How |
|---|---|---|
| `gpkg` | GeoPackage | GDAL via DuckDB `ST_Read` |
| `geojson` | GeoJSON file or URL | `ST_Read` |
| `shp` | Shapefile | `ST_Read` |
| `flatgeobuf` | FlatGeobuf | `ST_Read` |
| `gml` | GML / INSPIRE GML | `ST_Read` |
| `fgdb` | Esri File Geodatabase (`.gdb` folder) | `ST_Read` (OpenFileGDB) |
| `parquet` | Parquet / GeoParquet | DuckDB `read_parquet()` |
| `postgres` | PostgreSQL / PostGIS table | DuckDB `postgres` extension |
| `csv` | CSV | `ST_Read`, tabular (optional geometry from columns) |
| `xlsx` | Excel sheet | `ST_Read`, tabular (optional geometry from columns) |
| `json` | Plain JSON records (not GeoJSON) | DuckDB `read_json()`, tabular (optional geometry from columns) |
| `wfs` | OGC WFS | HTTP GetFeature → temp GML → `ST_Read` |
| `oapif` | OGC API - Features | paged HTTP → temp GeoJSON → `ST_Read` |
| `arcgis_rest` | ArcGIS MapServer/FeatureServer layer | paged HTTP → temp GeoJSON → `ST_Read` |

## Files

### GeoPackage, GeoJSON, Shapefile, FlatGeobuf, GML

```yaml
- id: ponds
  format: gpkg
  uri: data/ponds.gpkg
  layer: ponds          # needed when the file holds several layers
  crs: EPSG:32631
```

Curved geometry types (CircularString, CompoundCurve, CurvePolygon, MultiCurve, MultiSurface),
which DuckDB can't parse, are linearised automatically with `pyogrio`. The result is cached, so
repeated previews stay fast.

On Windows, files of 2 GiB or more are read through `pyogrio` instead of `ST_Read`, which
crashes on them there. This happens automatically.

### File Geodatabase

```yaml
- id: nests
  format: fgdb
  uri: C:/pond-survey/nesting.gdb   # the .gdb folder itself
  layer: nests
  crs: EPSG:32631
```

### Parquet / GeoParquet

```yaml
- id: duck_tracks
  format: parquet
  uri: data/duck_tracks.parquet   # GPS pings from tagged ducks
  crs: EPSG:4326
```

Read with DuckDB's native `read_parquet()`, because the GDAL bundled with DuckDB has no Parquet
driver. The geometry column is detected from GeoParquet metadata.

### CSV and Excel

Tabular by default, so they're usable in attribute joins without any geometry. Extra fields:

| Key | Meaning |
|---|---|
| `layer` | Sheet name (Excel). |
| `header_row` | `true` = first row is headers, `false` = no header row, omit = auto-detect. |
| `x_field` + `y_field` | Build point geometry from two numeric columns. Set both together. |
| `geom_field` | Build geometry from a WKT, hex-WKB or GeoJSON-text column (auto-detected). |

CSV and Excel files of 5 MB or more are converted to Parquet the first time they're read (in the
system temp folder) and read from that copy afterwards, with the same columns and types. GDAL
re-scans a whole CSV every time it opens one, so without the copy every preview of a large file
takes seconds. The copy is rebuilt when the file changes.

`x_field`/`y_field` and `geom_field` are mutually exclusive, and need a `crs`:

```yaml
- id: sightings
  format: csv
  uri: data/duck_sightings.csv
  x_field: lon
  y_field: lat
  crs: EPSG:4326
```

A value that can't be parsed (a non-numeric coordinate, or malformed WKT, WKB or GeoJSON) gives
that row an empty geometry instead of failing the read. Such a row never matches a spatial step,
so it ends up in that step's rejects layer if it has one.

### JSON

For plain JSON records, such as an API response, rather than GeoJSON. A GeoJSON
FeatureCollection, whatever its file extension, belongs in `geojson`.

```yaml
- id: feeders
  format: json
  uri: https://api.example.org/feeders?pond=12
  records: data.items        # where the array of records sits in the document
  geom_field: geometry       # or x_field + y_field
  crs: EPSG:4326
```

Read with DuckDB's native `read_json()`, not GDAL. Tabular by default, like CSV and Excel.

| Key | Meaning |
|---|---|
| `records` | Dot path to the array of records, e.g. `results` or `data.items`. Omit when the file is the array itself (`[{…}, {…}]`) or has one object per line (newline-delimited JSON). |
| `x_field` + `y_field` | Build point geometry from two numeric columns. Numbers stored as strings (`"10.7"`) work too. |
| `geom_field` | Build geometry from a column holding a GeoJSON geometry object (`{"type": "Point", "coordinates": […]}`), or GeoJSON, WKT or hex-WKB text. |

- **Nested objects** become struct columns. Reach into them with an `expr` mapping, e.g.
  `{to: city, expr: "address.city"}`.
- **Column types** are worked out from the whole file, so a field that holds a number in one
  record and a string in another doesn't fail the read.
- **One request, no paging.** If an API splits its results over several pages, only the page
  the `uri` points at is read.

### Zipped files

A `gpkg`, `geojson`, `shp`, `flatgeobuf`, `gml` or `fgdb` source can point at a `.zip`, local
or [remote](#remote-files). The dataset inside it is found by its format:

```yaml
- id: deposits
  format: fgdb
  uri: data/Mineralressurser_FGDB.zip   # holds Mineralressurser.gdb and a readme
  layer: MalmForekomst
  crs: EPSG:25833
```

- **One dataset of the format** in the zip (one `.gdb` for `fgdb`, one `.shp` for `shp`, and
  so on) is read without anything else to set. Other files, such as a readme or a PDF, are
  ignored.
- **Several shapefiles**: each is a layer named after its file. Set `layer` to one, or pick
  it from the layer list in the editor.
- **Several datasets of another format**: set `member` to the one to read, as a path inside
  the zip (`member: data/roads.gdb`). The error names the candidates.
- The zip is recognised by its contents, not its name, so a download from a URL without a
  file name works too.
- A zip is **extracted once** to the system temp folder, and every source reading it shares
  that copy. It's extracted again when the zip changes (a new download, or a new file
  at the same path). An extraction that's no longer used is removed an hour later.
- When the disk hasn't room for what the zip unpacks to, the read fails with the sizes.
  Paths in the zip can't reach outside the extraction folder.
- `csv`, `xlsx`, `json` and `parquet` sources don't read from a zip: unzip the file first.

### Remote files

A file-based source (`gpkg`, `geojson`, `shp`, `flatgeobuf`, `gml`, `fgdb`, `csv`, `xlsx`,
`json`) can have an `http(s)://` URL as its `uri`:

```yaml
- id: roads
  format: csv
  uri: https://nvdb-eksport.atlas.vegvesen.no/vegnett/veglenkesekvenser/segmentert.csv?fylke=56
  geom_field: GEO.WKT
  crs: EPSG:5973
```

- The file is **downloaded** into the system temp folder and then read locally. This also
  makes export endpoints usable: ones that build the file on every request and don't support
  partial reads, which time out when GDAL reads them directly.
- **Previews reuse the download.** Inspecting, previewing and counting in the editor read
  the newest download until you click **refresh** on the source card, including after
  restarting the editor. Datasets rarely change between two previews, and fetching them
  again takes as long as the download does.
- **Runs download fresh data.** `duck-soup run` and the editor's **Run** download the file
  again, once per run even if several pipelines read it, so the output reflects the current
  data. To skip that when the file was downloaded only minutes ago, tick **reuse downloads
  from the last hour** on the editor's **Run Logs** tab, or pass
  [`--reuse-downloads`](cli.md#duck-soup-run) to `duck-soup run`: a download younger than
  that is read as it is.
- **Layer names** come from the file name in the URL, as they would for a local file
  (`…/segmentert.csv?fylke=56` → layer `segmentert`).
- **A URL without a file name** (`…/fileproxy/<id>`) is saved under the name the server
  sends with the download (its `Content-Disposition` header), if any.
- **A plain `.shp` URL** is the one exception: it's read directly, so GDAL can also fetch the
  `.shx`/`.dbf` next to it. A [zipped shapefile](#zipped-files) is downloaded.
- **In the editor**, the download (and, for a large CSV or Excel file, the conversion to
  Parquet) runs in the background. The source card and the status at the top show what's
  happening, e.g. *downloading… 23.4 MB · 4.1 MB/s*, then *converting to Parquet for fast
  previews… 12 s*. The rest of the editor stays usable meanwhile.
- Several remote sources download at the same time, each URL once even if several sources
  use it. A run started while the editor is downloading a file waits for that download and
  uses it.
- If a download fails, the read fails. There's no fallback to an older copy. In the editor,
  the error stays for a minute, or until you change the source's settings or click
  **refresh**, instead of being retried with every preview.
- Downloads and Parquet copies are kept in the system temp folder. A copy replaced by a
  newer download is removed an hour later, so a run that's still reading it, in the editor
  or in another `duck-soup run`, isn't disrupted.
- `parquet` URLs are read directly by DuckDB, which handles partial reads itself.
- A remote file can send [request headers](#request-headers), e.g. an API key.

## Databases

### PostgreSQL / PostGIS

```yaml
- id: ponds
  format: postgres
  uri: postgresql://user:pass@dbhost:5432/pond_registry
  layer: wetlands.ponds           # schema.table; plain "table" means public.table
  crs: EPSG:32631
```

Read via DuckDB's `postgres` extension (`ATTACH … TYPE postgres`), not GDAL. The PostGIS geometry
column becomes `geom` automatically, whether the extension hands it over as a geometry or as hex
EWKB text.

!!! warning
    The connection string, password included, is stored in the YAML. Don't commit pipelines
    containing real credentials.

## Web services

### WFS

```yaml
- id: wetlands
  format: wfs
  uri: https://wfs.example.org/wfs
  layer: ns:ProtectedWetland     # feature type name
  crs: EPSG:32631
```

duck soup sends `GetFeature` (GML) with `SRSNAME` set to the source's `crs`, so you get
coordinates in the CRS you declared, never in silently swapped axes.

- The whole feature type is fetched in **one** `GetFeature` request, with no paging. Many
  servers cap the number of features per response, so a large layer can come back
  incomplete. If the service also offers OGC API - Features, use `oapif`, which pages.
- Extra query parameters on the `uri` (an API key, for example) are kept and sent with the
  request. duck soup sets `SERVICE`, `REQUEST`, `TYPENAMES` (`TYPENAME` before 2.0) and
  `SRSNAME` itself.
- The request is WFS 2.0.0. When a server refuses it (HTTP 400 or an exception report),
  duck soup asks again in WFS 1.1.0, which some servers only speak. A `VERSION=` on the `uri`
  (`2.0.0`, `1.1.0` or `1.0.0`) picks the version and skips that retry.
- When the server refuses the request, the error quotes its exception text.

### OGC API - Features

```yaml
- id: ponds
  format: oapif
  uri: https://api.example.org/features     # API root, not /items
  layer: ponds                               # collection id
  page_size: 2000
```

Always fetched as CRS84 (EPSG:4326), so leave `crs` out or set it to EPSG:4326. Pages through
`/collections/{layer}/items` until done, asking for GeoJSON with
`Accept: application/geo+json, application/json;q=0.9`. An `Accept` in `headers` replaces it.

A service that needs an API key or a token takes it in [`headers`](#request-headers).

### ArcGIS REST

```yaml
- id: bread_stalls
  format: arcgis_rest
  uri: https://services.example.com/arcgis/rest/services/Parks/FeatureServer
  layer: "3"                 # sublayer id
  where: "status = 'open'"   # evaluated server-side, default 1=1
  page_size: 2000
```

Always fetched as EPSG:4326. `uri` can be the service root (with `layer` set) **or** the full
`…/FeatureServer/3` URL (with no `layer`), but not both.

A service that needs a token takes it in [`headers`](#request-headers), e.g.
`X-Esri-Authorization: Bearer ${ARCGIS_TOKEN}`.

## Request headers

A source read over HTTP (`wfs`, `oapif`, `arcgis_rest`, or a file with an `http(s)` `uri`)
can send its own request headers, for a service that wants an API key or a token:

```yaml
- id: ponds
  format: oapif
  uri: https://api.example.org/features
  layer: ponds
  headers:
    X-API-Key: ${PONDS_API_KEY}
```

- **`${ENV_VAR}`** in a value is read from the environment when the request is sent, so the
  key stays out of the YAML. An unset variable fails the read and names it. A value written
  out in full is stored in the YAML as it is, so don't commit one with a real key.
- Every request for the source sends them: the layer list in the editor, previews, the
  download of a remote file and each page of a paged service.
- **User-Agent**: duck soup identifies itself as `duck-soup/<version>`. A `User-Agent` in
  `headers` replaces it.
- Changing the headers of a remote file doesn't download it again: previews keep reading
  the download they have until you click **refresh** on the source card. Runs download
  fresh, with the headers as they are then.
- Not for `postgres` (credentials go in the connection string), `parquet` URLs (read by
  DuckDB itself) or a plain `.shp` URL (read by GDAL with its `.shx` and `.dbf`; use a
  `.zip` of the shapefile instead). The YAML check says so.
