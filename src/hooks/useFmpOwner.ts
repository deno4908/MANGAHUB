import { useSettingsStore } from '@/store/settingsStore';
import { useUserStore } from '@/store/userStore';

export function useAdultAdmin() {
  const viewer = useUserStore(s => s.user?.role === "admin" && s.isLoggedIn && s.hasCheckedSession && !s.isRestoringSession ? s.user?.id : '');
  const enabled = useSettingsStore(s => s.loaded && s.matureViewer === viewer && s.settings.privacy.showMatureContent);
  return enabled && viewer ? viewer : '';
}

export function useFmpOwner() {
  const admin = useAdultAdmin();
  return admin ? 'fmp:' + admin : '';
}
