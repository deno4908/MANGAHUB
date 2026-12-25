import { Link, NavLink, useNavigate } from 'react-router-dom';
import { useEffect, useState } from 'react';
import { Home, Compass, Search, Settings, User, Menu, X, Bookmark, Heart, History, ArrowLeft } from 'lucide-react';
import BrandLogo from '@/components/manga/BrandLogo';
import { useUserStore } from '@/store/userStore';

export default function AnimeNavbar() {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const navigate = useNavigate();
  const user = useUserStore(s => s.user);
  useEffect(() => { document.title = 'AnimeHub — MangaHub'; }, []);
  const links = [{ to: '/', label: 'Trang chủ', icon: Home }, { to: '/anime', label: 'Khám phá', icon: Compass },
    { to: '/bookmarks', label: 'Đã lưu', icon: Bookmark }, { to: '/following', label: 'Theo dõi', icon: Heart },
    { to: '/history', label: 'Lịch sử xem', icon: History }];
  return <header className="sticky top-0 z-50 border-b border-border bg-card/95 backdrop-blur-md">
    <div className="container mx-auto px-4 flex items-center h-16 gap-4">
      <BrandLogo /><span className="text-[10px] font-bold uppercase tracking-widest text-primary border border-primary/30 rounded px-2 py-1">Anime</span>
      <nav className="hidden xl:flex items-center gap-5 ml-4" aria-label="Điều hướng anime">
        {links.slice(0, 2).map(l => <NavLink key={l.to} to={l.to} end className={({isActive}) => `text-xs font-semibold hover:text-primary ${isActive ? 'text-primary' : 'text-muted-foreground'}`}>{l.label}</NavLink>)}
      </nav>
      <form className="ml-auto hidden sm:flex items-center rounded-lg bg-secondary px-3" role="search" onSubmit={e => {e.preventDefault(); navigate('/search?q=' + encodeURIComponent(query)); setOpen(false);}}>
        <Search className="w-4 h-4 text-muted-foreground" /><input aria-label="Tìm anime" value={query} onChange={e => setQuery(e.target.value)} placeholder="Tìm anime…" className="bg-transparent outline-none p-2 text-sm w-40 lg:w-56" />
      </form>
      <Link to="/search" className="sm:hidden ml-auto p-2" aria-label="Tìm anime"><Search className="w-5 h-5" /></Link>
      <Link to="/settings" className="p-2 text-muted-foreground hover:text-primary" aria-label="Cài đặt"><Settings className="w-5 h-5" /></Link>
      <Link to={user ? '/profile' : '/login'} className="p-2 text-muted-foreground hover:text-primary" aria-label={user ? 'Tài khoản' : 'Đăng nhập'}><User className="w-5 h-5" /></Link>
      <button className="p-2" aria-label="Mở menu" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? <X className="w-5 h-5" /> : <Menu className="w-5 h-5" />}</button>
    </div>
    {open && <nav className="container mx-auto px-4 pb-4 grid sm:grid-cols-3 gap-1" aria-label="Menu anime">
      {links.map(l => <Link key={l.to} to={l.to} onClick={() => setOpen(false)} className="flex items-center gap-3 px-3 py-3 rounded-lg hover:bg-secondary text-sm"><l.icon className="w-4 h-4" />{l.label}</Link>)}
      <a href="https://standby.mangahub.art/" className="flex items-center gap-3 px-3 py-3 text-sm text-muted-foreground"><ArrowLeft className="w-4 h-4" />Đọc truyện tại MangaHub</a>
    </nav>}
  </header>;
}
