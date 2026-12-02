"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import type { SubTabItem } from "@/components/NavigationConfig";
import {
  resolveDynamicSubTabs,
  useDefaultSubpageBanner,
  useNavigation,
} from "@/components/NavigationContext";

interface SubpageHeroProps {
  readonly englishLabel: string;
  readonly title: string;
  readonly subtitle: string;
  readonly bannerImageUrl: string;
  readonly tabs?: readonly SubTabItem[];
}

export function SubpageHero({
  englishLabel,
  title,
  subtitle,
  bannerImageUrl,
  tabs,
}: SubpageHeroProps) {
  const pathname = usePathname();
  const navigation = useNavigation();
  const defaultSubpageBannerUrl = useDefaultSubpageBanner();
  const effectiveTabs = resolveDynamicSubTabs(navigation, pathname, tabs);
  const effectiveBannerUrl =
    defaultSubpageBannerUrl && bannerImageUrl.includes("images.unsplash.com")
      ? defaultSubpageBannerUrl
      : bannerImageUrl;

  return (
    <>
      <div className="relative flex items-end overflow-hidden min-h-[196px] sm:min-h-[400px] lg:min-h-[460px] pt-24 sm:pt-28">
        <img
          src={effectiveBannerUrl}
          alt={title}
          className="absolute inset-0 w-full h-full object-cover"
        />
        <div className="absolute inset-0 bg-gradient-to-t from-[#0b1320]/90 via-[#0b1320]/60 to-[#1a2744]/60" />
        <div className="relative z-10 w-full max-w-[1400px] mx-auto px-5 sm:px-6 pb-6 sm:pb-12 lg:pb-14 text-left">
          <p className="hidden sm:block text-[#6dbf73] text-[11px] font-bold uppercase tracking-[0.3em] mb-4">
            {englishLabel}
          </p>
          <h1 className="font-nanum-extrabold text-white leading-tight mb-1.5 sm:mb-4 text-[28px] sm:text-4xl lg:text-5xl break-keep">
            {title}
          </h1>
          <p className="hidden sm:block text-gray-200 text-base sm:text-lg max-w-2xl leading-relaxed break-keep">
            {subtitle}
          </p>
          <div className="hidden sm:block mt-8 w-16 h-1 bg-[#2E7D32] rounded-full" />
        </div>
      </div>

      {effectiveTabs && effectiveTabs.length > 0 && (
        <div className="bg-white border-b border-gray-200 sticky top-[72px] z-40 shadow-2xs">
          <div className="max-w-[1400px] mx-auto px-3 sm:px-6 py-2 sm:py-0 flex gap-1.5 sm:gap-1 overflow-x-auto no-scrollbar">
            {effectiveTabs.map((tab) => {
              const isActive = pathname === tab.href;
              return (
                <Link
                  key={`${tab.href}-${tab.label}`}
                  href={tab.href}
                  className={`py-2.5 px-4 sm:py-4 sm:px-5 rounded-xl sm:rounded-none text-[16px] sm:text-sm font-black sm:font-nanum-bold whitespace-nowrap sm:border-b-2 transition-colors ${
                    isActive
                      ? "bg-[#2E7D32] text-white sm:bg-transparent sm:border-[#2E7D32] sm:text-[#2E7D32]"
                      : "bg-[#F4F7F5] text-[#1a2744] sm:bg-transparent sm:border-transparent sm:text-gray-500 hover:text-[#2E7D32]"
                  }`}
                >
                  {tab.label}
                </Link>
              );
            })}
          </div>
        </div>
      )}
    </>
  );
}
