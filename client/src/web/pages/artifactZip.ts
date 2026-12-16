import type { components } from '../../shared/api/schema';

type ArtifactName = components['schemas']['ArtifactName'];

/** A file packed into the artifact ZIP without compression (STORE). */
export interface ZipEntry {
  name: string;
  data: Uint8Array;
}

const ZIP_LOCAL_HEADER_SIGNATURE = 0x04034b50;
const ZIP_CENTRAL_HEADER_SIGNATURE = 0x02014b50;
const ZIP_EOCD_SIGNATURE = 0x06054b50;
const ZIP_VERSION = 20;
const ZIP_FLAG_UTF8 = 0x0800;
const ZIP_METHOD_STORE = 0;
const ZIP_MAX_UINT16 = 0xffff;
const ZIP_MAX_UINT32 = 0xffffffff;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

/** Standard IEEE 802.3 CRC-32 used by ZIP entries. */
export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let index = 0; index < data.length; index += 1) {
    crc = CRC32_TABLE[(crc ^ data[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date: Date): { time: number; date: number } {
  const year = Math.max(1980, date.getFullYear());
  const time =
    (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const day =
    ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | Math.max(1, date.getDate());
  return { time: time & 0xffff, date: day & 0xffff };
}

/**
 * Self-contained ZIP writer (CRC-32 + STORE) so bulk artifact downloads need no
 * third-party dependency. File names are UTF-8 and paths stay flat.
 */
export function buildZip(
  entries: readonly ZipEntry[],
  options?: { date?: Date },
): Uint8Array<ArrayBuffer> {
  if (entries.length > ZIP_MAX_UINT16) {
    throw new Error('产物数量超出 ZIP 打包上限。');
  }
  const encoder = new TextEncoder();
  const { time, date } = dosDateTime(options?.date ?? new Date());
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    if (!entry.name) throw new Error('产物文件名不能为空，无法打包。');
    const nameBytes = encoder.encode(entry.name);
    const size = entry.data.length;
    if (nameBytes.length > ZIP_MAX_UINT16) throw new Error('产物文件名过长，无法打包。');
    if (size > ZIP_MAX_UINT32 || offset + size > ZIP_MAX_UINT32) {
      throw new Error('产物总大小超出 4GB 上限，无法打包。');
    }
    const checksum = crc32(entry.data);

    const localHeader = new Uint8Array(30 + nameBytes.length);
    const localView = new DataView(localHeader.buffer);
    localView.setUint32(0, ZIP_LOCAL_HEADER_SIGNATURE, true);
    localView.setUint16(4, ZIP_VERSION, true);
    localView.setUint16(6, ZIP_FLAG_UTF8, true);
    localView.setUint16(8, ZIP_METHOD_STORE, true);
    localView.setUint16(10, time, true);
    localView.setUint16(12, date, true);
    localView.setUint32(14, checksum, true);
    localView.setUint32(18, size, true);
    localView.setUint32(22, size, true);
    localView.setUint16(26, nameBytes.length, true);
    localView.setUint16(28, 0, true);
    localHeader.set(nameBytes, 30);

    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const centralView = new DataView(centralHeader.buffer);
    centralView.setUint32(0, ZIP_CENTRAL_HEADER_SIGNATURE, true);
    centralView.setUint16(4, ZIP_VERSION, true);
    centralView.setUint16(6, ZIP_VERSION, true);
    centralView.setUint16(8, ZIP_FLAG_UTF8, true);
    centralView.setUint16(10, ZIP_METHOD_STORE, true);
    centralView.setUint16(12, time, true);
    centralView.setUint16(14, date, true);
    centralView.setUint32(16, checksum, true);
    centralView.setUint32(20, size, true);
    centralView.setUint32(24, size, true);
    centralView.setUint16(28, nameBytes.length, true);
    centralView.setUint16(30, 0, true);
    centralView.setUint16(32, 0, true);
    centralView.setUint16(34, 0, true);
    centralView.setUint16(36, 0, true);
    centralView.setUint32(38, 0, true);
    centralView.setUint32(42, offset, true);
    centralHeader.set(nameBytes, 46);

    localParts.push(localHeader, entry.data);
    centralParts.push(centralHeader);
    offset += localHeader.length + size;
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  if (offset + centralSize > ZIP_MAX_UINT32) {
    throw new Error('产物总大小超出 4GB 上限，无法打包。');
  }

  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, ZIP_EOCD_SIGNATURE, true);
  eocdView.setUint16(4, 0, true);
  eocdView.setUint16(6, 0, true);
  eocdView.setUint16(8, entries.length, true);
  eocdView.setUint16(10, entries.length, true);
  eocdView.setUint32(12, centralSize, true);
  eocdView.setUint32(16, offset, true);
  eocdView.setUint16(20, 0, true);

  const result = new Uint8Array(new ArrayBuffer(offset + centralSize + eocd.length));
  let position = 0;
  for (const part of [...localParts, ...centralParts, eocd]) {
    result.set(part, position);
    position += part.length;
  }
  return result;
}

export function artifactZipFilename(
  eventId: number,
  artifactRevision?: number | null,
): string {
  return artifactRevision === null || artifactRevision === undefined
    ? `event-${eventId}-artifacts.zip`
    : `event-${eventId}-artifacts-v${artifactRevision}.zip`;
}

export interface ArtifactZipSource {
  name: ArtifactName;
  downloadUrl?: string;
}

export type ArtifactFetcher = (
  name: ArtifactName,
  downloadUrl?: string,
) => Promise<{ blob: Blob; filename: string }>;

/**
 * Fetches every requested artifact first and only builds the ZIP once all
 * downloads succeed; a failure never produces a partial or empty file.
 */
export async function createArtifactZip(options: {
  eventId: number;
  artifactRevision?: number | null;
  artifacts: readonly ArtifactZipSource[];
  fetchArtifact: ArtifactFetcher;
  now?: Date;
}): Promise<{ blob: Blob; filename: string; count: number }> {
  const entries: ZipEntry[] = [];
  for (const artifact of options.artifacts) {
    const { blob, filename } = await options.fetchArtifact(artifact.name, artifact.downloadUrl);
    entries.push({
      name: filename || artifact.name,
      data: new Uint8Array(await blob.arrayBuffer()),
    });
  }
  const zip = buildZip(entries, { date: options.now });
  return {
    blob: new Blob([zip], { type: 'application/zip' }),
    filename: artifactZipFilename(options.eventId, options.artifactRevision),
    count: entries.length,
  };
}
