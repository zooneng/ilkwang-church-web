"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
} from "react";
import {
  DEFAULT_NAVIGATION,
  type SubTabItem,
} from "@/components/NavigationConfig";
import type { AdminRole } from "@/lib/admin-auth";
import type { NavCategoryConfig } from "@/types/site-content";

const MOBILE_LARGE_MODE_KEY = "ilkwang_mobile_large_mode";
const MOBILE_LARGE_MODE_EVENT = "ilkwang-mobile-large-mode-change";

function subscribeMobileLargeMode(onStoreChange: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  window.addEventListener("storage", onStoreChange);
  window.addEventListener(MOBILE_LARGE_MODE_EVENT, onStoreChange);
  return () => {
    window.removeEventListener("storage", onStoreChange);
    window.removeEventListener(MOBILE_LARGE_MODE_EVENT, onStoreChange);
  };
}

function getMobileLargeModeSnapshot(): boolean {
  try {
    return window.localStorage.getItem(MOBILE_LARGE_MODE_KEY) === "1";
  } catch {
    return false;
  }
}

interface MobileLargeModeContextValue {
  readonly mobileLargeMode: boolean;
  readonly setMobileLargeMode: (next: boolean) => void;
  readonly toggleMobileLargeMode: () => void;
}

const NavigationContext = createContext<readonly NavCategoryConfig[]>(
  DEFAULT_NAVIGATION
);
const AdminRoleContext = createContext<AdminRole | null>(null);
const DefaultSubpageBannerContext = createContext<string>("");
const HasTopNoticeContext = createContext<boolean>(false);
const MobileLargeModeContext = createContext<MobileLargeModeContextValue>({
  mobileLargeMode: false,
  setMobileLargeMode: () => undefined,
  toggleMobileLargeMode: () => undefined,
});

export function NavigationProvider({
  navigation,
  adminRole = null,
  defaultSubpageBannerUrl = "",
  hasTopNotice = false,
  children,
}: {
  readonly navigation: readonly NavCategoryConfig[];
  readonly adminRole?: AdminRole | null;
  readonly defaultSubpageBannerUrl?: string;
  readonly hasTopNotice?: boolean;
  readonly children: React.ReactNode;
}) {
  const mobileLargeMode = useSyncExternalStore(
    subscribeMobileLargeMode,
    getMobileLargeModeSnapshot,
    () => false
  );

  const setMobileLargeMode = useCallback((next: boolean) => {
    try {
      window.localStorage.setItem(MOBILE_LARGE_MODE_KEY, next ? "1" : "0");
      window.dispatchEvent(new Event(MOBILE_LARGE_MODE_EVENT));
    } catch {
      // Ignore storage write failures in private browsing
    }
  }, []);

  const toggleMobileLargeMode = useCallback(() => {
    const current = getMobileLargeModeSnapshot();
    setMobileLargeMode(!current);
  }, [setMobileLargeMode]);

  useEffect(() => {
    document.documentElement.dataset.mobileLarge = mobileLargeMode
      ? "true"
      : "false";
  }, [mobileLargeMode]);

  const mobileLargeValue = useMemo<MobileLargeModeContextValue>(
    () => ({
      mobileLargeMode,
      setMobileLargeMode,
      toggleMobileLargeMode,
    }),
    [mobileLargeMode, setMobileLargeMode, toggleMobileLargeMode]
  );

  return (
    <NavigationContext.Provider value={navigation}>
      <AdminRoleContext.Provider value={adminRole}>
        <DefaultSubpageBannerContext.Provider value={defaultSubpageBannerUrl}>
          <HasTopNoticeContext.Provider value={hasTopNotice}>
            <MobileLargeModeContext.Provider value={mobileLargeValue}>
              {children}
            </MobileLargeModeContext.Provider>
          </HasTopNoticeContext.Provider>
        </DefaultSubpageBannerContext.Provider>
      </AdminRoleContext.Provider>
    </NavigationContext.Provider>
  );
}

export function useMobileLargeMode(): MobileLargeModeContextValue {
  return useContext(MobileLargeModeContext);
}

export function useHasTopNotice(): boolean {
  return useContext(HasTopNoticeContext);
}

export function useNavigation(): readonly NavCategoryConfig[] {
  return useContext(NavigationContext);
}

export function useDefaultSubpageBanner(): string {
  return useContext(DefaultSubpageBannerContext);
}

export function useAdminRole(): AdminRole | null {
  return useContext(AdminRoleContext);
}

export function useIsAdmin(): boolean {
  return useContext(AdminRoleContext) === "site_admin";
}

export function useCanUploadPhotos(): boolean {
  const role = useContext(AdminRoleContext);
  return role === "site_admin" || role === "photo_admin";
}

export function resolveCategoryForPathname(
  navigation: readonly NavCategoryConfig[],
  pathname: string
): NavCategoryConfig | null {
  const visibleCategories = navigation.filter((cat) => cat.isVisible !== false);

  for (const cat of visibleCategories) {
    const visibleItems = cat.items.filter((i) => i.isVisible !== false);
    if (visibleItems.some((item) => item.href === pathname)) {
      return cat;
    }
  }

  for (const cat of visibleCategories) {
    if (cat.href && cat.href !== "/" && cat.href === pathname) {
      return cat;
    }
  }

  for (const cat of visibleCategories) {
    const visibleItems = cat.items.filter((i) => i.isVisible !== false);
    if (
      visibleItems.some(
        (item) => item.href !== "/" && pathname.startsWith(`${item.href}/`)
      )
    ) {
      return cat;
    }
  }

  return null;
}

export function resolveDynamicSubTabs(
  navigation: readonly NavCategoryConfig[],
  pathname: string,
  fallbackTabs?: readonly SubTabItem[]
): readonly SubTabItem[] | undefined {
  const matched = resolveCategoryForPathname(navigation, pathname);
  if (matched) {
    const visibleItems = matched.items
      .filter((item) => item.isVisible !== false)
      .map((item) => ({ label: item.label, href: item.href }));
    if (visibleItems.length > 0) {
      return visibleItems;
    }
  }
  return fallbackTabs;
}
