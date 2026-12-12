import {
  areChurchEventTitlesEquivalent,
  canonicalizeChurchEventTitle,
  findMatchingRegisteredEvent,
} from "@/lib/event-dedup";
import {
  parseStructuredChurchNewsItems,
  splitBulletinNewsAndSchedule,
} from "@/lib/format-utils";
import { addDaysToIsoDate, isPopupCurrentlyLive } from "@/lib/popup-utils";
import { isLikelyQuarterlyEventTitle } from "@/lib/quarterly-events";
import type {
  BulletinItem,
  PopupItem,
  SiteContent,
} from "@/types/site-content";

export interface ProposedBulletinEvent {
  readonly key: string;
  readonly checked: boolean;
  readonly quarterlyRepeat: boolean;
  readonly alreadyExists: boolean;
  readonly matchedExistingTitle?: string;
  readonly isPast: boolean;
  readonly date: string;
  readonly title: string;
  readonly timeText: string;
  readonly location: string;
  readonly description: string;
  readonly sourceText: string;
}

export interface ProposedBulletinPopup {
  readonly key: string;
  readonly checked: boolean;
  readonly alreadyExists: boolean;
  readonly isPast: boolean;
  readonly title: string;
  readonly content: string;
  readonly startDate: string;
  readonly endDate: string;
  readonly linkUrl: string;
  readonly linkLabel: string;
  readonly imageUrl?: string;
  readonly sourceText: string;
}

export interface ProposedBulletinBanner {
  readonly key: string;
  readonly checked: boolean;
  readonly alreadyExists: boolean;
  readonly text: string;
  readonly sourceText: string;
}

export interface BulletinSyncPlan {
  readonly bulletinId: string;
  readonly bulletinDate: string;
  readonly bulletinTitle: string;
  readonly bulletinVolume: string;
  readonly events: readonly ProposedBulletinEvent[];
  readonly popups: readonly ProposedBulletinPopup[];
  readonly banners: readonly ProposedBulletinBanner[];
}

interface RawScheduleEntry {
  readonly date: string;
  readonly title: string;
  readonly spanLabel?: string;
  readonly sourceText: string;
}

interface RawNewsEntry {
  readonly date: string;
  readonly topic: string;
  readonly body: string;
  readonly timeText?: string;
  readonly location?: string;
  readonly speakerLabel?: string;
  readonly canStandAloneAsEvent: boolean;
  readonly summaryDetail: string;
  readonly sourceText: string;
}

interface MergedCandidate {
  readonly date: string;
  readonly title: string;
  readonly timeText: string;
  readonly location: string;
  readonly description: string;
  readonly speakerLabel?: string;
  readonly fromSchedule: boolean;
  readonly hasNewsDetail: boolean;
  readonly isSecularNote: boolean;
  readonly sourceText: string;
}

function validCalendarIso(year: number, month: number, day: number): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function resolveMonthDayToIso(
  month: number,
  day: number,
  bulletinIsoDate: string
): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(bulletinIsoDate.trim());
  const baseYear = match ? Number(match[1]) : new Date().getFullYear();
  const baseMonth = match ? Number(match[2]) : 1;

  let resolvedYear = baseYear;
  if (baseMonth >= 10 && month <= 3) {
    resolvedYear = baseYear + 1;
  } else if (baseMonth === 1 && month === 12) {
    resolvedYear = baseYear - 1;
  }

  return validCalendarIso(resolvedYear, month, day);
}

function diffDaysBetweenIso(fromIso: string, toIso: string): number {
  const a = /^(\d{4})-(\d{2})-(\d{2})$/.exec(fromIso);
  const b = /^(\d{4})-(\d{2})-(\d{2})$/.exec(toIso);
  if (!a || !b) return 999;
  const utcA = Date.UTC(Number(a[1]), Number(a[2]) - 1, Number(a[3]));
  const utcB = Date.UTC(Number(b[1]), Number(b[2]) - 1, Number(b[3]));
  return Math.round((utcB - utcA) / 86_400_000);
}

function formatKoreanReadableDate(isoDate: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!match) return isoDate;
  return `${Number(match[2])}월 ${Number(match[3])}일`;
}

function normalizeCompareToken(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\([^)]*\)/g, "")
    .replace(/안내$/u, "")
    .replace(/[^가-힣a-z0-9]/gu, "");
}

function titlesOverlap(a: string, b: string): boolean {
  return areChurchEventTitlesEquivalent(a, b, true);
}

const STANDALONE_SPECIAL_EVENT_NEWS_RE =
  /(?:말씀축제|사경회|부흥회|초청예배|초청주일|특별새벽|특새|수련회|성경학교|찬양대회|찬양제|퀴즈대회|발표회|제직회|공동의회|성탄축하|송구영신|성례주일|성찬식|연합예배)/u;

const NON_EVENT_ROUTINE_TOPIC_RE =
  /^(?:예배|오전예배|오후예배|낮예배|설교|기도|교제|담임목사|교역자|안내|광고|봉사|섬김|헌금)$/u;

const STANDING_ROUTINE_SCHEDULE_RE =
  /^(?:주일오전예배|주일오후예배|주일예배|수요기도회|수요예배|금요기도회|새벽기도회?)(?:\s*[:：]|$)/u;

const ROUTINE_OR_PERSONAL_NEWS_RE =
  /(?:기도\s*1\s*\.\s*2\s*\.\s*20|월\s*[-~]\s*금\s*새벽|처음\s*(?:오신|나오신)|새로\s*나오신|진심으로\s*환영합니다|일광가족카드|등록카드|자동으로\s*분리\s*입력|관리자\s*모드|달력이?\s*준비|교회\s*요람|교적\s*(?:데이터|갱신)|개인\s*사진|기부금\s*영수증|연말정산|식당\s*봉사|교회\s*청소|중식\s*제공|주차\s*안내|준비위원\s*모임|준비\s*모임|위원\s*모임|임원\s*모임|교사\s*모임|결혼식|장례|별세|소천|입원|퇴원|출산|개업)/u;

const PAST_REPORT_NEWS_RE =
  /(?:은혜\s*가운데\s*마쳤|잘\s*마쳤습니다|마쳤습니다|다녀왔습니다|드렸습니다)/u;

const SECULAR_CALENDAR_NOTE_RE = /(?:대학수학능력시험|수능일?)/u;

function inferDefaultTimeFromTitle(title: string, spanLabel?: string): string {
  if (spanLabel) {
    return spanLabel;
  }
  if (/송구영신/u.test(title)) {
    return "밤 11:00";
  }
  if (/수요/u.test(title)) {
    return "수요일 저녁 7:30";
  }
  if (/금요/u.test(title)) {
    return "금요일 저녁 8:00";
  }
  if (/새벽/u.test(title)) {
    return "새벽 5:00";
  }
  if (
    /(?:발표회|찬양대회|찬양제|퀴즈대회|오후|특강|간증|사역보고|제직회|공동의회)/u.test(
      title
    )
  ) {
    return "주일 오후 1:30";
  }
  if (/(?:성탄축하예배|성탄예배|성탄절\s*예배)/u.test(title)) {
    return "오전 11:00";
  }
  if (SECULAR_CALENDAR_NOTE_RE.test(title)) {
    return "전일 중보기도";
  }
  return "오전 9:30, 오전 11:00";
}

function inferLocationFromText(text: string): string {
  if (/서울여자대학교/u.test(text)) return "서울여자대학교";
  if (/일광학사관|학사관/u.test(text)) return "일광학사관";
  if (/교육관/u.test(text)) return "일광교회 교육관";
  if (/비전홀/u.test(text)) return "일광교회 비전홀";
  if (/기도실/u.test(text)) return "일광교회 기도실";
  return "일광교회 본당";
}

function parseScheduleEntries(
  rawSchedule: string,
  bulletinIsoDate: string
): readonly RawScheduleEntry[] {
  if (!rawSchedule.trim()) return [];
  const results: RawScheduleEntry[] = [];

  for (const rawLine of rawSchedule.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || /^\[.+\]$/.test(trimmed)) continue;

    const stripped = trimmed.replace(/^[•·\u25aa▣∎\-*]+\s*/u, "").trim();
    if (!stripped || STANDING_ROUTINE_SCHEDULE_RE.test(stripped)) {
      continue;
    }

    // Pattern 1: "11월 29일: 선교 특강" or "1월 23-24, 30-31일: 유초등, 중고등부 수련회"
    const korMatch =
      /^(\d{1,2})\s*월\s*(\d{1,2})\s*일?(?:\s*\([^)]{1,4}\))?(?:\s*[~–-]\s*((?:\d{1,2}\s*월\s*)?\d{1,2}\s*일?(?:\s*\([^)]{1,4}\))?(?:\s*,\s*[^:：]{1,20})?))?(?:\s*[:：]\s*|\s+-\s+|\s+)(.+)$/u.exec(
        stripped
      );
    if (korMatch) {
      const month = Number(korMatch[1]);
      const day = Number(korMatch[2]);
      const spanTail = korMatch[3]?.trim();
      const eventTitle = korMatch[4]?.trim() ?? "";
      const dateIso = resolveMonthDayToIso(month, day, bulletinIsoDate);
      if (dateIso && eventTitle && !STANDING_ROUTINE_SCHEDULE_RE.test(eventTitle)) {
        const spanLabel = spanTail
          ? `${month}월 ${day}일 ~ ${spanTail.replace(/\s+/g, " ")}`
          : undefined;
        results.push({
          date: dateIso,
          title: eventTitle,
          spanLabel,
          sourceText: stripped,
        });
      }
      continue;
    }

    // Pattern 2: "12/25: 성탄축하예배" or "12.25: 성탄축하예배"
    const numMatch =
      /^(\d{1,2})\s*[/.]\s*(\d{1,2})(?:\s*\([^)]{1,4}\))?(?:\s*[~–-]\s*((?:\d{1,2}\s*[/.]\s*)?\d{1,2}(?:\s*\([^)]{1,4}\))?))?\s*[:：-]\s*(.+)$/u.exec(
        stripped
      );
    if (numMatch) {
      const month = Number(numMatch[1]);
      const day = Number(numMatch[2]);
      const spanTail = numMatch[3]?.trim();
      const eventTitle = numMatch[4]?.trim() ?? "";
      const dateIso = resolveMonthDayToIso(month, day, bulletinIsoDate);
      if (dateIso && eventTitle && !STANDING_ROUTINE_SCHEDULE_RE.test(eventTitle)) {
        const spanLabel = spanTail ? `${month}/${day} ~ ${spanTail}` : undefined;
        results.push({
          date: dateIso,
          title: eventTitle,
          spanLabel,
          sourceText: stripped,
        });
      }
    }
  }

  return results;
}

interface GroupedNewsInput {
  readonly topic: string;
  readonly bodyLines: readonly string[];
  readonly sourceText: string;
}

function groupStructuredNewsItems(rawNews: string): readonly GroupedNewsInput[] {
  if (!rawNews.trim()) return [];
  const filteredLines = rawNews
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !/^\[.+\]$/u.test(l));

  const structured = parseStructuredChurchNewsItems(filteredLines);
  const results: GroupedNewsInput[] = [];

  for (const item of structured) {
    if (item.topic) {
      results.push({
        topic: item.topic,
        bodyLines: item.bodyLines,
        sourceText:
          item.bodyLines.length > 0
            ? `${item.topic}: ${item.bodyLines.join(" ")}`
            : item.topic,
      });
      continue;
    }

    if (item.heading) {
      const stripped = item.heading.replace(/^\d{1,2}[.)]\s*/u, "").trim();
      const colonMatch = /^([^:：]{1,22}?)\s*[:：]\s*(.+)$/u.exec(stripped);
      if (colonMatch) {
        const bodyLines = [colonMatch[2]!.trim(), ...item.bodyLines].filter(
          Boolean
        );
        results.push({
          topic: colonMatch[1]!.trim(),
          bodyLines,
          sourceText: `${colonMatch[1]!.trim()}: ${bodyLines.join(" ")}`,
        });
      } else {
        const bodyLines = [stripped, ...item.bodyLines].filter(Boolean);
        results.push({
          topic: "",
          bodyLines,
          sourceText: bodyLines.join(" "),
        });
      }
      continue;
    }

    const strippedBodies = item.bodyLines
      .map((l) => l.replace(/^[•·\u25aa-]\s*/u, "").trim())
      .filter(Boolean);
    if (strippedBodies.length > 0) {
      const firstColon = /^([^:：]{1,22}?)\s*[:：]\s*(.+)$/u.exec(
        strippedBodies[0]!
      );
      if (firstColon) {
        const bodyLines = [
          firstColon[2]!.trim(),
          ...strippedBodies.slice(1),
        ].filter(Boolean);
        results.push({
          topic: firstColon[1]!.trim(),
          bodyLines,
          sourceText: `${firstColon[1]!.trim()}: ${bodyLines.join(" ")}`,
        });
      } else {
        results.push({
          topic: "",
          bodyLines: strippedBodies,
          sourceText: strippedBodies.join(" "),
        });
      }
    }
  }

  return results;
}

function extractTimeFromNewsText(topic: string, body: string): string | undefined {
  const combined = `${topic} ${body}`;

  const jointMatch =
    /(1\s*,\s*2부\s*합동)(?:으로)?\s*(?:오전\s*)?(\d{1,2})\s*시(?:\s*(\d{1,2})\s*분)?/u.exec(
      combined
    );
  if (jointMatch) {
    const hh = jointMatch[2];
    const mm = jointMatch[3] ? jointMatch[3].padStart(2, "0") : "00";
    return `오전 ${hh}:${mm} (1, 2부 합동)`;
  }

  const periodMatch =
    /(오전|오후|저녁|밤|새벽)\s*(\d{1,2})\s*시(?:\s*(\d{1,2})\s*분)?/u.exec(
      combined
    );
  if (periodMatch) {
    const period = periodMatch[1];
    const hh = periodMatch[2];
    const mm = periodMatch[3] ? periodMatch[3].padStart(2, "0") : "00";
    return `${period} ${hh}:${mm}`;
  }

  const plainHourMatch =
    /(?<![0-9.])(\d{1,2})\s*시(?:\s*(\d{1,2})\s*분)?\s*(?:에\s*드립니다|예배|시작)/u.exec(
      combined
    );
  if (plainHourMatch) {
    const hhNum = Number(plainHourMatch[1]);
    const mm = plainHourMatch[2] ? plainHourMatch[2].padStart(2, "0") : "00";
    const period = hhNum >= 7 && hhNum <= 11 ? "오전" : "오후";
    return `${period} ${hhNum}:${mm}`;
  }

  if (/낮\s*[,·및]\s*오후\s*예배/u.test(combined)) {
    return "낮예배, 오후 1:30";
  }

  if (
    topic.replace(/\s+/g, "") === "오후예배" ||
    /오후\s*예배/u.test(combined)
  ) {
    return "주일 오후 1:30";
  }

  return undefined;
}

function extractSpeakerFromNewsText(body: string): string | undefined {
  const explicitWithRole =
    /(?:강사|설교(?:\s*자)?)\s*[:：]\s*([가-힣]{2,4}?)\s*(목사|선교사|강도사|전도사|장로|교수|박사)(?:\s*\(([^)]+)\))?/u.exec(
      body
    );
  if (explicitWithRole) {
    const name = explicitWithRole[1];
    const role = explicitWithRole[2];
    const affil = explicitWithRole[3] ? ` (${explicitWithRole[3].trim()})` : "";
    return `${name} ${role}${affil}`.trim();
  }

  const explicitPlain =
    /(?:강사|설교(?:\s*자)?)\s*[:：]\s*([가-힣]{2,6})(?:\s*\(([^)]+)\))?/u.exec(
      body
    );
  if (explicitPlain) {
    const name = explicitPlain[1];
    const affil = explicitPlain[2] ? ` (${explicitPlain[2].trim()})` : "";
    return `${name}${affil}`.trim();
  }

  const honorificMatch =
    /([가-힣]{2,4}?)\s*(목사|선교사|강도사|전도사|장로|교수)(?:\s*\(([^)]+)\))?(?:님)?(?:께서|의\s*사역보고|의\s*특강|초청)/u.exec(
      body
    );
  if (honorificMatch) {
    const name = honorificMatch[1];
    const role = honorificMatch[2];
    const affil = honorificMatch[3] ? ` (${honorificMatch[3].trim()})` : "";
    return `${name} ${role}${affil}`.trim();
  }

  return undefined;
}

function resolveNewsChunkDate(
  text: string,
  topic: string,
  bulletinIsoDate: string
): string | null {
  const korDateMatch = /(\d{1,2})\s*월\s*(\d{1,2})\s*일/u.exec(text);
  if (korDateMatch) {
    return resolveMonthDayToIso(
      Number(korDateMatch[1]),
      Number(korDateMatch[2]),
      bulletinIsoDate
    );
  }

  const nextWeekWithDay =
    /다음\s*주(?:일)?\s*\(\s*(\d{1,2})\s*일?\s*\)/u.exec(text);
  if (nextWeekWithDay) {
    const plusSeven = addDaysToIsoDate(bulletinIsoDate, 7);
    const baseParts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(plusSeven);
    if (baseParts) {
      const exactInSameMonth = validCalendarIso(
        Number(baseParts[1]),
        Number(baseParts[2]),
        Number(nextWeekWithDay[1])
      );
      if (exactInSameMonth) {
        return exactInSameMonth;
      }
    }
    return plusSeven;
  }

  if (/다음\s*주(?:일)?/u.test(text)) {
    return addDaysToIsoDate(bulletinIsoDate, 7);
  }

  if (
    /오늘|이번\s*주일/u.test(text) ||
    topic.replace(/\s+/g, "") === "오후예배"
  ) {
    return bulletinIsoDate;
  }

  return null;
}

function parseNewsEntries(
  rawNews: string,
  bulletinIsoDate: string
): readonly RawNewsEntry[] {
  const grouped = groupStructuredNewsItems(rawNews);
  const results: RawNewsEntry[] = [];

  for (const item of grouped) {
    const fullJoined = `${item.topic} ${item.bodyLines.join(" ")}`.trim();
    if (
      ROUTINE_OR_PERSONAL_NEWS_RE.test(item.topic) ||
      ROUTINE_OR_PERSONAL_NEWS_RE.test(fullJoined)
    ) {
      continue;
    }
    if (
      PAST_REPORT_NEWS_RE.test(fullJoined) &&
      !/\d{1,2}\s*월\s*\d{1,2}\s*일/u.test(fullJoined)
    ) {
      continue;
    }

    // Split multi-line items only when individual lines specify distinct dates (e.g. Dec 20 on line 1, Dec 25 on line 2)
    const datedLineGroups: { dateIso: string | null; lines: string[] }[] = [];
    for (const line of item.bodyLines) {
      const lineDate = resolveNewsChunkDate(line, "", bulletinIsoDate);
      if (
        datedLineGroups.length === 0 ||
        (lineDate !== null &&
          datedLineGroups[datedLineGroups.length - 1]!.dateIso !== null &&
          datedLineGroups[datedLineGroups.length - 1]!.dateIso !== lineDate)
      ) {
        datedLineGroups.push({ dateIso: lineDate, lines: [line] });
      } else {
        const currentGroup = datedLineGroups[datedLineGroups.length - 1]!;
        currentGroup.lines.push(line);
        if (currentGroup.dateIso === null && lineDate !== null) {
          currentGroup.dateIso = lineDate;
        }
      }
    }

    const subChunks =
      datedLineGroups.length > 0
        ? datedLineGroups
        : [{ dateIso: null, lines: [] as string[] }];

    for (const chunk of subChunks) {
      const body = chunk.lines.join(" ").trim();
      const dateIso =
        chunk.dateIso ??
        resolveNewsChunkDate(`${item.topic} ${body}`, item.topic, bulletinIsoDate);
      if (!dateIso) {
        continue;
      }

      const timeText = extractTimeFromNewsText(item.topic, body);
      const speakerLabel = extractSpeakerFromNewsText(body);
      const location =
        /서울여자대학교|학사관|교육관|비전홀|기도실|본당/u.test(body)
          ? inferLocationFromText(body)
          : undefined;

      let cleanTopic = item.topic;
      if (!cleanTopic || cleanTopic.replace(/\s+/g, "") === "오후예배") {
        if (/사역보고/u.test(body)) {
          cleanTopic = "오후예배 선교 사역보고";
        } else if (/선교사/u.test(body)) {
          cleanTopic = "오후예배 선교 말씀";
        } else {
          cleanTopic = item.topic || "주일 특별 안내";
        }
      }

      const cleanedBody = body
        .replace(/^\d{1,2}\s*월\s*\d{1,2}\s*일(?:\([^)]*\))?\s*[,，]?\s*/u, "")
        .replace(/\s+/g, " ")
        .trim();

      const compactOriginalTopic = item.topic.replace(/\s+/g, "");
      const canStandAloneAsEvent =
        !NON_EVENT_ROUTINE_TOPIC_RE.test(compactOriginalTopic) &&
        STANDALONE_SPECIAL_EVENT_NEWS_RE.test(`${item.topic} ${body}`);

      results.push({
        date: dateIso,
        topic: cleanTopic,
        body: cleanedBody,
        timeText,
        location,
        speakerLabel,
        canStandAloneAsEvent,
        summaryDetail: speakerLabel ? `강사: ${speakerLabel}` : cleanedBody,
        sourceText: item.topic ? `${item.topic}: ${cleanedBody}` : cleanedBody,
      });
    }
  }

  return results;
}

const BROAD_SEASON_TOPIC_RE =
  /^(?:주일\s*특별\s*안내|성탄절|부활절|추수감사절|감사절|맥추감사절|고난주간|신년|송년)$/u;

function shouldAppendNewsTopicToScheduleTitle(
  scheduleTitle: string,
  newsTopic: string
): boolean {
  const trimmedTopic = newsTopic.trim();
  if (!trimmedTopic) return false;
  if (trimmedTopic.startsWith("오후예배")) return false;
  if (BROAD_SEASON_TOPIC_RE.test(trimmedTopic)) return false;
  if (titlesOverlap(scheduleTitle, trimmedTopic)) return false;

  const compactSched = scheduleTitle.replace(/\s+/g, "");
  const compactTopic = trimmedTopic.replace(/\s+/g, "");
  const strippedTopicSeason = compactTopic.replace(/(?:절|주일|예배)$/u, "");
  if (
    strippedTopicSeason.length >= 2 &&
    compactSched.includes(strippedTopicSeason)
  ) {
    return false;
  }

  return true;
}

function mergeScheduleAndNews(
  scheduleEntries: readonly RawScheduleEntry[],
  newsEntries: readonly RawNewsEntry[]
): readonly MergedCandidate[] {
  const consumedNewsIndexes = new Set<number>();
  const merged: MergedCandidate[] = [];

  for (const sched of scheduleEntries) {
    const matchingNewsIdx = newsEntries.findIndex(
      (n, idx) => !consumedNewsIndexes.has(idx) && n.date === sched.date
    );
    const matchedNews =
      matchingNewsIdx >= 0 ? newsEntries[matchingNewsIdx] : undefined;
    if (matchingNewsIdx >= 0) {
      consumedNewsIndexes.add(matchingNewsIdx);
    }

    let mergedTitle = sched.title;
    if (
      matchedNews &&
      shouldAppendNewsTopicToScheduleTitle(sched.title, matchedNews.topic)
    ) {
      mergedTitle = `${sched.title} (${matchedNews.topic})`;
    }

    const timeText =
      matchedNews?.timeText ??
      inferDefaultTimeFromTitle(mergedTitle, sched.spanLabel);
    const location =
      matchedNews?.location ??
      inferLocationFromText(`${mergedTitle} ${matchedNews?.body ?? ""}`);

    const descriptionParts: string[] = [];
    if (matchedNews?.speakerLabel) {
      descriptionParts.push(`강사: ${matchedNews.speakerLabel}`);
    } else if (matchedNews?.body) {
      descriptionParts.push(matchedNews.body);
    }

    merged.push({
      date: sched.date,
      title: mergedTitle,
      timeText,
      location,
      description: descriptionParts.join(", "),
      speakerLabel: matchedNews?.speakerLabel,
      fromSchedule: true,
      hasNewsDetail: Boolean(matchedNews),
      isSecularNote: SECULAR_CALENDAR_NOTE_RE.test(mergedTitle),
      sourceText: matchedNews
        ? `${sched.sourceText} / ${matchedNews.sourceText}`
        : sched.sourceText,
    });
  }

  newsEntries.forEach((news, idx) => {
    if (consumedNewsIndexes.has(idx)) return;
    if (!news.canStandAloneAsEvent) return;
    merged.push({
      date: news.date,
      title: news.topic,
      timeText: news.timeText ?? inferDefaultTimeFromTitle(news.topic),
      location: news.location ?? inferLocationFromText(news.body),
      description: news.speakerLabel ? `강사: ${news.speakerLabel}` : news.body,
      speakerLabel: news.speakerLabel,
      fromSchedule: false,
      hasNewsDetail: true,
      isSecularNote: SECULAR_CALENDAR_NOTE_RE.test(news.topic),
      sourceText: news.sourceText,
    });
  });

  return merged.sort((a, b) => a.date.localeCompare(b.date));
}

function extractExplicitDatesFromText(
  text: string,
  bulletinIsoDate: string
): readonly string[] {
  const found = new Set<string>();

  for (const m of text.matchAll(
    /(20\d{2})\s*[-./년]\s*(\d{1,2})\s*[-./월]\s*(\d{1,2})\s*일?/gu
  )) {
    const iso = validCalendarIso(Number(m[1]), Number(m[2]), Number(m[3]));
    if (iso) found.add(iso);
  }

  for (const m of text.matchAll(/(?<!\d\s*년\s*)(\d{1,2})\s*월\s*(\d{1,2})\s*일/gu)) {
    const iso = resolveMonthDayToIso(
      Number(m[1]),
      Number(m[2]),
      bulletinIsoDate
    );
    if (iso) found.add(iso);
  }

  for (const m of text.matchAll(/(?<![0-9.])(\d{1,2})\s*\/\s*(\d{1,2})(?![0-9])/gu)) {
    const month = Number(m[1]);
    const day = Number(m[2]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      const iso = resolveMonthDayToIso(month, day, bulletinIsoDate);
      if (iso) found.add(iso);
    }
  }

  return [...found];
}

function extractPrimarySpeakerName(speakerLabel?: string): string | null {
  if (!speakerLabel) return null;
  const m = /^([가-힣]{2,4})/u.exec(speakerLabel.trim());
  return m ? m[1]! : null;
}

function isPopupAlreadyRegistered(
  popupTitle: string,
  cand: MergedCandidate,
  existingPopups: readonly PopupItem[],
  bulletinIsoDate: string
): boolean {
  const speakerName = extractPrimarySpeakerName(cand.speakerLabel);

  return existingPopups.some((p) => {
    const combinedPopupText = `${p.title} ${p.content}`.trim();
    const explicitDates = extractExplicitDatesFromText(
      combinedPopupText,
      bulletinIsoDate
    );
    const endDateIso =
      p.endDate && /^\d{4}-\d{2}-\d{2}$/.test(p.endDate.trim())
        ? p.endDate.trim()
        : null;

    const endDateMatches = endDateIso === cand.date;
    const contentDateMatches = explicitDates.includes(cand.date);
    const hasConflictingDate =
      explicitDates.length > 0 &&
      !contentDateMatches &&
      !endDateMatches &&
      explicitDates.every((d) => Math.abs(diffDaysBetweenIso(d, cand.date)) > 3);

    if (hasConflictingDate) {
      return false;
    }

    const sameDateContext =
      endDateMatches || contentDateMatches || explicitDates.length === 0;

    if (
      areChurchEventTitlesEquivalent(p.title, popupTitle, sameDateContext) ||
      areChurchEventTitlesEquivalent(p.title, cand.title, sameDateContext)
    ) {
      return true;
    }

    if (endDateMatches || contentDateMatches) {
      if (
        areChurchEventTitlesEquivalent(combinedPopupText, cand.title, true)
      ) {
        return true;
      }
      if (speakerName && combinedPopupText.includes(speakerName)) {
        return true;
      }
      if (
        p.isActive &&
        endDateMatches &&
        Boolean(p.imageUrl?.trim()) &&
        !p.title.trim() &&
        !p.content.trim()
      ) {
        return true;
      }
    }

    return false;
  });
}

function extractBannerHeadline(line: string): string {
  const head = line.split(/\s*[—–]\s*|\s+-\s+/u)[0] ?? line;
  return head
    .replace(/^\d{1,2}\s*월\s*\d{1,2}\s*일?(?:\([^)]*\))?\s*/u, "")
    .replace(/^\d{1,2}\s*\/\s*\d{1,2}(?:\([^)]*\))?\s*/u, "")
    .trim();
}

function isBannerAlreadyRegistered(
  bannerText: string,
  cand: MergedCandidate,
  existingBanners: readonly string[],
  bulletinIsoDate: string
): boolean {
  const normText = normalizeCompareToken(bannerText);
  const canonTitle = canonicalizeChurchEventTitle(cand.title);
  const speakerName = extractPrimarySpeakerName(cand.speakerLabel);

  return existingBanners.some((line) => {
    const trimmedLine = line.trim();
    if (!trimmedLine) return false;

    const normExisting = normalizeCompareToken(trimmedLine);
    if (!normExisting) return false;
    if (normExisting === normText) return true;

    const lineDates = extractExplicitDatesFromText(
      trimmedLine,
      bulletinIsoDate
    );
    const hasConflictingDate =
      lineDates.length > 0 &&
      !lineDates.includes(cand.date) &&
      lineDates.every((d) => Math.abs(diffDaysBetweenIso(d, cand.date)) > 3);

    if (hasConflictingDate) {
      return false;
    }

    const sameDate = lineDates.includes(cand.date);
    const headline = extractBannerHeadline(trimmedLine);

    if (
      headline &&
      areChurchEventTitlesEquivalent(
        headline,
        cand.title,
        sameDate || lineDates.length === 0
      )
    ) {
      return true;
    }

    if (sameDate) {
      if (areChurchEventTitlesEquivalent(trimmedLine, cand.title, true)) {
        return true;
      }
      if (speakerName && trimmedLine.includes(speakerName)) {
        return true;
      }
    }

    if (lineDates.length === 0) {
      const canonExisting = canonicalizeChurchEventTitle(trimmedLine);
      if (canonTitle.length >= 3 && canonExisting.includes(canonTitle)) {
        return true;
      }
    }

    return false;
  });
}

export function extractBulletinSyncPlan(
  bulletin: BulletinItem,
  existingContent: Pick<SiteContent, "events" | "popups" | "topBannerNotices">,
  todayIso: string
): BulletinSyncPlan {
  const safeBulletinDate = /^\d{4}-\d{2}-\d{2}$/.test(bulletin.date.trim())
    ? bulletin.date.trim()
    : todayIso;

  const split = splitBulletinNewsAndSchedule(
    bulletin.fullContent,
    safeBulletinDate
  );
  const rawNews = (bulletin.churchNews ?? split.churchNews).trim();
  const rawSchedule = (bulletin.churchSchedule ?? split.churchSchedule).trim();

  const scheduleEntries = parseScheduleEntries(rawSchedule, safeBulletinDate);
  const newsEntries = parseNewsEntries(rawNews, safeBulletinDate);
  const merged = mergeScheduleAndNews(scheduleEntries, newsEntries);

  const livePopupCount = existingContent.popups.filter((p) =>
    isPopupCurrentlyLive(p, todayIso)
  ).length;

  // 1. Proposed Events
  const events: ProposedBulletinEvent[] = merged.map((cand, idx) => {
    const matchedExisting = findMatchingRegisteredEvent(
      existingContent.events,
      cand.date,
      cand.title
    );
    const alreadyExists = Boolean(matchedExisting);
    const isPast = cand.date < todayIso;
    const checked = !alreadyExists && !isPast && !cand.isSecularNote;
    return {
      key: `ev-${cand.date}-${idx}`,
      checked,
      quarterlyRepeat: isLikelyQuarterlyEventTitle(cand.title),
      alreadyExists,
      matchedExistingTitle: matchedExisting?.title,
      isPast,
      date: cand.date,
      title: cand.title,
      timeText: cand.timeText,
      location: cand.location,
      description: cand.description,
      sourceText: cand.sourceText,
    };
  });

  // 2. Proposed Popups
  const nonSecular = merged.filter((cand) => !cand.isSecularNote);
  const popupDraftMeta = nonSecular.map((cand, idx) => {
    const popupTitle = cand.title.endsWith("안내")
      ? cand.title
      : `${cand.title} 안내`;
    const alreadyExists = isPopupAlreadyRegistered(
      popupTitle,
      cand,
      existingContent.popups,
      safeBulletinDate
    );
    const eventAlreadyExists = Boolean(
      findMatchingRegisteredEvent(
        existingContent.events,
        cand.date,
        cand.title
      )
    );
    const isPast = cand.date < todayIso;
    const daysUntil = diffDaysBetweenIso(todayIso, cand.date);
    const priorityScore =
      (cand.fromSchedule && cand.hasNewsDetail ? 100 : 0) +
      (cand.fromSchedule ? 40 : 0) +
      (cand.hasNewsDetail ? 25 : 0) +
      (daysUntil <= 14 ? 20 : daysUntil <= 28 ? 10 : 0);

    const detailLines = [
      `일시: ${formatKoreanReadableDate(cand.date)} ${cand.timeText}`.trim(),
      `장소: ${cand.location}`,
    ];
    if (cand.description) {
      detailLines.push(cand.description);
    }

    return {
      key: `popup-${cand.date}-${idx}`,
      alreadyExists,
      eventAlreadyExists,
      isPast,
      priorityScore,
      daysUntil,
      fromSchedule: cand.fromSchedule,
      hasNewsDetail: cand.hasNewsDetail,
      title: popupTitle,
      content: detailLines.join("\n"),
      startDate: todayIso,
      endDate:
        cand.date >= todayIso ? cand.date : addDaysToIsoDate(todayIso, 7),
      linkUrl: "/news/events",
      linkLabel: "행사 일정 보기",
      sourceText: cand.sourceText,
    };
  });

  const autoCheckedPopupKeys = new Set(
    popupDraftMeta
      .filter((m) => {
        if (m.alreadyExists || m.isPast) return false;
        if (!m.eventAlreadyExists) {
          return (
            (m.hasNewsDetail && m.daysUntil <= 21) || m.daysUntil <= 14
          );
        }
        return (
          m.daysUntil <= 7 && (m.hasNewsDetail || livePopupCount === 0)
        );
      })
      .sort(
        (a, b) =>
          b.priorityScore - a.priorityScore ||
          a.endDate.localeCompare(b.endDate)
      )
      .slice(0, 2)
      .map((m) => m.key)
  );

  const popups: ProposedBulletinPopup[] = popupDraftMeta.map((m) => ({
    key: m.key,
    checked: autoCheckedPopupKeys.has(m.key),
    alreadyExists: m.alreadyExists,
    isPast: m.isPast,
    title: m.title,
    content: m.content,
    startDate: m.startDate,
    endDate: m.endDate,
    linkUrl: m.linkUrl,
    linkLabel: m.linkLabel,
    sourceText: m.sourceText,
  }));

  // 3. Proposed Top-Banner Notices
  const bannerMeta = nonSecular
    .filter((cand) => cand.date >= todayIso)
    .map((cand, idx) => {
      const readableDate = formatKoreanReadableDate(cand.date);
      const tailParts = [cand.timeText];
      if (cand.speakerLabel) {
        tailParts.push(`강사: ${cand.speakerLabel}`);
      }
      const bannerText = `${readableDate} ${cand.title} 안내 — ${tailParts.join(", ")}`;
      const alreadyExists = isBannerAlreadyRegistered(
        bannerText,
        cand,
        existingContent.topBannerNotices,
        safeBulletinDate
      );
      const eventAlreadyExists = Boolean(
        findMatchingRegisteredEvent(
          existingContent.events,
          cand.date,
          cand.title
        )
      );
      const daysUntil = diffDaysBetweenIso(todayIso, cand.date);
      const priorityScore =
        (cand.fromSchedule && cand.hasNewsDetail ? 100 : 0) +
        (cand.fromSchedule ? 40 : 0) +
        (cand.hasNewsDetail ? 25 : 0) +
        (daysUntil <= 14 ? 20 : 0);

      return {
        key: `banner-${cand.date}-${idx}`,
        alreadyExists,
        eventAlreadyExists,
        daysUntil,
        hasNewsDetail: cand.hasNewsDetail,
        priorityScore,
        date: cand.date,
        text: bannerText,
        sourceText: cand.sourceText,
      };
    });

  const topBannerKey = bannerMeta
    .filter(
      (b) =>
        !b.alreadyExists &&
        (!b.eventAlreadyExists ||
          b.daysUntil <= 10 ||
          (b.hasNewsDetail && b.daysUntil <= 14))
    )
    .sort(
      (a, b) => b.priorityScore - a.priorityScore || a.date.localeCompare(b.date)
    )[0]?.key;

  const banners: ProposedBulletinBanner[] = bannerMeta.map((b) => ({
    key: b.key,
    checked: Boolean(topBannerKey && b.key === topBannerKey),
    alreadyExists: b.alreadyExists,
    text: b.text,
    sourceText: b.sourceText,
  }));

  return {
    bulletinId: bulletin.id,
    bulletinDate: safeBulletinDate,
    bulletinTitle: bulletin.title,
    bulletinVolume: bulletin.volume,
    events,
    popups,
    banners,
  };
}
