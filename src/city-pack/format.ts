export const CITY_PACK_MAGIC = 'SWPK';
export const CITY_PACK_VERSION = 2;
export const CITY_PACK_HEADER_BYTES = 32;
export const NODE_RECORD_BYTES = 8;
export const SEGMENT_RECORD_BYTES_V1 = 12;
export const SEGMENT_RECORD_BYTES = 16;
export const PLACE_RECORD_HEADER_BYTES = 12;
export const DEFAULT_SAMPLE_HEIGHT_CM = 160;

export const SEGMENT_FLAG_DUAL_SIDEWALKS = 1 << 0;
export const SEGMENT_FLAG_IS_STAIRS = 1 << 1;

const COORD_SCALE = 1_000_000;
const LENGTH_SCALE = 10; // decimeters

export type PlaceCategory =
  | 'street'
  | 'square'
  | 'transit'
  | 'landmark'
  | 'miradouro';

const PLACE_CATEGORY_TO_CODE: Record<PlaceCategory, number> = {
  street: 0,
  square: 1,
  transit: 2,
  landmark: 3,
  miradouro: 4,
};

const CODE_TO_PLACE_CATEGORY: readonly PlaceCategory[] = [
  'street',
  'square',
  'transit',
  'landmark',
  'miradouro',
];

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

export interface GeoPoint {
  lat: number;
  lon: number;
}

export interface PlaceEntry {
  name: string;
  category: PlaceCategory;
  lat: number;
  lon: number;
}

export interface StreetSegmentInput {
  startNode: number;
  endNode: number;
  lengthMeters: number;
  hasDualSidewalks: boolean;
  isStairs?: boolean;
  elevationGainMeters?: number;
  elevationLossMeters?: number;
  leftHorizonDeg: readonly number[];
  rightHorizonDeg: readonly number[];
}

export interface CityPackInput {
  azimuthBins: number;
  sampleHeightCm?: number;
  center: GeoPoint;
  nodes: readonly GeoPoint[];
  segments: readonly StreetSegmentInput[];
  places?: readonly PlaceEntry[];
}

export interface StreetSegmentGeometry {
  segmentId: number;
  start: GeoPoint;
  end: GeoPoint;
  lengthMeters: number;
  hasDualSidewalks: boolean;
  isStairs: boolean;
  elevationGainMeters: number;
  elevationLossMeters: number;
}

export interface CityPack {
  version: number;
  azimuthBins: number;
  sampleHeightCm: number;
  center: GeoPoint;
  nodeCount: number;
  segmentCount: number;
  nodeLatE6: Int32Array;
  nodeLonE6: Int32Array;
  segmentStartNode: Uint32Array;
  segmentEndNode: Uint32Array;
  segmentLengthDm: Uint16Array;
  segmentFlags: Uint16Array;
  segmentElevationGainDm: Uint16Array;
  segmentElevationLossDm: Uint16Array;
  /** Packed left/right horizon bytes: [seg * 2 * bins + side * bins + bin], 0..255 => 0..90 deg */
  horizons: Uint8Array;
  places: PlaceEntry[];
}

export function encodeHorizonByte(angleDeg: number): number {
  const clamped = Math.max(0, Math.min(90, angleDeg));
  return Math.round((clamped / 90) * 255);
}

export function decodeHorizonByte(byte: number): number {
  return (byte / 255) * 90;
}

function encodeDecimeters(meters: number): number {
  return Math.max(0, Math.min(65535, Math.round(meters * LENGTH_SCALE)));
}

function computeFixedByteLength(
  nodeCount: number,
  segmentCount: number,
  azimuthBins: number,
  segmentRecordBytes: number,
): number {
  return (
    CITY_PACK_HEADER_BYTES +
    nodeCount * NODE_RECORD_BYTES +
    segmentCount * segmentRecordBytes +
    segmentCount * 2 * azimuthBins
  );
}

export function encodeCityPack(input: CityPackInput): ArrayBuffer {
  const { azimuthBins, center, nodes, segments } = input;
  const places = input.places ?? [];
  const sampleHeightCm = input.sampleHeightCm ?? DEFAULT_SAMPLE_HEIGHT_CM;

  if (azimuthBins < 1 || azimuthBins > 65535) {
    throw new RangeError(`azimuthBins must be 1..65535, got ${azimuthBins}`);
  }

  const encodedPlaceNames = places.map((place, index) => {
    const encoded = textEncoder.encode(place.name);
    if (encoded.byteLength > 65535) {
      throw new RangeError(
        `Place ${index} name exceeds 65535 UTF-8 bytes`,
      );
    }
    return encoded;
  });

  const placesBytes = encodedPlaceNames.reduce(
    (sum, nameBytes) => sum + PLACE_RECORD_HEADER_BYTES + nameBytes.byteLength,
    0,
  );

  const totalBytes =
    computeFixedByteLength(
      nodes.length,
      segments.length,
      azimuthBins,
      SEGMENT_RECORD_BYTES,
    ) + placesBytes;

  const buffer = new ArrayBuffer(totalBytes);
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);

  // Header (32 bytes, little-endian)
  for (let i = 0; i < 4; i++) {
    view.setUint8(i, CITY_PACK_MAGIC.charCodeAt(i));
  }
  view.setUint16(4, CITY_PACK_VERSION, true);
  view.setUint16(6, azimuthBins, true);
  view.setUint32(8, nodes.length, true);
  view.setUint32(12, segments.length, true);
  view.setInt32(16, Math.round(center.lat * COORD_SCALE), true);
  view.setInt32(20, Math.round(center.lon * COORD_SCALE), true);
  view.setUint16(24, sampleHeightCm, true);
  view.setUint16(26, 0, true); // header flags reserved
  view.setUint32(28, places.length, true);

  // Nodes table
  let offset = CITY_PACK_HEADER_BYTES;
  for (const node of nodes) {
    view.setInt32(offset, Math.round(node.lat * COORD_SCALE), true);
    view.setInt32(offset + 4, Math.round(node.lon * COORD_SCALE), true);
    offset += NODE_RECORD_BYTES;
  }

  // Segments table
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.startNode >= nodes.length || seg.endNode >= nodes.length) {
      throw new RangeError(`Segment ${i} references out-of-range node index`);
    }
    if (
      seg.leftHorizonDeg.length !== azimuthBins ||
      seg.rightHorizonDeg.length !== azimuthBins
    ) {
      throw new RangeError(
        `Segment ${i} horizon arrays must each have ${azimuthBins} bins`,
      );
    }
    let flags = 0;
    if (seg.hasDualSidewalks) flags |= SEGMENT_FLAG_DUAL_SIDEWALKS;
    if (seg.isStairs) flags |= SEGMENT_FLAG_IS_STAIRS;

    view.setUint32(offset, seg.startNode, true);
    view.setUint32(offset + 4, seg.endNode, true);
    view.setUint16(offset + 8, encodeDecimeters(seg.lengthMeters), true);
    view.setUint16(offset + 10, flags, true);
    view.setUint16(
      offset + 12,
      encodeDecimeters(seg.elevationGainMeters ?? 0),
      true,
    );
    view.setUint16(
      offset + 14,
      encodeDecimeters(seg.elevationLossMeters ?? 0),
      true,
    );
    offset += SEGMENT_RECORD_BYTES;
  }

  // Horizon profiles table
  for (const seg of segments) {
    for (let bin = 0; bin < azimuthBins; bin++) {
      bytes[offset++] = encodeHorizonByte(seg.leftHorizonDeg[bin]);
    }
    for (let bin = 0; bin < azimuthBins; bin++) {
      bytes[offset++] = encodeHorizonByte(seg.rightHorizonDeg[bin]);
    }
  }

  // Place gazetteer table
  for (let i = 0; i < places.length; i++) {
    const place = places[i];
    const nameBytes = encodedPlaceNames[i];
    const categoryCode = PLACE_CATEGORY_TO_CODE[place.category];

    view.setInt32(offset, Math.round(place.lat * COORD_SCALE), true);
    view.setInt32(offset + 4, Math.round(place.lon * COORD_SCALE), true);
    view.setUint8(offset + 8, categoryCode);
    view.setUint8(offset + 9, 0);
    view.setUint16(offset + 10, nameBytes.byteLength, true);
    offset += PLACE_RECORD_HEADER_BYTES;
    bytes.set(nameBytes, offset);
    offset += nameBytes.byteLength;
  }

  return buffer;
}

export function decodeCityPack(buffer: ArrayBuffer): CityPack {
  if (buffer.byteLength < CITY_PACK_HEADER_BYTES) {
    throw new Error('City Pack buffer is smaller than 32-byte header');
  }

  const view = new DataView(buffer);
  const magic = String.fromCharCode(
    view.getUint8(0),
    view.getUint8(1),
    view.getUint8(2),
    view.getUint8(3),
  );
  if (magic !== CITY_PACK_MAGIC) {
    throw new Error(`Invalid City Pack magic: "${magic}"`);
  }

  const version = view.getUint16(4, true);
  if (version !== 1 && version !== CITY_PACK_VERSION) {
    throw new Error(`Unsupported City Pack version: ${version}`);
  }

  const azimuthBins = view.getUint16(6, true);
  if (azimuthBins < 1) {
    throw new Error('City Pack azimuthBins must be at least 1');
  }

  const nodeCount = view.getUint32(8, true);
  const segmentCount = view.getUint32(12, true);
  const center: GeoPoint = {
    lat: view.getInt32(16, true) / COORD_SCALE,
    lon: view.getInt32(20, true) / COORD_SCALE,
  };
  const sampleHeightCm = view.getUint16(24, true);
  const placeCount = version >= 2 ? view.getUint32(28, true) : 0;

  const segmentRecordBytes =
    version >= 2 ? SEGMENT_RECORD_BYTES : SEGMENT_RECORD_BYTES_V1;
  const fixedBytes = computeFixedByteLength(
    nodeCount,
    segmentCount,
    azimuthBins,
    segmentRecordBytes,
  );

  if (version === 1 && buffer.byteLength !== fixedBytes) {
    throw new Error(
      `City Pack size mismatch: expected ${fixedBytes} bytes, got ${buffer.byteLength}`,
    );
  }
  if (buffer.byteLength < fixedBytes) {
    throw new Error(
      `City Pack size mismatch: expected at least ${fixedBytes} bytes, got ${buffer.byteLength}`,
    );
  }

  const nodeLatE6 = new Int32Array(nodeCount);
  const nodeLonE6 = new Int32Array(nodeCount);
  let offset = CITY_PACK_HEADER_BYTES;
  for (let i = 0; i < nodeCount; i++) {
    nodeLatE6[i] = view.getInt32(offset, true);
    nodeLonE6[i] = view.getInt32(offset + 4, true);
    offset += NODE_RECORD_BYTES;
  }

  const segmentStartNode = new Uint32Array(segmentCount);
  const segmentEndNode = new Uint32Array(segmentCount);
  const segmentLengthDm = new Uint16Array(segmentCount);
  const segmentFlags = new Uint16Array(segmentCount);
  const segmentElevationGainDm = new Uint16Array(segmentCount);
  const segmentElevationLossDm = new Uint16Array(segmentCount);
  for (let i = 0; i < segmentCount; i++) {
    segmentStartNode[i] = view.getUint32(offset, true);
    segmentEndNode[i] = view.getUint32(offset + 4, true);
    segmentLengthDm[i] = view.getUint16(offset + 8, true);
    segmentFlags[i] = view.getUint16(offset + 10, true);
    if (version >= 2) {
      segmentElevationGainDm[i] = view.getUint16(offset + 12, true);
      segmentElevationLossDm[i] = view.getUint16(offset + 14, true);
    }
    offset += segmentRecordBytes;
  }

  const horizonByteLength = segmentCount * 2 * azimuthBins;
  const horizons = new Uint8Array(buffer, offset, horizonByteLength);
  offset += horizonByteLength;

  const places: PlaceEntry[] = new Array(placeCount);
  for (let i = 0; i < placeCount; i++) {
    if (offset + PLACE_RECORD_HEADER_BYTES > buffer.byteLength) {
      throw new Error(`City Pack truncated inside place record ${i}`);
    }
    const lat = view.getInt32(offset, true) / COORD_SCALE;
    const lon = view.getInt32(offset + 4, true) / COORD_SCALE;
    const categoryCode = view.getUint8(offset + 8);
    const category = CODE_TO_PLACE_CATEGORY[categoryCode];
    if (!category) {
      throw new Error(`Unknown place category code: ${categoryCode}`);
    }
    const nameByteLength = view.getUint16(offset + 10, true);
    offset += PLACE_RECORD_HEADER_BYTES;

    if (offset + nameByteLength > buffer.byteLength) {
      throw new Error(`City Pack truncated inside place ${i} name`);
    }
    const name = textDecoder.decode(
      new Uint8Array(buffer, offset, nameByteLength),
    );
    offset += nameByteLength;

    places[i] = { name, category, lat, lon };
  }

  if (offset !== buffer.byteLength) {
    throw new Error(
      `City Pack size mismatch: parsed ${offset} bytes, got ${buffer.byteLength}`,
    );
  }

  return {
    version,
    azimuthBins,
    sampleHeightCm,
    center,
    nodeCount,
    segmentCount,
    nodeLatE6,
    nodeLonE6,
    segmentStartNode,
    segmentEndNode,
    segmentLengthDm,
    segmentFlags,
    segmentElevationGainDm,
    segmentElevationLossDm,
    horizons,
    places,
  };
}

export function extractSegmentGeometries(
  pack: CityPack,
): StreetSegmentGeometry[] {
  const result: StreetSegmentGeometry[] = new Array(pack.segmentCount);
  for (let i = 0; i < pack.segmentCount; i++) {
    const startIdx = pack.segmentStartNode[i];
    const endIdx = pack.segmentEndNode[i];
    const flags = pack.segmentFlags[i];
    result[i] = {
      segmentId: i,
      start: {
        lat: pack.nodeLatE6[startIdx] / COORD_SCALE,
        lon: pack.nodeLonE6[startIdx] / COORD_SCALE,
      },
      end: {
        lat: pack.nodeLatE6[endIdx] / COORD_SCALE,
        lon: pack.nodeLonE6[endIdx] / COORD_SCALE,
      },
      lengthMeters: pack.segmentLengthDm[i] / LENGTH_SCALE,
      hasDualSidewalks: (flags & SEGMENT_FLAG_DUAL_SIDEWALKS) !== 0,
      isStairs: (flags & SEGMENT_FLAG_IS_STAIRS) !== 0,
      elevationGainMeters: pack.segmentElevationGainDm[i] / LENGTH_SCALE,
      elevationLossMeters: pack.segmentElevationLossDm[i] / LENGTH_SCALE,
    };
  }
  return result;
}
