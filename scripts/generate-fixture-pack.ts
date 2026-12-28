import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  encodeCityPack,
  type GeoPoint,
  type StreetSegmentInput,
} from '../src/city-pack/format.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const FIXTURE_DIR = resolve(ROOT, 'public/fixtures');

const AZIMUTH_BINS = 72; // 5-degree resolution

function uniform(deg: number): number[] {
  return Array.from({ length: AZIMUTH_BINS }, () => deg);
}

function directional(fn: (azimuthDeg: number) => number): number[] {
  return Array.from({ length: AZIMUTH_BINS }, (_, i) =>
    fn((i / AZIMUTH_BINS) * 360),
  );
}

// 10x10 grid centered on Lisbon's Baixa Pombalina (38.7117, -9.1369),
// preserving the original 4x4 core at rows 3..6 and cols 3..6 while adding
// surrounding Baixa/Chiado/Rossio blocks so 15–60 min Sun Loops can fan across
// distinct compass sectors.
const LATS = [
  38.7072, 38.7082, 38.7092,
  38.7102, 38.7112, 38.7122, 38.7132,
  38.7142, 38.7152, 38.7162,
];
const LONS = [
  -9.1423, -9.1411, -9.1399,
  -9.1387, -9.1375, -9.1363, -9.1351,
  -9.1339, -9.1327, -9.1315,
];

const nodes: GeoPoint[] = [];
for (let r = 0; r < LATS.length; r++) {
  for (let c = 0; c < LONS.length; c++) {
    nodes.push({ lat: LATS[r], lon: LONS[c] });
  }
}

const nodeIndex = (r: number, c: number): number => r * LONS.length + c;

const segments: StreetSegmentInput[] = [];

// North-South avenues (columns)
for (let c = 0; c < LONS.length; c++) {
  for (let r = 0; r < LATS.length - 1; r++) {
    const startNode = nodeIndex(r, c);
    const endNode = nodeIndex(r + 1, c);

    if (c === 4 || (c < 3 && c % 2 === 0) || (c > 6 && c % 2 === 0)) {
      // Wide sunlit avenue (e.g. Rua Augusta at c=4): open sky on both sidewalks
      segments.push({
        startNode,
        endNode,
        lengthMeters: 111,
        hasDualSidewalks: true,
        leftHorizonDeg: uniform(12),
        rightHorizonDeg: uniform(15),
      });
    } else if (c === 5 || (c < 3 && c % 2 === 1) || (c > 6 && c % 2 === 1)) {
      // Dual-sidewalk avenue: west sidewalk sunlit in morning/midday, east shaded
      segments.push({
        startNode,
        endNode,
        lengthMeters: 111,
        hasDualSidewalks: true,
        leftHorizonDeg: directional((az) => (az > 120 && az < 240 ? 18 : 42)),
        rightHorizonDeg: uniform(72),
      });
    } else {
      // Narrow deep street canyons (core c=3, c=6): shaded at midday and low-to-mid sun
      segments.push({
        startNode,
        endNode,
        lengthMeters: 111,
        hasDualSidewalks: false,
        leftHorizonDeg: uniform(76),
        rightHorizonDeg: uniform(76),
      });
    }
  }
}

// East-West cross streets (rows)
for (let r = 0; r < LATS.length; r++) {
  for (let c = 0; c < LONS.length - 1; c++) {
    const startNode = nodeIndex(r, c);
    const endNode = nodeIndex(r, c + 1);

    if (r === 3 || (r < 3 && r % 2 === 0) || (r > 6 && r % 2 === 0)) {
      // Waterfront / open plaza edge (core r=3) and sunlit outer avenues
      segments.push({
        startNode,
        endNode,
        lengthMeters: 104,
        hasDualSidewalks: true,
        leftHorizonDeg: uniform(8),
        rightHorizonDeg: uniform(10),
      });
    } else if (r === 5 || (r < 3 && r % 2 === 1) || (r > 6 && r % 2 === 1)) {
      // Wide east-west street with sunlit north sidewalk, shaded south sidewalk
      segments.push({
        startNode,
        endNode,
        lengthMeters: 104,
        hasDualSidewalks: true,
        leftHorizonDeg: uniform(16),
        rightHorizonDeg: uniform(74),
      });
    } else {
      // Narrow Pombaline cross-alleys (core r=4, r=6) in deep building canyon:
      // - core r=6, c=3->4 drops steeply (>10% slope) from Chiado hillside into Baixa
      // - core r=4, c=4->5 includes mapped hillside stairs climbing east
      const isSteepHillside = r === 6 && c === 3;
      const isHillsideStairs = r === 4 && c === 4;
      segments.push({
        startNode,
        endNode,
        lengthMeters: 104,
        hasDualSidewalks: false,
        isStairs: isHillsideStairs,
        elevationGainMeters: isHillsideStairs ? 4 : 0,
        elevationLossMeters: isSteepHillside ? 12 : 0,
        leftHorizonDeg: uniform(78),
        rightHorizonDeg: uniform(78),
      });
    }
  }
}

const packBuffer = encodeCityPack({
  azimuthBins: AZIMUTH_BINS,
  sampleHeightCm: 160,
  center: { lat: 38.7117, lon: -9.1369 },
  nodes,
  segments,
  places: [
    { name: 'Rua Augusta', category: 'street', lat: 38.7117, lon: -9.1375 },
    { name: 'Praça do Comércio', category: 'square', lat: 38.7102, lon: -9.1369 },
    { name: 'Baixa-Chiado', category: 'transit', lat: 38.7112, lon: -9.1387 },
    {
      name: 'Elevador de Santa Justa',
      category: 'landmark',
      lat: 38.7122,
      lon: -9.1387,
    },
    {
      name: 'Miradouro de Santa Luzia',
      category: 'miradouro',
      lat: 38.7122,
      lon: -9.1357,
    },
    {
      name: 'Largo de São Domingos',
      category: 'square',
      lat: 38.7132,
      lon: -9.1387,
    },
  ],
});

// Matching muted 2D building footprint blocks between intersections
const buildingFeatures = [];
const latPad = 0.00014;
const lonPad = 0.00018;
let blockId = 1;
for (let r = 0; r < LATS.length - 1; r++) {
  for (let c = 0; c < LONS.length - 1; c++) {
    const south = LATS[r] + latPad;
    const north = LATS[r + 1] - latPad;
    const west = LONS[c] + lonPad;
    const east = LONS[c + 1] - lonPad;

    buildingFeatures.push({
      type: 'Feature',
      id: blockId++,
      properties: { kind: 'building' },
      geometry: {
        type: 'Polygon',
        coordinates: [
          [
            [west, south],
            [east, south],
            [east, north],
            [west, north],
            [west, south],
          ],
        ],
      },
    });
  }
}

mkdirSync(FIXTURE_DIR, { recursive: true });
writeFileSync(
  resolve(FIXTURE_DIR, 'lisbon-baixa.swpk'),
  Buffer.from(packBuffer),
);
writeFileSync(
  resolve(FIXTURE_DIR, 'lisbon-baixa-buildings.geojson'),
  JSON.stringify(
    {
      type: 'FeatureCollection',
      features: buildingFeatures,
    },
    null,
    2,
  ) + '\n',
);

console.log(
  `Generated lisbon-baixa.swpk (${packBuffer.byteLength} bytes, ${nodes.length} nodes, ${segments.length} segments) and ${buildingFeatures.length} 2D building blocks.`,
);
