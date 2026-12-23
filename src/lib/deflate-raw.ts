/**
 * Pure TypeScript RFC 1951 (raw DEFLATE) decompressor.
 * Runs identically in modern browsers and Node.js without `node:zlib`,
 * allowing `.hwp`, `.hwpx`, and `.docx` bulletins of any size to be parsed
 * directly on the client without hitting Vercel's 4.5 MB request body ceiling.
 */

const FIXED_LIT_LEN_LENGTHS = (() => {
  const lengths = new Uint8Array(288);
  lengths.fill(8, 0, 144);
  lengths.fill(9, 144, 256);
  lengths.fill(7, 256, 280);
  lengths.fill(8, 280, 288);
  return lengths;
})();

const FIXED_DIST_LENGTHS = (() => {
  const lengths = new Uint8Array(32);
  lengths.fill(5);
  return lengths;
})();

const CODE_LENGTH_ORDER = [
  16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
] as const;

const LENGTH_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67,
  83, 99, 115, 131, 163, 195, 227, 258,
] as const;

const LENGTH_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5,
  5, 5, 0,
] as const;

const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513,
  769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
] as const;

const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11,
  11, 12, 12, 13, 13,
] as const;

interface HuffmanTable {
  readonly maxBits: number;
  readonly table: Int32Array;
}

function reverseBits(code: number, len: number): number {
  let rev = 0;
  let c = code;
  for (let i = 0; i < len; i += 1) {
    rev = (rev << 1) | (c & 1);
    c >>>= 1;
  }
  return rev;
}

function buildHuffmanTable(lengths: Uint8Array, numSymbols: number): HuffmanTable {
  let maxBits = 0;
  for (let i = 0; i < numSymbols; i += 1) {
    const len = lengths[i]!;
    if (len > maxBits) {
      maxBits = len;
    }
  }
  if (maxBits === 0) {
    const empty = new Int32Array(2);
    empty.fill(-1);
    return { maxBits: 1, table: empty };
  }
  if (maxBits > 15) {
    throw new Error("유효하지 않은 압축 허프만 코드 길이입니다.");
  }

  const blCount = new Uint16Array(maxBits + 1);
  for (let i = 0; i < numSymbols; i += 1) {
    const len = lengths[i]!;
    if (len > 0) {
      blCount[len]! += 1;
    }
  }

  const nextCode = new Uint16Array(maxBits + 1);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits += 1) {
    code = (code + blCount[bits - 1]!) << 1;
    nextCode[bits] = code;
  }

  const size = 1 << maxBits;
  const table = new Int32Array(size);
  table.fill(-1);

  for (let sym = 0; sym < numSymbols; sym += 1) {
    const len = lengths[sym]!;
    if (len === 0) continue;
    const canonical = nextCode[len]!;
    nextCode[len] = canonical + 1;
    const rev = reverseBits(canonical, len);
    const step = 1 << len;
    const packed = (sym << 5) | len;
    for (let idx = rev; idx < size; idx += step) {
      table[idx] = packed;
    }
  }

  return { maxBits, table };
}

const FIXED_LIT_LEN_TABLE = buildHuffmanTable(FIXED_LIT_LEN_LENGTHS, 288);
const FIXED_DIST_TABLE = buildHuffmanTable(FIXED_DIST_LENGTHS, 32);

export function inflateRawBytes(src: Uint8Array): Uint8Array {
  let bytePos = 0;
  let bitBuf = 0;
  let bitCount = 0;

  let out = new Uint8Array(Math.max(4096, Math.min(src.length * 4, 16 * 1024 * 1024)));
  let outPos = 0;

  function ensureCapacity(extra: number): void {
    const needed = outPos + extra;
    if (needed <= out.length) return;
    let nextCap = out.length * 2;
    while (nextCap < needed) {
      nextCap *= 2;
    }
    const grown = new Uint8Array(nextCap);
    grown.set(out.subarray(0, outPos));
    out = grown;
  }

  function ensureBits(n: number): void {
    while (bitCount < n) {
      if (bytePos >= src.length) {
        throw new Error("압축 스트림이 예상보다 일찍 끝났습니다.");
      }
      bitBuf |= src[bytePos]! << bitCount;
      bytePos += 1;
      bitCount += 8;
    }
  }

  function readBits(n: number): number {
    if (n === 0) return 0;
    ensureBits(n);
    const val = bitBuf & ((1 << n) - 1);
    bitBuf >>>= n;
    bitCount -= n;
    return val;
  }

  function decodeSymbol(huff: HuffmanTable): number {
    while (bitCount < huff.maxBits && bytePos < src.length) {
      bitBuf |= src[bytePos]! << bitCount;
      bytePos += 1;
      bitCount += 8;
    }
    const mask = (1 << huff.maxBits) - 1;
    const entry = huff.table[bitBuf & mask]!;
    if (entry < 0) {
      throw new Error("손상된 DEFLATE 허프만 심볼입니다.");
    }
    const len = entry & 31;
    if (bitCount < len) {
      throw new Error("압축 비트 스트림이 불완전합니다.");
    }
    bitBuf >>>= len;
    bitCount -= len;
    return entry >>> 5;
  }

  let isFinalBlock = false;
  while (!isFinalBlock) {
    isFinalBlock = readBits(1) === 1;
    const blockType = readBits(2);

    if (blockType === 0) {
      // Uncompressed block
      bitBuf = 0;
      bitCount = 0;
      if (bytePos + 4 > src.length) {
        throw new Error("비압축 DEFLATE 블록 헤더가 손상되었습니다.");
      }
      const len = src[bytePos]! | (src[bytePos + 1]! << 8);
      const nlen = src[bytePos + 2]! | (src[bytePos + 3]! << 8);
      bytePos += 4;
      if ((len ^ 0xffff) !== nlen) {
        throw new Error("비압축 DEFLATE 블록 길이 검증에 실패했습니다.");
      }
      if (bytePos + len > src.length) {
        throw new Error("비압축 DEFLATE 블록 데이터가 부족합니다.");
      }
      ensureCapacity(len);
      out.set(src.subarray(bytePos, bytePos + len), outPos);
      bytePos += len;
      outPos += len;
      continue;
    }

    let litLenTable: HuffmanTable;
    let distTable: HuffmanTable;

    if (blockType === 1) {
      litLenTable = FIXED_LIT_LEN_TABLE;
      distTable = FIXED_DIST_TABLE;
    } else if (blockType === 2) {
      const hlit = readBits(5) + 257;
      const hdist = readBits(5) + 1;
      const hclen = readBits(4) + 4;

      const codeLenLengths = new Uint8Array(19);
      for (let i = 0; i < hclen; i += 1) {
        codeLenLengths[CODE_LENGTH_ORDER[i]!] = readBits(3);
      }
      const codeLenTable = buildHuffmanTable(codeLenLengths, 19);

      const totalCodes = hlit + hdist;
      const allLengths = new Uint8Array(totalCodes);
      let idx = 0;
      let prevLen = 0;

      while (idx < totalCodes) {
        const sym = decodeSymbol(codeLenTable);
        if (sym <= 15) {
          allLengths[idx] = sym;
          prevLen = sym;
          idx += 1;
        } else if (sym === 16) {
          if (idx === 0) {
            throw new Error("잘못된 허프만 길이 반복 코드입니다.");
          }
          const repeat = 3 + readBits(2);
          if (idx + repeat > totalCodes) {
            throw new Error("허프만 코드 길이 테이블 범위를 초과했습니다.");
          }
          allLengths.fill(prevLen, idx, idx + repeat);
          idx += repeat;
        } else if (sym === 17) {
          const repeat = 3 + readBits(3);
          if (idx + repeat > totalCodes) {
            throw new Error("허프만 코드 길이 테이블 범위를 초과했습니다.");
          }
          allLengths.fill(0, idx, idx + repeat);
          prevLen = 0;
          idx += repeat;
        } else {
          const repeat = 11 + readBits(7);
          if (idx + repeat > totalCodes) {
            throw new Error("허프만 코드 길이 테이블 범위를 초과했습니다.");
          }
          allLengths.fill(0, idx, idx + repeat);
          prevLen = 0;
          idx += repeat;
        }
      }

      litLenTable = buildHuffmanTable(allLengths.subarray(0, hlit), hlit);
      distTable = buildHuffmanTable(
        allLengths.subarray(hlit, totalCodes),
        hdist
      );
    } else {
      throw new Error("지원되지 않는 DEFLATE 블록 유형(3)입니다.");
    }

    while (true) {
      const sym = decodeSymbol(litLenTable);
      if (sym < 256) {
        ensureCapacity(1);
        out[outPos] = sym;
        outPos += 1;
      } else if (sym === 256) {
        break;
      } else {
        const lenIdx = sym - 257;
        if (lenIdx >= LENGTH_BASE.length) {
          throw new Error("잘못된 DEFLATE 길이 심볼입니다.");
        }
        const length = LENGTH_BASE[lenIdx]! + readBits(LENGTH_EXTRA[lenIdx]!);
        const distSym = decodeSymbol(distTable);
        if (distSym >= DIST_BASE.length) {
          throw new Error("잘못된 DEFLATE 거리 심볼입니다.");
        }
        const distance = DIST_BASE[distSym]! + readBits(DIST_EXTRA[distSym]!);
        if (distance > outPos) {
          throw new Error("DEFLATE 참조 거리가 출력 버퍼 범위를 벗어났습니다.");
        }
        ensureCapacity(length);
        let srcIdx = outPos - distance;
        for (let k = 0; k < length; k += 1) {
          out[outPos] = out[srcIdx]!;
          outPos += 1;
          srcIdx += 1;
        }
      }
    }
  }

  return out.subarray(0, outPos);
}
