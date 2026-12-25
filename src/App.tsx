import { useFmpOwner } from '@/hooks/useFmpOwner';
import { Toaster } from "@/components/ui/toaster";
import ReadingHistorySync from '@/components/ReadingHistorySync';
import { Toaster as Sonner } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import SiteAccessGate from '@/components/SiteAccessGate';
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Link, Navigate, Routes, Route, useLocation, useNavigate, useParams } from "react-router-dom";
import { useEffect, Suspense, useState } from "react";
import { AnimatePresence } from "framer-motion";
import { BookOpen, Clock3, Home, Loader2, Lock, LogIn, RefreshCw, Settings } from "lucide-react";
import Navbar from "./components/manga/Navbar";
import Footer from "./components/manga/Footer";
import ProtectedRoute from "./components/ProtectedRoute";
import GuestRoute from "./components/GuestRoute";
import { useUserStore } from "./store/userStore";
import { useSettingsStore } from "./store/settingsStore";
import { authApi, clearBanLock, FORCE_FORBIDDEN_EVENT, FORCE_LOGOUT_EVENT, FORCE_MAINTENANCE_EVENT, getAccessToken, hasBanLock, shouldRefreshSessionNow, systemApi } from "./lib/api";
import type { MaintenanceState } from "./lib/api";
import { lazyPage } from './lib/lazyPage';
import { libraryListOptions } from './lib/libraryList';
import { mixedBrowseOptions, mixedFilters } from './lib/mixedBrowse';
import RouteErrorBoundary from './components/RouteErrorBoundary';
import RouteScroll from './components/RouteScroll';
import { isAnimeSite } from './lib/siteMode';

// ─── Lazy-loaded pages (code-split per route) ───
const AnimePage = lazyPage(() => import('./pages/AnimePage'));
const Index = lazyPage(() => import("./pages/Index"));
const SingleSourceBrowse = lazyPage(() => import("./pages/BrowseManga"));
const MixedBrowse = lazyPage(() => import("./pages/MixedBrowseManga"));
const MangaDetail = lazyPage(() => import("./pages/MangaDetail"));
const ChapterReader = lazyPage(() => import("./pages/ChapterReader"));
const SearchPage = lazyPage(() => import("./pages/SearchPage"));
const Profile = lazyPage(() => import("./pages/Profile"));
const PublicProfilePage = lazyPage(() => import("./pages/PublicProfilePage"));
const BookmarksPage = lazyPage(() => import("./pages/BookmarksPage"));
const HistoryPage = lazyPage(() => import("./pages/HistoryPage"));
const SettingsPage = lazyPage(() => import("./pages/SettingsPage"));
const NotificationsPage = lazyPage(() => import("./pages/NotificationsPage"));
const UploadDashboard = lazyPage(() => import("./pages/UploadDashboard"));
const UploadChapter = lazyPage(() => import("./pages/UploadChapter"));
const UploadTranslationStudio = lazyPage(() => import("./pages/UploadTranslationStudio"));
const AdminPanel = lazyPage(() => import("./pages/AdminPanel"));
const AdminChapterReview = lazyPage(() => import("./pages/AdminChapterReview"));
const RankingsPage = lazyPage(() => import("./pages/RankingsPage"));
const LoginPage = lazyPage(() => import("./pages/LoginPage"));
const RegisterPage = lazyPage(() => import("./pages/RegisterPage"));
const ForgotPasswordPage = lazyPage(() => import("./pages/ForgotPasswordPage"));
const SupportPage = lazyPage(() => import("./pages/SupportPage"));
const ContactPage = lazyPage(() => import("./pages/ContactPage"));
const DisclaimerPage = lazyPage(() => import("./pages/DisclaimerPage"));
const AuthCallbackPage = lazyPage(() => import("./pages/AuthCallbackPage"));
const FollowingPage = lazyPage(() => import("./pages/FollowingPage"));
const ReportPage = lazyPage(() => import("./pages/ReportPage"));
const AboutPage = lazyPage(() => import("./pages/AboutPage"));
const FaqPage = lazyPage(() => import("./pages/FaqPage"));
const BannedPage = lazyPage(() => import("./pages/BannedPage"));
const ForbiddenPage = lazyPage(() => import("./pages/ForbiddenPage"));
const LibraryPage = lazyPage(() => import("./pages/LibraryPage"));
const NotFound = lazyPage(() => import("./pages/NotFound"));
const LegalPage = lazyPage(() => import("./pages/LegalPage"));

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 2 * 60 * 1000,
      gcTime: 8 * 60 * 1000,
      refetchOnWindowFocus: false,
      retry: 2,
      retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 10000),
    },
  },
});

const PageLoader = () => {
  const [showRecovery, setShowRecovery] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => setShowRecovery(true), 10_000);
    return () => window.clearTimeout(timer);
  }, []);

  return (
    <div className="flex min-h-[60vh] flex-col items-center justify-center gap-4">
      <Loader2 className="h-8 w-8 animate-spin text-primary" />
      {showRecovery ? (
        <div className="space-y-3 text-center">
          <p className="text-sm text-muted-foreground">Trang đang tải lâu hơn bình thường.</p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-bold text-primary-foreground"
          >
            <RefreshCw className="h-4 w-4" />
            Tải lại trang
          </button>
        </div>
      ) : null}
    </div>
  );
};

const cleanMaintenanceText = (value: string | undefined, fallback: string) => {
  const text = String(value || "").trim();
  if (!text) return fallback;
  if (/[ÃÂÄÅÆÐ]/.test(text)) return fallback;
  return text;
};

const MaintenanceLock = ({ maintenance }: { maintenance: MaintenanceState }) => {
  const title = cleanMaintenanceText(maintenance.title, "Website đang bảo trì");
  const message = cleanMaintenanceText(
    maintenance.message,
    "MangaHub đang bảo trì hệ thống. Vui lòng quay lại sau ít phút.",
  );

  return (
    <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-background px-4">
      <div className="w-full max-w-lg rounded-2xl border border-yellow-500/30 bg-card p-6 text-center shadow-2xl">
        <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-full border border-yellow-500/30 bg-yellow-500/10">
          <Settings className="h-7 w-7 text-yellow-300" />
        </div>
        <h1 className="text-2xl font-black">{title}</h1>
        <p className="mt-3 text-sm leading-6 text-muted-foreground">{message}</p>
        <div className="mt-5 inline-flex items-center gap-2 rounded-full border border-yellow-500/30 bg-yellow-500/10 px-3 py-1.5 text-xs font-bold text-yellow-200">
          <Lock className="h-3.5 w-3.5" />
          Chế độ bảo trì đang bật
        </div>
      </div>
    </div>
  );
};

const DEFAULT_MAINTENANCE_TITLE = "Website \u0111ang b\u1ea3o tr\u00ec";
const DEFAULT_MAINTENANCE_MESSAGE =
  "MangaHub \u0111ang b\u1ea3o tr\u00ec h\u1ec7 th\u1ed1ng. Vui l\u00f2ng quay l\u1ea1i sau \u00edt ph\u00fat.";

const cleanMaintenanceDisplayText = (value: string | null | undefined, fallback: string) => {
  const text = String(value || "").trim();
  if (!text) return fallback;
  if (/[ÃÂÄÅÆÐ�]/.test(text)) return fallback;
  return text;
};

const safeMaintenanceImage = (value: string | null | undefined) => {
  const raw = String(value || "").trim();
  if (!raw) return "";
  const lower = raw.toLowerCase();
  if (lower.startsWith("https://") || lower.startsWith("http://") || raw.startsWith("/")) {
    return raw;
  }
  return "";
};

const formatMaintenanceDate = (value: string | null | undefined) => {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("vi-VN", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
};

const getMaintenanceTime = (value: string | null | undefined) => {
  const raw = String(value || "").trim();
  if (!raw) return null;
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) {
    return { raw, time: null as number | null, label: raw };
  }
  return {
    raw,
    time: date.getTime(),
    label: new Intl.DateTimeFormat("vi-VN", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(date),
  };
};

const formatMaintenanceDuration = (start: number | null | undefined, end: number | null | undefined) => {
  if (!Number.isFinite(start || NaN) || !Number.isFinite(end || NaN) || !start || !end || end <= start) {
    return "";
  }
  const totalMinutes = Math.max(1, Math.round((end - start) / 60000));
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  const parts = [
    days ? `${days} ngày` : "",
    hours ? `${hours} giờ` : "",
    minutes ? `${minutes} phút` : "",
  ].filter(Boolean);
  return parts.join(" ") || "dưới 1 phút";
};

const formatMaintenanceDurationText = (start: number | null | undefined, end: number | null | undefined) => {
  if (!Number.isFinite(start || NaN) || !Number.isFinite(end || NaN) || !start || !end || end <= start) {
    return "";
  }
  const totalSeconds = Math.max(1, Math.round((end - start) / 1000));
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts = [
    days ? `${days} ng\u00e0y` : "",
    hours ? `${hours} gi\u1edd` : "",
    minutes ? `${minutes} ph\u00fat` : "",
    seconds ? `${seconds} gi\u00e2y` : "",
  ].filter(Boolean);
  return parts.join(" ") || "d\u01b0\u1edbi 1 gi\u00e2y";
};

const getCountdownParts = (value: string | null | undefined, now: number) => {
  if (!value) return null;
  const end = new Date(value).getTime();
  if (!Number.isFinite(end)) return null;
  const remainingSeconds = Math.floor((end - now) / 1000);
  const totalSeconds = Math.max(0, remainingSeconds);
  return {
    days: Math.floor(totalSeconds / 86400),
    hours: Math.floor((totalSeconds % 86400) / 3600),
    minutes: Math.floor((totalSeconds % 3600) / 60),
    seconds: totalSeconds % 60,
    done: remainingSeconds <= 0,
  };
};

const MaintenancePage = ({ maintenance }: { maintenance: MaintenanceState }) => {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const title = cleanMaintenanceDisplayText(maintenance.title, DEFAULT_MAINTENANCE_TITLE);
  const message = cleanMaintenanceDisplayText(maintenance.message, DEFAULT_MAINTENANCE_MESSAGE);
  const imageUrl = safeMaintenanceImage(maintenance.image_url);
  const startTime = getMaintenanceTime(maintenance.starts_at);
  const endTime = getMaintenanceTime(maintenance.ends_at);
  const startsAt = startTime?.label || "";
  const endsAt = endTime?.label || "";
  const duration = formatMaintenanceDurationText(startTime?.time, endTime?.time);
  const isBeforeMaintenanceStart =
    typeof startTime?.time === "number" && Number.isFinite(startTime.time) && now < startTime.time;
  const countdownTarget = isBeforeMaintenanceStart ? maintenance.starts_at : maintenance.ends_at;
  const countdown = getCountdownParts(countdownTarget, now);
  const countdownTitle = isBeforeMaintenanceStart
    ? "Bảo trì bắt đầu sau"
    : "Dự kiến mở lại sau";
  const progressPercent =
    typeof startTime?.time === "number" &&
    typeof endTime?.time === "number" &&
    Number.isFinite(startTime.time) &&
    Number.isFinite(endTime.time) &&
    endTime.time > startTime.time
      ? Math.max(0, Math.min(100, ((now - startTime.time) / (endTime.time - startTime.time)) * 100))
      : null;
  const countdownItems = countdown
    ? [
        { label: "ng\u00e0y", value: countdown.days },
        { label: "gi\u1edd", value: countdown.hours },
        { label: "ph\u00fat", value: countdown.minutes },
        { label: "gi\u00e2y", value: countdown.seconds },
      ]
    : [];

  return (
    <section className="relative flex min-h-[calc(100vh-3.5rem)] items-center overflow-hidden bg-background px-4 py-8">
      <div className="absolute inset-0 bg-[radial-gradient(circle_at_top_left,rgba(250,204,21,0.16),transparent_32%),radial-gradient(circle_at_bottom_right,rgba(14,165,233,0.12),transparent_34%)]" />
      <div className="container relative mx-auto grid items-center gap-6 lg:grid-cols-[minmax(0,0.95fr)_minmax(0,1.05fr)]">
        <div className="order-2 space-y-5 lg:order-1">
          <div className="inline-flex items-center gap-2 rounded-full border border-yellow-500/30 bg-yellow-500/10 px-3 py-1.5 text-xs font-black uppercase tracking-wide text-yellow-200">
            <Lock className="h-3.5 w-3.5" />
            {"Ch\u1ebf \u0111\u1ed9 b\u1ea3o tr\u00ec \u0111ang b\u1eadt"}
          </div>
          <div className="space-y-3">
            <h1 className="max-w-3xl text-3xl font-black leading-tight md:text-5xl">{title}</h1>
            <p className="max-w-2xl text-sm leading-7 text-muted-foreground md:text-base">{message}</p>
          </div>

          {(startsAt || endsAt) && (
            <div className="grid max-w-2xl gap-3 sm:grid-cols-2">
              {startsAt && (
                <div className="rounded-xl border border-border bg-card/70 p-3">
                  <div className="flex items-center gap-2 text-xs font-bold text-muted-foreground">
                    <Clock3 className="h-4 w-4 text-primary" />
                    {"B\u1eaft \u0111\u1ea7u"}
                  </div>
                  <p className="mt-1 text-sm font-bold">{startsAt}</p>
                </div>
              )}
              {endsAt && (
                <div className="rounded-xl border border-border bg-card/70 p-3">
                  <div className="flex items-center gap-2 text-xs font-bold text-muted-foreground">
                    <Clock3 className="h-4 w-4 text-primary" />
                    {"D\u1ef1 ki\u1ebfn m\u1edf l\u1ea1i"}
                  </div>
                  <p className="mt-1 text-sm font-bold">{endsAt}</p>
                </div>
              )}
            </div>
          )}

          {countdown && !countdown.done && (
            <div className="max-w-xl space-y-2">
              <div className="text-xs font-black uppercase tracking-wide text-yellow-200">
                {countdownTitle}
              </div>
              <div className="grid grid-cols-4 gap-2">
                {countdownItems.map((item) => (
                  <div key={item.label} className="rounded-xl border border-yellow-500/25 bg-yellow-500/10 p-3 text-center">
                    <div className="text-2xl font-black tabular-nums text-yellow-100">
                      {String(item.value).padStart(2, "0")}
                    </div>
                    <div className="mt-1 text-[11px] font-bold uppercase text-yellow-200/80">{item.label}</div>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="max-w-2xl rounded-xl border border-border bg-card/70 p-4">
            <div className="flex items-center gap-2 text-xs font-black uppercase text-muted-foreground">
              <Clock3 className="h-4 w-4 text-yellow-300" />
              {"Tr\u1ea1ng th\u00e1i th\u1eddi gian"}
            </div>
            <div className="mt-2 space-y-1 text-sm leading-6">
              {duration ? (
                <p className="font-semibold">
                  {"Th\u1eddi gian b\u1ea3o tr\u00ec d\u1ef1 ki\u1ebfn: "}
                  <span className="text-yellow-100">{duration}</span>
                </p>
              ) : null}
              {progressPercent !== null ? (
                <div className="space-y-1.5 py-1">
                  <div className="flex items-center justify-between text-xs font-bold text-muted-foreground">
                    <span>{"Ti\u1ebfn \u0111\u1ed9 theo l\u1ecbch"}</span>
                    <span>{Math.round(progressPercent)}%</span>
                  </div>
                  <div className="h-2 overflow-hidden rounded-full bg-muted">
                    <div
                      className="h-full rounded-full bg-yellow-400 transition-all"
                      style={{ width: `${progressPercent}%` }}
                    />
                  </div>
                </div>
              ) : null}
              {countdown && !countdown.done ? (
                <p className="font-semibold text-yellow-100">
                  {isBeforeMaintenanceStart
                    ? "Đang đếm ngược đến thời gian bắt đầu bảo trì."
                    : "Đang đếm ngược đến thời gian mở lại."}
                </p>
              ) : endTime?.raw && !endTime.time ? (
                <p className="font-semibold text-amber-200">
                  {"M\u1ed1c m\u1edf l\u1ea1i ch\u01b0a \u0111\u00fang \u0111\u1ecbnh d\u1ea1ng: "}
                  <span className="break-all">{endTime.raw}</span>
                </p>
              ) : endTime?.time ? (
                <p className="font-semibold text-amber-200">
                  {"\u0110\u00e3 qu\u00e1 m\u1ed1c d\u1ef1 ki\u1ebfn m\u1edf l\u1ea1i, vui l\u00f2ng ch\u1edd th\u00f4ng b\u00e1o m\u1edbi."}
                </p>
              ) : (
                <p className="font-semibold text-muted-foreground">
                  {"Admin ch\u01b0a \u0111\u1eb7t th\u1eddi gian m\u1edf l\u1ea1i."}
                </p>
              )}
              {!startTime?.time && !endTime?.time ? (
                <p className="text-xs text-muted-foreground">
                  {"Trang s\u1ebd t\u1ef1 c\u1eadp nh\u1eadt khi admin b\u1ed5 sung l\u1ecbch b\u1ea3o tr\u00ec."}
                </p>
              ) : null}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <Link
              to="/login"
              className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-bold text-primary-foreground transition-colors hover:bg-primary/90"
            >
              <LogIn className="h-4 w-4" />
              {"\u0110\u0103ng nh\u1eadp admin"}
            </Link>
            <span className="text-xs font-semibold text-muted-foreground">
              {"Ch\u1ec9 t\u00e0i kho\u1ea3n admin c\u00f3 th\u1ec3 truy c\u1eadp trong th\u1eddi gian b\u1ea3o tr\u00ec."}
            </span>
          </div>
        </div>

        <div className="order-1 lg:order-2">
          <div className="relative mx-auto aspect-[4/3] max-w-xl overflow-hidden rounded-2xl border border-border bg-card shadow-2xl">
            {imageUrl ? (
              <img src={imageUrl} alt="" className="h-full w-full object-cover" />
            ) : (
              <div className="flex h-full w-full items-center justify-center bg-gradient-to-br from-zinc-900 via-slate-800 to-stone-900">
                <div className="text-center">
                  <div className="mx-auto flex h-20 w-20 items-center justify-center rounded-2xl border border-yellow-500/30 bg-yellow-500/10">
                    <Settings className="h-10 w-10 text-yellow-300" />
                  </div>
                  <p className="mt-4 text-sm font-bold text-white/80">MangaHub</p>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
};

const AuthLoader = ({ maintenanceLocked = false }: { maintenanceLocked?: boolean } = {}) => {
  const loadUser = useUserStore(s => s.loadUser);
  const loadSettings = useSettingsStore(s => s.loadSettings);
  const logout = useUserStore(s => s.logout);
  const fetchNotifications = useUserStore(s => s.fetchNotifications);
  const isLoggedIn = useUserStore(s => s.isLoggedIn);
  const isAuthLoading = useUserStore(s => s.isLoading);
  const isRestoringSession = useUserStore(s => s.isRestoringSession);
  const user = useUserStore(s => s.user);
  const hasCheckedSession = useUserStore(s => s.hasCheckedSession);
  const navigate = useNavigate();
  const location = useLocation();

  useEffect(() => {
    if (!hasCheckedSession) {
      loadUser();
    }
  }, [hasCheckedSession, loadUser]);

  useEffect(() => {
    if (
      hasCheckedSession &&
      isLoggedIn &&
      !user &&
      !isAuthLoading &&
      !isRestoringSession
    ) {
      loadUser({ force: true });
    }
  }, [hasCheckedSession, isLoggedIn, user, isAuthLoading, isRestoringSession, loadUser]);

  useEffect(() => {
    if (!maintenanceLocked && isLoggedIn && user) {
      loadSettings(user.id);
    } else if (!isLoggedIn && hasCheckedSession) {
      loadSettings('');
    }
  }, [isLoggedIn, user?.id, loadSettings, maintenanceLocked, hasCheckedSession]);

  useEffect(() => {
    if (maintenanceLocked || !isLoggedIn || !user || isRestoringSession) return;
    let refreshing = false;
    const keepSessionAlive = () => {
      if (refreshing || document.hidden) return;
      if (!shouldRefreshSessionNow()) return;
      refreshing = true;
      authApi.refresh().finally(() => {
        refreshing = false;
      });
    };
    keepSessionAlive();
    const timer = window.setInterval(keepSessionAlive, 10 * 60 * 1000);
    window.addEventListener('focus', keepSessionAlive);
    window.addEventListener('online', keepSessionAlive);
    document.addEventListener('visibilitychange', keepSessionAlive);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', keepSessionAlive);
      window.removeEventListener('online', keepSessionAlive);
      document.removeEventListener('visibilitychange', keepSessionAlive);
    };
  }, [isLoggedIn, user?.id, isRestoringSession, maintenanceLocked]);

  useEffect(() => {
    const handleForceLogout = (e: Event) => {
      const detail = (e as CustomEvent<{ reason?: string; remote?: boolean }>).detail;
      const reason = detail?.reason;
      const isRemoteTab = Boolean(detail?.remote);
      if (reason === 'banned') {
        logout('local', {
          server: !isRemoteTab,
          broadcast: false,
          preserveBanLock: true,
        });
        navigate('/banned', { replace: true });
        return;
      }
      logout('local', { server: !isRemoteTab, broadcast: false });
      if (isAuthRequiredPath(location.pathname)) {
        navigate('/login', { replace: true });
      }
    };
    window.addEventListener(FORCE_LOGOUT_EVENT, handleForceLogout);
    return () => window.removeEventListener(FORCE_LOGOUT_EVENT, handleForceLogout);
  }, [location.pathname, logout, navigate]);

  useEffect(() => {
    const handleForceForbidden = (_e: Event) => {
      navigate('/forbidden', { replace: true });
    };
    window.addEventListener(FORCE_FORBIDDEN_EVENT, handleForceForbidden);
    return () => window.removeEventListener(FORCE_FORBIDDEN_EVENT, handleForceForbidden);
  }, [navigate]);

  useEffect(() => {
    if (maintenanceLocked || !isLoggedIn || !user || isRestoringSession) return;
    let isChecking = false;
    let active = true;
    const checkBanStatus = () => {
      if (isChecking || !getAccessToken() || document.hidden) return;
      isChecking = true;
      authApi.ping().then(() => {
        if (!active) return;
        if (hasBanLock()) {
          clearBanLock();
          loadUser();
          if (location.pathname === '/banned') {
            navigate('/', { replace: true });
          }
        }
      }).catch(() => {}).finally(() => {
        isChecking = false;
      });
    };
    checkBanStatus();
    // A visible, idle tab has no other API traffic, so keep a small heartbeat
    // to remove a remotely banned session promptly.
    const timer = window.setInterval(checkBanStatus, 10_000);
    window.addEventListener('focus', checkBanStatus);
    document.addEventListener('visibilitychange', checkBanStatus);
    return () => {
      active = false;
      window.clearInterval(timer);
      window.removeEventListener('focus', checkBanStatus);
      document.removeEventListener('visibilitychange', checkBanStatus);
    };
  }, [isLoggedIn, user?.id, isRestoringSession, loadUser, location.pathname, navigate, maintenanceLocked]);

  useEffect(() => {
    if (maintenanceLocked || !isLoggedIn || !user || isRestoringSession) return;
    let isFetching = false;
    const syncNotifications = () => {
      if (isFetching || document.hidden) return;
      isFetching = true;
      fetchNotifications().finally(() => {
        isFetching = false;
      });
    };
    syncNotifications();
    const timer = window.setInterval(syncNotifications, 30000);
    window.addEventListener('focus', syncNotifications);
    document.addEventListener('visibilitychange', syncNotifications);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', syncNotifications);
      document.removeEventListener('visibilitychange', syncNotifications);
    };
  }, [isLoggedIn, user?.id, isRestoringSession, fetchNotifications, maintenanceLocked]);

  return null;
};

const isOAuthPayloadOnRoot = (location: ReturnType<typeof useLocation>) => {
  if (location.pathname !== "/") return false;
  const params = new URLSearchParams(location.search);
  return (
    params.has("code") ||
    params.has("error") ||
    location.hash.includes("access_token=") ||
    location.hash.includes("refresh_token=")
  );
};

const AUTH_REQUIRED_PATHS = [
  "/admin",
  "/bookmarks",
  "/following",
  "/history",
  "/notifications",
  "/report",
  "/settings",
  "/upload",
];

const isAuthRequiredPath = (pathname: string) => {
  if (pathname === "/profile") return true;
  return AUTH_REQUIRED_PATHS.some((path) => pathname === path || pathname.startsWith(`${path}/`));
};

function MangaRoute({ chapter = false }: { chapter?: boolean }) {
  const { id } = useParams();
  if (id?.startsWith('fmp--') || id?.startsWith('dcn--')) {
    return <ProtectedRoute allowedRoles={['admin']}><LibraryPage chapterRoute={chapter} /></ProtectedRoute>;
  }
  return chapter ? <ChapterReader /> : <MangaDetail />;
}

// Only mount inside the successful access and maintenance gates. On a cold
// route, start its data alongside the chunk instead of waiting for Suspense.
function RouteLoading() {
  const fmp = useFmpOwner();
  const { pathname, search } = useLocation();
  const viewer = useUserStore(state => state.hasCheckedSession && state.isLoggedIn &&
    !state.isRestoringSession && state.user);
  const mature = useSettingsStore(state => state.settings.privacy.showMatureContent);
  useEffect(() => {
    if (!viewer || isAnimeSite) return;
    const list = pathname === '/bookmarks' ? 'bookmarks' : pathname === '/following' ? 'follows'
      : pathname === '/history' ? 'history' : null;
    if (list) {
      void queryClient.prefetchQuery(libraryListOptions(list));
    } else if (pathname === '/manga') {
      const params = new URLSearchParams(search);
      const source = params.get('source');
      if (source === 'truyenqq' || source === 'mangadex') return;
      const dcn = fmp ? viewer.id : '';
      const owner = source === 'damconuong' && dcn ? dcn : fmp || dcn;
      const page = Math.max(1, Math.floor(Number(params.get('page')) || 1));
      void queryClient.prefetchQuery(mixedBrowseOptions(queryClient, mixedFilters(params), mature, page,
        owner, (!!dcn && source === 'damconuong') || (!!fmp && source === 'fapmanga')));
    }
  }, [pathname, search, viewer, mature, fmp]);
  return <PageLoader />;
}

const AppContent = () => {
  const location = useLocation();
  const user = useUserStore(s => s.user);
  const browseSource = location.pathname === '/manga' ? new URLSearchParams(location.search).get('source') : null;
  const BrowseManga = browseSource === 'truyenqq' || browseSource === 'mangadex' ? SingleSourceBrowse : MixedBrowse;
  const fmp = useFmpOwner();
  useEffect(() => {
    const owners = fmp ? [fmp, user?.id] : [];
    queryClient.removeQueries({ predicate: ({queryKey: key}) => {
      if (key[0] === 'private-library') return !owners.includes(String(key[1]));
      if (key[0] === 'private-browse') return !owners.some(id => String(key[2]).startsWith('[' + JSON.stringify(id) + ','));
      return false;
    } });
  }, [user?.id, user?.role, fmp]);
  const [maintenance, setMaintenance] = useState<MaintenanceState | null>(null);
  const [maintenanceChecked, setMaintenanceChecked] = useState(false);
  const lockedByBan = hasBanLock();
  const allowWhenLocked = ['/banned', '/forbidden', '/login', '/register', '/forgot-password', '/auth/callback', '/support'];

  useEffect(() => {
    // Download only the requested page code while the maintenance check runs.
    // Rendering and API queries still wait for the existing access checks.
    const path = location.pathname;
    const page = path === '/' ? Index
      : path === '/manga' ? BrowseManga
        : /^\/(manga|chapter)\/(?:fmp|dcn)--/.test(path) ? LibraryPage
        : path.startsWith('/manga/') ? MangaDetail
          : path.startsWith('/chapter/') ? ChapterReader
            : path === '/search' ? SearchPage
              : path === '/following' ? FollowingPage
                : path === '/history' ? HistoryPage
                  : path === '/bookmarks' ? BookmarksPage : undefined;
    void page?.preload().catch(() => { /* React.lazy can retry on navigation. */ });
  }, [location.pathname, BrowseManga]);

  useEffect(() => {
    let cancelled = false;
    const loadMaintenance = () => {
      systemApi.getMaintenance()
        .then((data) => {
          if (cancelled) return;
          const next = data?.maintenance || data;
          setMaintenance(next?.enabled ? next : null);
        })
        .catch(() => {
          if (!cancelled) setMaintenance(null);
        })
        .finally(() => {
          if (!cancelled) setMaintenanceChecked(true);
        });
    };
    loadMaintenance();
    const timer = window.setInterval(loadMaintenance, 30000);
    window.addEventListener("focus", loadMaintenance);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", loadMaintenance);
    };
  }, []);

  useEffect(() => {
    const handleMaintenance = (event: Event) => {
      const next = (event as CustomEvent<MaintenanceState>).detail;
      setMaintenance(next?.enabled ? next : null);
      setMaintenanceChecked(true);
    };
    window.addEventListener(FORCE_MAINTENANCE_EVENT, handleMaintenance);
    return () => window.removeEventListener(FORCE_MAINTENANCE_EVENT, handleMaintenance);
  }, []);

  if (user?.isBanned && location.pathname !== '/banned') {
    return <Navigate to="/banned" replace />;
  }
  if (isOAuthPayloadOnRoot(location)) {
    return <Navigate to={`/auth/callback${location.search}${location.hash}`} replace />;
  }
  if (lockedByBan && !allowWhenLocked.includes(location.pathname)) {
    return <Navigate to="/banned" replace />;
  }
  if (!maintenanceChecked) {
    return (
      <SiteAccessGate>
        {/* Mount the same gate now so session/access checks overlap maintenance.
            Only the loader is revealed until maintenance also finishes. */}
        <div className="min-h-screen bg-background">
          <RouteScroll />
          <AuthLoader />
          <PageLoader />
        </div>
      </SiteAccessGate>
    );
  }
  const isAdmin = user?.role === "admin";
  const allowMaintenanceAuthPath = ["/login", "/auth/callback"].includes(location.pathname);
  const showMaintenanceLock =
    maintenance?.enabled && !isAdmin && !allowMaintenanceAuthPath;
  if (showMaintenanceLock) {
    return (
      <div className="flex min-h-screen flex-col bg-background">
        <RouteScroll />
        <AuthLoader maintenanceLocked />
        <Navbar maintenanceMode />
        <main className="flex-1">
          <MaintenancePage maintenance={maintenance!} />
        </main>
      </div>
    );
  }
  const isReader = location.pathname.startsWith('/chapter/') || (isAnimeSite && location.pathname.startsWith('/watch/'));
  const isAdminReview = location.pathname.startsWith('/admin/review/');
  const isBanned = location.pathname === '/banned';
  const isForbidden = location.pathname === '/forbidden';
  const isAuthCallback = location.pathname === '/auth/callback';
  const hideChrome = isReader || isAuthCallback || isAdminReview || isBanned || isForbidden;
  const maintenanceChrome = Boolean(maintenance?.enabled && !isAdmin);

  return (
    <SiteAccessGate>
    <div className="flex flex-col min-h-screen">
      {!isAnimeSite && <ReadingHistorySync />}
      <RouteScroll />
      <AuthLoader maintenanceLocked={Boolean(maintenance?.enabled && !isAdmin)} />
      {!hideChrome && (<Navbar maintenanceMode={maintenanceChrome} />)}
      <main className="flex-1">
        <RouteErrorBoundary resetKey={location.pathname}>
          <Suspense fallback={<RouteLoading />}>
            <AnimatePresence mode="wait">
              <Routes location={location} key={location.pathname}>
                <Route path="/" element={isAnimeSite ? <ProtectedRoute><AnimePage /></ProtectedRoute> : <Index />} />
                {isAnimeSite && <>
                  <Route path="/anime" element={<ProtectedRoute><AnimePage /></ProtectedRoute>} />
                  <Route path="/anime/:id" element={<ProtectedRoute><AnimePage /></ProtectedRoute>} />
                  <Route path="/watch/:id/:episode" element={<ProtectedRoute><AnimePage /></ProtectedRoute>} />
                </>}
                {!isAnimeSite && <>
                <Route path="/library/:book/:token?" element={<ProtectedRoute allowedRoles={['admin']}><LibraryPage /></ProtectedRoute>} />
                <Route path="/manga" element={<BrowseManga />} />
                <Route path="/manga/:source/:id" element={<MangaDetail />} />
                <Route path="/manga/:id" element={<MangaRoute />} />
                <Route path="/chapter/:id" element={<MangaRoute chapter />} />
                </>}
                <Route path="/search" element={isAnimeSite ? <ProtectedRoute><AnimePage /></ProtectedRoute> : <SearchPage />} />
                <Route path="/profile" element={<ProtectedRoute><Profile /></ProtectedRoute>} />
                <Route path="/profile/:userId" element={<PublicProfilePage />} />
                <Route path="/u/:userId" element={<PublicProfilePage />} />
                <Route path="/bookmarks" element={<ProtectedRoute>{isAnimeSite ? <AnimePage /> : <BookmarksPage />}</ProtectedRoute>} />
                <Route path="/history" element={<ProtectedRoute>{isAnimeSite ? <AnimePage /> : <HistoryPage />}</ProtectedRoute>} />
                <Route path="/settings" element={<ProtectedRoute><SettingsPage /></ProtectedRoute>} />
                <Route path="/notifications" element={<ProtectedRoute>{isAnimeSite ? <AnimePage /> : <NotificationsPage />}</ProtectedRoute>} />
                <Route path="/upload" element={<ProtectedRoute allowedRoles={['uploader','moderator','admin']}><UploadDashboard /></ProtectedRoute>} />
                <Route path="/upload/new" element={<ProtectedRoute allowedRoles={['uploader','moderator','admin']}><UploadChapter /></ProtectedRoute>} />
                <Route path="/upload/editor" element={<ProtectedRoute allowedRoles={['uploader','moderator','admin']}><UploadTranslationStudio /></ProtectedRoute>} />
                <Route path="/admin" element={<ProtectedRoute allowedRoles={['moderator','admin']}><AdminPanel /></ProtectedRoute>} />
                <Route path="/admin/review/:id" element={<ProtectedRoute allowedRoles={['moderator','admin']}><AdminChapterReview /></ProtectedRoute>} />
                <Route path="/rankings" element={isAnimeSite ? <ProtectedRoute><AnimePage /></ProtectedRoute> : <RankingsPage />} />
                <Route path="/login" element={<GuestRoute><LoginPage /></GuestRoute>} />
                <Route path="/register" element={<GuestRoute><RegisterPage /></GuestRoute>} />
                <Route path="/forgot-password" element={<GuestRoute><ForgotPasswordPage /></GuestRoute>} />
                <Route path="/auth/callback" element={<AuthCallbackPage />} />
                <Route path="/support" element={<SupportPage />} />
                <Route path="/contact" element={<ContactPage />} />
                <Route path="/following" element={<ProtectedRoute>{isAnimeSite ? <AnimePage /> : <FollowingPage />}</ProtectedRoute>} />
                <Route path="/report" element={<ProtectedRoute><ReportPage /></ProtectedRoute>} />
                <Route path="/about" element={<AboutPage />} />
                <Route path="/faq" element={<FaqPage />} />
                <Route path="/disclaimer" element={<DisclaimerPage />} />
                <Route path="/banned" element={<BannedPage />} />
                <Route path="/forbidden" element={<ForbiddenPage />} />
                <Route path="*" element={<NotFound />} />
              </Routes>
            </AnimatePresence>
          </Suspense>
        </RouteErrorBoundary>
      </main>
      {!hideChrome && !maintenanceChrome && <Footer />}
    </div>
    </SiteAccessGate>
  );
};

// Public documents have their own shell and mount no authentication, maintenance
// or catalog effects. Only these exact routes bypass the application gates.
export const AppRouter = () => {
  const location = useLocation();
  return (
    <RouteErrorBoundary resetKey={location.pathname}>
      <Suspense fallback={<PageLoader />}>
        <Routes>
          <Route path="/privacy" element={<LegalPage document="privacy" />} />
          <Route path="/terms" element={<LegalPage document="terms" />} />
          <Route path="*" element={<AppContent />} />
        </Routes>
      </Suspense>
    </RouteErrorBoundary>
  );
};

const App = () => (
  <QueryClientProvider client={queryClient}>
    <TooltipProvider>
      <Toaster />
      <Sonner />
      <BrowserRouter>
        <AppRouter />
      </BrowserRouter>
    </TooltipProvider>
  </QueryClientProvider>
);

export default App;
