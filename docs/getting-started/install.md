# Install

duck soup is one Python package (`duck-soup-etl`) containing the engine, the command line
and the web editor. Most people install it as a command with uv (or pipx). Docker is the
alternative for servers, scheduled jobs, or machines where you can't install Python.

!!! note "Internet access on first run"
    The first time duck soup starts, DuckDB downloads its `spatial` extension from
    `extensions.duckdb.org`. After that it's cached and works offline.

## Option 1: uv or pipx (recommended)

Both install duck soup as a command in its own isolated environment and put `duck-soup` on
your `PATH`. Neither needs admin rights. uv is the simpler choice: it doesn't need Python to
be installed first.

=== "uv (recommended)"

    [uv](https://docs.astral.sh/uv/) downloads a matching Python by itself, so it works on a
    machine with no Python, or with one that's too old. Install uv:

    ```bash
    # Windows (PowerShell)
    powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"
    # macOS / Linux
    curl -LsSf https://astral.sh/uv/install.sh | sh
    ```

    Then, in a new terminal:

    ```bash
    uv tool install --python 3.13 duck-soup-etl
    duck-soup serve
    ```

    `--python 3.13` keeps uv from picking a newer Python than DuckDB has ready-made builds
    for (see [Version notes](#version-notes)); uv downloads 3.13 if you don't have it.
    If `duck-soup` isn't found, run `uv tool update-shell` and open a new terminal.
    To upgrade: `uv tool upgrade duck-soup-etl`.

=== "pipx (you have Python 3.11 to 3.14)"

    ```bash
    pipx install duck-soup-etl
    duck-soup serve
    ```

    [pipx](https://pipx.pypa.io/) installs Python command-line apps. If you don't have it yet:

    ```bash
    python -m pip install --user pipx
    python -m pipx ensurepath
    # open a new terminal so the PATH change takes effect
    ```

    To upgrade: `pipx upgrade duck-soup-etl`.

Open <http://localhost:8000>.

??? question "I used `pip install` and `duck-soup` isn't found"
    That's a PATH issue, not a broken install. Plain `pip` puts the `duck-soup` script into a
    per-user (or virtual-environment) `Scripts`/`bin` folder that isn't always on `PATH`,
    especially on Windows. Either add that folder to `PATH` (pip prints its location as a
    warning) or run the module directly, which always works:

    ```bash
    python -m duck_soup.cli serve
    ```

## Option 2: Docker

```bash
docker run -p 8000:8000 -v "$PWD":/data ghcr.io/henrik716/duck-soup
```

Open <http://localhost:8000>.

The container mounts your current directory as `/data`, which is also its working
directory. Keep your `pipelines/`, `data/` and `output/` folders there and the editor will
read and write them directly. Relative paths in a pipeline (`data/ponds.gpkg`) resolve against
that folder. Files outside it, such as another drive or a network share, are only visible if
you mount them too (`-v D:/gis:/gis`).

Docker suits servers and [scheduled runs](../scheduling.md#docker). On a desktop it's usually
more setup than uv or pipx: Docker Desktop needs admin rights to install, and larger
organisations need a paid Docker subscription to use it.

To upgrade: `docker pull ghcr.io/henrik716/duck-soup`.

## Option 3: from source

Only needed if you want to change the code or the editor frontend.

```bash
git clone https://github.com/henrik716/duck-soup.git
cd duck-soup
python -m venv .venv
source .venv/bin/activate        # Windows: .venv\Scripts\activate
pip install -e .                 # add ".[test]" for pytest
uvicorn duck_soup.web.app:app --reload
```

The built editor is committed, so you don't need Node.js unless you change the frontend. See
[Development](../development.md).

## Where the editor keeps your files

The web editor works inside a **project folder**:

| | uv / pipx / pip | Docker |
|---|---|---|
| Project folder | `~/duck-soup` (your home directory) | the folder you mounted as `/data` |
| Override with | the `DUCK_SOUP_ROOT` environment variable | — |

Saved configs go in `<project folder>/pipelines/`, the editor's file browser opens at the
project folder, and relative paths in a pipeline (`data/ponds.gpkg`, `output/ducks.gpkg`)
are resolved against it, whichever folder you start `duck-soup serve` from. To work in
another folder, set `DUCK_SOUP_ROOT` to it:

=== "macOS / Linux"

    ```bash
    DUCK_SOUP_ROOT=~/pond-survey duck-soup serve
    ```

=== "Windows (PowerShell)"

    ```powershell
    $env:DUCK_SOUP_ROOT = "C:\pond-survey"
    duck-soup serve
    ```

Absolute paths work from anywhere: a source's `uri` can point at any file on disk.

## After upgrading

Your configs and data are left as they are. That includes the
[tutorial](../tutorials/index.md): a copy you made with `duck-soup tutorial` keeps the data and
examples of the version you made it with. To get the latest ones, run
`duck-soup tutorial --force` in the same folder. It replaces the sample data and
`pipelines/pondsworth.yaml`, so if you've changed that config, save it under another name in
the editor first.

## Version notes

duck soup pins DuckDB to `>=1.5.4,<1.6`. DuckDB always installs the `spatial` extension build
that matches its own version, so the pin is what keeps spatial behaviour reproducible.
DuckDB 1.5 has ready-made builds (wheels) for Python 3.10 to 3.14 only, so duck soup needs
Python 3.11 to 3.14. On a newer Python, pip and uv try to compile DuckDB from source, which
fails unless you have a C++ compiler ([Troubleshooting](../troubleshooting.md#installation-and-startup)).
Curved geometry (CircularString, CompoundCurve, CurvePolygon, MultiCurve, MultiSurface), which
DuckDB's spatial extension can't parse, is linearised automatically with `pyogrio`, so no
extras are needed.

## Next steps

Try the [Quickstart](quickstart.md), or get the [tutorial](../tutorials/index.md) sample town
with `duck-soup tutorial` and explore every step and mapping option on real data.
