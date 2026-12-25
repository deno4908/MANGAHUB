import { useFmpOwner } from '@/hooks/useFmpOwner';
import { privateSource } from '@/lib/fmp';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { useState, useRef, useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Search, Menu, X, User, Home, Compass, History, Bell, Shuffle, Settings, LogOut, LogIn, Bookmark, Trophy, LifeBuoy, Heart, ShieldCheck, Upload, Loader2 } from 'lucide-react';
import { useUserStore } from '@/store/userStore';
import { mangaApi, animeRequest } from '@/lib/api';
import { adaptMangaItem } from '@/lib/adapters';
import { libraryPath, useLibraryNotifications, useLibraryOwner } from '@/hooks/usePrivateLibrary';
import { useMangaSuggestions } from '@/hooks/useMangaSuggestions';
import { useSettingsStore } from '@/store/settingsStore';
import SuggestionCover from '@/components/manga/SuggestionCover';
import SuggestionChapter from '@/components/manga/SuggestionChapter';
import { notificationReaderState } from '@/lib/readerMetadata';
import { getMangaDetailPath } from '@/lib/mangaLinks';
import BrandLogo from '@/components/manga/BrandLogo';
import { isAnimeSite } from '@/lib/siteMode';
import { type Anime } from '@/lib/anime';
import { useAnimeBrowse, useAdultBrowse, useAdultEnabled } from '@/hooks/useAnimeApi';
import type { Manga } from '@/types/manga';

function compactAuthorText(author: string): string {
  const parts = String(author || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  if (parts.length <= 2) return parts.join(', ');
  return `${parts.slice(0, 2).join(', ')}...`;
}

type NavbarProps = {
  maintenanceMode?: boolean;
  anime?: boolean;
};

const Navbar = ({ maintenanceMode = false, anime = isAnimeSite }: NavbarProps) => {
  const [isMenuOpen, setIsMenuOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [showSearch, setShowSearch] = useState(false);
  const [dismissedSearch, setDismissedSearch] = useState(false);
  const [showProfileMenu, setShowProfileMenu] = useState(false);
  const profileRef = useRef<HTMLDivElement>(null);
  const [showNotifications, setShowNotifications] = useState(false);
  const [loadingRandom, setLoadingRandom] = useState(false);
  const searchRef = useRef<HTMLDivElement>(null);
  const mobileSearchRef = useRef<HTMLDivElement>(null);
  const notifRef = useRef<HTMLDivElement>(null);
  const location = useLocation();
  const navigate = useNavigate();
  const { isLoggedIn, user, logout } = useUserStore();
  const { notifications, markNotificationRead, markAllNotificationsRead } = useLibraryNotifications(
    !showNotifications && (location.pathname === '/' || location.pathname === '/manga'), !anime
  );
  const showMature = useSettingsStore(s => s.settings.privacy.showMatureContent);
  const libraryOwner = useLibraryOwner();
  const fmp = useFmpOwner();
  const searchClient = useQueryClient();
  const search = useMangaSuggestions(searchQuery, { enabled: !anime && !maintenanceMode && !dismissedSearch,
    showMature, fmp: !!fmp, library: Boolean(libraryOwner), client: searchClient, viewerKey: isLoggedIn ? user?.id || 'restoring' : 'guest' });
  const animeQuery = searchQuery.trim().toLocaleLowerCase('vi');
  const [animeKeyword, setAnimeKeyword] = useState('');
  useEffect(() => {if(!anime)return;const timer=setTimeout(()=>setAnimeKeyword(animeQuery),250);return()=>clearTimeout(timer);},[anime,animeQuery]);
  const adultEnabled = useAdultEnabled();
  const animeSuggestionsEnabled = anime && !maintenanceMode && !dismissedSearch && animeKeyword.length >= 2;
  const animeSearch = useAnimeBrowse('q=' + encodeURIComponent(animeKeyword), animeSuggestionsEnabled);
  const adultSearch = useAdultBrowse('q=' + encodeURIComponent(animeKeyword), animeSuggestionsEnabled && adultEnabled);
  const adultHints = adultEnabled ? (adultSearch.data?.items || []) : [];
  const suggestions: (Manga | Anime)[] = anime
    ? !dismissedSearch && animeQuery.length >= 2 && animeKeyword === animeQuery ? [...adultHints.slice(0,3), ...(animeSearch.data?.items || [])].slice(0,6) : []
    : search.items.filter(m => m.source === 'fapmanga' ? !!fmp : m.source !== 'damconuong' || libraryOwner);
  const showSuggestions = anime ? !dismissedSearch && animeQuery.length >= 2
    : suggestions.length > 0 || search.loading || search.settled;
  const suggestionPath = (item: Manga | Anime) => 'originalTitle' in item ? '/anime/' + item.id
    : privateSource(item.source) ? libraryPath(item.id) : getMangaDetailPath(item.id);
  const suggestionsLoading = anime ? animeKeyword !== animeQuery || animeSearch.isFetching || (adultEnabled && adultSearch.isFetching) : search.loading;
  const animeSuggestionsFailed = animeSearch.isError && (!adultEnabled || adultSearch.isError);
  const searchMessage = anime ? suggestionsLoading ? 'Đang tìm anime…' : animeSuggestionsFailed ? 'Chưa tải được gợi ý. Vui lòng thử lại.' : 'Không tìm thấy anime phù hợp.' : search.loading ? 'Đang tìm truyện…'
    : search.failed ? 'Chưa tải được gợi ý. Vui lòng thử lại.' : 'Không tìm thấy truyện phù hợp.';
  const clearSuggestions = () => setDismissedSearch(true);
  const changeSearch = (value: string) => { setDismissedSearch(false); setSearchQuery(value); };
  const unreadCount = notifications.filter(n => !n.read).length;

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault();
    if (maintenanceMode) return;
    if (searchQuery.trim()) {
      navigate(`/search?q=${encodeURIComponent(searchQuery)}`);
      setSearchQuery(''); setShowSearch(false); clearSuggestions();
    }
  };

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (searchRef.current && !searchRef.current.contains(e.target as Node) && !mobileSearchRef.current?.contains(e.target as Node)) clearSuggestions();
      if (notifRef.current && !notifRef.current.contains(e.target as Node)) setShowNotifications(false);
      if (profileRef.current && !profileRef.current.contains(e.target as Node)) setShowProfileMenu(false);
    };
    document.addEventListener('click', handler);
    return () => document.removeEventListener('click', handler);
  }, []);

  useEffect(() => { setIsMenuOpen(false); setShowProfileMenu(false); setShowNotifications(false); }, [location.pathname]);
  useEffect(() => { if (anime) document.title = 'AnimeHub — MangaHub'; }, [anime]);

  const handleRandom = async () => {
    if (maintenanceMode) return;
    if (loadingRandom) return;
    setLoadingRandom(true);
    try {
      if(anime) {const item=await animeRequest<{slug:string}>('/random');if(item.slug)navigate('/anime/'+item.slug);return;}
      const data = await mangaApi.getRandom();
      const previewManga = data?.item ? adaptMangaItem(data.item) : null;
      const identifier = previewManga?.id || data?.id || data?.item?._id || data?.item?.id || data?.slug;
      if (identifier) {
        navigate(getMangaDetailPath(identifier, previewManga?.source || data.source), {
          state: previewManga ? { previewManga } : undefined,
        });
      }
    } catch { /* ignore */ }
    finally { setLoadingRandom(false); }
  };

  const navLinks = [
    { to: '/', label: 'Trang chủ', icon: Home },
    { to: anime ? '/anime' : '/manga', label: 'Khám phá', icon: Compass },
    { to: '/rankings', label: 'Bảng xếp hạng', icon: Trophy },
  ];

  const profileLinks = [
    { to: '/profile', label: 'Trang cá nhân', icon: User },
    { to: '/bookmarks', label: 'Đã lưu', icon: Bookmark },
    { to: '/following', label: 'Đang theo dõi', icon: Heart },
    { to: '/history', label: anime ? 'Lịch sử xem' : 'Lịch sử', icon: History },
    { to: '/settings', label: 'Cài đặt', icon: Settings },
    { to: '/support', label: 'Hỗ trợ', icon: LifeBuoy },
  ];

  const currentRole = String(user?.role || 'reader').toLowerCase();
  const canUpload = ['uploader', 'moderator', 'admin'].includes(currentRole);
  const canManage = ['moderator', 'admin'].includes(currentRole);
  const privilegedProfileLinks = [
    ...(canManage ? [{ to: '/admin', label: 'Quản trị', icon: ShieldCheck }] : []),
    ...(canUpload && !anime ? [{ to: '/upload', label: 'Đăng truyện', icon: Upload }] : []),
  ];

  const isActive = (path: string) => location.pathname === path;

  if (maintenanceMode) {
    return (
      <nav className="sticky top-0 z-50 h-14 border-b border-border bg-card">
        <div className="container mx-auto h-full px-4">
          <div className="flex h-full items-center justify-between gap-3">
            <BrandLogo />
            {isLoggedIn ? (
              <button
                type="button"
                onClick={() => {
                  logout();
                  setShowProfileMenu(false);
                  navigate("/login", { replace: true });
                }}
                className="inline-flex items-center gap-2 rounded-lg border border-border px-3 py-1.5 text-sm font-bold text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <LogOut className="h-4 w-4" />
                {"\u0110\u0103ng xu\u1ea5t"}
              </button>
            ) : (
              <Link
                to="/login"
                className="inline-flex items-center gap-2 rounded-lg bg-primary px-3 py-1.5 text-sm font-bold text-primary-foreground transition-colors hover:bg-primary/90"
              >
                <LogIn className="h-4 w-4" />
                {"\u0110\u0103ng nh\u1eadp"}
              </Link>
            )}
          </div>
        </div>
      </nav>
    );
  }

  return (
    <nav className="sticky top-0 z-50 bg-card border-b border-border h-14">
      <div className="container mx-auto px-4 h-full">
        <div className="flex items-center justify-between h-full gap-3">
          {/* Logo */}
          <BrandLogo />

          {/* Nav links */}
          <div className="hidden lg:flex items-center gap-1">
            {navLinks.map(link => (
              <Link key={link.to} to={link.to}
                className={`px-3.5 py-1.5 text-sm font-medium transition-colors ${
                  isActive(link.to) ? 'text-primary' : 'text-muted-foreground hover:text-foreground'
                }`}>
                {link.label}
              </Link>
            ))}
            <button onClick={handleRandom} disabled={loadingRandom}
              className="flex items-center gap-1 px-3.5 py-1.5 text-sm font-medium text-muted-foreground hover:text-foreground transition-colors">
              <Shuffle className="w-3.5 h-3.5" /> {loadingRandom ? 'Đang chọn...' : 'Ngẫu nhiên'}
            </button>
          </div>

          {/* Search */}
          <div ref={searchRef} className="hidden sm:block flex-1 max-w-sm mx-4 relative">
            <form onSubmit={handleSearch}>
              <div className="relative">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                <input type="text" value={searchQuery} onChange={e => changeSearch(e.target.value)} onFocus={() => setDismissedSearch(false)}
                  placeholder={anime ? 'Tìm anime...' : 'Tìm truyện, tác giả...'}
                  className="w-full pl-9 pr-4 py-1.5 rounded-lg bg-muted border border-border text-sm placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary/20 focus:border-primary/40 transition-all" />
              </div>
            </form>
            <AnimatePresence>
              {showSuggestions && (
                <motion.div initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }}
                  className="absolute top-full left-0 right-0 mt-1.5 bg-card rounded-lg border border-border p-1 shadow-elevated z-50">
                  {suggestions.map(m => (
                    <Link key={m.id} to={suggestionPath(m)} onClick={() => { setSearchQuery(''); clearSuggestions(); }}
                      className="flex items-center gap-3 px-3 py-2 rounded-md hover:bg-muted transition-colors">
                      {'originalTitle' in m ? <img src={m.poster || '/no-cover.svg'} alt="" loading="lazy" referrerPolicy="no-referrer" className="w-10 h-14 shrink-0 rounded object-cover" /> : <SuggestionCover manga={m} />}
                      <div className="min-w-0">
                        <p className="text-sm font-semibold line-clamp-1">{m.title}</p>
                        <p className="text-[10px] text-muted-foreground line-clamp-1">{'originalTitle' in m ? (m.adult ? '18+' : m.originalTitle) + ' · ' + m.episodes + ' tập' : privateSource(m.source) ? m.chapters[0]?.title : <>{compactAuthorText(m.author)} · <SuggestionChapter manga={m} /></>}</p>
                      </div>
                    </Link>
                  ))}
                  {(suggestionsLoading || !suggestions.length) && (
                    <p role="status" className="flex items-center gap-2 px-3 py-2 text-xs text-muted-foreground">
                      {suggestionsLoading && <Loader2 className="h-3 w-3 animate-spin" />}{searchMessage}
                    </p>
                  )}
                  <button
                    type="button"
                    onPointerDown={(e) => {
                      e.preventDefault();
                      const q = searchQuery.trim();
                      if (!q) return;
                      setSearchQuery('');
                      clearSuggestions();
                      navigate(`/search?q=${encodeURIComponent(q)}`);
                    }}
                    className="block w-full text-center text-xs text-primary font-semibold py-2 rounded-md hover:bg-primary/5 transition-colors"
                  >
                    Xem tất cả kết quả →
                  </button>
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          {/* Right actions */}
          <div className="flex items-center gap-1">
            <button aria-label="Mở tìm kiếm" className="sm:hidden p-2 hover:bg-muted rounded-lg transition-colors" onClick={() => setShowSearch(!showSearch)}>
              <Search className="w-4 h-4 text-muted-foreground" />
            </button>
            {isLoggedIn ? (
              <>
                {/* Notifications */}
                <div ref={notifRef} className="relative">
                  <button aria-label="Thông báo" aria-expanded={showNotifications} onClick={() => setShowNotifications(!showNotifications)} className="p-2 hover:bg-muted rounded-lg transition-colors relative">
                    <Bell className="w-4 h-4 text-muted-foreground" />
                    {unreadCount > 0 && (
                      <span className="absolute -top-0.5 -right-0.5 w-4 h-4 rounded-full bg-primary text-[9px] font-bold flex items-center justify-center text-primary-foreground">
                        {unreadCount}
                      </span>
                    )}
                  </button>
                  <AnimatePresence>
                    {showNotifications && (
                      <motion.div initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }}
                        className="fixed sm:absolute inset-x-3 sm:inset-x-auto top-14 sm:top-full sm:right-0 sm:mt-2 sm:w-80 bg-card rounded-lg border border-border shadow-elevated z-50 overflow-hidden">
                        <div className="flex items-center justify-between px-4 py-3 border-b border-border">
                          <p className="text-sm font-bold">Thông báo</p>
                          {unreadCount > 0 && <button onClick={markAllNotificationsRead} className="text-[10px] text-primary font-semibold hover:underline">Đã đọc hết</button>}
                        </div>
                        <div className="max-h-80 overflow-y-auto">
                          {notifications.length > 0 ? notifications.map(n => (
                            <button key={n.id} onClick={() => {
                              if (!n.read) markNotificationRead(n.id);
                              if (n.chapterId) navigate(`/chapter/${n.chapterId}`, { state: notificationReaderState(n) });
                              else if (n.mangaId) navigate(getMangaDetailPath(n.mangaId));
                              setShowNotifications(false);
                            }}
                              className={`w-full text-left px-4 py-3 border-b border-border/50 last:border-0 hover:bg-muted transition-colors ${!n.read ? 'bg-primary/3' : ''}`}>
                              <p className="text-xs font-bold">{n.title}</p>
                              <p className="text-[11px] text-muted-foreground line-clamp-2 mt-0.5">{n.message}</p>
                              <p className="text-[10px] text-muted-foreground mt-1">{timeAgoVi(n.createdAt)}</p>
                            </button>
                          )) : <div className="px-4 py-8 text-center text-muted-foreground text-sm">Không có thông báo</div>}
                        </div>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
                {/* Profile dropdown */}
                <div ref={profileRef} className="relative">
                  <button aria-label="Tài khoản" aria-expanded={showProfileMenu} onClick={() => setShowProfileMenu(!showProfileMenu)} className="p-2 hover:bg-muted rounded-lg transition-colors">
                    <User className="w-4 h-4 text-muted-foreground" />
                  </button>
                  <AnimatePresence>
                    {showProfileMenu && (
                      <motion.div initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }}
                        className="absolute top-full right-0 mt-2 w-48 bg-card rounded-lg border border-border p-1 shadow-elevated z-50">
                        {privilegedProfileLinks.length > 0 && (
                          <>
                            {privilegedProfileLinks.map(link => (
                              <Link key={link.to} to={link.to}
                                className={`flex items-center gap-2.5 px-3 py-2 rounded-md text-sm font-medium transition-colors ${
                                  isActive(link.to) ? 'text-primary bg-primary/5' : 'text-muted-foreground hover:text-foreground hover:bg-muted'
                                }`}>
                                <link.icon className="w-4 h-4" />{link.label}
                              </Link>
                            ))}
                            <div className="border-t border-border my-1" />
                          </>
                        )}
                        {profileLinks.map(link => (
                          <Link key={link.to} to={link.to}
                            className={`flex items-center gap-2.5 px-3 py-2 rounded-md text-sm font-medium transition-colors ${
                              isActive(link.to) ? 'text-primary bg-primary/5' : 'text-muted-foreground hover:text-foreground hover:bg-muted'
                            }`}>
                            <link.icon className="w-4 h-4" />{link.label}
                          </Link>
                        ))}
                        <div className="border-t border-border my-1" />
                        <button onClick={() => { logout(); setShowProfileMenu(false); }} className="flex items-center gap-2.5 px-3 py-2 rounded-md text-sm font-medium text-muted-foreground hover:text-foreground hover:bg-muted transition-colors w-full">
                          <LogOut className="w-4 h-4" /> Đăng xuất
                        </button>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              </>
            ) : (
              <Link to="/login" className="px-4 py-1.5 rounded-lg bg-primary text-primary-foreground text-sm font-semibold hover:bg-primary/90 transition-colors">
                Đăng nhập
              </Link>
            )}
            <button aria-label="Mở menu" aria-expanded={isMenuOpen} className="lg:hidden p-2 hover:bg-muted rounded-lg transition-colors" onClick={() => setIsMenuOpen(!isMenuOpen)}>
              {isMenuOpen ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}
            </button>
          </div>
        </div>
      </div>

      {/* Mobile search */}
      <AnimatePresence>
        {showSearch && (
          <motion.div ref={mobileSearchRef} initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }}
            className="sm:hidden border-t border-border bg-card">
            <form onSubmit={handleSearch} className="p-3">
              <input type="text" value={searchQuery} onChange={e => changeSearch(e.target.value)} onFocus={() => setDismissedSearch(false)} placeholder={anime ? 'Tìm anime...' : 'Tìm truyện...'}
                className="w-full px-4 py-2 rounded-lg bg-muted border border-border text-sm placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-primary/20" autoFocus />
            </form>
            {showSuggestions && (
              <div className="border-t border-border max-h-72 overflow-y-auto">
                {suggestions.map(m => (
                  <Link key={m.id} to={suggestionPath(m)} onClick={() => { setSearchQuery(''); clearSuggestions(); setShowSearch(false); }}
                    className="flex items-center gap-3 px-4 py-2.5 hover:bg-muted transition-colors">
                    {'originalTitle' in m ? <img src={m.poster || '/no-cover.svg'} alt="" loading="lazy" referrerPolicy="no-referrer" className="w-10 h-14 shrink-0 rounded object-cover" /> : <SuggestionCover manga={m} />}
                    <div className="min-w-0">
                      <p className="text-sm font-semibold line-clamp-1">{m.title}</p>
                      <p className="text-[10px] text-muted-foreground line-clamp-1">{'originalTitle' in m ? (m.adult ? '18+' : m.originalTitle) + ' · ' + m.episodes + ' tập' : privateSource(m.source) ? m.chapters[0]?.title : <>{compactAuthorText(m.author)} · <SuggestionChapter manga={m} /></>}</p>
                    </div>
                  </Link>
                ))}
                {(suggestionsLoading || !suggestions.length) && (
                  <p role="status" className="flex items-center gap-2 px-4 py-2 text-xs text-muted-foreground">
                    {suggestionsLoading && <Loader2 className="h-3 w-3 animate-spin" />}{searchMessage}
                  </p>
                )}
                <button
                  type="button"
                  onPointerDown={(e) => {
                    e.preventDefault();
                    const q = searchQuery.trim();
                    if (!q) return;
                    setSearchQuery('');
                    clearSuggestions();
                    setShowSearch(false);
                    navigate(`/search?q=${encodeURIComponent(q)}`);
                  }}
                  className="block w-full text-center text-xs text-primary font-semibold py-2.5 hover:bg-primary/5 transition-colors border-t border-border"
                >
                  Xem tất cả kết quả →
                </button>
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>

      {/* Mobile menu */}
      <AnimatePresence>
        {isMenuOpen && (
          <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }}
            className="lg:hidden border-t border-border overflow-hidden bg-card">
            <div className="container mx-auto px-4 py-2 space-y-0.5">
              {navLinks.map(link => (
                <Link key={link.to} to={link.to}
                  className={`flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors ${
                    isActive(link.to) ? 'text-primary bg-primary/5' : 'text-muted-foreground hover:text-foreground hover:bg-muted'}`}>
                  <link.icon className="w-4 h-4" />{link.label}
                </Link>
              ))}
              <button onClick={handleRandom} disabled={loadingRandom} className="flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium text-muted-foreground hover:text-foreground hover:bg-muted transition-colors w-full disabled:opacity-60 disabled:cursor-not-allowed">
                <Shuffle className="w-4 h-4" /> {loadingRandom ? 'Đang chọn...' : 'Ngẫu nhiên'}
              </button>
              <div className="border-t border-border my-1" />
              {isLoggedIn && privilegedProfileLinks.map(link => (
                <Link key={link.to} to={link.to}
                  className={`flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors ${
                    isActive(link.to) ? 'text-primary bg-primary/5' : 'text-muted-foreground hover:text-foreground hover:bg-muted'}`}>
                  <link.icon className="w-4 h-4" />{link.label}
                </Link>
              ))}
              {isLoggedIn && privilegedProfileLinks.length > 0 && <div className="border-t border-border my-1" />}
              {profileLinks.map(link => (
                <Link key={link.to} to={link.to}
                  className={`flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors ${
                    isActive(link.to) ? 'text-primary bg-primary/5' : 'text-muted-foreground hover:text-foreground hover:bg-muted'}`}>
                  <link.icon className="w-4 h-4" />{link.label}
                </Link>
              ))}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </nav>
  );
};

function timeAgoVi(dateStr: string): string {
  const diff = Date.now() - new Date(dateStr).getTime();
  const min = Math.floor(diff / 60000);
  if (min < 1) return 'Vừa xong';
  if (min < 60) return `${min} phút trước`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours} giờ trước`;
  return `${Math.floor(hours / 24)} ngày trước`;
}

export default Navbar;
