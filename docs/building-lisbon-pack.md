# Building the Concelho de Lisboa City Pack

This guide explains how to download real open geospatial data for *Concelho de Lisboa* and compile a production SWPK v2 City Pack and release bundle.

## 1. Install the Python builder

Create a virtual environment and install the optional ingestion dependencies:

```bash
python3.13 -m venv .venv
.venv/bin/pip install -e ".[ingest,dev]"
```

## 2. Download source datasets

Store raw downloads under `data/raw/` (gitignored).

### OpenStreetMap pedestrian graph & gazetteer

Download the Portugal extract from Geofabrik:

```bash
mkdir -p data/raw/osm
curl -L https://download.geofabrik.de/europe/portugal-latest.osm.pbf \
  -o data/raw/osm/portugal-latest.osm.pbf
```

The builder clips all walkable Street Segments, building footprints, and place gazetteer entries strictly to *Concelho de Lisboa* (excluding Almada and the south bank).

### Direção-Geral do Território (DGT) open LiDAR (EPSG:3763)

DGT publishes open LiDAR products for Lisbon under **CC BY 4.0** in `EPSG:3763` (ETRS89 / Portugal TM06). The builder supports both official DGT formats:

1. **Classified point clouds (`.laz` / `.las`)** — place tiles in `data/raw/dgt/laz/`.
   - The builder keeps only ASPRS class `2` (ground → DTM) and class `6` (building → building+terrain surface) and drops vegetation classes `3–5` and noise per ADR 0006.
2. **GeoTIFF `MDT` + `MDS` tiles** — place terrain tiles in `data/raw/dgt/mdt/` and surface tiles in `data/raw/dgt/mds/`.
   - The builder masks `MDS` strictly to OSM `building=*` footprints and falls back to `MDT` outside buildings so tree canopy does not cast Shade in v1 (ADR 0006).

### Protomaps PMTiles basemap

Install the `pmtiles` CLI from [go-pmtiles releases](https://github.com/protomaps/go-pmtiles/releases) and extract *Concelho de Lisboa* (`-9.235,38.690,-9.085,38.800`):

```bash
./scripts/extract-lisbon-basemap.sh \
  https://build.protomaps.com/<YYYYMMDD>.pmtiles \
  data/cache/lisbon-muted.pmtiles \
  15
```

## 3. Compile a City Pack or release bundle

### Single `.swpk` file (GeoTIFF MDT + MDS)

```bash
.venv/bin/python -m city_pack_builder \
  --osm-pbf data/raw/osm/portugal-latest.osm.pbf \
  --dgt-mdt-dir data/raw/dgt/mdt \
  --dgt-mds-dir data/raw/dgt/mds \
  --cell-size-m 2.0 \
  --output data/cache/lisbon.swpk
```

### Single `.swpk` file (Classified LAZ point clouds)

```bash
.venv/bin/python -m city_pack_builder \
  --osm-pbf data/raw/osm/portugal-latest.osm.pbf \
  --dgt-laz-dir data/raw/dgt/laz \
  --cell-size-m 2.0 \
  --output data/cache/lisbon.swpk
```

### Full versioned static release bundle

```bash
.venv/bin/python -m city_pack_builder \
  --osm-pbf data/raw/osm/portugal-latest.osm.pbf \
  --dgt-mdt-dir data/raw/dgt/mdt \
  --dgt-mds-dir data/raw/dgt/mds \
  --basemap-pmtiles data/cache/lisbon-muted.pmtiles \
  --version 2025.03 \
  --release-dir dist/release
```

The release command enforces the 6 MB City Pack budget and 15 MB basemap budget, embeds DGT CC BY 4.0 and OSM attribution in `city-pack-manifest.json`, and writes Cloudflare Pages `_headers` for immutable versioned caching.
