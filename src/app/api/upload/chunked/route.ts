import path from "node:path";
import { NextResponse } from "next/server";
import { resolvePublicCloudObjectUrl } from "@/lib/cloud-store";
import {
  ALLOWED_BUCKETS,
  CHUNKABLE_DOCUMENT_EXTENSIONS,
  resolveMimeType,
  sanitizeBaseName,
} from "@/lib/upload-validation";

export const dynamic = "force-dynamic";

function buildAttachmentDisposition(rawFileName: string, ext: string): string {
  const base = path.basename(rawFileName.trim()) || `document${ext}`;
  const ensuredName = base.toLowerCase().endsWith(ext) ? base : `${base}${ext}`;
  const stem = ensuredName.slice(0, Math.max(1, ensuredName.length - ext.length));
  const asciiFallback = `${sanitizeBaseName(stem)}${ext}`;
  const encodedUtf8 = encodeURIComponent(ensuredName).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`;
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const bucket = (url.searchParams.get("bucket") ?? "").trim();
  const rawParts = (url.searchParams.get("parts") ?? "").trim();
  const requestedName = (url.searchParams.get("name") ?? "").trim();

  if (!ALLOWED_BUCKETS.has(bucket) || !rawParts) {
    return NextResponse.json(
      { error: "유효하지 않은 파일 다운로드 요청입니다." },
      { status: 400 }
    );
  }

  const parts = rawParts
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);

  if (parts.length < 2 || parts.length > 6) {
    return NextResponse.json(
      { error: "분할 파일 조각 개수가 유효하지 않습니다." },
      { status: 400 }
    );
  }

  const firstMatch = /^([A-Za-z0-9._-]+)\.part0(\.[a-z0-9]+)$/i.exec(parts[0]!);
  if (!firstMatch) {
    return NextResponse.json(
      { error: "분할 파일 식별자 형식이 올바르지 않습니다." },
      { status: 400 }
    );
  }

  const basePrefix = firstMatch[1]!;
  const ext = firstMatch[2]!.toLowerCase();
  if (!CHUNKABLE_DOCUMENT_EXTENSIONS.has(ext)) {
    return NextResponse.json(
      { error: "허용되지 않는 문서 확장자입니다." },
      { status: 400 }
    );
  }

  const partUrls: string[] = [];
  for (let idx = 0; idx < parts.length; idx += 1) {
    const expectedPartName = `${basePrefix}.part${idx}${ext}`;
    if (parts[idx] !== expectedPartName) {
      return NextResponse.json(
        { error: "분할 파일 순서 또는 식별자가 일치하지 않습니다." },
        { status: 400 }
      );
    }
    const resolvedUrl = resolvePublicCloudObjectUrl({
      bucketFolder: bucket,
      storedName: expectedPartName,
    });
    if (!resolvedUrl) {
      return NextResponse.json(
        { error: "클라우드 스토리지가 설정되지 않았습니다." },
        { status: 503 }
      );
    }
    partUrls.push(resolvedUrl);
  }

  try {
    const firstRes = await fetch(partUrls[0]!, {
      signal: request.signal,
      cache: "no-store",
    });
    if (!firstRes.ok || !firstRes.body) {
      return NextResponse.json(
        { error: "요청한 원본 파일을 찾을 수 없습니다." },
        { status: firstRes.status === 404 ? 404 : 502 }
      );
    }

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          for (let idx = 0; idx < partUrls.length; idx += 1) {
            const upstream =
              idx === 0
                ? firstRes
                : await fetch(partUrls[idx]!, {
                    signal: request.signal,
                    cache: "no-store",
                  });

            if (!upstream.ok || !upstream.body) {
              throw new Error(`Part ${idx} upstream HTTP ${upstream.status}`);
            }

            const reader = upstream.body.getReader();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value && value.byteLength > 0) {
                controller.enqueue(value);
              }
            }
          }
          controller.close();
        } catch (streamErr: unknown) {
          console.error(
            "[upload/chunked] Stream interrupted while serving multi-part file:",
            streamErr
          );
          controller.error(streamErr);
        }
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": resolveMimeType(ext),
        "Content-Disposition": buildAttachmentDisposition(
          requestedName || `${basePrefix}${ext}`,
          ext
        ),
        "Cache-Control": "public, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error: unknown) {
    console.error("[upload/chunked] Failed to open chunked file:", error);
    return NextResponse.json(
      { error: "파일 다운로드 중 오류가 발생했습니다." },
      { status: 500 }
    );
  }
}
