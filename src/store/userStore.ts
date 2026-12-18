import { create } from 'zustand';
import { clearCoverCache } from '@/lib/coverCache';
import { clearPendingLibrary } from '@/lib/libraryPending';
import { User, Notification } from '@/types/manga';
import {
  authApi,
  clearBanLock,
  clearTokens,
  getAccessToken,
  hasSessionHint,
  notificationApi,
  shouldStopRestoringSession,
  wasLastRefreshFailureHard,
  wasLastRefreshFailureMissingToken,
} from '@/lib/api';

type AvatarCropArea = {
  x: number;
  y: number;
  width: number;
  height: number;
};

interface UserStore {
  user: User | null;
  isLoggedIn: boolean;
  notifications: Notification[];
  unreadCount: number;
  isLoading: boolean;
  hasCheckedSession: boolean;
  isRestoringSession: boolean;
  lastAuthRestoreError: string | null;

  // Auth
  login: (email: string, password: string, recaptchaToken?: string) => Promise<{ success: boolean; error?: string }>;
  register: (email: string, password: string, username: string, recaptchaToken?: string) => Promise<{ success: boolean; error?: string }>;
  logout: (
    scope?: 'local' | 'global' | 'others',
    options?: {
      server?: boolean;
      broadcast?: boolean;
      preserveBanLock?: boolean;
    },
  ) => void;
  loadUser: (options?: { force?: boolean }) => Promise<void>;

  // Notifications
  fetchNotifications: () => Promise<void>;
  markNotificationRead: (id: string) => void;
  markAllNotificationsRead: () => void;

  // Profile
  updateProfile: (data: Partial<Pick<User, 'username' | 'displayName' | 'bio' | 'avatar' | 'nameColor' | 'nameFont' | 'nameEffect'>>) => void;
  uploadAvatar: (file: File, cropArea?: AvatarCropArea) => Promise<{ success: boolean; avatarUrl?: string; error?: string }>;
}

function profileHasActiveVip(profile: any): boolean {
  if (!profile?.is_vip) return false;
  const expiry = String(profile.vip_expiry || '').trim();
  if (!expiry) return true;
  const expiresAt = Date.parse(expiry);
  return Number.isFinite(expiresAt) && expiresAt > Date.now();
}

function mapProfile(profile: any): User {
  return {
    id: profile.id || '',
    username: profile.username || '',
    displayName: profile.display_name || profile.displayName || '',
    email: profile.email || '',
    avatar: profile.avatar || '',
    bio: profile.bio || '',
    joinDate: profile.created_at || '',
    role: profile.role || 'reader',
    isVip: profileHasActiveVip(profile),
    vipExpiry: profile.vip_expiry || undefined,
    nameColor: profile.name_color || undefined,
    nameFont: profile.name_font || undefined,
    nameEffect: profile.name_effect || undefined,
    isBanned: profile.is_banned || false,
    banReason: profile.ban_reason || undefined,
    followedManga: [],
    bookmarks: [],
    readingHistory: [],
    comments: [],
    stats: {
      chaptersRead: profile.chapters_read || 0,
      totalReadingTime: profile.total_reading_time || 0,
      commentsPosted: profile.comments_posted || 0,
      readingStreak: profile.reading_streak || 0,
      weeklyActivity: [0, 0, 0, 0, 0, 0, 0],
    },
  };
}

let loadUserInFlight: Promise<void> | null = null;
let restoreRetryTimer: ReturnType<typeof setTimeout> | null = null;

function clearRestoreRetry() {
  if (!restoreRetryTimer) return;
  clearTimeout(restoreRetryTimer);
  restoreRetryTimer = null;
}

function scheduleRestoreRetry(loadUser: () => Promise<void>, delayMs = 15_000) {
  if (restoreRetryTimer) return;
  restoreRetryTimer = setTimeout(() => {
    restoreRetryTimer = null;
    loadUser().catch(() => {});
  }, delayMs);
}

function shouldKeepRestoringSession() {
  if (!wasLastRefreshFailureHard()) return hasSessionHint();
  if (wasLastRefreshFailureMissingToken() && !hasSessionHint()) return false;
  return !shouldStopRestoringSession();
}

function shouldRetryRefreshRestore() {
  if (!wasLastRefreshFailureHard()) return true;
  return shouldKeepRestoringSession();
}

const initialHasSessionHint = hasSessionHint();
const initialAccessToken = getAccessToken();

export const useUserStore = create<UserStore>((set, get) => ({
  user: null,
  isLoggedIn: !!initialAccessToken || initialHasSessionHint,
  notifications: [],
  unreadCount: 0,
  isLoading: false,
  hasCheckedSession: false,
  isRestoringSession: !initialAccessToken && initialHasSessionHint,
  lastAuthRestoreError: null,

  login: async (email, password, recaptchaToken) => {
    try {
      const data = await authApi.login(email, password, recaptchaToken);
      if (data.profile) {
        clearRestoreRetry();
        set({
          user: mapProfile(data.profile),
          isLoggedIn: true,
          hasCheckedSession: true,
          isRestoringSession: false,
          lastAuthRestoreError: null,
        });
        get().fetchNotifications();
        return { success: true };
      }
      return { success: false, error: data.error || 'Login failed' };
    } catch (e: any) {
      return { success: false, error: e.message };
    }
  },

  register: async (email, password, username, recaptchaToken) => {
    try {
      const data = await authApi.register(email, password, username, undefined, recaptchaToken);
      return { success: true };
    } catch (e: any) {
      return { success: false, error: e.message };
    }
  },

  logout: (scope = 'local', options = {}) => {
    clearPendingLibrary();
    clearCoverCache();
    clearRestoreRetry();
    if (options.server !== false) {
      authApi.logout(scope).catch(() => {});
    }
    clearTokens({ broadcast: options.broadcast });
    if (!options.preserveBanLock) {
      clearBanLock();
    }
    set({
      user: null,
      isLoggedIn: false,
      notifications: [],
      unreadCount: 0,
      hasCheckedSession: true,
      isLoading: false,
      isRestoringSession: false,
      lastAuthRestoreError: null,
    });
  },

  loadUser: async (options = {}) => {
    const force = Boolean(options?.force);
    if (!force && loadUserInFlight) {
      return loadUserInFlight;
    }
    if (!getAccessToken() && !hasSessionHint()) {
      clearRestoreRetry();
      set({
        user: null,
        isLoggedIn: false,
        notifications: [],
        unreadCount: 0,
        isLoading: false,
        hasCheckedSession: true,
        isRestoringSession: false,
        lastAuthRestoreError: null,
      });
      return;
    }

    const run = (async () => {
    let restoredSessionData: any = null;
    set({
      isLoading: true,
      isRestoringSession: !getAccessToken(),
      lastAuthRestoreError: null,
    });
    try {
      if (!getAccessToken()) {
        const refreshResult = await authApi.refreshDetailed({ force: true });
        const refreshed = Boolean(refreshResult?.ok);
        if (!refreshed) {
          if (refreshResult?.banned) {
            clearRestoreRetry();
            set({
              user: null,
              isLoggedIn: false,
              notifications: [],
              unreadCount: 0,
              hasCheckedSession: true,
              isLoading: false,
              isRestoringSession: false,
              lastAuthRestoreError: null,
            });
            return;
          }
          if (!shouldRetryRefreshRestore()) {
            clearRestoreRetry();
            clearTokens();
            set({
              user: null,
              isLoggedIn: false,
              isRestoringSession: false,
              lastAuthRestoreError: 'session-expired',
            });
            return;
          }

          set({
            user: null,
            isLoggedIn: true,
            isRestoringSession: true,
            lastAuthRestoreError: wasLastRefreshFailureHard() ? 'refresh-pending' : 'refresh-retryable',
          });
          scheduleRestoreRetry(() => get().loadUser({ force: true }), refreshResult?.retryInMs ?? 3_000);
          return;
        }
        if (refreshResult?.data?.profile) {
          restoredSessionData = refreshResult.data;
        }
      }

      const data = restoredSessionData || await authApi.getMe();
      if (data.profile) {
        clearRestoreRetry();
        const user = mapProfile(data.profile);
        set({
          user,
          isLoggedIn: true,
          hasCheckedSession: true,
          isLoading: false,
          isRestoringSession: false,
          lastAuthRestoreError: null,
        });
        void get().fetchNotifications();

        // Stats are optional and must never block route rendering.
        void import('@/lib/api')
          .then(({ userApi }) => userApi.getStats())
          .then((statsData) => {
            const s = statsData?.stats;
            if (!s) return;
            set((state) => {
              if (!state.user || state.user.id !== user.id) return state;
              return {
                user: {
                  ...state.user,
                  stats: {
                    ...state.user.stats,
                    chaptersRead: s.chapters_read ?? state.user.stats.chaptersRead,
                    totalReadingTime: s.total_reading_time ?? state.user.stats.totalReadingTime,
                    commentsPosted: s.comments_posted ?? state.user.stats.commentsPosted,
                    readingStreak: s.reading_streak ?? state.user.stats.readingStreak,
                    weeklyActivity: s.weekly_activity ?? state.user.stats.weeklyActivity,
                  },
                },
              };
            });
          })
          .catch(() => {});
      } else {
        clearRestoreRetry();
        clearTokens();
        set({
          user: null,
          isLoggedIn: false,
          isRestoringSession: false,
          lastAuthRestoreError: 'profile-missing',
        });
      }
    } catch (e: any) {
      if (e?.message === 'BANNED') {
        // The API client has already dropped the local token and broadcast the
        // ban. Never rebuild an authenticated state after that response.
        clearRestoreRetry();
        set({
          user: null,
          isLoggedIn: false,
          notifications: [],
          unreadCount: 0,
          hasCheckedSession: true,
          isRestoringSession: false,
          lastAuthRestoreError: null,
        });
      } else {
        // Only clear session on definitive auth failures (401), NOT on network
        // errors, timeouts or server errors (5xx) - prevents false logout.
        const msg: string = e?.message || '';
        const isAuthFailure =
          msg.includes('401') ||
          msg.toLowerCase().includes('unauthorized') ||
          msg.toLowerCase().includes('invalid token') ||
          msg.toLowerCase().includes('token expired');

        if (isAuthFailure) {
          if (!shouldRetryRefreshRestore()) {
            clearRestoreRetry();
            clearTokens();
            set({
              user: null,
              isLoggedIn: false,
              isRestoringSession: false,
              lastAuthRestoreError: msg || 'session-expired',
            });
          } else {
            set({
              user: null,
              isLoggedIn: true,
              isRestoringSession: true,
              lastAuthRestoreError: msg || 'refresh-pending',
            });
            scheduleRestoreRetry(() => get().loadUser({ force: true }), 3_000);
          }
        } else if (hasSessionHint() || getAccessToken()) {
          set({
            isLoggedIn: true,
            isRestoringSession: true,
            lastAuthRestoreError: msg || 'restore-pending',
          });
          scheduleRestoreRetry(() => get().loadUser({ force: true }), 5_000);
        }
        // else: network/5xx error - keep the user logged in, just skip setting user
      }
    } finally {
      set({ isLoading: false, hasCheckedSession: true });
    }
    })();

    loadUserInFlight = run;
    try {
      return await run;
    } finally {
      if (loadUserInFlight === run) {
        loadUserInFlight = null;
      }
    }
  },

  fetchNotifications: async () => {
    try {
      const data = await notificationApi.getAll();
      const notifs: Notification[] = (data.notifications || []).map((n: any) => ({
        id: n.id,
        type: n.type,
        title: n.title,
        message: n.message,
        mangaId: n.manga_slug,
        chapterId: n.chapter_id,
        read: n.is_read,
        createdAt: n.created_at,
      }));
      set({ notifications: notifs, unreadCount: data.unread_count || 0 });
    } catch {
      // Not logged in or error
    }
  },

  markNotificationRead: async (id) => {
    set(state => ({
      notifications: state.notifications.map(n => n.id === id ? { ...n, read: true } : n),
      unreadCount: Math.max(0, state.unreadCount - 1),
    }));
    notificationApi.markRead(id).catch(() => {});
  },

  markAllNotificationsRead: () => {
    set(state => ({
      notifications: state.notifications.map(n => ({ ...n, read: true })),
      unreadCount: 0,
    }));
    notificationApi.markAllRead().catch(() => {});
  },

  updateProfile: async (data) => {
    const { user } = get();
    if (!user) return;
    const previousUser = user;
    set({ user: { ...user, ...data } });
    // Persist to backend
    try {
      const { userApi } = await import('@/lib/api');
      const apiData: Record<string, any> = {};
      if (data.displayName !== undefined) apiData.display_name = data.displayName;
      if (data.bio !== undefined) apiData.bio = data.bio;
      if (data.avatar !== undefined) apiData.avatar = data.avatar;
      if (data.nameColor !== undefined) apiData.name_color = data.nameColor;
      if (data.nameFont !== undefined) apiData.name_font = data.nameFont;
      if (data.nameEffect !== undefined) apiData.name_effect = data.nameEffect;
      if (Object.keys(apiData).length > 0) {
        await userApi.updateProfile(apiData);
      }
    } catch {
      set({ user: previousUser });
    }
  },

  uploadAvatar: async (file, cropArea) => {
    const { user } = get();
    if (!user) return { success: false, error: 'Chưa đăng nhập' };

    try {
      const { userApi } = await import('@/lib/api');
      const res = await userApi.uploadAvatar(file, cropArea);
      const avatarUrl = res?.avatar_url || res?.profile?.avatar;
      if (!avatarUrl) return { success: false, error: 'Không nhận được URL avatar' };

      set((state) => ({
        user: state.user ? { ...state.user, avatar: avatarUrl } : state.user,
      }));
      return { success: true, avatarUrl };
    } catch (e: any) {
      return { success: false, error: e?.message || 'Upload avatar thất bại' };
    }
  },
}));
