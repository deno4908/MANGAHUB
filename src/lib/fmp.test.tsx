import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, it, expect } from 'vitest';
import BrowseSourceTabs from '@/components/manga/BrowseSourceTabs';
import { useSettingsStore } from '@/store/settingsStore';
import { useUserStore } from '@/store/userStore';
import { libraryChapterPath, libraryPath } from '@/hooks/usePrivateLibrary';
import { adaptListData } from './adapters';
import { fmpChapterNumber, libraryBase, libraryBook, libraryId } from './fmp';

it('keeps decimal chapters and special names distinct', () => {
  expect(fmpChapterNumber('Chương 12,5')).toBe(12.5);
  expect(fmpChapterNumber('0')).toBe(0);
  expect(fmpChapterNumber('Bonus 3')).toBe(-1);
  expect(fmpChapterNumber('Oneshot')).toBe(-1);
});

const initialUser = useUserStore.getState();
const initialSettings = useSettingsStore.getState();
afterEach(() => {
  cleanup();
  useSettingsStore.setState(initialSettings);
  useUserStore.setState(initialUser);
});

it('only shows the tab for the signed-in viewer with a confirmed opt-in', () => {
  const viewer = {id: 'test-user', role: 'reader', username:'test', displayName:'Test',
    avatar:'', bio:'', joinDate:'', followedManga:[], bookmarks:[], readingHistory:[], comments:[],
    stats:{chaptersRead:0, totalReadingTime:0, commentsPosted:0, readingStreak:0, weeklyActivity:[]}} satisfies typeof initialUser.user;
  useUserStore.setState({isLoggedIn: true, hasCheckedSession: true, isRestoringSession: false, user: viewer});
  const settings = initialSettings.settings;
  useSettingsStore.setState({loaded: true, settings: {...settings, privacy: {...settings.privacy, showMatureContent: true}}});
  render(<BrowseSourceTabs active="all" onChange={() => {}}/>);
  expect(screen.queryByText('FapManga')).toBeNull();
  act(() => useSettingsStore.setState({matureViewer: 'test-user'}));
  expect(screen.queryByText('FapManga')).toBeNull();
  act(() => useUserStore.setState({user:{...viewer, role:'admin'}}));
  expect(screen.getByText('FapManga')).toBeTruthy();
  expect(screen.queryByText('Dâm Cô Nương')).toBeTruthy();
  act(() => useUserStore.setState({user: {...viewer, id: 'another-user'}}));
  expect(screen.queryByText('FapManga')).toBeNull();
  act(() => {
    useUserStore.setState({user: viewer});
    useSettingsStore.setState({settings: {...settings, privacy: {...settings.privacy, showMatureContent: false}}});
  });
  expect(screen.queryByText('FapManga')).toBeNull();
});

it('uses the existing card, pagination and reader contracts without a QQ fallback', () => {
  const row = {source: 'fapmanga', id: 'fmp-12', name: 'Example', author: ['A'], category: [{name:'Drama', slug:'drama'}],
    latest: '2', latestToken: 'fmp-ch-12--34', updatedAt: '2026-01-01T00:00:00Z', cover_url: 'https://example.test/cover.jpg'};
  const page = adaptListData({data: {items: [row], params: {pagination: {totalItems: 25, totalItemsPerPage: 24}}}});
  expect(page.totalPages).toBe(2);
  const item = page.items[0];
  expect(item).toMatchObject({isMature:true, source: 'fapmanga', author:'A', genres:['Drama'], cover: row.cover_url});
  const book = libraryBook(item.id);
  expect(libraryId(book)).toBe(item.id);
  expect(libraryPath(item.id)).toBe('/manga/fmp--12');
  expect(libraryChapterPath(book, item.chapters[0].id)).toBe('/chapter/fmp--12.fmp-ch-12--34');
  expect(libraryBase(item.chapters[0].id)).toBe('/api/fmp');
  expect(libraryBase('dcn-p-123')).toBe('/api/admin/library');
});
