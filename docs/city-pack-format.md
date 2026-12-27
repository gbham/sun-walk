# City Pack Binary Format (v1)

A City Pack (`*.swpk`) stores a pedestrian street graph and precomputed dual-sidewalk horizon profiles in a single little-endian binary file. The offline Python builder emits this format, and the browser's Walk Planner Web Worker decodes it directly into typed arrays.

## Layout

| Section | Size (bytes) | Description |
| --- | --- | --- |
| Header | 32 | Magic bytes, version, counts, city center, and face height |
| Nodes | `nodeCount * 8` | Intersection coordinates (`latE6`, `lonE6`) |
| Street Segments | `segmentCount * 12` | Endpoints, length in decimeters, and bit flags |
| Horizon Profiles | `segmentCount * 2 * azimuthBins` | Packed 1-byte horizon elevation angles for left and right sidewalks |

## Header (32 bytes, little-endian)

| Offset | Type | Field | Notes |
| --- | --- | --- | --- |
| 0 | `char[4]` | `magic` | ASCII `"SWPK"` (`0x53 0x57 0x50 0x4B`) |
| 4 | `uint16` | `version` | `1` |
| 6 | `uint16` | `azimuthBins` | Number of equal compass bins covering `[0°, 360°)` (e.g. `72` for 5° bins) |
| 8 | `uint32` | `nodeCount` | Number of intersection nodes |
| 12 | `uint32` | `segmentCount` | Number of walkable Street Segments |
| 16 | `int32` | `centerLatE6` | City center latitude multiplied by `1_000_000` |
| 20 | `int32` | `centerLonE6` | City center longitude multiplied by `1_000_000` |
| 24 | `uint16` | `sampleHeightCm` | Face height above terrain in centimeters (`160` for ~1.6 m) |
| 26 | `uint16` | `headerFlags` | Reserved (`0`) |
| 28 | `uint32` | `reserved` | Reserved (`0`) |

## Nodes (`8` bytes each)

- `latE6` (`int32`): latitude multiplied by `1_000_000`
- `lonE6` (`int32`): longitude multiplied by `1_000_000`

## Street Segments (`12` bytes each)

- `startNode` (`uint32`): zero-based index into the Nodes table
- `endNode` (`uint32`): zero-based index into the Nodes table
- `lengthDm` (`uint16`): segment length in decimeters (`lengthMeters * 10`)
- `flags` (`uint16`):
  - bit 0 (`0x0001`): `hasDualSidewalks` — set when left and right sidewalks carry distinct horizon profiles
  - bit 1 (`0x0002`): `isStairs` — set for mapped stairs (`highway=steps`)

## Horizon Profiles (`segmentCount * 2 * azimuthBins` bytes)

Each Street Segment stores `azimuthBins` bytes for its left sidewalk followed immediately by `azimuthBins` bytes for its right sidewalk:

```text
leftOffset  = segmentId * 2 * azimuthBins + binIndex
rightOffset = (segmentId * 2 + 1) * azimuthBins + binIndex
```

Each `uint8` byte `b` in `[0, 255]` encodes a horizon blocking angle in degrees:

```text
horizonDeg = (b / 255) * 90
```

At lookup time, the Walk Planner maps compass solar azimuth `az` (`0°` = North, clockwise) to `binIndex = floor((az / 360) * azimuthBins) % azimuthBins` in O(1) time. If solar elevation falls below `3°`, the planner marks the Street Segment as Shade (`sunnySide = "none"`). Otherwise, a sidewalk is Sunlit when `solarElevationDeg > horizonDeg`.
