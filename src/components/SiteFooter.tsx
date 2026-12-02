import Link from "next/link";
import { Fragment } from "react";
import { DEFAULT_NAVIGATION } from "@/components/NavigationConfig";
import type {
  ChurchInfo,
  NavCategoryConfig,
  WorshipServiceItem,
} from "@/types/site-content";

interface SiteFooterProps {
  readonly churchInfo: ChurchInfo;
  readonly worshipSchedule: readonly WorshipServiceItem[];
  readonly navigation?: readonly NavCategoryConfig[];
}

export function SiteFooter({
  churchInfo,
  worshipSchedule,
  navigation = DEFAULT_NAVIGATION,
}: SiteFooterProps) {
  const footerServices = worshipSchedule.filter(
    (item) => item.footerShortLabel && item.footerShortTime
  );

  const visibleCategories = navigation
    .filter((cat) => cat.isVisible !== false)
    .map((cat) => ({
      ...cat,
      items: cat.items.filter((sub) => sub.isVisible !== false),
    }));

  const gridColsClass =
    visibleCategories.length >= 5
      ? "grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-8 xl:gap-12"
      : "grid-cols-2 lg:grid-cols-4 gap-8 xl:gap-16";

  return (
    <footer className="bg-[#0b1320] text-gray-300 mt-auto">
      <div className="max-w-[1400px] mx-auto px-5 sm:px-6 py-8 sm:py-16 flex flex-col md:flex-row gap-8 sm:gap-10">
        {/* Brand & Contact Info */}
        <div className="md:w-72 shrink-0 flex flex-col items-start">
          <div className="mb-3">
            <Link
              href="/"
              className={`inline-flex ${
                churchInfo.slogan?.trim() ? "items-start" : "items-center"
              } select-none gap-2.5`}
            >
              <img
                src={churchInfo.logoUrl?.trim() || "/gapck-logo.svg"}
                alt={churchInfo.name}
                width={101}
                height={144}
                className={`shrink-0 w-auto max-w-[160px] object-contain block ${
                  churchInfo.slogan?.trim()
                    ? "h-[45px] sm:h-[47px] mt-[0.5px]"
                    : "h-[38px] sm:h-[40px]"
                }`}
              />
              <div className="flex flex-col items-start leading-none">
                {Boolean(churchInfo.slogan?.trim()) && (
                  <span className="font-nanum text-[11px] leading-none text-white/85 tracking-[0.03em] mb-[5px]">
                    {churchInfo.slogan}
                  </span>
                )}
                <span
                  className={`font-noto-black text-[28px] sm:text-[30px] leading-none ${
                    churchInfo.slogan?.trim()
                      ? "translate-y-0"
                      : "-translate-y-[1px]"
                  } text-white whitespace-nowrap`}
                >
                  {churchInfo.name}
                </span>
              </div>
            </Link>
          </div>
          <p className="text-sm sm:text-sm text-gray-300 leading-relaxed mb-4 text-left">
            {churchInfo.denomination}, {churchInfo.foundedYear}년 설립
          </p>
          <ul className="space-y-2.5 text-[15px] sm:text-sm text-gray-300">
            <li className="flex items-start gap-2.5">
              <span className="text-[#6dbf73] font-bold shrink-0">주소</span>
              <span>{churchInfo.shortAddress}</span>
            </li>
            <li className="flex items-center gap-2.5">
              <span className="text-[#6dbf73] font-bold shrink-0">전화</span>
              <a
                href={`tel:${churchInfo.phone}`}
                className="hover:text-white transition-colors font-semibold"
              >
                {churchInfo.phone}
              </a>
            </li>
            <li className="hidden sm:flex items-center gap-2.5">
              <span className="text-[#6dbf73] font-bold shrink-0">메일</span>
              <a
                href={`mailto:${churchInfo.email}`}
                className="hover:text-white transition-colors"
              >
                {churchInfo.email}
              </a>
            </li>
            <li className="flex items-center gap-2.5">
              <span className="text-[#6dbf73] font-bold shrink-0">영상</span>
              <a
                href={churchInfo.youtubeUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="hover:text-white transition-colors font-semibold"
              >
                유튜브 설교 채널 바로가기
              </a>
            </li>
          </ul>
        </div>

        {/* Dynamic Multi-Column Sitemap (hidden on mobile only when Large-Text Mode is active) */}
        <div className={`grid ${gridColsClass} md:ml-auto pr-2 hide-in-mobile-large`}>
          {visibleCategories.map((category) => {
            const isWorshipCategory =
              category.id === "nav-worship" || category.href === "/worship";
            return (
              <div key={category.id}>
                <h4 className="font-black text-white text-[18px] tracking-wider mb-5">
                  {category.label}
                </h4>
                {isWorshipCategory && footerServices.length > 0 && (
                  <dl className="grid grid-cols-[max-content_1fr] gap-x-3.5 gap-y-1.5 text-sm mb-5 text-gray-400">
                    {footerServices.map((svc) => (
                      <Fragment key={svc.id}>
                        <dt className="whitespace-nowrap">
                          {svc.footerShortLabel}
                        </dt>
                        <dd className="whitespace-nowrap tabular-nums">
                          {svc.footerShortTime}
                        </dd>
                      </Fragment>
                    ))}
                  </dl>
                )}
                <ul className="space-y-2.5 text-sm">
                  {category.items.map((item) => (
                    <li key={item.id}>
                      <Link
                        href={item.href}
                        className="text-gray-400 hover:text-[#6dbf73] transition-colors"
                      >
                        {item.label}
                      </Link>
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
        </div>
      </div>

      <div className="border-t border-white/10">
        <div className="max-w-[1400px] mx-auto px-5 sm:px-6 py-5 flex items-center justify-between text-xs text-gray-500 gap-3">
          <p>© 2026 {churchInfo.name}. All rights reserved.</p>
          <div className="flex items-center gap-4">
            <Link
              href="/admin"
              className="text-gray-400 hover:text-white font-medium transition-colors"
            >
              관리자
            </Link>
          </div>
        </div>
      </div>
    </footer>
  );
}
