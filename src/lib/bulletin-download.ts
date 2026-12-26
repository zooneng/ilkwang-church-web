import {
  getKstDateString,
  splitBulletinNewsAndSchedule,
} from "@/lib/format-utils";
import {
  buildZipArchive,
  sanitizeArchiveEntryName,
  type ZipEntryInput,
} from "@/lib/zip-archive";
import type { BulletinItem } from "@/types/site-content";

function inferExtensionFromUrlOrName(url: string, fallbackExt: string): string {
  try {
    const parsed = new URL(url, "https://ilkwang.org");
    const nameParam = parsed.searchParams.get("name");
    if (nameParam) {
      const nm = /(\.[a-zA-Z0-9]{2,5})$/.exec(nameParam.trim());
      if (nm) return nm[1]!.toLowerCase();
    }
    const partsParam = parsed.searchParams.get("parts");
    if (partsParam) {
      const firstPart = partsParam.split(",")[0]?.trim() ?? "";
      const pm = /(\.[a-zA-Z0-9]{2,5})$/.exec(firstPart);
      if (pm) return pm[1]!.toLowerCase();
    }
    const m = /(\.[a-zA-Z0-9]{2,5})$/.exec(parsed.pathname);
    if (m) return m[1]!.toLowerCase();
  } catch {
    // Ignore malformed URL and fall back
  }
  return fallbackExt;
}

function parseModifiedDate(isoDate: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!m) return new Date();
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 11, 0, 0);
}

export function formatBulletinAsText(
  bul: BulletinItem,
  churchName: string
): string {
  const split = splitBulletinNewsAndSchedule(bul.fullContent, bul.date);
  const churchNews = (bul.churchNews ?? split.churchNews).trim();
  const scheduleTitle = (
    bul.scheduleTitle ??
    split.scheduleTitle ??
    "교회 일정"
  ).trim();
  const churchSchedule = (bul.churchSchedule ?? split.churchSchedule).trim();
  const worshipOrder = (bul.worshipOrder ?? [])
    .map((line) => line.trim())
    .filter(Boolean);
  const afternoonWorshipOrder = (bul.afternoonWorshipOrder ?? [])
    .map((line) => line.trim())
    .filter(Boolean);
  const hasAfternoonSection = Boolean(
    afternoonWorshipOrder.length > 0 ||
      bul.afternoonSermonTitle?.trim() ||
      bul.afternoonScripture?.trim() ||
      bul.afternoonPreacher?.trim()
  );
  const celebrations = (bul.celebrations ?? [])
    .map((line) => line.trim())
    .filter(Boolean);

  const lines: string[] = [
    "============================================================",
    `${churchName} 주보 — ${bul.title}${bul.volume ? ` (${bul.volume})` : ""}`,
    "============================================================",
    `예배 일자: ${bul.date}`,
    `설교 제목: ${bul.sermonTitle}`,
    `성경 본문: ${bul.scripture}`,
  ];

  if (bul.preacher?.trim()) {
    lines.push(`설교자: ${bul.preacher.trim()}`);
  }

  if (worshipOrder.length > 0) {
    lines.push(
      "",
      hasAfternoonSection ? "[주일 대예배 순서]" : "[예배 순서]"
    );
    for (const row of worshipOrder) {
      lines.push(row);
    }
  }

  if (hasAfternoonSection) {
    lines.push(
      "",
      bul.afternoonTime?.trim()
        ? `[주일 오후 예배 — ${bul.afternoonTime.trim()}]`
        : "[주일 오후 예배]"
    );
    if (bul.afternoonSermonTitle?.trim()) {
      lines.push(`말씀 제목: ${bul.afternoonSermonTitle.trim()}`);
    }
    if (bul.afternoonScripture?.trim()) {
      lines.push(`성경 본문: ${bul.afternoonScripture.trim()}`);
    }
    if (bul.afternoonPreacher?.trim()) {
      lines.push(`설교자: ${bul.afternoonPreacher.trim()}`);
    }
    for (const row of afternoonWorshipOrder) {
      lines.push(row);
    }
  }

  if (churchNews) {
    lines.push("", "[교회 소식]", churchNews);
  }

  if (churchSchedule) {
    lines.push("", `[${scheduleTitle}]`, churchSchedule);
  }

  if (celebrations.length > 0) {
    lines.push("", "[축하합니다]");
    for (const row of celebrations) {
      lines.push(row);
    }
  }

  lines.push("");
  return lines.join("\r\n");
}

function encodeTextWithUtf8Bom(text: string): Uint8Array {
  const encoder = new TextEncoder();
  return encoder.encode(`\uFEFF${text}`);
}

async function fetchBinaryBytes(url: string): Promise<Uint8Array> {
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  const buf = await res.arrayBuffer();
  return new Uint8Array(buf);
}

function triggerBrowserBlobDownload(
  bytes: Uint8Array,
  fileName: string,
  mimeType: string
): void {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy], { type: mimeType });
  const objectUrl = URL.createObjectURL(blob);

  const anchor = document.createElement("a");
  anchor.href = objectUrl;
  anchor.download = sanitizeArchiveEntryName(fileName);
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();

  window.setTimeout(() => {
    URL.revokeObjectURL(objectUrl);
  }, 3000);
}

export async function downloadSelectedBulletins(params: {
  readonly bulletins: readonly BulletinItem[];
  readonly churchName: string;
  readonly onProgress?: (current: number, total: number) => void;
}): Promise<{
  readonly downloadedBulletinCount: number;
  readonly exportedFileCount: number;
  readonly fallbackTextCount: number;
  readonly isZip: boolean;
}> {
  const sorted = [...params.bulletins].sort((a, b) =>
    b.date.localeCompare(a.date)
  );
  const entries: ZipEntryInput[] = [];
  let fallbackTextCount = 0;

  for (let i = 0; i < sorted.length; i += 1) {
    const bul = sorted[i]!;
    params.onProgress?.(i + 1, sorted.length);
    const modifiedAt = parseModifiedDate(bul.date);
    const datePrefix = bul.date?.trim() ? `${bul.date.trim()}_` : "";
    const cleanTitle = sanitizeArchiveEntryName(bul.title || "교회주보");

    if (bul.fileUrl?.trim()) {
      try {
        const rawBytes = await fetchBinaryBytes(bul.fileUrl.trim());
        const ext = inferExtensionFromUrlOrName(
          bul.fileName || bul.fileUrl,
          ".hwp"
        );
        const rawProvidedName = bul.fileName?.trim()
          ? sanitizeArchiveEntryName(bul.fileName.trim())
          : `${cleanTitle}${ext}`;
        const finalName = rawProvidedName.startsWith(bul.date)
          ? rawProvidedName
          : `${datePrefix}${rawProvidedName}`;
        entries.push({
          fileName: finalName,
          data: rawBytes,
          modifiedAt,
        });
        continue;
      } catch {
        fallbackTextCount += 1;
      }
    } else if (bul.imageUrls && bul.imageUrls.length > 0) {
      let fetchedAnyImage = false;
      for (let imgIdx = 0; imgIdx < bul.imageUrls.length; imgIdx += 1) {
        const imgUrl = bul.imageUrls[imgIdx]?.trim();
        if (!imgUrl) continue;
        try {
          const imgBytes = await fetchBinaryBytes(imgUrl);
          const ext = inferExtensionFromUrlOrName(imgUrl, ".jpg");
          const pageSuffix =
            bul.imageUrls.length > 1 ? `_${imgIdx + 1}면` : "";
          entries.push({
            fileName: `${datePrefix}${cleanTitle}${pageSuffix}${ext}`,
            data: imgBytes,
            modifiedAt,
          });
          fetchedAnyImage = true;
        } catch {
          // Try remaining pages or fall back to text below
        }
      }
      if (fetchedAnyImage) {
        continue;
      }
      fallbackTextCount += 1;
    }

    const textData = encodeTextWithUtf8Bom(
      formatBulletinAsText(bul, params.churchName)
    );
    entries.push({
      fileName: `${datePrefix}${cleanTitle}.txt`,
      data: textData,
      modifiedAt,
    });
  }

  if (entries.length === 1 && sorted.length === 1) {
    const single = entries[0]!;
    const lower = single.fileName.toLowerCase();
    const mime = lower.endsWith(".txt")
      ? "text/plain;charset=utf-8"
      : lower.endsWith(".pdf")
        ? "application/pdf"
        : lower.endsWith(".jpg") || lower.endsWith(".jpeg")
          ? "image/jpeg"
          : lower.endsWith(".png")
            ? "image/png"
            : "application/octet-stream";
    triggerBrowserBlobDownload(single.data, single.fileName, mime);
    return {
      downloadedBulletinCount: 1,
      exportedFileCount: 1,
      fallbackTextCount,
      isZip: false,
    };
  }

  const zipBytes = buildZipArchive(entries);
  const todayIso = getKstDateString();
  const zipFileName = `${params.churchName}-주보모음-${todayIso}-${sorted.length}호.zip`;
  triggerBrowserBlobDownload(zipBytes, zipFileName, "application/zip");

  return {
    downloadedBulletinCount: sorted.length,
    exportedFileCount: entries.length,
    fallbackTextCount,
    isZip: true,
  };
}
