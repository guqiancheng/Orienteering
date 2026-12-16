import { describe, expect, it, vi } from 'vitest';
import {
  artifactZipFilename,
  buildZip,
  crc32,
  createArtifactZip,
} from '../../../src/web/pages/artifactZip';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function bytes(text: string): Uint8Array<ArrayBuffer> {
  const encoded = encoder.encode(text);
  const copy = new Uint8Array(new ArrayBuffer(encoded.length));
  copy.set(encoded);
  return copy;
}

function readUint16(view: DataView, offset: number): number {
  return view.getUint16(offset, true);
}

function readUint32(view: DataView, offset: number): number {
  return view.getUint32(offset, true);
}

describe('ZIP writer for artifact bundles', () => {
  it('computes standard CRC-32 checksums', () => {
    expect(crc32(bytes('123456789'))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array())).toBe(0);
  });

  it('writes STORE entries with original names, CRCs and a valid central directory', () => {
    const first = bytes('hello artifact');
    const second = new Uint8Array([0, 1, 2, 255]);
    const zip = buildZip(
      [
        { name: 'map_player.png', data: first },
        { name: '中文产物.pdf', data: second },
      ],
      { date: new Date(2026, 11, 17, 9, 30, 12) },
    );
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);

    expect(readUint32(view, 0)).toBe(0x04034b50);
    expect(readUint16(view, 8)).toBe(0);
    expect(readUint16(view, 6) & 0x0800).toBe(0x0800);
    expect(readUint32(view, 14)).toBe(crc32(first));
    expect(readUint32(view, 18)).toBe(first.length);
    expect(readUint32(view, 22)).toBe(first.length);
    const firstNameLength = readUint16(view, 26);
    expect(decoder.decode(zip.slice(30, 30 + firstNameLength))).toBe('map_player.png');
    expect(Array.from(zip.slice(30 + firstNameLength, 30 + firstNameLength + first.length))).toEqual(
      Array.from(first),
    );

    const eocdOffset = zip.length - 22;
    expect(readUint32(view, eocdOffset)).toBe(0x06054b50);
    expect(readUint16(view, eocdOffset + 8)).toBe(2);
    expect(readUint16(view, eocdOffset + 10)).toBe(2);
    const centralSize = readUint32(view, eocdOffset + 12);
    const centralOffset = readUint32(view, eocdOffset + 16);
    expect(centralOffset + centralSize).toBe(eocdOffset);

    const central = new DataView(zip.buffer, zip.byteOffset + centralOffset, centralSize);
    expect(readUint32(central, 0)).toBe(0x02014b50);
    expect(readUint16(central, 10)).toBe(0);
    expect(readUint32(central, 16)).toBe(crc32(first));
    const nameLength = readUint16(central, 28);
    expect(decoder.decode(zip.slice(centralOffset + 46, centralOffset + 46 + nameLength))).toBe(
      'map_player.png',
    );

    const secondCentralOffset = centralOffset + 46 + nameLength;
    const secondNameLength = readUint16(
      new DataView(zip.buffer, zip.byteOffset + secondCentralOffset, 46 + 16),
      28,
    );
    expect(
      decoder.decode(
        zip.slice(secondCentralOffset + 46, secondCentralOffset + 46 + secondNameLength),
      ),
    ).toBe('中文产物.pdf');
    expect(readUint32(new DataView(zip.buffer, zip.byteOffset + secondCentralOffset, 46), 16)).toBe(
      crc32(second),
    );
  });
});

describe('artifact bundle naming and assembly', () => {
  it('uses the artifact revision in the ZIP filename', () => {
    expect(artifactZipFilename(4, 3)).toBe('event-4-artifacts-v3.zip');
    expect(artifactZipFilename(4, null)).toBe('event-4-artifacts.zip');
  });

  it('fetches every artifact before building one ZIP blob with original filenames', async () => {
    const fetchArtifact = vi
      .fn()
      .mockResolvedValueOnce({
        blob: new Blob([bytes('player-map')], { type: 'image/png' }),
        filename: 'map_player.png',
      })
      .mockResolvedValueOnce({
        blob: new Blob([bytes('cards')], { type: 'application/pdf' }),
        filename: 'cards.pdf',
      });

    const bundle = await createArtifactZip({
      eventId: 8,
      artifactRevision: 5,
      artifacts: [
        { name: 'map_player.png', downloadUrl: '/api/v1/admin/events/8/artifacts/map_player.png' },
        { name: 'cards.pdf' },
      ],
      fetchArtifact,
      now: new Date(2026, 11, 17, 9, 0, 0),
    });

    expect(bundle.filename).toBe('event-8-artifacts-v5.zip');
    expect(bundle.blob.type).toBe('application/zip');
    expect(bundle.count).toBe(2);
    expect(fetchArtifact).toHaveBeenCalledTimes(2);
    const zipBytes = new Uint8Array(await bundle.blob.arrayBuffer());
    const text = decoder.decode(zipBytes);
    expect(text).toContain('map_player.png');
    expect(text).toContain('cards.pdf');
    expect(text).toContain('player-map');
    expect(text).toContain('cards');
  });

  it('rejects without producing a ZIP blob when any artifact download fails', async () => {
    const fetchArtifact = vi
      .fn()
      .mockResolvedValueOnce({
        blob: new Blob([bytes('ok')]),
        filename: 'map_player.png',
      })
      .mockRejectedValueOnce(new Error('网络中断'));

    await expect(
      createArtifactZip({
        eventId: 8,
        artifactRevision: 5,
        artifacts: [{ name: 'map_player.png' }, { name: 'cards.pdf' }],
        fetchArtifact,
      }),
    ).rejects.toThrow('网络中断');
  });
});
