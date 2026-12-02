export interface ZipEntryInput {
  readonly fileName: string;
  readonly data: Uint8Array;
  readonly modifiedAt?: Date;
}

const CRC32_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function computeCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function sanitizeArchiveEntryName(rawName: string): string {
  const cleaned = rawName
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "");
  return cleaned || "bulletin.txt";
}

function deduplicateEntryNames(
  entries: readonly ZipEntryInput[]
): readonly { readonly name: string; readonly entry: ZipEntryInput }[] {
  const usedLower = new Set<string>();
  return entries.map((entry) => {
    const baseClean = sanitizeArchiveEntryName(entry.fileName);
    const dotIdx = baseClean.lastIndexOf(".");
    const stem = dotIdx > 0 ? baseClean.slice(0, dotIdx) : baseClean;
    const ext = dotIdx > 0 ? baseClean.slice(dotIdx) : "";

    let candidate = baseClean;
    let suffix = 2;
    while (usedLower.has(candidate.toLowerCase())) {
      candidate = `${stem} (${suffix})${ext}`;
      suffix += 1;
    }
    usedLower.add(candidate.toLowerCase());
    return { name: candidate, entry };
  });
}

function toDosDateTime(date: Date): {
  readonly dosTime: number;
  readonly dosDate: number;
} {
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = date.getSeconds();

  const dosTime =
    ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | ((seconds >> 1) & 0x1f);
  const dosDate =
    (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

/**
 * Builds a standard PKZIP 2.0 archive (STORE method 0 with UTF-8 flag 0x0800)
 * compatible with Windows Explorer, macOS Archive Utility, iOS, and Android.
 */
export function buildZipArchive(entries: readonly ZipEntryInput[]): Uint8Array {
  const encoder = new TextEncoder();
  const uniqueEntries = deduplicateEntryNames(entries);
  const now = new Date();

  const prepared = uniqueEntries.map(({ name, entry }) => {
    const nameBytes = encoder.encode(name);
    const crc = computeCrc32(entry.data);
    const { dosTime, dosDate } = toDosDateTime(entry.modifiedAt ?? now);
    return {
      nameBytes,
      data: entry.data,
      crc,
      dosTime,
      dosDate,
    };
  });

  let localSectionBytes = 0;
  let centralDirBytes = 0;
  for (const item of prepared) {
    localSectionBytes += 30 + item.nameBytes.byteLength + item.data.byteLength;
    centralDirBytes += 46 + item.nameBytes.byteLength;
  }

  const totalBytes = localSectionBytes + centralDirBytes + 22;
  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer);

  const localHeaderOffsets: number[] = [];
  let offset = 0;

  for (const item of prepared) {
    localHeaderOffsets.push(offset);
    view.setUint32(offset, 0x04034b50, true);
    view.setUint16(offset + 4, 20, true);
    view.setUint16(offset + 6, 0x0800, true); // UTF-8 filename flag (EFS)
    view.setUint16(offset + 8, 0, true); // STORE (uncompressed)
    view.setUint16(offset + 10, item.dosTime, true);
    view.setUint16(offset + 12, item.dosDate, true);
    view.setUint32(offset + 14, item.crc, true);
    view.setUint32(offset + 18, item.data.byteLength, true);
    view.setUint32(offset + 22, item.data.byteLength, true);
    view.setUint16(offset + 26, item.nameBytes.byteLength, true);
    view.setUint16(offset + 28, 0, true);
    offset += 30;

    out.set(item.nameBytes, offset);
    offset += item.nameBytes.byteLength;

    out.set(item.data, offset);
    offset += item.data.byteLength;
  }

  const centralDirStart = offset;

  for (let i = 0; i < prepared.length; i += 1) {
    const item = prepared[i]!;
    const localOffset = localHeaderOffsets[i]!;

    view.setUint32(offset, 0x02014b50, true);
    view.setUint16(offset + 4, 20, true);
    view.setUint16(offset + 6, 20, true);
    view.setUint16(offset + 8, 0x0800, true); // UTF-8 filename flag (EFS)
    view.setUint16(offset + 10, 0, true); // STORE
    view.setUint16(offset + 12, item.dosTime, true);
    view.setUint16(offset + 14, item.dosDate, true);
    view.setUint32(offset + 16, item.crc, true);
    view.setUint32(offset + 20, item.data.byteLength, true);
    view.setUint32(offset + 24, item.data.byteLength, true);
    view.setUint16(offset + 28, item.nameBytes.byteLength, true);
    view.setUint16(offset + 30, 0, true);
    view.setUint16(offset + 32, 0, true);
    view.setUint16(offset + 34, 0, true);
    view.setUint16(offset + 36, 0, true);
    view.setUint32(offset + 38, 0, true);
    view.setUint32(offset + 42, localOffset, true);
    offset += 46;

    out.set(item.nameBytes, offset);
    offset += item.nameBytes.byteLength;
  }

  // End of Central Directory Record (22 bytes)
  view.setUint32(offset, 0x06054b50, true);
  view.setUint16(offset + 4, 0, true);
  view.setUint16(offset + 6, 0, true);
  view.setUint16(offset + 8, prepared.length, true);
  view.setUint16(offset + 10, prepared.length, true);
  view.setUint32(offset + 12, centralDirBytes, true);
  view.setUint32(offset + 16, centralDirStart, true);
  view.setUint16(offset + 20, 0, true);

  return out;
}
