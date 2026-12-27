# City Pack Binary Format (v2)

A City Pack (`*.swpk`) stores a pedestrian street graph, precomputed dual-sidewalk horizon profiles, per-segment elevation metadata, and a local place gazetteer in a single little-endian binary file. The offline Python builder emits this format, and the browser's Walk Planner Web Worker decodes it directly into typed arrays.

## Layout

| Section | Size (bytes) | Description |
| --- | --- | --- |
| Header | 32 | Magic bytes, version, counts, city center, and face height |
| Nodes | `nodeCount * 8` | Intersection coordinates (`latE6`, `lonE6`) |
| Street Segments | `segmentCount * 16` | Endpoints, length, flags, elevation gain, and elevation loss |
| Horizon Profiles | `segmentCount * 2 * azimuthBins` | Packed 1-byte horizon elevation angles for left and right sidewalks |
| Place Gazetteer | variable (`placeCount` records) | Local index of streets, squares, transit stops, landmarks, and miradouros |

## Header (32 bytes, little-endian)

| Offset | Type | Field | Notes |
| --- | --- | --- | --- |
| 0 | `char[4]` | `magic` | ASCII `"SWPK"` (`0x53 0x57 0x50 0x4B`) |
| 4 | `uint16` | `version` | `2` (decoders also accept legacy v1) |
| 6 | `uint16` | `azimuthBins` | Number of equal compass bins covering `[0°, 360°)` (e.g. `72` for 5° bins) |
| 8 | `uint32` | `nodeCount` | Number of intersection nodes |
| 12 | `uint32` | `segmentCount` | Number of walkable Street Segments |
| 16 | `int32` | `centerLatE6` | City center latitude multiplied by `1_000_000` |
| 20 | `int32` | `centerLonE6` | City center longitude multiplied by `1_000_000` |
| 24 | `uint16` | `sampleHeightCm` | Face height above terrain in centimeters (`160` for ~1.6 m) |
| 26 | `uint16` | `headerFlags` | Reserved (`0`) |
| 28 | `uint32` | `placeCount` | Number of entries in the Place Gazetteer section (`0` in v1) |

## Nodes (`8` bytes each)

- `latE6` (`int32`): latitude multiplied by `1_000_000`
- `lonE6` (`int32`): longitude multiplied by `1_000_000`

## Street Segments (`16` bytes each in v2; `12` bytes in v1)

- `startNode` (`uint32`): zero-based index into the Nodes table
- `endNode` (`uint32`): zero-based index into the Nodes table
- `lengthDm` (`uint16`): segment length in decimeters (`lengthMeters * 10`)
- `flags` (`uint16`):
  - bit 0 (`0x0001`): `hasDualSidewalks` — set when left and right sidewalks carry distinct horizon profiles
  - bit 1 (`0x0002`): `isStairs` — set when the Street Segment represents mapped stairs
  - bits 2–15: reserved (`0`)
- `elevationGainDm` (`uint16`, v2+): cumulative elevation gain along the segment in decimeters (`elevationGainMeters * 10`)
- `elevationLossDm` (`uint16`, v2+): cumulative elevation loss along the segment in decimeters (`elevationLossMeters * 10`)

## Horizon Profiles (`segmentCount * 2 * azimuthBins` bytes)

Each Street Segment stores `azimuthBins` bytes for its left sidewalk followed immediately by `azimuthBins` bytes for its right sidewalk:

```text
leftOffset  = segmentId * 2 * azimuthBins + binIndex
rightOffset = (segmentId * 2 + 1) * azimuthBins + binIndex
```

Left and right sidewalks follow the segment direction from `startNode` to `endNode`: left is 90° counter-clockwise from heading (West when heading North, North when heading East), and right is 90° clockwise from heading.

Each `uint8` byte `b` in `[0, 255]` encodes a horizon blocking angle in degrees:

```text
horizonDeg = (b / 255) * 90
```

At lookup time, the Walk Planner maps compass solar azimuth `az` (`0°` = North, clockwise) to `binIndex = floor((az / 360) * azimuthBins) % azimuthBins` in O(1) time. If solar elevation falls below `3°`, the planner marks the Street Segment as Shade (`sunnySide = "none"`). Otherwise, a sidewalk is Sunlit when `solarElevationDeg > horizonDeg`.

## Place Gazetteer (`placeCount` variable-length records, v2+)

Each place entry is stored sequentially immediately after Horizon Profiles:

- `latE6` (`int32`): latitude multiplied by `1_000_000`
- `lonE6` (`int32`): longitude multiplied by `1_000_000`
- `category` (`uint8`):
  - `0`: `street`
  - `1`: `square`
  - `2`: `transit`
  - `3`: `landmark`
  - `4`: `miradouro`
- `reserved` (`uint8`): `0`
- `nameByteLength` (`uint16`): UTF-8 byte length of the place name
- `name` (`uint8[nameByteLength]`): UTF-8 encoded place name (not null-terminated)
