"use client";

import Link from "next/link";
import {
  useMobileLargeMode,
  useNavigation,
} from "@/components/NavigationContext";
import type { ChurchInfo } from "@/types/site-content";

interface MobileLargeModeHomeProps {
  readonly churchInfo: ChurchInfo;
  readonly topBannerNotices: readonly string[];
  readonly children: React.ReactNode;
}

export function MobileLargeModeHome({
  churchInfo,
  topBannerNotices,
  children,
}: MobileLargeModeHomeProps) {
  const { mobileLargeMode, setMobileLargeMode } = useMobileLargeMode();
  const navigation = useNavigation();

  if (!mobileLargeMode) {
    return <>{children}</>;
  }

  const visibleCategories = navigation
    .filter((cat) => cat.isVisible !== false)
    .map((cat) => ({
      ...cat,
      items: cat.items.filter((sub) => sub.isVisible !== false),
    }))
    .filter((cat) => cat.items.length > 0 || Boolean(cat.href));

  const allVisibleItems = visibleCategories.flatMap((cat) =>
    cat.items.length > 0
      ? cat.items
      : [
          {
            id: cat.id,
            label: cat.label,
            href: cat.href || "/",
            description: "",
          },
        ]
  );

  const bulletinItem = allVisibleItems.find(
    (item) => item.href === "/news/bulletin"
  );
  const sermonItem = allVisibleItems.find(
    (item) => item.href === "/worship/sermons"
  );
  const hasContactInNav = allVisibleItems.some(
    (item) => item.href === "/contact"
  );

  const bulletinLabel =
    bulletinItem?.label === "주보 안내"
      ? "주보 보기"
      : (bulletinItem?.label ?? "주보 보기");
  const sermonLabel = sermonItem?.label ?? "설교 영상";

  const specialMobileNotice =
    topBannerNotices
      .map((line) => line.trim())
      .find(
        (line) =>
          Boolean(line) &&
          !line.startsWith("주일예배 안내") &&
          !line.startsWith("새가족 등록 및 심방 요청은")
      ) ?? "";

  const featuredCount = (bulletinItem ? 1 : 0) + (sermonItem ? 1 : 0);

  return (
    <>
      {/* =========================================================
          MOBILE LARGE-PRINT MODE (< 768px, active only when toggled ON)
          100% synced with live content.navigation categories & items
         ========================================================= */}
      <div className="md:hidden bg-[#F4F7F5]">
        <section
          className={`relative ${
            topBannerNotices.some((line) => line.trim().length > 0)
              ? "pt-[134px]"
              : "pt-[76px]"
          } pb-4 px-4 bg-[#1a2744] overflow-hidden`}
        >
          <img
            src={churchInfo.heroBackgroundUrl?.trim() || "/c01/Hero001.png"}
            alt=""
            aria-hidden="true"
            className="absolute inset-0 w-full h-full object-cover opacity-25"
          />
          <div className="relative z-10 border-t border-white/15 pt-3 flex items-center justify-between gap-2">
            <p className="text-white/95 text-[18px] font-black tracking-tight break-keep">
              {churchInfo.sundaySummary.replace(/\s*·\s*/g, ", ")}
            </p>
            <span className="shrink-0 px-2.5 py-1 rounded-full bg-[#2E7D32] text-white text-[13px] font-black">
              큰 글자 모드
            </span>
          </div>

          {specialMobileNotice && topBannerNotices.length > 1 && (
            <Link
              href="/news"
              className="relative z-10 mt-3 block rounded-xl bg-white/16 border border-white/30 px-4 py-3 text-[18px] font-black text-white leading-snug break-keep"
            >
              {specialMobileNotice}
            </Link>
          )}
        </section>

        <section
          aria-label="큰 글자 모드 주요 메뉴"
          className="px-4 py-5 space-y-5"
        >
          {/* Top Featured Primary Shortcuts (rendered dynamically if visible in navigation) */}
          {featuredCount > 0 && (
            <div
              className={`grid ${
                featuredCount === 2 ? "grid-cols-2" : "grid-cols-1"
              } gap-3`}
            >
              {bulletinItem && (
                <Link
                  href={bulletinItem.href}
                  className="min-h-[84px] rounded-2xl bg-[#2E7D32] active:bg-[#1B5E20] text-white px-4 py-4 shadow-sm flex items-center justify-between gap-2 transition-colors"
                >
                  <span className="text-[22px] font-black tracking-tight leading-snug break-keep">
                    {bulletinLabel}
                  </span>
                  <span
                    aria-hidden="true"
                    className="text-2xl font-black text-white/85 shrink-0"
                  >
                    ›
                  </span>
                </Link>
              )}

              {sermonItem && (
                <Link
                  href={sermonItem.href}
                  className="min-h-[84px] rounded-2xl bg-[#1a2744] active:bg-[#0f182c] text-white px-4 py-4 shadow-sm flex items-center justify-between gap-2 transition-colors"
                >
                  <span className="text-[22px] font-black tracking-tight leading-snug break-keep">
                    {sermonLabel}
                  </span>
                  <span
                    aria-hidden="true"
                    className="text-2xl font-black text-white/85 shrink-0"
                  >
                    ›
                  </span>
                </Link>
              )}
            </div>
          )}

          {/* Live Navigation Categories & Sub-Items (auto-updates on add, rename, reorder, hide, or delete) */}
          {visibleCategories.map((category) => {
            const primaryHref =
              category.href || category.items[0]?.href || "/";
            const itemsToRender =
              category.items.length > 0
                ? category.items
                : [
                    {
                      id: category.id,
                      label: category.label,
                      href: primaryHref,
                      description: "",
                    },
                  ];

            return (
              <div key={category.id} className="space-y-2.5">
                <h2 className="px-1 text-[16px] font-black text-[#2E7D32] tracking-tight">
                  {category.label}
                </h2>
                <div className="grid grid-cols-2 gap-3">
                  {itemsToRender.map((sub) => (
                    <Link
                      key={sub.id}
                      href={sub.href}
                      className="min-h-[66px] rounded-2xl bg-white active:bg-[#E8F5E9] border-2 border-slate-200 active:border-[#2E7D32] px-4 py-3.5 shadow-2xs flex items-center justify-between gap-1.5 transition-colors"
                    >
                      <span className="text-[19px] font-black text-[#1a2744] tracking-tight leading-snug break-keep">
                        {sub.label}
                      </span>
                      <span
                        aria-hidden="true"
                        className="text-xl font-black text-[#2E7D32] shrink-0"
                      >
                        ›
                      </span>
                    </Link>
                  ))}
                </div>
              </div>
            );
          })}

          {/* Bottom Contact, Direct Phone Call, and Return to Standard View */}
          <div className="pt-2 border-t border-slate-200 space-y-3">
            {!hasContactInNav && (
              <Link
                href="/contact"
                className="min-h-[62px] w-full rounded-2xl bg-white active:bg-[#E8F5E9] border-2 border-slate-200 active:border-[#2E7D32] px-4 py-3.5 flex items-center justify-between gap-2 shadow-2xs transition-colors"
              >
                <span className="text-[19px] font-black text-[#1a2744]">
                  새가족 및 문의
                </span>
                <span
                  aria-hidden="true"
                  className="text-xl font-black text-[#2E7D32]"
                >
                  ›
                </span>
              </Link>
            )}

            <a
              href={`tel:${churchInfo.phone}`}
              className="min-h-[62px] w-full rounded-2xl bg-white active:bg-[#E8F5E9] border-2 border-[#2E7D32]/40 px-4 py-3.5 flex items-center justify-center gap-2.5 text-[18px] font-black text-[#1B5E20] shadow-2xs transition-colors"
            >
              <span>교회 전화 걸기</span>
              <span className="text-[#1a2744]">{churchInfo.phone}</span>
            </a>

            <button
              type="button"
              onClick={() => setMobileLargeMode(false)}
              className="min-h-[54px] w-full rounded-2xl bg-slate-200/85 active:bg-slate-300 px-4 py-3 text-[16px] font-extrabold text-slate-800 transition-colors"
            >
              기본 홈페이지 화면으로 보기
            </button>
          </div>
        </section>
      </div>

      {/* Desktop & Tablet (>= 768px) ALWAYS renders the original homepage */}
      <div className="hidden md:block">{children}</div>
    </>
  );
}
