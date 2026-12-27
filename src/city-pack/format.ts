export const CITY_PACK_MAGIC = 'SWPK';
export const CITY_PACK_VERSION = 1;
export const CITY_PACK_HEADER_BYTES = 32;
export const NODE_RECORD_BYTES = 8;
export const SEGMENT_RECORD_BYTES = 12;
export const DEFAULT_SAMPLE_HEIGHT_CM = 160;

export const SEGMENT_FLAG_DUAL_SIDEWALKS = 1 << 0;
export const SEGMENT_FLAG_STAIRS = 1 << 1;

const COORD_SCALE = 1_000_000;
const LENGTH_SCALE = 10; // decimeters

export interface GeoPoint {
  lat: number;
  lon: number;
}

export interface StreetSegmentInput {
  startNode: number;
  endNode: number;
  lengthMeters: number;
  hasDualSidewalks: boolean;
  isStairs?: boolean;
  leftHorizonDeg: readonly number[];
  rightHorizonDeg: readonly number[];
}

export interface CityPackInput {
  azimuthBins: number;
  sampleHeightCm?: number;
  center: GeoPoint;
  nodes: readonly GeoPoint[];
  segments: readonly StreetSegmentInput[];
}

export interface StreetSegmentGeometry {
  segmentId: number;
  start: GeoPoint;
  end: GeoPoint;
  lengthMeters: number;
  hasDualSidewalks: boolean;
  isStairs: boolean;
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
  /** Packed left/right horizon bytes: [seg * 2 * bins + side * bins + bin], 0..255 => 0..90 deg */
  horizons: Uint8Array;
}

export function encodeHorizonByte(angleDeg: number): number {
  const clamped = Math.max(0, Math.min(90, angleDeg));
  return Math.round((clamped / 90) * 255);
}

export function decodeHorizonByte(byte: number): number {
  return (byte / 255) * 90;
}

export function encodeCityPack(input: CityPackInput): ArrayBuffer {
  const { azimuthBins, center, nodes, segments } = input;
  const sampleHeightCm = input.sampleHeightCm ?? DEFAULT_SAMPLE_HEIGHT_CM;

  if (azimuthBins < 1 || azimuthBins > 65535) {
    throw new RangeError(`azimuthBins must be 1..65535, got ${azimuthBins}`);
  }

  const nodesBytes = nodes.length * NODE_RECORD_BYTES;
  const segmentsBytes = segments.length * SEGMENT_RECORD_BYTES;
  const horizonsBytes = segments.length * 2 * azimuthBins;
  const totalBytes =
    CITY_PACK_HEADER_BYTES + nodesBytes + segmentsBytes + horizonsBytes;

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
  view.setUint32(28, 0, true); // reserved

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
    const flags =
      (seg.hasDualSidewalks ? SEGMENT_FLAG_DUAL_SIDEWALKS : 0) |
      (seg.isStairs ? SEGMENT_FLAG_STAIRS : 0);

    view.setUint32(offset, seg.startNode, true);
    view.setUint32(offset + 4, seg.endNode, true);
    view.setUint16(
      offset + 8,
      Math.max(0, Math.min(65535, Math.round(seg.lengthMeters * LENGTH_SCALE))),
      true,
    );
    view.setUint16(offset + 10, flags, true);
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
  if (version !== CITY_PACK_VERSION) {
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

  const expectedBytes =
    CITY_PACK_HEADER_BYTES +
    nodeCount * NODE_RECORD_BYTES +
    segmentCount * SEGMENT_RECORD_BYTES +
    segmentCount * 2 * azimuthBins;

  if (buffer.byteLength !== expectedBytes) {
    throw new Error(
      `City Pack size mismatch: expected ${expectedBytes} bytes, got ${buffer.byteLength}`,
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
  for (let i = 0; i < segmentCount; i++) {
    segmentStartNode[i] = view.getUint32(offset, true);
    segmentEndNode[i] = view.getUint32(offset + 4, true);
    segmentLengthDm[i] = view.getUint16(offset + 8, true);
    segmentFlags[i] = view.getUint16(offset + 10, true);
    offset += SEGMENT_RECORD_BYTES;
  }

  const horizons = new Uint8Array(
    buffer,
    offset,
    segmentCount * 2 * azimuthBins,
  );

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
    horizons,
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
      isStairs: (flags & SEGMENT_FLAG_STAIRS) !== 0,
    };
  }
  return result;
}
