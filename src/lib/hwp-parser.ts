import { inflateRawBytes } from "./deflate-raw";
import {
  formatBulletinChurchNewsLine,
  formatBulletinDateTitle,
  formatCelebrationValueList,
  formatDefaultBulletinVolume,
  getKstDateString,
  resolveCelebrationMonthDay,
} from "./format-utils";

export { formatCelebrationValueList, resolveCelebrationMonthDay };

export interface ParsedBulletinDraft {
  readonly format: "hwp" | "hwpx" | "docx" | "txt";
  readonly title: string;
  readonly date: string | null;
  readonly volume: string | null;
  readonly sermonTitle: string | null;
  readonly scripture: string | null;
  readonly preacher: string | null;
  readonly worshipOrder: readonly string[];
  readonly afternoonTime: string | null;
  readonly afternoonSermonTitle: string | null;
  readonly afternoonScripture: string | null;
  readonly afternoonPreacher: string | null;
  readonly afternoonWorshipOrder: readonly string[];
  readonly celebrations: readonly string[];
  readonly fullContent: string;
  readonly rawLineCount: number;
}

interface RawBulletinTableCell {
  readonly col: number;
  readonly row: number;
  readonly colSpan: number;
  readonly rowSpan: number;
  readonly lines: readonly string[];
}

interface RawBulletinTable {
  readonly rows: number;
  readonly cols: number;
  readonly cells: readonly RawBulletinTableCell[];
}

interface MutableBulletinTableCell {
  col: number;
  row: number;
  colSpan: number;
  rowSpan: number;
  lines: string[];
}

interface MutableBulletinTable {
  rows: number;
  cols: number;
  cells: MutableBulletinTableCell[];
}

const OLE_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] as const;
const ZIP_LOCAL_MAGIC = [0x50, 0x4b, 0x03, 0x04] as const;
const ENDOFCHAIN = 0xfffffffe;
const FREESECT = 0xffffffff;

const HWP5_EXTENDED_CONTROLS = new Set([
  1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23,
]);

const EMPTY_BYTES = new Uint8Array(0);
const UTF8_DECODER = new TextDecoder("utf-8");
const UTF16LE_DECODER = new TextDecoder("utf-16le");

function readU16LE(buf: Uint8Array, offset: number): number {
  return (buf[offset]! | (buf[offset + 1]! << 8)) >>> 0;
}

function readU32LE(buf: Uint8Array, offset: number): number {
  return (
    (buf[offset]! |
      (buf[offset + 1]! << 8) |
      (buf[offset + 2]! << 16) |
      (buf[offset + 3]! << 24)) >>>
    0
  );
}

function concatBytes(
  chunks: readonly Uint8Array[],
  maxByteLen?: number
): Uint8Array {
  let total = 0;
  for (const c of chunks) {
    total += c.length;
  }
  const targetLen =
    maxByteLen !== undefined ? Math.min(total, maxByteLen) : total;
  const out = new Uint8Array(targetLen);
  let offset = 0;
  for (const c of chunks) {
    if (offset >= targetLen) break;
    const copyLen = Math.min(c.length, targetLen - offset);
    out.set(c.subarray(0, copyLen), offset);
    offset += copyLen;
  }
  return out;
}

function startsWith(buf: Uint8Array, sig: readonly number[]): boolean {
  if (buf.length < sig.length) return false;
  for (let i = 0; i < sig.length; i += 1) {
    if (buf[i] !== sig[i]) return false;
  }
  return true;
}

function stripPrivateUseGlyphs(input: string): string {
  return input.replace(
    /[\uE000-\uF8FF]|[\u{F0000}-\u{FFFFD}]|[\u{100000}-\u{10FFFD}]/gu,
    ""
  );
}

function cleanExtractedLine(raw: string): string {
  return stripPrivateUseGlyphs(raw).replace(/[ \t]+/g, " ").trim();
}

function decodeXmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) =>
      String.fromCodePoint(parseInt(hex, 16))
    )
    .replace(/&#([0-9]+);/g, (_, dec: string) =>
      String.fromCodePoint(parseInt(dec, 10))
    )
    .replace(/&nbsp;/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

interface ZipEntryData {
  readonly name: string;
  readonly data: Uint8Array;
}

function isRelevantBulletinZipEntry(name: string): boolean {
  return (
    /^Contents\/section\d+\.xml$/i.test(name) ||
    name.toLowerCase() === "word/document.xml" ||
    /preview\/prvtext\.txt$/i.test(name)
  );
}

function readZipEntries(buf: Uint8Array): readonly ZipEntryData[] {
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (readU32LE(buf, i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("유효한 압축 문서(HWPX, DOCX) 구조가 아닙니다.");
  }

  const totalEntries = readU16LE(buf, eocdOffset + 10);
  const cdOffset = readU32LE(buf, eocdOffset + 16);
  const entries: ZipEntryData[] = [];

  let ptr = cdOffset;
  for (let idx = 0; idx < totalEntries && ptr + 46 <= buf.length; idx += 1) {
    if (readU32LE(buf, ptr) !== 0x02014b50) break;
    const compressionMethod = readU16LE(buf, ptr + 10);
    const compressedSize = readU32LE(buf, ptr + 20);
    const fileNameLen = readU16LE(buf, ptr + 28);
    const extraLen = readU16LE(buf, ptr + 30);
    const commentLen = readU16LE(buf, ptr + 32);
    const localHeaderOffset = readU32LE(buf, ptr + 42);

    const name = UTF8_DECODER.decode(
      buf.subarray(ptr + 46, ptr + 46 + fileNameLen)
    );
    ptr += 46 + fileNameLen + extraLen + commentLen;

    // Skip embedded BinData/* and word/media/* images so large documents parse instantaneously
    if (!isRelevantBulletinZipEntry(name)) continue;

    if (localHeaderOffset + 30 > buf.length) continue;
    if (readU32LE(buf, localHeaderOffset) !== 0x04034b50) continue;

    const localNameLen = readU16LE(buf, localHeaderOffset + 26);
    const localExtraLen = readU16LE(buf, localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) continue;

    const rawSlice = buf.subarray(dataStart, dataEnd);
    if (compressionMethod === 0) {
      entries.push({ name, data: rawSlice });
    } else if (compressionMethod === 8) {
      entries.push({ name, data: inflateRawBytes(rawSlice) });
    }
  }

  return entries;
}

function extractXmlParagraphLines(xml: string): string[] {
  const withBreaks = xml
    .replace(/<(?:hp:lineBreak|w:br)\b[^>]*\/?>/gi, "\n")
    .replace(/<(?:hp:tab|w:tab)\b[^>]*\/?>/gi, "  ")
    .replace(/<\/(?:hp:tc|w:tc)>/gi, "\n")
    .replace(/<\/(?:hp:tr|w:tr|hp:p|w:p)>/gi, "\n")
    .replace(/<[^>]+>/g, "");

  const decoded = decodeXmlEntities(withBreaks);
  return decoded
    .split(/\r?\n/)
    .map(cleanExtractedLine)
    .filter((line) => line.length > 0);
}

function extractXmlTables(xml: string): readonly RawBulletinTable[] {
  interface XmlTableFrame {
    rows: number;
    cols: number;
    nextAutoRow: number;
    nextAutoCol: number;
    cells: MutableBulletinTableCell[];
    currentCell: MutableBulletinTableCell | null;
    pDepth: number;
    paraChunks: string[];
  }

  const completed: RawBulletinTable[] = [];
  const stack: XmlTableFrame[] = [];
  const tagRe =
    /<(\/?)(?:hp|w):(tbl|tr|tc|cellAddr|cellSpan|gridSpan|p|lineBreak|br|tab)\b([^>]*?)(\/?)>/gi;

  const readIntAttr = (attrs: string, attrName: string): number | null => {
    const m = attrs.match(
      new RegExp(`(?:^|\\s|[a-z]+:)${attrName}\\s*=\\s*["'](\\d+)["']`, "i")
    );
    return m ? Number(m[1]) : null;
  };

  const flushParagraph = (frame: XmlTableFrame) => {
    if (!frame.currentCell || frame.paraChunks.length === 0) {
      frame.paraChunks = [];
      return;
    }
    const rawText = decodeXmlEntities(
      frame.paraChunks.join("").replace(/<[^>]+>/g, "")
    );
    for (const seg of rawText.split(/\r?\n/)) {
      const cleaned = cleanExtractedLine(seg);
      if (cleaned) {
        frame.currentCell.lines.push(cleaned);
      }
    }
    frame.paraChunks = [];
  };

  let lastIndex = 0;
  for (const match of xml.matchAll(tagRe)) {
    const matchIdx = match.index ?? 0;
    const topBefore = stack[stack.length - 1];
    if (topBefore && topBefore.pDepth > 0 && matchIdx > lastIndex) {
      topBefore.paraChunks.push(xml.slice(lastIndex, matchIdx));
    }
    lastIndex = matchIdx + match[0].length;

    const isClose = match[1] === "/";
    const localTag = (match[2] ?? "").toLowerCase();
    const attrs = match[3] ?? "";
    const isSelfClose = match[4] === "/";

    if (localTag === "tbl") {
      if (!isClose && !isSelfClose) {
        stack.push({
          rows: readIntAttr(attrs, "rowCnt") ?? 0,
          cols: readIntAttr(attrs, "colCnt") ?? 0,
          nextAutoRow: -1,
          nextAutoCol: 0,
          cells: [],
          currentCell: null,
          pDepth: 0,
          paraChunks: [],
        });
      } else if (isClose && stack.length > 0) {
        const finished = stack.pop()!;
        const maxCol = finished.cells.reduce(
          (acc, c) => Math.max(acc, c.col + c.colSpan),
          finished.cols
        );
        const maxRow = finished.cells.reduce(
          (acc, c) => Math.max(acc, c.row + c.rowSpan),
          finished.rows
        );
        completed.push({
          rows: maxRow,
          cols: maxCol,
          cells: finished.cells,
        });
      }
      continue;
    }

    const top = stack[stack.length - 1];
    if (!top) continue;

    if (localTag === "tr") {
      if (!isClose) {
        top.nextAutoRow += 1;
        top.nextAutoCol = 0;
      }
      continue;
    }

    if (localTag === "tc") {
      if (!isClose && !isSelfClose) {
        top.currentCell = {
          col: top.nextAutoCol,
          row: Math.max(0, top.nextAutoRow),
          colSpan: 1,
          rowSpan: 1,
          lines: [],
        };
        top.pDepth = 0;
        top.paraChunks = [];
      } else if (isClose && top.currentCell) {
        flushParagraph(top);
        top.nextAutoCol = top.currentCell.col + top.currentCell.colSpan;
        top.cells.push(top.currentCell);
        top.currentCell = null;
        top.pDepth = 0;
      }
      continue;
    }

    if (!top.currentCell) continue;

    if (localTag === "celladdr" && !isClose) {
      const colAddr = readIntAttr(attrs, "colAddr");
      const rowAddr = readIntAttr(attrs, "rowAddr");
      if (colAddr !== null) top.currentCell.col = colAddr;
      if (rowAddr !== null) top.currentCell.row = rowAddr;
      continue;
    }

    if (localTag === "cellspan" && !isClose) {
      const colSpan = readIntAttr(attrs, "colSpan");
      const rowSpan = readIntAttr(attrs, "rowSpan");
      if (colSpan !== null && colSpan > 0) top.currentCell.colSpan = colSpan;
      if (rowSpan !== null && rowSpan > 0) top.currentCell.rowSpan = rowSpan;
      continue;
    }

    if (localTag === "gridspan" && !isClose) {
      const val = readIntAttr(attrs, "val");
      if (val !== null && val > 0) top.currentCell.colSpan = val;
      continue;
    }

    if (localTag === "p") {
      if (!isClose && !isSelfClose) {
        top.pDepth += 1;
      } else if (isClose && top.pDepth > 0) {
        top.pDepth -= 1;
        if (top.pDepth === 0) {
          flushParagraph(top);
        }
      }
      continue;
    }

    if ((localTag === "linebreak" || localTag === "br") && top.pDepth > 0) {
      top.paraChunks.push("\n");
      continue;
    }

    if (localTag === "tab" && top.pDepth > 0) {
      top.paraChunks.push("  ");
    }
  }

  return completed;
}

function extractTextFromZipContainer(
  buf: Uint8Array,
  extHint: string
): {
  readonly format: "hwpx" | "docx";
  readonly lines: readonly string[];
  readonly tables: readonly RawBulletinTable[];
} {
  const entries = readZipEntries(buf);

  const hwpxSections = entries
    .filter((e) => /^Contents\/section\d+\.xml$/i.test(e.name))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));

  if (hwpxSections.length > 0) {
    const lines: string[] = [];
    const tables: RawBulletinTable[] = [];
    for (const sec of hwpxSections) {
      const xml = UTF8_DECODER.decode(sec.data);
      lines.push(...extractXmlParagraphLines(xml));
      tables.push(...extractXmlTables(xml));
    }
    return { format: "hwpx", lines, tables };
  }

  const docxMain = entries.find(
    (e) => e.name.toLowerCase() === "word/document.xml"
  );
  if (docxMain) {
    const xml = UTF8_DECODER.decode(docxMain.data);
    return {
      format: "docx",
      lines: extractXmlParagraphLines(xml),
      tables: extractXmlTables(xml),
    };
  }

  const prvTxt = entries.find((e) =>
    /preview\/prvtext\.txt$/i.test(e.name)
  );
  if (prvTxt) {
    const lines = UTF8_DECODER.decode(prvTxt.data)
      .split(/\r?\n/)
      .map(cleanExtractedLine)
      .filter(Boolean);
    return { format: extHint === ".docx" ? "docx" : "hwpx", lines, tables: [] };
  }

  throw new Error(
    "문서 내부에서 본문 섹션(Contents/section0.xml)을 찾지 못했습니다."
  );
}

interface OleDirectoryEntry {
  readonly id: number;
  readonly name: string;
  readonly objectType: number;
  readonly leftSibling: number;
  readonly rightSibling: number;
  readonly childId: number;
  readonly startSector: number;
  readonly streamSize: number;
}

function decodeHwpParaText(rec: Uint8Array): string {
  const wordCount = Math.floor(rec.length / 2);
  const chars: string[] = [];

  for (let i = 0; i < wordCount; i += 1) {
    const code = readU16LE(rec, i * 2);
    if (code === 0) continue;

    if (code === 10 || code === 13) {
      chars.push("\n");
      continue;
    }

    if (HWP5_EXTENDED_CONTROLS.has(code)) {
      if (code === 9) {
        chars.push("  ");
      }
      if (i + 7 < wordCount && readU16LE(rec, (i + 7) * 2) === code) {
        i += 7;
      }
      continue;
    }

    if (code === 24) {
      chars.push("-");
      continue;
    }

    if (code === 30 || code === 31) {
      chars.push(" ");
      continue;
    }

    if (code < 32) {
      continue;
    }

    if (code >= 0xd800 && code <= 0xdbff && i + 1 < wordCount) {
      const low = readU16LE(rec, (i + 1) * 2);
      if (low >= 0xdc00 && low <= 0xdfff) {
        const cp = ((code - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
        chars.push(String.fromCodePoint(cp));
        i += 1;
        continue;
      }
    }

    chars.push(String.fromCharCode(code));
  }

  return chars.join("");
}

function extractTextFromHwp5Ole(buf: Uint8Array): {
  readonly lines: readonly string[];
  readonly tables: readonly RawBulletinTable[];
} {
  if (buf.length < 512) {
    throw new Error("손상되었거나 너무 작은 HWP 파일입니다.");
  }

  const sectorShift = readU16LE(buf, 30);
  const miniSectorShift = readU16LE(buf, 32);
  const sectorSize = 1 << sectorShift;
  const miniSectorSize = 1 << miniSectorShift;

  const firstDirSector = readU32LE(buf, 48);
  const miniStreamCutoff = readU32LE(buf, 56);
  const firstMiniFatSector = readU32LE(buf, 60);
  const numMiniFatSectors = readU32LE(buf, 64);
  const firstDifatSector = readU32LE(buf, 68);
  const numDifatSectors = readU32LE(buf, 72);

  function readSectorSlice(secId: number): Uint8Array {
    const start = (secId + 1) * sectorSize;
    if (start < 0 || start >= buf.length) return EMPTY_BYTES;
    return buf.subarray(start, Math.min(buf.length, start + sectorSize));
  }

  const difat: number[] = [];
  for (let i = 0; i < 109; i += 1) {
    const sec = readU32LE(buf, 76 + i * 4);
    if (sec !== FREESECT && sec !== ENDOFCHAIN) {
      difat.push(sec);
    }
  }

  let difatSec = firstDifatSector;
  let difatGuard = 0;
  while (
    difatSec !== ENDOFCHAIN &&
    difatSec !== FREESECT &&
    difatGuard < numDifatSectors + 4
  ) {
    difatGuard += 1;
    const block = readSectorSlice(difatSec);
    if (block.length < sectorSize) break;
    const entriesPerSector = sectorSize / 4 - 1;
    for (let i = 0; i < entriesPerSector; i += 1) {
      const sec = readU32LE(block, i * 4);
      if (sec !== FREESECT && sec !== ENDOFCHAIN) {
        difat.push(sec);
      }
    }
    difatSec = readU32LE(block, entriesPerSector * 4);
  }

  const fatEntriesPerSector = sectorSize / 4;
  const fat = new Uint32Array(difat.length * fatEntriesPerSector);
  fat.fill(FREESECT);
  for (let idx = 0; idx < difat.length; idx += 1) {
    const block = readSectorSlice(difat[idx]!);
    const count = Math.floor(block.length / 4);
    for (let j = 0; j < count; j += 1) {
      fat[idx * fatEntriesPerSector + j] = readU32LE(block, j * 4);
    }
  }

  function readNormalChain(startSec: number, byteLen?: number): Uint8Array {
    const chunks: Uint8Array[] = [];
    let cur = startSec;
    let total = 0;
    const maxSteps = fat.length + 1;
    let steps = 0;
    while (
      cur !== ENDOFCHAIN &&
      cur !== FREESECT &&
      cur < fat.length &&
      steps < maxSteps
    ) {
      steps += 1;
      const slice = readSectorSlice(cur);
      if (slice.length === 0) break;
      chunks.push(slice);
      total += slice.length;
      if (byteLen !== undefined && total >= byteLen) break;
      cur = fat[cur]!;
    }
    return concatBytes(chunks, byteLen);
  }

  const dirStream = readNormalChain(firstDirSector);
  const dirCount = Math.floor(dirStream.length / 128);
  const dirEntries: OleDirectoryEntry[] = [];

  for (let id = 0; id < dirCount; id += 1) {
    const base = id * 128;
    const nameByteLen = readU16LE(dirStream, base + 64);
    const objectType = dirStream[base + 66]!;
    if (objectType === 0 || nameByteLen < 2) {
      dirEntries.push({
        id,
        name: "",
        objectType: 0,
        leftSibling: FREESECT,
        rightSibling: FREESECT,
        childId: FREESECT,
        startSector: ENDOFCHAIN,
        streamSize: 0,
      });
      continue;
    }
    const cleanByteLen = Math.min(64, Math.max(0, nameByteLen - 2));
    const name = UTF16LE_DECODER.decode(
      dirStream.subarray(base, base + cleanByteLen)
    );
    const leftSibling = readU32LE(dirStream, base + 68);
    const rightSibling = readU32LE(dirStream, base + 72);
    const childId = readU32LE(dirStream, base + 76);
    const startSector = readU32LE(dirStream, base + 116);
    const streamSize = readU32LE(dirStream, base + 120);

    dirEntries.push({
      id,
      name,
      objectType,
      leftSibling,
      rightSibling,
      childId,
      startSector,
      streamSize,
    });
  }

  const rootEntry = dirEntries[0];
  const rootMiniStream =
    rootEntry && rootEntry.startSector !== ENDOFCHAIN
      ? readNormalChain(rootEntry.startSector, rootEntry.streamSize)
      : EMPTY_BYTES;

  const miniFatRaw =
    firstMiniFatSector !== ENDOFCHAIN &&
    firstMiniFatSector !== FREESECT &&
    numMiniFatSectors > 0
      ? readNormalChain(firstMiniFatSector)
      : EMPTY_BYTES;
  const miniFatCount = Math.floor(miniFatRaw.length / 4);
  const miniFat = new Uint32Array(miniFatCount);
  for (let i = 0; i < miniFatCount; i += 1) {
    miniFat[i] = readU32LE(miniFatRaw, i * 4);
  }

  function readEntryStream(entry: OleDirectoryEntry): Uint8Array {
    if (entry.streamSize <= 0) return EMPTY_BYTES;
    if (entry.streamSize < miniStreamCutoff && rootMiniStream.length > 0) {
      const chunks: Uint8Array[] = [];
      let cur = entry.startSector;
      let total = 0;
      let steps = 0;
      while (
        cur !== ENDOFCHAIN &&
        cur !== FREESECT &&
        cur < miniFat.length &&
        steps <= miniFat.length
      ) {
        steps += 1;
        const start = cur * miniSectorSize;
        if (start >= rootMiniStream.length) break;
        const slice = rootMiniStream.subarray(
          start,
          Math.min(rootMiniStream.length, start + miniSectorSize)
        );
        chunks.push(slice);
        total += slice.length;
        if (total >= entry.streamSize) break;
        cur = miniFat[cur]!;
      }
      return concatBytes(chunks, entry.streamSize);
    }
    return readNormalChain(entry.startSector, entry.streamSize);
  }

  const pathMap = new Map<string, OleDirectoryEntry>();
  function walkChildren(nodeId: number, prefix: string, visited: Set<number>) {
    if (
      nodeId === FREESECT ||
      nodeId === ENDOFCHAIN ||
      nodeId >= dirEntries.length ||
      visited.has(nodeId)
    ) {
      return;
    }
    visited.add(nodeId);
    const entry = dirEntries[nodeId];
    if (!entry || entry.objectType === 0) return;

    walkChildren(entry.leftSibling, prefix, visited);

    const fullPath = prefix ? `${prefix}/${entry.name}` : entry.name;
    pathMap.set(fullPath, entry);
    if (entry.objectType === 1 && entry.childId !== FREESECT) {
      walkChildren(entry.childId, fullPath, new Set());
    }

    walkChildren(entry.rightSibling, prefix, visited);
  }

  if (rootEntry && rootEntry.childId !== FREESECT) {
    walkChildren(rootEntry.childId, "", new Set());
  }

  const fileHeaderEntry =
    pathMap.get("FileHeader") ??
    dirEntries.find((e) => e.name === "FileHeader");
  let isCompressed = true;
  if (fileHeaderEntry) {
    const hdr = readEntryStream(fileHeaderEntry);
    if (hdr.length >= 40) {
      const flags = readU32LE(hdr, 36);
      isCompressed = (flags & 0x01) !== 0;
      const isEncrypted = (flags & 0x02) !== 0;
      if (isEncrypted) {
        throw new Error(
          "암호가 설정된 한글(HWP) 문서입니다. 한글 프로그램에서 암호를 해제한 뒤 다시 올려 주세요."
        );
      }
    }
  }

  const sectionEntries = [...pathMap.entries()]
    .filter(([p, e]) => /^BodyText\/Section\d+$/i.test(p) && e.objectType === 2)
    .sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }))
    .map(([, entry]) => entry);

  const extractedLines: string[] = [];
  const extractedTables: MutableBulletinTable[] = [];

  interface HwpTableStackFrame {
    readonly level: number;
    readonly table: MutableBulletinTable;
    currentCellLevel: number;
    currentCell: MutableBulletinTableCell | null;
  }

  for (const secEntry of sectionEntries) {
    const rawStream = readEntryStream(secEntry);
    if (rawStream.length === 0) continue;
    const unpacked = isCompressed ? inflateRawBytes(rawStream) : rawStream;

    const tableStack: HwpTableStackFrame[] = [];
    let offset = 0;
    while (offset + 4 <= unpacked.length) {
      const recHeader = readU32LE(unpacked, offset);
      offset += 4;
      const tagId = recHeader & 0x3ff;
      const level = (recHeader >>> 10) & 0x3ff;
      let recSize = (recHeader >>> 20) & 0xfff;
      if (recSize === 0xfff) {
        if (offset + 4 > unpacked.length) break;
        recSize = readU32LE(unpacked, offset);
        offset += 4;
      }
      if (offset + recSize > unpacked.length) break;
      const recSlice = unpacked.subarray(offset, offset + recSize);

      while (
        tableStack.length > 0 &&
        level < tableStack[tableStack.length - 1]!.level
      ) {
        tableStack.pop();
      }
      const activeTop = tableStack[tableStack.length - 1];
      if (
        activeTop &&
        activeTop.currentCell &&
        (level < activeTop.currentCellLevel ||
          (level === activeTop.currentCellLevel &&
            (tagId === 72 || tagId === 77)))
      ) {
        activeTop.currentCell = null;
      }

      if (tagId === 77 && recSize >= 8) {
        while (
          tableStack.length > 0 &&
          level <= tableStack[tableStack.length - 1]!.level
        ) {
          tableStack.pop();
        }
        const tbl: MutableBulletinTable = {
          rows: readU16LE(recSlice, 4),
          cols: readU16LE(recSlice, 6),
          cells: [],
        };
        extractedTables.push(tbl);
        tableStack.push({
          level,
          table: tbl,
          currentCellLevel: -1,
          currentCell: null,
        });
      } else if (tagId === 72 && recSize >= 16) {
        const top = tableStack[tableStack.length - 1];
        if (top && level === top.level) {
          const cell: MutableBulletinTableCell = {
            col: readU16LE(recSlice, 8),
            row: readU16LE(recSlice, 10),
            colSpan: Math.max(1, readU16LE(recSlice, 12)),
            rowSpan: Math.max(1, readU16LE(recSlice, 14)),
            lines: [],
          };
          top.table.cells.push(cell);
          top.currentCell = cell;
          top.currentCellLevel = level;
        }
      } else if (tagId === 67) {
        const decoded = decodeHwpParaText(recSlice);
        const top = tableStack[tableStack.length - 1];
        const targetCell =
          top && top.currentCell && level === top.currentCellLevel + 1
            ? top.currentCell
            : null;
        for (const rawLine of decoded.split(/\r?\n/)) {
          const cleaned = cleanExtractedLine(rawLine);
          if (cleaned) {
            extractedLines.push(cleaned);
            if (targetCell) {
              targetCell.lines.push(cleaned);
            }
          }
        }
      }
      offset += recSize;
    }
  }

  if (extractedLines.length > 0) {
    return { lines: extractedLines, tables: extractedTables };
  }

  const prvEntry =
    pathMap.get("PrvText") ?? dirEntries.find((e) => e.name === "PrvText");
  if (prvEntry) {
    const prvBuf = readEntryStream(prvEntry);
    const prvLines = UTF16LE_DECODER.decode(prvBuf)
      .replace(/<[^>]+>/g, " ")
      .split(/\r?\n/)
      .map(cleanExtractedLine)
      .filter(Boolean);
    if (prvLines.length > 0) {
      return { lines: prvLines, tables: [] };
    }
  }

  throw new Error(
    "한글 파일에서 텍스트 본문을 추출하지 못했습니다. 문서가 이미지 스캔본인지 확인해 주세요."
  );
}

function decodePlainTextBuffer(buf: Uint8Array): readonly string[] {
  let text = UTF8_DECODER.decode(buf);
  if (text.includes("\ufffd")) {
    try {
      text = new TextDecoder("euc-kr").decode(buf);
    } catch {
      // keep utf8 fallback
    }
  }
  return text
    .split(/\r?\n/)
    .map(cleanExtractedLine)
    .filter(Boolean);
}

function compactSectionKey(line: string): string {
  return line
    .replace(/[∎▪■▣▶•*※|｜[\]()<>「」『』"'“”‘’·.!-]/g, "")
    .replace(/\s+/g, "")
    .trim();
}

const FULL_BIBLE_BOOKS = [
  "창세기",
  "출애굽기",
  "레위기",
  "민수기",
  "신명기",
  "여호수아",
  "사사기",
  "룻기",
  "사무엘상",
  "사무엘하",
  "열왕기상",
  "열왕기하",
  "역대상",
  "역대하",
  "에스라",
  "느헤미야",
  "에스더",
  "욥기",
  "시편",
  "잠언",
  "전도서",
  "아가",
  "이사야",
  "예레미야애가",
  "예레미야",
  "에스겔",
  "다니엘",
  "호세아",
  "요엘",
  "아모스",
  "오바댜",
  "요나",
  "미가",
  "나훔",
  "하박국",
  "스바냐",
  "학개",
  "스가랴",
  "말라기",
  "마태복음",
  "마가복음",
  "누가복음",
  "요한복음",
  "사도행전",
  "로마서",
  "고린도전서",
  "고린도후서",
  "갈라디아서",
  "에베소서",
  "빌립보서",
  "골로새서",
  "데살로니가전서",
  "데살로니가후서",
  "디모데전서",
  "디모데후서",
  "디도서",
  "빌레몬서",
  "히브리서",
  "야고보서",
  "베드로전서",
  "베드로후서",
  "요한일서",
  "요한이서",
  "요한삼서",
  "유다서",
  "요한계시록",
] as const;

const BIBLE_ABBREV_ENTRIES: readonly (readonly [string, string])[] = [
  ["삼상", "사무엘상"],
  ["삼하", "사무엘하"],
  ["왕상", "열왕기상"],
  ["왕하", "열왕기하"],
  ["대상", "역대상"],
  ["대하", "역대하"],
  ["고전", "고린도전서"],
  ["고후", "고린도후서"],
  ["살전", "데살로니가전서"],
  ["살후", "데살로니가후서"],
  ["딤전", "디모데전서"],
  ["딤후", "디모데후서"],
  ["벧전", "베드로전서"],
  ["벧후", "베드로후서"],
  ["요일", "요한일서"],
  ["요이", "요한이서"],
  ["요삼", "요한삼서"],
  ["창", "창세기"],
  ["출", "출애굽기"],
  ["레", "레위기"],
  ["민", "민수기"],
  ["신", "신명기"],
  ["수", "여호수아"],
  ["삿", "사사기"],
  ["룻", "룻기"],
  ["스", "에스라"],
  ["느", "느헤미야"],
  ["에", "에스더"],
  ["욥", "욥기"],
  ["시", "시편"],
  ["잠", "잠언"],
  ["전", "전도서"],
  ["아", "아가"],
  ["사", "이사야"],
  ["렘", "예레미야"],
  ["애", "예레미야애가"],
  ["겔", "에스겔"],
  ["단", "다니엘"],
  ["호", "호세아"],
  ["욜", "요엘"],
  ["암", "아모스"],
  ["옵", "오바댜"],
  ["욘", "요나"],
  ["미", "미가"],
  ["나", "나훔"],
  ["합", "하박국"],
  ["습", "스바냐"],
  ["학", "학개"],
  ["슥", "스가랴"],
  ["말", "말라기"],
  ["마", "마태복음"],
  ["막", "마가복음"],
  ["눅", "누가복음"],
  ["요", "요한복음"],
  ["행", "사도행전"],
  ["롬", "로마서"],
  ["갈", "갈라디아서"],
  ["엡", "에베소서"],
  ["빌", "빌립보서"],
  ["골", "골로새서"],
  ["딛", "디도서"],
  ["몬", "빌레몬서"],
  ["히", "히브리서"],
  ["약", "야고보서"],
  ["유", "유다서"],
  ["계", "요한계시록"],
];

const FULL_BIBLE_CITATION_RE = new RegExp(
  `((?:${FULL_BIBLE_BOOKS.join("|")})\\s*\\d+\\s*(?:장|편|:)\\s*[\\d\\s,~–-]*절?)`
);

function normalizeSingleBibleSegment(seg: string): string {
  const cleaned = seg
    .replace(/\(\s*[구신]\s*[.,:：]?\s*\d+[^)]*\)/g, "")
    .replace(/(\d+)\s*;\s*(\d+)/g, "$1:$2")
    .replace(/\s+/g, " ")
    .trim();

  for (const fullBook of FULL_BIBLE_BOOKS) {
    if (cleaned.startsWith(fullBook)) {
      const rest = cleaned.slice(fullBook.length).trim();
      return rest ? `${fullBook} ${rest}` : fullBook;
    }
  }

  for (const [abbr, fullBook] of BIBLE_ABBREV_ENTRIES) {
    const abbrRe = new RegExp(`^${abbr}\\s*(\\d+.*)$`);
    const m = cleaned.match(abbrRe);
    if (m) {
      return `${fullBook} ${m[1].trim()}`;
    }
  }

  return cleaned;
}

function normalizeBibleReference(raw: string): {
  readonly headerScripture: string;
  readonly orderDisplay: string;
} {
  const trimmed = raw.trim();
  const pageMatch = trimmed.match(/(\(\s*[구신]\s*[.,:：]?\s*\d+[^)]*\))\s*$/);
  const pageSuffix = pageMatch ? pageMatch[1].replace(/\s+/g, "") : "";
  const withoutTrailingPage = (
    pageMatch ? trimmed.slice(0, pageMatch.index).trim() : trimmed
  ).replace(/\s+/g, " ");

  const rawSegments = withoutTrailingPage.split(/\s*,\s*/);
  const normalizedSegments = rawSegments.map((seg, idx) =>
    idx === 0 || /^[가-힣]/.test(seg)
      ? normalizeSingleBibleSegment(seg)
      : seg.replace(/\(\s*[구신]\s*[.,:：]?\s*\d+[^)]*\)/g, "").trim()
  );
  const formattedCore = normalizedSegments.filter(Boolean).join(", ");

  return {
    headerScripture: formattedCore,
    orderDisplay: pageSuffix
      ? `${formattedCore} ${pageSuffix}`
      : formattedCore,
  };
}

const CANONICAL_LITURGY_STEPS: Readonly<Record<string, string>> = {
  예배로의부름: "예배로의 부름",
  묵도: "묵도",
  기원: "기원",
  경배찬양: "경배찬양",
  경배와찬양: "경배와 찬양",
  송영: "송영",
  교독문: "교독문",
  성시교독: "성시교독",
  신앙고백: "신앙고백",
  사도신경: "사도신경",
  찬송: "찬송",
  기도: "기도",
  대표기도: "대표기도",
  목회기도: "목회기도",
  성경봉독: "성경봉독",
  말씀봉독: "말씀봉독",
  찬양: "찬양",
  특송: "특송",
  특별찬양: "특별찬양",
  설교: "설교",
  말씀선포: "말씀선포",
  봉헌기도: "봉헌기도",
  봉헌: "봉헌",
  헌금: "헌금",
  봉헌찬송: "봉헌찬송",
  광고: "광고",
  교회소식: "교회 소식",
  환영과교제: "환영과 교제",
  축도: "축도",
  파송찬양: "파송찬양",
  파송의찬양: "파송의 찬양",
  폐회: "폐회",
};

const ROLE_ONLY_PREFIXES = new Set([
  "담임",
  "원로",
  "시무",
  "협동",
  "교육",
  "청년",
  "찬양",
  "인도",
  "사회",
  "교회",
  "다음",
]);

function normalizePersonRoleString(raw: string): string | null {
  const trimmed = raw.trim();
  const compact = trimmed.replace(/\s+/g, "");

  if (compact === "다같이") return "다같이";
  if (compact === "사회자") return "사회자";
  if (compact === "인도자") return "인도자";
  if (compact === "회중") return "회중";
  if (compact === "담임목사") return "담임목사";
  if (compact === "봉헌위원") return "봉헌위원";
  if (compact === "안내위원") return "안내위원";

  if (/^[가-힣A-Za-z0-9\s]{2,18}(?:찬양대|성가대|찬양팀|중창단)$/.test(trimmed)) {
    return trimmed.replace(/\s+/g, " ");
  }

  const roleSuffixMatch = compact.match(
    /^([가-힣]{2,4}?(?:\([A-Za-z]\))?)(담임목사|원로목사|부목사|목사|강도사|전도사|선교사|장로|집사|권사|성도|부회장|회장|청년)$/
  );
  if (roleSuffixMatch) {
    const name = roleSuffixMatch[1]!;
    const role = roleSuffixMatch[2]!;
    if (!ROLE_ONLY_PREFIXES.has(name)) {
      return `${name} ${role}`;
    }
  }

  const rolePrefixMatch = compact.match(
    /^(담임목사|원로목사|부목사|목사|강도사|전도사|선교사)([가-힣]{2,4})$/
  );
  if (rolePrefixMatch) {
    const role = rolePrefixMatch[1];
    const name = rolePrefixMatch[2];
    if (!ROLE_ONLY_PREFIXES.has(name)) {
      return `${name} ${role}`;
    }
  }

  return null;
}

function isTypoNoiseFragment(line: string): boolean {
  if (line.length <= 8 && /[ㄱ-ㅎㅏ-ㅣ]/.test(line)) {
    return true;
  }
  return false;
}

function stripOuterQuotes(value: string): string {
  const trimmed = value.trim();
  const prefixed = trimmed.match(
    /^([^"'“”‘’「」『』]+?)\s*["'“‘「『]([^"'“”‘’「」『』]+)["'”’」』]$/
  );
  if (prefixed) {
    return `${prefixed[1].trim()} ${prefixed[2].trim()}`;
  }
  return trimmed
    .replace(/^[\s"'“”‘’「」『』]+|[\s"'“”‘’「」『』]+$/g, "")
    .trim();
}

interface MutableLiturgyStep {
  standing: boolean;
  rawStepKey: string;
  label: string;
  details: string[];
  officiant: string | null;
}

interface MainWorshipParseResult {
  readonly worshipOrder: readonly string[];
  readonly sermonTitle: string | null;
  readonly scripture: string | null;
  readonly preacher: string | null;
}

function parseMainSundayWorshipSection(
  deduped: readonly string[]
): MainWorshipParseResult {
  let startIdx = -1;
  for (let i = 0; i < deduped.length; i += 1) {
    const key = compactSectionKey(deduped[i]);
    if (
      key === "주일대예배" ||
      key === "주일낮예배" ||
      key === "주일예배" ||
      key === "대예배" ||
      key.startsWith("주일대예배") ||
      key.startsWith("주일낮예배")
    ) {
      startIdx = i;
      break;
    }
  }

  if (startIdx < 0) {
    return {
      worshipOrder: [],
      sermonTitle: null,
      scripture: null,
      preacher: null,
    };
  }

  let endIdx = deduped.length;
  for (let i = startIdx + 1; i < deduped.length; i += 1) {
    const key = compactSectionKey(deduped[i]);
    if (
      key.startsWith("주일오후예배") ||
      key === "오후예배" ||
      key === "오후찬양예배" ||
      key.startsWith("주중기도회") ||
      key.startsWith("주중예배") ||
      key.startsWith("수요기도회") ||
      key.startsWith("수요예배") ||
      (key === "교회소식" &&
        compactSectionKey(deduped[i + 1] ?? "") !== "사회자" &&
        compactSectionKey(deduped[i + 1] ?? "") !== "인도자") ||
      key === "봉사위원" ||
      key === "성경통독" ||
      key === "섬기는이들"
    ) {
      endIdx = i;
      break;
    }
  }

  const sectionLines = deduped.slice(startIdx + 1, endIdx);
  let headerLeaderPreacher: string | null = null;
  const steps: MutableLiturgyStep[] = [];
  let currentStep: MutableLiturgyStep | null = null;
  let pendingStanding = false;

  let extractedSermonTitle: string | null = null;
  let extractedScripture: string | null = null;
  let extractedPreacher: string | null = null;

  function flushCurrentStep() {
    if (!currentStep) return;
    steps.push(currentStep);
    currentStep = null;
  }

  for (let lineIdx = 0; lineIdx < sectionLines.length; lineIdx += 1) {
    const rawLine = sectionLines[lineIdx];
    if (isTypoNoiseFragment(rawLine)) {
      continue;
    }

    // Skip pure leader-dot filler cells (e.g. "···············" in 2013 HWP tables)
    if (/^[·․.•…\-_~\s]+$/.test(rawLine) && rawLine !== "※" && rawLine !== "*") {
      continue;
    }

    const compact = compactSectionKey(rawLine);
    if (!compact && rawLine !== "※") {
      continue;
    }

    // Stop at table footnote lines
    if (
      compact.startsWith("표는일어나") ||
      compact.startsWith("다음주기도") ||
      compact.startsWith("다음주특송") ||
      compact.startsWith("다음주봉헌")
    ) {
      break;
    }

    // 2013 2-column header where right-column "교독문" + "1. 시편1편" precedes "※ 묵도"
    if (
      steps.length === 0 &&
      !currentStep &&
      !pendingStanding &&
      compact === "교독문" &&
      /(?:1부|2부|오전\s*\d|사\s*회\s*[:：]|인\s*도\s*[:：])/.test(
        sectionLines[lineIdx + 1] ?? ""
      )
    ) {
      continue;
    }

    // Service time / presider info line right below heading
    if (
      /(?:1부|2부|오전\s*\d|사\s*회\s*[:：]|인\s*도\s*[:：])/.test(rawLine) &&
      steps.length === 0 &&
      !currentStep
    ) {
      const leaderMatch = rawLine.match(/(?:인\s*도|사\s*회)\s*[:：]\s*(.+)$/);
      if (leaderMatch) {
        const normalizedLeader = normalizePersonRoleString(leaderMatch[1]);
        if (normalizedLeader) {
          headerLeaderPreacher = normalizedLeader;
        }
      }
      // If followed immediately by responsive reading title ("1. 시편1편") from right-hand header cell, skip it too
      if (/^\d{1,3}\.\s*\S+/.test(sectionLines[lineIdx + 1] ?? "")) {
        lineIdx += 1;
      }
      continue;
    }

    if (rawLine === "※" || rawLine === "*") {
      flushCurrentStep();
      pendingStanding = true;
      continue;
    }

    let workingLine = rawLine;
    if (/^※\s+/.test(workingLine)) {
      flushCurrentStep();
      pendingStanding = true;
      workingLine = workingLine.replace(/^※\s+/, "").trim();
    }

    // Check single-line delimited format e.g. "찬송 / 23장 (다같이)"
    const inlineStepMatch = workingLine.match(
      /^([가-힣\s]{2,10}?)\s*[/|:：—–-]\s*(.+)$/
    );
    if (inlineStepMatch) {
      const candidateKey = compactSectionKey(inlineStepMatch[1]);
      const stepLabel = CANONICAL_LITURGY_STEPS[candidateKey];
      if (stepLabel) {
        flushCurrentStep();
        const rhs = inlineStepMatch[2].trim();
        steps.push({
          standing: pendingStanding,
          rawStepKey: candidateKey,
          label: stepLabel,
          details: [rhs],
          officiant: null,
        });
        pendingStanding = false;
        continue;
      }
    }

    const lineKey = compactSectionKey(workingLine);
    const matchedStepLabel = CANONICAL_LITURGY_STEPS[lineKey];

    if (matchedStepLabel) {
      // "사도신경" immediately after "신앙고백" is the creed title, not a separate step
      if (
        lineKey === "사도신경" &&
        currentStep &&
        currentStep.rawStepKey === "신앙고백" &&
        currentStep.details.length === 0
      ) {
        currentStep.details.push("사도신경");
        continue;
      }

      // Consecutive step labels sharing a single cell group e.g. "봉헌기도" + "봉헌"
      if (
        currentStep &&
        currentStep.details.length === 0 &&
        !currentStep.officiant &&
        !pendingStanding
      ) {
        currentStep.label = `${currentStep.label}, ${matchedStepLabel}`;
        currentStep.rawStepKey = lineKey;
        continue;
      }

      flushCurrentStep();
      currentStep = {
        standing: pendingStanding,
        rawStepKey: lineKey,
        label: matchedStepLabel,
        details: [],
        officiant: null,
      };
      pendingStanding = false;
      continue;
    }

    if (!currentStep) {
      continue;
    }

    // Once officiant is filled (e.g. "다같이" on 교독문), skip body verses until next step,
    // except when a sermon title line follows preacher in 2-row 2013 HWP sermon cells
    if (currentStep.officiant) {
      if (
        (currentStep.rawStepKey === "설교" || currentStep.rawStepKey === "말씀선포") &&
        currentStep.details.length === 0 &&
        workingLine.length <= 50
      ) {
        currentStep.details.push(workingLine);
      }
      continue;
    }

    const maybeOfficiant = normalizePersonRoleString(workingLine);
    if (maybeOfficiant) {
      currentStep.officiant = maybeOfficiant;
      continue;
    }

    if (currentStep.details.length < 2) {
      currentStep.details.push(workingLine);
    }
  }

  flushCurrentStep();

  const formattedOrder: string[] = [];

  for (const step of steps) {
    const prefix = step.standing ? "※ " : "";
    let detailText = step.details.join(" ").trim();

    if (
      (step.rawStepKey === "성경봉독" || step.rawStepKey === "말씀봉독") &&
      detailText
    ) {
      const normalizedRef = normalizeBibleReference(detailText);
      if (!extractedScripture && normalizedRef.headerScripture) {
        extractedScripture = normalizedRef.headerScripture;
      }
      detailText = normalizedRef.orderDisplay;
    }

    if (
      (step.rawStepKey === "설교" || step.rawStepKey === "말씀선포") &&
      detailText
    ) {
      const cleanTitle = stripOuterQuotes(
        detailText.replace(/\([^)]*목사[^)]*\)\s*$/, "").trim()
      );
      if (!extractedSermonTitle && cleanTitle) {
        extractedSermonTitle = cleanTitle;
      }
      detailText = `“${cleanTitle}”`;
      if (step.officiant && !extractedPreacher) {
        extractedPreacher = step.officiant;
      }
    }

    if (detailText && step.officiant) {
      formattedOrder.push(
        `${prefix}${step.label} — ${detailText} (${step.officiant})`
      );
    } else if (detailText) {
      formattedOrder.push(`${prefix}${step.label} — ${detailText}`);
    } else if (step.officiant) {
      formattedOrder.push(`${prefix}${step.label} — ${step.officiant}`);
    } else {
      formattedOrder.push(`${prefix}${step.label}`);
    }
  }

  return {
    worshipOrder: formattedOrder.slice(0, 20),
    sermonTitle: extractedSermonTitle,
    scripture: extractedScripture,
    preacher: extractedPreacher ?? headerLeaderPreacher,
  };
}

interface AfternoonWorshipParseResult {
  readonly afternoonTime: string | null;
  readonly afternoonSermonTitle: string | null;
  readonly afternoonScripture: string | null;
  readonly afternoonPreacher: string | null;
  readonly afternoonWorshipOrder: readonly string[];
}

const AFTERNOON_STEP_LABELS: Readonly<Record<string, string>> = {
  ...CANONICAL_LITURGY_STEPS,
  성경: "성경",
  말씀: "말씀",
  인도: "인도",
};

function isLikelyBibleReferenceText(raw: string): boolean {
  const cleaned = raw
    .replace(/^[·․.•…\-_~\s]+|[·․.•…\-_~\s]+$/g, "")
    .trim();
  if (!cleaned) return false;
  for (const fullBook of FULL_BIBLE_BOOKS) {
    if (cleaned.startsWith(fullBook)) {
      const rest = cleaned.slice(fullBook.length).trim();
      if (!rest || /^\d/.test(rest)) return true;
    }
  }
  for (const [abbr] of BIBLE_ABBREV_ENTRIES) {
    if (new RegExp(`^${abbr}\\s*\\d`).test(cleaned)) {
      return true;
    }
  }
  return /\d{1,3}\s*:\s*\d{1,3}/.test(cleaned);
}

function stripLeaderDots(value: string): string {
  return value.replace(/^[·․.•…\-_~\s]+|[·․.•…\-_~\s]+$/g, "").trim();
}

function isPureLeaderDots(value: string): boolean {
  return /^[·․.•…\-_~\s]+$/.test(value);
}

function formatAfternoonHeaderLine(lines: readonly string[]): {
  readonly displayTime: string | null;
  readonly fallbackPreacher: string | null;
} {
  let serviceSubtitle: string | null = null;
  let timePart: string | null = null;
  let presiderPart: string | null = null;
  let fallbackPreacher: string | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const angleMatch = trimmed.match(/^<\s*([^<>]+?)\s*>$/);
    if (angleMatch) {
      serviceSubtitle = angleMatch[1]!
        .replace(/[·․•]/g, ", ")
        .replace(/\s+/g, " ")
        .trim();
      continue;
    }

    const presiderMatch = trimmed.match(
      /^(.*?)\s*(?:사\s*회|인\s*도)\s*[:：]\s*(.+)$/
    );
    if (presiderMatch) {
      const leftTime = presiderMatch[1]!.trim();
      const rawPresider = presiderMatch[2]!.trim();
      const normPresider =
        normalizePersonRoleString(rawPresider) ?? rawPresider;
      presiderPart = `사회: ${normPresider}`;
      if (/(?:담임목사|원로목사|부목사|목사|강도사|전도사)$/.test(normPresider)) {
        fallbackPreacher = normPresider;
      }
      if (leftTime) {
        timePart = leftTime
          .replace(/오후\s*(\d)/, "오후 $1")
          .replace(/\s+/g, " ")
          .trim();
      }
      continue;
    }

    if (/(?:오후|낮)\s*\d/.test(trimmed)) {
      timePart = trimmed
        .replace(/오후\s*(\d)/, "오후 $1")
        .replace(/\s+/g, " ")
        .trim();
    }
  }

  const parts: string[] = [];
  if (serviceSubtitle) parts.push(serviceSubtitle);
  if (timePart) parts.push(timePart);
  let displayTime = parts.length > 0 ? parts.join(", ") : null;
  if (presiderPart) {
    displayTime = displayTime
      ? `${displayTime} (${presiderPart})`
      : presiderPart;
  }

  return { displayTime, fallbackPreacher };
}

function isAfternoonHeaderKey(key: string): boolean {
  return (
    key === "주일오후예배" ||
    key === "오후예배" ||
    key === "오후찬양예배" ||
    key.startsWith("주일오후예배")
  );
}

function isMidweekRightHeaderKey(key: string): boolean {
  return (
    key === "주중기도회" ||
    key === "수요기도회" ||
    key === "수요예배" ||
    key === "주중예배" ||
    key.startsWith("수요기도회") ||
    key.startsWith("주중기도회")
  );
}

function isAfternoonTableStopKey(key: string): boolean {
  return (
    key.startsWith("다음주기도") ||
    key.startsWith("다음주특송") ||
    key.startsWith("다음주봉헌") ||
    key.startsWith("표는일어나") ||
    key.startsWith("말씀묵상") ||
    key.startsWith("마을성경공부") ||
    key.startsWith("마을모임현황") ||
    key === "교회소식" ||
    key === "봉사위원" ||
    key === "성경통독" ||
    key === "섬기는이들" ||
    key === "예배시간안내"
  );
}

function parseAfternoonWorshipFromTables(
  tables: readonly RawBulletinTable[]
): AfternoonWorshipParseResult | null {
  for (const table of tables) {
    if (table.cells.length < 4) continue;
    const row0Cells = table.cells
      .filter((c) => c.row === 0 && c.lines.length > 0)
      .sort((a, b) => a.col - b.col);
    if (row0Cells.length === 0) continue;

    // Exclude "예배시간안내" 4-row schedule tables where row 0 is "주일1부예배"
    const firstRow0Key = compactSectionKey(row0Cells[0]!.lines.join(""));
    const afternoonHeaderCell = row0Cells.find((c) =>
      isAfternoonHeaderKey(compactSectionKey(c.lines.join("")))
    );
    if (!afternoonHeaderCell || firstRow0Key.includes("1부")) {
      continue;
    }

    const rightHeaderCell = row0Cells.find(
      (c) =>
        c.col > afternoonHeaderCell.col &&
        isMidweekRightHeaderKey(compactSectionKey(c.lines.join("")))
    );

    let afternoonColLimit = table.cols;
    if (rightHeaderCell) {
      const row1LeftCell = table.cells.find(
        (c) =>
          c.row === 1 &&
          c.col === 0 &&
          c.colSpan >= 2 &&
          c.colSpan < table.cols
      );
      afternoonColLimit = row1LeftCell
        ? row1LeftCell.col + row1LeftCell.colSpan
        : rightHeaderCell.col;
    }

    const byRow = new Map<number, RawBulletinTableCell[]>();
    for (const cell of table.cells) {
      if (cell.row === 0) continue;
      if (cell.col >= afternoonColLimit) continue;
      const list = byRow.get(cell.row);
      if (list) {
        list.push(cell);
      } else {
        byRow.set(cell.row, [cell]);
      }
    }

    const sortedRowNums = [...byRow.keys()].sort((a, b) => a - b);
    const activeRows: {
      readonly row: number;
      readonly tokens: readonly string[];
      readonly maxColSpan: number;
    }[] = [];

    for (const rNum of sortedRowNums) {
      const rowCells = byRow.get(rNum)!.sort((a, b) => a.col - b.col);
      const maxColSpan = rowCells.reduce(
        (acc, c) => Math.max(acc, c.col + c.colSpan),
        0
      );
      if (rightHeaderCell && maxColSpan > afternoonColLimit) {
        break;
      }

      const tokens: string[] = [];
      let shouldStop = false;
      for (const cell of rowCells) {
        for (const rawLine of cell.lines) {
          if (isTypoNoiseFragment(rawLine) || isPureLeaderDots(rawLine)) {
            continue;
          }
          const key = compactSectionKey(rawLine);
          if (isAfternoonTableStopKey(key)) {
            shouldStop = true;
            break;
          }
          const stripped = stripLeaderDots(rawLine);
          if (stripped) {
            tokens.push(stripped);
          }
        }
        if (shouldStop) break;
      }
      if (shouldStop) break;
      if (tokens.length > 0) {
        activeRows.push({ row: rNum, tokens, maxColSpan });
      }
    }

    if (activeRows.length === 0) continue;

    let afternoonTime: string | null = null;
    let afternoonSermonTitle: string | null = null;
    let afternoonScripture: string | null = null;
    let afternoonPreacher: string | null = null;
    let fallbackPreacher: string | null = null;
    let pendingSubheader: string | null = null;
    let pendingMisplacedSermonTitle: string | null = null;
    const order: string[] = [];

    let idx = 0;
    const firstTokens = activeRows[0]!.tokens;
    if (
      firstTokens.some(
        (t) =>
          /(?:오후|낮)\s*\d/.test(t) ||
          /(?:사\s*회|인\s*도)\s*[:：]/.test(t) ||
          /^<[^<>]+>$/.test(t)
      )
    ) {
      const hdr = formatAfternoonHeaderLine(firstTokens);
      afternoonTime = hdr.displayTime;
      fallbackPreacher = hdr.fallbackPreacher;
      idx = 1;
    }

    while (idx < activeRows.length) {
      const cur = activeRows[idx]!;
      const first = cur.tokens[0]!;
      const firstKey = compactSectionKey(first);

      // Subheaders in 2013 template: "경배와 찬양", "경배와 기도", "경배와 말씀"
      if (
        cur.tokens.length === 1 &&
        (firstKey === "경배와찬양" ||
          firstKey === "경배와기도" ||
          firstKey === "경배와말씀")
      ) {
        pendingSubheader = first.replace(/\s+/g, " ").trim();
        idx += 1;
        continue;
      }

      const stepLabel = AFTERNOON_STEP_LABELS[firstKey];
      if (stepLabel) {
        const rest = cur.tokens.slice(1);

        if (firstKey === "인도" && pendingSubheader === "경배와 찬양") {
          const rawVal = rest.join(" ").trim();
          const normVal = normalizePersonRoleString(rawVal) ?? rawVal;
          order.push(
            normVal ? `경배와 찬양 — 인도: ${normVal}` : "경배와 찬양"
          );
          pendingSubheader = null;
          idx += 1;
          continue;
        }

        pendingSubheader = null;

        if (firstKey === "설교" || firstKey === "말씀선포") {
          const rawRight = rest.join(" ").trim();
          const normWho = normalizePersonRoleString(rawRight);
          if (normWho && !afternoonPreacher) {
            afternoonPreacher = normWho;
          }

          // Check if next row in 2013 template is a standalone quoted sermon title row
          let nextSermonTitle: string | null = null;
          const nextRow = activeRows[idx + 1];
          if (nextRow && nextRow.tokens.length === 1) {
            const nextCand = nextRow.tokens[0]!;
            const nextKey = compactSectionKey(nextCand);
            if (
              !AFTERNOON_STEP_LABELS[nextKey] &&
              nextKey !== "경배와찬양" &&
              nextKey !== "경배와기도" &&
              nextKey !== "경배와말씀" &&
              !isAfternoonTableStopKey(nextKey)
            ) {
              nextSermonTitle = stripOuterQuotes(nextCand);
              idx += 1;
            }
          }

          if (nextSermonTitle) {
            if (!afternoonSermonTitle) {
              afternoonSermonTitle = nextSermonTitle;
            }
            const whoDisplay = normWho ?? rawRight;
            order.push(
              whoDisplay
                ? `설교 — “${nextSermonTitle}” (${whoDisplay})`
                : `설교 — “${nextSermonTitle}”`
            );
          } else {
            const rhs = normWho ?? rawRight;
            order.push(rhs ? `설교 — ${rhs}` : "설교");
          }
          idx += 1;
          continue;
        }

        if (
          firstKey === "성경" ||
          firstKey === "성경봉독" ||
          firstKey === "말씀봉독"
        ) {
          if (rest.length === 0) {
            order.push(stepLabel);
          } else {
            const rawRef = rest[0]!;
            const extraReader =
              rest.length >= 2
                ? (normalizePersonRoleString(rest.slice(1).join(" ")) ??
                  rest.slice(1).join(" ").trim())
                : null;
            if (isLikelyBibleReferenceText(rawRef)) {
              const normRef = normalizeBibleReference(rawRef);
              if (!afternoonScripture && normRef.headerScripture) {
                afternoonScripture = normRef.headerScripture;
              }
              order.push(
                extraReader
                  ? `${stepLabel} — ${normRef.orderDisplay} (${extraReader})`
                  : `${stepLabel} — ${normRef.orderDisplay}`
              );
            } else {
              // Non-scripture title typed into Scripture cell while 말씀 cell is blank (e.g. 2026-03-15..04-05)
              pendingMisplacedSermonTitle = stripOuterQuotes(rawRef);
              order.push(stepLabel);
            }
          }
          idx += 1;
          continue;
        }

        if (firstKey === "말씀") {
          const rawTitle = rest.join(" ").trim();
          const cleanTitle = rawTitle
            ? stripOuterQuotes(rawTitle)
            : pendingMisplacedSermonTitle;
          pendingMisplacedSermonTitle = null;
          if (cleanTitle) {
            if (!afternoonSermonTitle) {
              afternoonSermonTitle = cleanTitle;
            }
            order.push(`말씀 — “${cleanTitle}”`);
          } else {
            order.push("말씀");
          }
          idx += 1;
          continue;
        }

        // Generic step (찬송, 기도, 특송, 찬양, 축도, etc.)
        if (rest.length === 0) {
          order.push(stepLabel);
        } else {
          const rawVal = rest.join(" ").trim();
          const normVal = normalizePersonRoleString(rawVal) ?? rawVal;
          order.push(`${stepLabel} — ${normVal}`);
        }
        idx += 1;
        continue;
      }

      // Special non-standard afternoon event row (e.g. "<교사·마을장 세미나>", "부활절 영화 상영 / “철가방 우수씨”")
      pendingSubheader = null;
      const angleSpecial = first.match(/^<\s*([^<>]+?)\s*>$/);
      if (angleSpecial) {
        const cleanSpecial = angleSpecial[1]!
          .replace(/[·․•]/g, ", ")
          .replace(/\s+/g, " ")
          .trim();
        order.push(`특강 — ${cleanSpecial}`);
      } else if (cur.tokens.length >= 2) {
        const titlePart = stripOuterQuotes(cur.tokens.slice(1).join(" "));
        const combined = `${first} (“${titlePart}”)`;
        if (!afternoonSermonTitle) {
          afternoonSermonTitle = `${first}: ${titlePart}`;
        }
        order.push(combined);
      } else {
        const cleanSingle = stripOuterQuotes(first);
        if (cleanSingle) {
          order.push(cleanSingle);
        }
      }
      idx += 1;
    }

    if (pendingMisplacedSermonTitle && !afternoonSermonTitle) {
      afternoonSermonTitle = pendingMisplacedSermonTitle;
      order.push(`말씀 — “${pendingMisplacedSermonTitle}”`);
    }

    if (
      order.length > 0 ||
      afternoonSermonTitle ||
      afternoonScripture ||
      afternoonPreacher
    ) {
      return {
        afternoonTime,
        afternoonSermonTitle,
        afternoonScripture,
        afternoonPreacher: afternoonPreacher ?? fallbackPreacher,
        afternoonWorshipOrder: order.slice(0, 20),
      };
    }
  }

  return null;
}

function parseAfternoonWorshipFromLines(
  deduped: readonly string[]
): AfternoonWorshipParseResult {
  let startIdx = -1;
  for (let i = 0; i < deduped.length; i += 1) {
    const key = compactSectionKey(deduped[i]!);
    if (isAfternoonHeaderKey(key)) {
      // Skip "주일오후예배 | 오후 2:00" inside "예배시간안내" summary box
      const prevKeys = deduped
        .slice(Math.max(0, i - 6), i)
        .map((l) => compactSectionKey(l));
      if (prevKeys.some((k) => k === "예배시간안내" || k.includes("1부예배"))) {
        continue;
      }
      startIdx = i;
      break;
    }
  }

  if (startIdx < 0) {
    return {
      afternoonTime: null,
      afternoonSermonTitle: null,
      afternoonScripture: null,
      afternoonPreacher: null,
      afternoonWorshipOrder: [],
    };
  }

  let afternoonTime: string | null = null;
  let afternoonSermonTitle: string | null = null;
  let afternoonScripture: string | null = null;
  let afternoonPreacher: string | null = null;
  const order: string[] = [];

  let i = startIdx + 1;
  while (i < deduped.length) {
    const line = deduped[i]!.trim();
    const key = compactSectionKey(line);
    if (
      isAfternoonTableStopKey(key) ||
      isMidweekRightHeaderKey(key) ||
      key.startsWith("금요기도회") ||
      key.startsWith("새벽기도회")
    ) {
      break;
    }

    if (!afternoonTime && /(?:오후|낮)\s*\d/.test(line) && order.length === 0) {
      const hdr = formatAfternoonHeaderLine([line]);
      afternoonTime = hdr.displayTime;
      if (hdr.fallbackPreacher) {
        afternoonPreacher = hdr.fallbackPreacher;
      }
      i += 1;
      continue;
    }

    const inlineMatch = line.match(
      /^([가-힣\s]{2,10}?)\s*[/|:：—–-]\s*(.+)$/
    );
    if (inlineMatch) {
      const stepKey = compactSectionKey(inlineMatch[1]!);
      const stepLabel = AFTERNOON_STEP_LABELS[stepKey];
      if (stepLabel) {
        const rhs = inlineMatch[2]!.trim();
        if (stepKey === "설교" || stepKey === "말씀선포") {
          const who = normalizePersonRoleString(rhs);
          if (who) {
            afternoonPreacher = afternoonPreacher ?? who;
            order.push(`설교 — ${who}`);
          } else {
            const cleanT = stripOuterQuotes(rhs);
            afternoonSermonTitle = afternoonSermonTitle ?? cleanT;
            order.push(`설교 — “${cleanT}”`);
          }
        } else if (
          stepKey === "성경" ||
          stepKey === "성경봉독" ||
          stepKey === "말씀봉독"
        ) {
          const norm = normalizeBibleReference(rhs);
          afternoonScripture = afternoonScripture ?? norm.headerScripture;
          order.push(`${stepLabel} — ${norm.orderDisplay}`);
        } else if (stepKey === "말씀") {
          const cleanT = stripOuterQuotes(rhs);
          afternoonSermonTitle = afternoonSermonTitle ?? cleanT;
          order.push(`말씀 — “${cleanT}”`);
        } else {
          order.push(`${stepLabel} — ${normalizePersonRoleString(rhs) ?? rhs}`);
        }
        i += 1;
        continue;
      }
    }

    i += 1;
  }

  return {
    afternoonTime,
    afternoonSermonTitle,
    afternoonScripture,
    afternoonPreacher,
    afternoonWorshipOrder: order.slice(0, 20),
  };
}

const ANNOUNCEMENT_STOP_KEYS = new Set([
  "헌금",
  "헌금명단",
  "봉헌명단",
  "봉사위원",
  "이번주봉사위원",
  "성경통독",
  "섬기는이들",
  "섬기는사람들",
  "협력선교사",
  "성경공부",
  "함께기도합시다",
  "예배시간안내",
  "마을모임현황",
]);

function stripLegacyWingdingPrefix(line: string): string {
  return line.replace(/^[LA┗└✤❖]\s+/, "").replace(/^✤|✤$/g, "").trim();
}

const MONTHLY_SCHEDULE_HEADER_RE =
  /^[▣■▪▶*\s]*(\d{1,2}\s*월\s*교회\s*일정)[▣■▪◀*\s]*$/;

const KOR_DATE_SPAN_PART =
  "(?:\\d{1,2}\\s*월\\s*)?\\d{1,2}\\s*(?:일)?(?:\\s*\\([^)]{1,4}\\))?(?:\\s*일)?(?:\\s*[~–-]\\s*(?:\\d{1,2}\\s*월\\s*)?\\d{1,2}\\s*(?:일)?(?:\\s*\\([^)]{1,4}\\))?(?:\\s*일)?)?";

const KOR_SCHEDULE_DATE_CELL_RE = new RegExp(
  `^\\d{1,2}\\s*월\\s*\\d{1,2}\\s*(?:일)?(?:\\s*\\([^)]{1,4}\\))?(?:\\s*일)?(?:\\s*[~–-]\\s*${KOR_DATE_SPAN_PART})?(?:\\s*,\\s*${KOR_DATE_SPAN_PART})*$`
);

const SLASH_SCHEDULE_DATE_CELL_RE =
  /^\d{1,2}\/\d{1,2}(?:\s*[~–-]\s*(?:\d{1,2}\/)?\d{1,2})?$/;

function isScheduleDateCell(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 36 || /[:：]/.test(trimmed)) {
    return false;
  }
  return (
    KOR_SCHEDULE_DATE_CELL_RE.test(trimmed) ||
    SLASH_SCHEDULE_DATE_CELL_RE.test(trimmed)
  );
}

function normalizeScheduleDateCell(raw: string): string {
  const spaced = raw
    .trim()
    .replace(/(\d{1,2})\s*월\s*(\d)/g, "$1월 $2")
    .replace(/,\s*/g, ", ")
    .replace(/\s+/g, " ");
  if (/\d\s*월/.test(spaced) && /\d$/.test(spaced)) {
    return `${spaced}일`;
  }
  return spaced;
}

function normalizeScheduleEventCell(raw: string): string {
  const trimmed = raw.trim().replace(/\s+/g, " ");
  if (/^(?:[가-힣]\s+){1,4}[가-힣]$/.test(trimmed)) {
    return trimmed.replace(/\s+/g, "");
  }
  return trimmed.replace(/,\s*/g, ", ");
}

function isValidScheduleEventCell(line: string): boolean {
  if (!line) return false;
  if (isScheduleDateCell(line)) return false;
  if (MONTHLY_SCHEDULE_HEADER_RE.test(line)) return false;
  if (/^[•·▪▣∎[]/.test(line)) return false;
  if (/^\d{1,2}[.)]\s/.test(line)) return false;
  const key = compactSectionKey(line);
  if (
    ANNOUNCEMENT_STOP_KEYS.has(key) ||
    key === "소식" ||
    key === "교회소식" ||
    key === "축하합니다" ||
    key === "교우동정"
  ) {
    return false;
  }
  return true;
}

function normalizeSpacedTopicPrefix(line: string): string {
  // e.g. "4. 성 탄 절 : 강도사님을 중심으로..." -> "4. 성탄절: 강도사님을 중심으로..."
  const numberedSpaced = line.match(
    /^(\d{1,2}[.)]\s*)((?:[가-힣]\s+){1,4}[가-힣])\s*[:：]\s*(.+)$/
  );
  if (numberedSpaced) {
    const numPrefix = numberedSpaced[1];
    const compactLabel = numberedSpaced[2].replace(/\s+/g, "");
    const body = numberedSpaced[3].trim();
    return `${numPrefix}${compactLabel}: ${body}`;
  }

  const numberedNormal = line.match(/^(\d{1,2}[.)]\s*[^:：]{1,18}?)\s*[:：]\s*(.+)$/);
  if (numberedNormal) {
    return `${numberedNormal[1].trim()}: ${numberedNormal[2].trim()}`;
  }

  return line;
}

function isEmptyCelebrationPlaceholder(value: string): boolean {
  const compact = value.replace(/[•·▪\s-]/g, "");
  return compact === "" || compact === "없음" || compact === "해당없음";
}

function isNewcomerBoilerplateLine(line: string): boolean {
  if (/^\d{1,2}[.)]\s/.test(line)) {
    return false;
  }
  const compact = compactSectionKey(line);
  if (
    (compact.includes("처음나오신분") ||
      compact.includes("처음오신분") ||
      compact.includes("새로나오신분")) &&
    compact.includes("환영합니다")
  ) {
    return true;
  }
  if (
    (compact.includes("새가족등록") ||
      compact.includes("등록안내서") ||
      compact.includes("일광가족카드") ||
      compact.includes("등록카드")) &&
    (compact.includes("작성해주") ||
      compact.includes("작성바랍") ||
      compact.includes("기재해주"))
  ) {
    return true;
  }
  return false;
}

function isCelebrationContinuationLine(
  candidate: string | undefined,
  rawSlice: readonly string[]
): candidate is string {
  if (!candidate) return false;
  if (/^[•·▪▣∎[<]/.test(candidate)) return false;
  if (/^[LA┗└]\s+/.test(candidate)) return false;
  if (/^\d{1,2}[.)]\s/.test(candidate)) return false;
  if (/^[^:：]{1,12}\s*[:：]/.test(candidate)) return false;
  if (/교회\s*일정/.test(candidate)) return false;
  if (MONTHLY_SCHEDULE_HEADER_RE.test(candidate)) return false;
  if (isScheduleDateCell(candidate)) return false;
  const key = compactSectionKey(stripLegacyWingdingPrefix(candidate));
  if (
    ANNOUNCEMENT_STOP_KEYS.has(key) ||
    key === "소식" ||
    key === "교회소식" ||
    key === "축하합니다" ||
    key === "교우동정"
  ) {
    return false;
  }
  void rawSlice;
  return true;
}

function normalizeCelebrationCategoryLabel(raw: string): string {
  const compact = raw.replace(/\s+/g, "");
  if (compact === "결혼기념" || compact === "결혼기념일") {
    return "결혼";
  }
  return compact;
}

function extractAnnouncementsAndCelebrations(
  deduped: readonly string[],
  bulletinIsoDate: string | null
): {
  readonly announcements: string | null;
  readonly celebrations: readonly string[];
} {
  let startIdx = -1;
  for (let i = 0; i < deduped.length; i += 1) {
    const key = compactSectionKey(deduped[i]);
    const nextKey = compactSectionKey(deduped[i + 1] ?? "");
    if (
      (key === "교회소식" ||
        key === "금주의소식" ||
        key === "주간소식" ||
        key === "광고및소식" ||
        key === "광고내용") &&
      nextKey !== "사회자" &&
      nextKey !== "인도자"
    ) {
      startIdx = i;
      break;
    }
  }

  if (startIdx < 0) {
    return { announcements: null, celebrations: [] };
  }

  const rawSlice: string[] = [];
  for (let i = startIdx + 1; i < deduped.length; i += 1) {
    const cur = deduped[i];
    const inlinePrayerStop = cur.match(/^(.*?)\s*[LA┗└]\s*함께\s*기도\s*합시다.*$/);
    if (inlinePrayerStop) {
      const prefix = inlinePrayerStop[1].trim();
      if (prefix) {
        rawSlice.push(prefix);
      }
      break;
    }
    const key = compactSectionKey(stripLegacyWingdingPrefix(cur));
    if (ANNOUNCEMENT_STOP_KEYS.has(key)) {
      break;
    }
    rawSlice.push(cur);
  }

  if (rawSlice.length === 0) {
    return { announcements: null, celebrations: [] };
  }

  const out: string[] = [];
  const celebrations: string[] = [];
  let inCelebration = false;
  let inAngleSchedule = false;
  let i = 0;

  while (i < rawSlice.length) {
    const rawLine = rawSlice[i];
    const line = stripLegacyWingdingPrefix(rawLine);
    if (!inCelebration && isNewcomerBoilerplateLine(line)) {
      i += 1;
      continue;
    }
    const key = compactSectionKey(line);

    if (key === "소식" || key === "교회소식" || key === "광고") {
      inCelebration = false;
      inAngleSchedule = false;
      if (out.length > 0 && out[out.length - 1] !== "") {
        out.push("");
      }
      out.push("[교회 소식]");
      i += 1;
      continue;
    }

    if (key === "축하합니다" || key === "축하" || key === "교우동정") {
      inCelebration = true;
      inAngleSchedule = false;
      i += 1;
      continue;
    }

    // Angle-bracket schedule heading in 2013 HWP e.g. "<2월 행사 안내>"
    const angleHeaderMatch = line.match(/^<\s*(\d{1,2}\s*월\s*[^<>]{2,16})\s*>$/);
    if (angleHeaderMatch) {
      inCelebration = false;
      inAngleSchedule = true;
      if (out.length > 0 && out[out.length - 1] !== "") {
        out.push("");
      }
      out.push(`[${angleHeaderMatch[1].replace(/\s+/g, " ").trim()}]`);
      i += 1;
      continue;
    }

    // Case 1: Schedule table anchored BEFORE "▣ N월 교회 일정 ▣" caption (e.g. 2026-07-05..2026-10-18 HWPX)
    if (isScheduleDateCell(line)) {
      const dateCells: string[] = [];
      let cursor = i;
      while (cursor < rawSlice.length && isScheduleDateCell(rawSlice[cursor])) {
        dateCells.push(rawSlice[cursor]);
        cursor += 1;
      }
      if (
        dateCells.length >= 1 &&
        cursor + dateCells.length <= rawSlice.length
      ) {
        const eventCells = rawSlice.slice(cursor, cursor + dateCells.length);
        const validPairs = eventCells.every((ev) => isValidScheduleEventCell(ev));
        const trailingHeaderRaw = rawSlice[cursor + dateCells.length] ?? "";
        const trailingHeaderMatch = trailingHeaderRaw.match(
          MONTHLY_SCHEDULE_HEADER_RE
        );
        const atSliceEnd = cursor + dateCells.length === rawSlice.length;

        if (validPairs && (trailingHeaderMatch || atSliceEnd)) {
          inCelebration = false;
          if (out.length > 0 && out[out.length - 1] !== "") {
            out.push("");
          }
          const headingLabel = trailingHeaderMatch
            ? trailingHeaderMatch[1].replace(/\s+/g, " ").trim()
            : "교회 일정";
          out.push(`[${headingLabel}]`);
          for (let k = 0; k < dateCells.length; k += 1) {
            out.push(
              `• ${normalizeScheduleDateCell(dateCells[k])}: ${normalizeScheduleEventCell(eventCells[k])}`
            );
          }
          i = cursor + dateCells.length + (trailingHeaderMatch ? 1 : 0);
          continue;
        }
      }
    }

    // Case 2: "▣ N월 교회 일정 ▣" heading followed by 2-row horizontal schedule table
    const monthlyScheduleMatch = line.match(MONTHLY_SCHEDULE_HEADER_RE);
    if (monthlyScheduleMatch) {
      inCelebration = false;
      const headingLabel = monthlyScheduleMatch[1].replace(/\s+/g, " ").trim();
      i += 1;

      const dateCells: string[] = [];
      let cursor = i;
      while (cursor < rawSlice.length && isScheduleDateCell(rawSlice[cursor])) {
        dateCells.push(rawSlice[cursor]);
        cursor += 1;
      }
      if (
        dateCells.length >= 1 &&
        cursor + dateCells.length <= rawSlice.length
      ) {
        const eventCells = rawSlice.slice(cursor, cursor + dateCells.length);
        const validPairs = eventCells.every((ev) => isValidScheduleEventCell(ev));
        if (validPairs) {
          if (out.length > 0 && out[out.length - 1] !== "") {
            out.push("");
          }
          out.push(`[${headingLabel}]`);
          for (let k = 0; k < dateCells.length; k += 1) {
            out.push(
              `• ${normalizeScheduleDateCell(dateCells[k])}: ${normalizeScheduleEventCell(eventCells[k])}`
            );
          }
          i = cursor + dateCells.length;
          continue;
        }
      }

      // Non-horizontal fallback: only emit heading if non-empty schedule lines follow
      if (i < rawSlice.length) {
        if (out.length > 0 && out[out.length - 1] !== "") {
          out.push("");
        }
        out.push(`[${headingLabel}]`);
      }
      continue;
    }

    if (inCelebration && /^\d{1,2}[.)]\s/.test(line)) {
      inCelebration = false;
    }

    if (inCelebration) {
      // Case A: Split bullet label e.g. "•생 일 :" followed by value line(s) "이협우(19)"
      const splitBulletMatch = line.match(/^[•·▪-]?\s*(.+?)\s*[:：]\s*$/);
      if (splitBulletMatch) {
        const cleanLabel = normalizeCelebrationCategoryLabel(splitBulletMatch[1]);
        const valueParts: string[] = [];
        let nextIdx = i + 1;
        while (isCelebrationContinuationLine(rawSlice[nextIdx], rawSlice)) {
          valueParts.push(rawSlice[nextIdx]);
          nextIdx += 1;
        }
        const joinedValues = valueParts.join(" ").trim();
        if (joinedValues && !isEmptyCelebrationPlaceholder(joinedValues)) {
          const formatted = formatCelebrationValueList(
            joinedValues,
            bulletinIsoDate
          );
          celebrations.push(`${cleanLabel}: ${formatted}`);
        }
        i = nextIdx;
        continue;
      }

      // Case B: Inline labeled bullet e.g. "• 생일: 이협우(19)"
      const inlineCelebMatch = line.match(
        /^[•·▪-]?\s*([^:：]{1,12}?)\s*[:：]\s*(.+)$/
      );
      if (inlineCelebMatch) {
        const cleanLabel = normalizeCelebrationCategoryLabel(inlineCelebMatch[1]);
        const valueParts: string[] = [inlineCelebMatch[2].trim()];
        let nextIdx = i + 1;
        while (isCelebrationContinuationLine(rawSlice[nextIdx], rawSlice)) {
          valueParts.push(rawSlice[nextIdx]);
          nextIdx += 1;
        }
        const joinedValues = valueParts.join(" ").trim();
        if (joinedValues && !isEmptyCelebrationPlaceholder(joinedValues)) {
          const formatted = formatCelebrationValueList(
            joinedValues,
            bulletinIsoDate
          );
          celebrations.push(`${cleanLabel}: ${formatted}`);
        }
        i = nextIdx;
        continue;
      }

      // Case C: Unlabeled celebration entry line
      const cleanedEntry = line.replace(/^[•·▪-]\s*/, "").trim();
      if (cleanedEntry && !isEmptyCelebrationPlaceholder(cleanedEntry)) {
        celebrations.push(
          formatCelebrationValueList(cleanedEntry, bulletinIsoDate)
        );
      }
      i += 1;
      continue;
    }

    if (inAngleSchedule) {
      const dayEventMatch = line.match(/^(\d{1,2}\s*일(?:\([^)]+\))?)\s+(.+)$/);
      if (dayEventMatch) {
        out.push(`• ${dayEventMatch[1].trim()}: ${dayEventMatch[2].trim()}`);
        i += 1;
        continue;
      }
    }

    // Non-celebration split bullet label lines
    const splitBulletMatch = line.match(/^[•·▪-]\s*(.+?)\s*[:：]\s*$/);
    if (splitBulletMatch) {
      const cleanLabel = splitBulletMatch[1].replace(/\s+/g, "");
      const nextLine = rawSlice[i + 1];
      if (
        nextLine &&
        !/^[•·▪▣∎\d]/.test(nextLine) &&
        !ANNOUNCEMENT_STOP_KEYS.has(compactSectionKey(nextLine)) &&
        !/교회\s*일정/.test(nextLine)
      ) {
        out.push(`• ${cleanLabel}: ${nextLine}`);
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }

    out.push(...formatBulletinChurchNewsLine(normalizeSpacedTopicPrefix(line)));
    i += 1;
  }

  return {
    announcements: out.join("\n").trim() || null,
    celebrations,
  };
}

const FALLBACK_LITURGY_KEYWORD_RE =
  /^(?:예배로의\s*부름|묵\s*도|기\s*원|찬\s*송|성시\s*교독|교독문|신앙\s*고백|사도\s*신경|대표\s*기도|기\s*도|성경\s*봉독|말씀\s*봉독|찬\s*양|특\s*송|설\s*교(?!\s*자)|말씀\s*선포|봉\s*헌(?:\s*및\s*봉헌기도)?|헌\s*금|교회\s*소식(?:\s*및\s*환영)?|광\s*고|환영과\s*교제|축\s*도|파송의\s*찬양)(?:$|[\s:：|/—–\-·(])/;

export function extractBulletinDraftFromLines(
  lines: readonly string[],
  fileName: string,
  format: "hwp" | "hwpx" | "docx" | "txt",
  tables: readonly RawBulletinTable[] = []
): ParsedBulletinDraft {
  const deduped: string[] = [];
  for (const raw of lines) {
    const line = cleanExtractedLine(raw);
    if (line && deduped[deduped.length - 1] !== line) {
      deduped.push(line);
    }
  }

  const joined = deduped.join("\n");

  // 1. Cover volume + Korean date detection (e.g., "2026-46 2026년 11월 15일")
  let detectedDate: string | null = null;
  let detectedVolume: string | null = null;

  for (const line of deduped) {
    const coverCombo =
      line.match(
        /(?<![\d.-])(20\d{2}\s*-\s*\d{1,2})(?![-.\d])\s*(20\d{2})\s*년\s*(\d{1,2})\s*월\s*(\d{1,2})\s*일/
      ) ??
      line.match(
        /(20\d{2})\s*년\s*(\d{1,2})\s*월\s*(\d{1,2})\s*일\s*(?<![\d.-])(20\d{2}\s*-\s*\d{1,2})(?![-.\d])/
      );

    if (coverCombo) {
      if (coverCombo[1].includes("-")) {
        detectedVolume = coverCombo[1].replace(/\s+/g, "");
        detectedDate = `${coverCombo[2]}-${coverCombo[3].padStart(2, "0")}-${coverCombo[4].padStart(2, "0")}`;
      } else {
        detectedDate = `${coverCombo[1]}-${coverCombo[2].padStart(2, "0")}-${coverCombo[3].padStart(2, "0")}`;
        detectedVolume = coverCombo[4].replace(/\s+/g, "");
      }
      break;
    }
  }

  if (!detectedDate) {
    const korDateMatch =
      joined.match(/(20\d{2})\s*년\s*(\d{1,2})\s*월\s*(\d{1,2})\s*일/) ??
      joined.match(/(20\d{2})[./]\s*(\d{1,2})[./]\s*(\d{1,2})/) ??
      joined.match(/(20\d{2})-(\d{1,2})-(\d{1,2})/) ??
      fileName.match(/(20\d{2})[._-]?(\d{2})[._-]?(\d{2})/);

    if (korDateMatch) {
      const yyyy = korDateMatch[1];
      const mm = korDateMatch[2].padStart(2, "0");
      const dd = korDateMatch[3].padStart(2, "0");
      detectedDate = `${yyyy}-${mm}-${dd}`;
    } else {
      const mmddFileMatch = fileName.match(
        /(?:^|\D)(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?:\D|$)/
      );
      if (mmddFileMatch) {
        const currentYear = getKstDateString().slice(0, 4);
        detectedDate = `${currentYear}-${mmddFileMatch[1]}-${mmddFileMatch[2]}`;
      }
    }
  }

  if (!detectedVolume) {
    for (const line of deduped) {
      const standaloneIssue = line.match(/^(20\d{2}\s*-\s*\d{1,2})$/);
      if (standaloneIssue) {
        detectedVolume = standaloneIssue[1].replace(/\s+/g, "");
        break;
      }
    }
  }

  if (!detectedVolume) {
    const volMatch = joined.match(/제\s*\d+\s*권\s*(?:제\s*)?\d+\s*호/);
    if (volMatch) {
      detectedVolume = volMatch[0]
        .replace(/\s+/g, " ")
        .replace(/제\s*(\d+)\s*권/, "제$1권");
    }
  }

  if (!detectedVolume) {
    const inlineIssueMatch = joined.match(
      /(?<![\d.-])(20\d{2}-\d{1,2})(?![-.\d])/
    );
    if (inlineIssueMatch) {
      detectedVolume = inlineIssueMatch[1];
    } else if (detectedDate) {
      detectedVolume = formatDefaultBulletinVolume(detectedDate);
    }
  }

  // 2. Parse Main Sunday Worship section ("주 일 대 예 배") first
  const mainWorship = parseMainSundayWorshipSection(deduped);

  let detectedScripture = mainWorship.scripture;
  let detectedSermonTitle = mainWorship.sermonTitle;
  let detectedPreacher = mainWorship.preacher;
  const worshipOrder = [...mainWorship.worshipOrder];

  // Fallbacks for non-table plain text / DOCX bulletins
  if (!detectedScripture) {
    for (const line of deduped) {
      const labeled = line.match(
        /(?:성경\s*본문|성경\s*봉독|말씀\s*본문|본\s*문)\s*[:：|-]\s*(.+)/
      );
      if (labeled && labeled[1].trim().length >= 3) {
        detectedScripture = normalizeBibleReference(
          labeled[1].trim().slice(0, 60)
        ).headerScripture;
        break;
      }
      const cit = line.match(FULL_BIBLE_CITATION_RE);
      if (cit) {
        detectedScripture = cit[1].trim();
        break;
      }
    }
  }

  if (!detectedSermonTitle) {
    for (const line of deduped) {
      const m = line.match(
        /^(?:[-•*]\s*)?(?:설\s*교\s*제\s*목|말\s*씀\s*제\s*목|제\s*목|설\s*교|말씀선포)\s*[:：|-]\s*(.+)/
      );
      if (m) {
        const cleaned = stripOuterQuotes(
          m[1]
            .replace(/\([^)]*목사[^)]*\)/g, "")
            .replace(/[-|/]\s*[가-힣]+\s*(?:담임)?목사.*$/, "")
        );
        if (cleaned.length >= 2) {
          detectedSermonTitle = cleaned.slice(0, 80);
          break;
        }
      }
    }
  }

  if (!detectedPreacher) {
    for (const line of deduped) {
      const labeledPreacher = line.match(
        /(?:설\s*교(?:\s*자)?|인\s*도)\s*[:：]\s*(.+)/
      );
      if (labeledPreacher) {
        const normalized = normalizePersonRoleString(labeledPreacher[1]);
        if (normalized) {
          detectedPreacher = normalized;
          break;
        }
      }
      const prefixPastor = line.match(
        /^(담임목사|원로목사|부목사|목사)\s+([가-힣](?:\s*[가-힣]){1,3})$/
      );
      if (prefixPastor) {
        const compactName = prefixPastor[2].replace(/\s+/g, "");
        if (!ROLE_ONLY_PREFIXES.has(compactName)) {
          detectedPreacher = `${compactName} ${prefixPastor[1]}`;
          break;
        }
      }
      const normalizedWhole = normalizePersonRoleString(line);
      if (
        normalizedWhole &&
        /(?:담임목사|목사|강도사|전도사)$/.test(normalizedWhole) &&
        normalizedWhole !== "담임목사"
      ) {
        detectedPreacher = normalizedWhole;
        break;
      }
    }
  }

  if (worshipOrder.length === 0) {
    for (const line of deduped) {
      if (FALLBACK_LITURGY_KEYWORD_RE.test(line) && line.length <= 90) {
        worshipOrder.push(line);
        if (worshipOrder.length >= 20) break;
      }
    }
  }

  // 3. Parse Sunday Afternoon Worship section ("주 일 오 후 예 배" / "오후예배")
  const afternoonWorship =
    parseAfternoonWorshipFromTables(tables) ??
    parseAfternoonWorshipFromLines(deduped);

  // 4. Extract Announcements ("교회 소식" / 광고 내용) and Celebrations ("축하합니다")
  const { announcements, celebrations } = extractAnnouncementsAndCelebrations(
    deduped,
    detectedDate
  );
  const fullContent =
    announcements !== null || celebrations.length > 0
      ? (announcements ?? "")
      : joined;

  const title = detectedDate
    ? formatBulletinDateTitle(detectedDate)
    : formatBulletinDateTitle(getKstDateString());

  return {
    format,
    title,
    date: detectedDate,
    volume: detectedVolume,
    sermonTitle: detectedSermonTitle,
    scripture: detectedScripture,
    preacher: detectedPreacher,
    worshipOrder,
    afternoonTime: afternoonWorship.afternoonTime,
    afternoonSermonTitle: afternoonWorship.afternoonSermonTitle,
    afternoonScripture: afternoonWorship.afternoonScripture,
    afternoonPreacher: afternoonWorship.afternoonPreacher,
    afternoonWorshipOrder: afternoonWorship.afternoonWorshipOrder,
    celebrations,
    fullContent,
    rawLineCount: deduped.length,
  };
}

export function parseBulletinFileBuffer(
  buf: Uint8Array,
  fileName: string
): ParsedBulletinDraft {
  const ext = fileName.toLowerCase().match(/\.[^.]+$/)?.[0] ?? "";

  if (startsWith(buf, ZIP_LOCAL_MAGIC)) {
    const { format, lines, tables } = extractTextFromZipContainer(buf, ext);
    return extractBulletinDraftFromLines(lines, fileName, format, tables);
  }

  if (startsWith(buf, OLE_MAGIC)) {
    const { lines, tables } = extractTextFromHwp5Ole(buf);
    return extractBulletinDraftFromLines(lines, fileName, "hwp", tables);
  }

  if (ext === ".txt") {
    const lines = decodePlainTextBuffer(buf);
    if (lines.length === 0) {
      throw new Error("빈 텍스트 파일입니다.");
    }
    return extractBulletinDraftFromLines(lines, fileName, "txt");
  }

  throw new Error(
    "자동 내용 추출은 한글 문서(.hwp, .hwpx), 워드(.docx), 텍스트(.txt) 파일을 지원합니다."
  );
}

export const parseBulletinFileBytes = parseBulletinFileBuffer;
