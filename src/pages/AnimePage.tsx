import { Link, useLocation, useParams, useSearchParams } from 'react-router-dom';
import { ArrowRight, Bookmark, Check, ChevronLeft, ChevronRight, Clapperboard, Heart, Play, Search, Settings, Star } from 'lucide-react';
import { animePreviews, useAnimePreferences, type Anime } from '@/lib/anime';
import { useUserStore } from '@/store/userStore';

function Poster({ anime, wide = false }: { anime: Anime; wide?: boolean }) {
  return <div className={`relative overflow-hidden bg-gradient-to-br ${anime.color} ${wide ? 'h-full min-h-72' : 'aspect-[2/3]'} flex flex-col justify-end p-5`}>
    <div className="absolute w-40 h-40 rounded-full border border-white/10 -top-8 -right-10" /><div className="absolute w-64 h-64 rounded-full border border-white/5 top-12 -right-20" />
    <Clapperboard className="absolute top-[28%] left-[30%] w-16 h-16 text-white/15 rotate-[-12deg]" />
    <span className="relative text-white/40 text-[10px] uppercase tracking-[.25em] mb-2">MangaHub Anime</span>
    <span className="relative font-serif text-white/90 text-xl leading-tight">{anime.originalTitle}</span>
  </div>;
}

function Card({ anime }: { anime: Anime }) {
  return <Link to={'/anime/' + anime.id} className="group block h-full"><article className="ed-card h-full flex flex-col">
    <div className="relative"><Poster anime={anime} /><span className="absolute top-2 left-2 tag-pill tag-ongoing">{anime.status}</span><span className="absolute top-2 right-2 bg-card/90 rounded px-2 py-1 text-[10px] font-bold">{anime.episodes} tập</span>
      <div className="absolute inset-0 bg-black/30 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center"><Play className="w-12 h-12 text-white" /></div>
    </div><div className="p-2.5 flex flex-col flex-1"><h3 className="text-[13px] font-semibold line-clamp-2 leading-snug min-h-9 group-hover:text-primary">{anime.title}</h3><p className="text-[10px] text-muted-foreground mt-1">TV Series · {anime.year} · Dữ liệu mẫu</p><div className="flex gap-1 flex-wrap mt-auto pt-2">{anime.genres.map(g => <span key={g} className="text-[9px] rounded bg-secondary text-muted-foreground px-1.5 py-0.5">{g}</span>)}</div></div>
  </article></Link>;
}

function Grid({ items }: { items: Anime[] }) {
  if (!items.length) return <div className="rounded-xl border border-border bg-card p-12 text-center"><Clapperboard className="mx-auto w-10 h-10 text-muted-foreground mb-4" /><p className="font-semibold">Chưa có anime trong danh sách này</p><p className="mt-2 text-sm text-muted-foreground">Bạn có thể khám phá giao diện mẫu trong lúc chờ kết nối nguồn phim.</p><Link to="/anime" className="inline-flex mt-5 text-sm text-primary font-bold">Khám phá anime</Link></div>;
  return <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3 md:gap-4">{items.map(a => <Card key={a.id} anime={a} />)}</div>;
}

function Section({ title, children }: {title: string; children: React.ReactNode}) {
  return <section><div className="flex items-center justify-between mb-5"><div className="flex items-center gap-3"><div className="accent-line" /><h2 className="ed-heading text-2xl">{title}</h2></div><Link to="/anime" className="flex gap-1 items-center text-xs font-semibold text-primary">Xem tất cả <ArrowRight className="w-3 h-3" /></Link></div>{children}</section>;
}

export default function AnimePage() {
  const location = useLocation();
  const { id, episode } = useParams();
  const [params, setParams] = useSearchParams();
  const owner = useUserStore(s => s.user?.id || '');
  const prefs = useAnimePreferences();
  const title = location.pathname === '/bookmarks' ? 'Anime đã lưu' : location.pathname === '/following' ? 'Anime đang theo dõi' : location.pathname === '/history' ? 'Lịch sử xem' : location.pathname === '/search' ? 'Tìm kiếm anime' : 'Khám phá anime';
  const anime = animePreviews.find(a => a.id === id);
  const saved = prefs.bookmarks[owner] || [];
  const followed = prefs.follows[owner] || [];
  const query = (params.get('q') || '').trim().toLocaleLowerCase('vi');
  const genre = params.get('genre') || '';
  const sort = params.get('sort') || 'latest';
  const status = params.get('status') || '';
  const genres = [...new Set(animePreviews.flatMap(a => a.genres))];
  let items = animePreviews.filter(a => (!query || (a.title + ' ' + a.originalTitle).toLocaleLowerCase('vi').includes(query)) && (!genre || a.genres.includes(genre)) && (!status || a.status === status));
  if (location.pathname === '/bookmarks') items = items.filter(a => saved.includes(a.id));
  if (location.pathname === '/following') items = items.filter(a => followed.includes(a.id));
  if (location.pathname === '/history') items = [];
  if (sort === 'alphabetical') items = [...items].sort((a, b) => a.title.localeCompare(b.title, 'vi'));
  else if (sort === 'episodes') items = [...items].sort((a, b) => b.episodes - a.episodes);
  else items = [...items].sort((a, b) => b.year - a.year);
  function filter(key: string, value: string) { const next = new URLSearchParams(params); if (value) next.set(key, value); else next.delete(key); setParams(next, {replace: true}); }
  const button = 'inline-flex items-center justify-center gap-2 rounded-lg px-4 py-3 text-sm font-bold transition-colors';

  return <div className="container mx-auto px-4 pt-6 pb-16 space-y-8">
    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground border border-border rounded-lg px-3 py-2 bg-card"><span>Giao diện xem trước · Tên phim và thông tin minh họa · Chưa kết nối API anime</span><a href="https://standby.mangahub.art/" className="hover:text-primary">Về web truyện MangaHub</a></div>
    {id ? !anime || (episode !== undefined && (!/^[1-9]\d*$/.test(episode) || Number(episode) > anime.episodes)) ? <div className="py-20 text-center"><h1 className="ed-heading text-2xl">Không tìm thấy anime hoặc tập phim</h1><Link to="/anime" className="text-primary mt-4 inline-block">Về Khám phá</Link></div> : episode ? <>
      <div className="flex items-center justify-between gap-3"><div><Link to={'/anime/' + anime.id} className="text-xs text-muted-foreground hover:text-primary">{anime.title}</Link><h1 className="ed-heading text-2xl mt-1">Tập {episode}</h1></div><Link to="/settings" aria-label="Cài đặt trình xem" className="p-3 bg-secondary rounded-lg"><Settings className="w-5 h-5" /></Link></div>
      <div className="aspect-video rounded-xl bg-black border border-border flex items-center justify-center p-5"><div className="text-center max-w-sm"><Play className="w-12 h-12 text-primary mx-auto mb-4" /><h2 className="text-white font-semibold">Trình xem anime đã sẵn sàng</h2><p className="text-sm text-zinc-400 mt-2">Video và phụ đề sẽ xuất hiện tại đây sau khi kết nối nguồn phát.</p><p className="text-xs text-zinc-500 mt-3">Chưa phát video hoặc ghi lịch sử xem cho dữ liệu mẫu.</p></div></div>
      <div className="flex justify-between gap-2">{Number(episode) > 1 ? <Link className={button + ' bg-secondary'} to={`/watch/${anime.id}/${Number(episode) - 1}`}><ChevronLeft className="w-4 h-4" />Tập trước</Link> : <span />}<Link className={button + ' bg-secondary'} to={'/anime/' + anime.id}>Danh sách tập</Link>{Number(episode) < anime.episodes && <Link className={button + ' bg-primary text-primary-foreground'} to={`/watch/${anime.id}/${Number(episode) + 1}`}>Tập sau<ChevronRight className="w-4 h-4" /></Link>}</div>
      <Section title="Danh sách tập"><div className="flex flex-wrap gap-2">{Array.from({length: anime.episodes}, (_, i) => <Link key={i} className={`rounded-lg border px-4 py-2 text-sm ${Number(episode) === i+1 ? 'bg-primary text-primary-foreground border-primary' : 'border-border bg-card hover:border-primary'}`} to={`/watch/${anime.id}/${i+1}`}>Tập {i+1}</Link>)}</div></Section>
    </> : <>
      <nav className="text-xs text-muted-foreground"><Link to="/">Trang chủ</Link> / <Link to="/anime">Anime</Link> / {anime.title}</nav>
      <div className="grid md:grid-cols-[220px_1fr] gap-6 md:gap-8"><div className="max-w-[220px] w-full mx-auto md:mx-0 rounded-xl overflow-hidden"><Poster anime={anime} /></div><div><span className="tag-pill tag-ongoing">{anime.status}</span><h1 className="ed-heading text-3xl md:text-4xl mt-3">{anime.title}</h1><p className="text-sm text-muted-foreground mt-2">{anime.originalTitle}</p><div className="flex gap-4 text-xs text-muted-foreground mt-4"><span>TV Series</span><span>{anime.year}</span><span>{anime.episodes} tập</span></div><p className="text-sm leading-relaxed mt-5 max-w-3xl text-muted-foreground">{anime.description}</p><div className="flex flex-wrap gap-2 mt-4">{anime.genres.map(g => <Link to={'/anime?genre=' + encodeURIComponent(g)} key={g} className="tag-pill bg-secondary">{g}</Link>)}</div><div className="flex flex-wrap gap-2 mt-6"><Link to={`/watch/${anime.id}/1`} className={button + ' bg-primary text-primary-foreground'}><Play className="w-4 h-4" />Xem ngay</Link><button onClick={() => prefs.toggle(owner, 'follows', anime.id)} className={button + ' bg-secondary'}>{followed.includes(anime.id) ? <Check className="w-4 h-4" /> : <Heart className="w-4 h-4" />}{followed.includes(anime.id) ? 'Đang theo dõi' : 'Theo dõi'}</button><button onClick={() => prefs.toggle(owner, 'bookmarks', anime.id)} className={button + ' bg-secondary'}><Bookmark className="w-4 h-4" />{saved.includes(anime.id) ? 'Đã lưu' : 'Lưu anime'}</button></div><p className="text-[11px] text-muted-foreground mt-3">Danh sách giao diện mẫu được lưu riêng cho tài khoản trên thiết bị này.</p></div></div>
      <Section title="Danh sách tập"><div className="grid grid-cols-4 sm:grid-cols-6 md:grid-cols-8 lg:grid-cols-12 gap-2">{Array.from({length: anime.episodes}, (_, i) => <Link key={i} to={`/watch/${anime.id}/${i+1}`} className="bg-card border border-border rounded-lg py-3 text-center text-sm hover:border-primary hover:text-primary">Tập {i+1}</Link>)}</div></Section><Section title="Có thể bạn thích"><Grid items={animePreviews.filter(a => a.id !== id)} /></Section>
    </> : location.pathname === '/' ? <>
      <section className="relative rounded-xl overflow-hidden border border-border min-h-[350px] md:min-h-[420px] bg-card"><div className="absolute inset-0 opacity-35"><Poster anime={animePreviews[0]} wide /></div><div className="absolute inset-0 bg-gradient-to-r from-card via-card/80 to-transparent" /><div className="relative p-6 md:p-12 max-w-xl"><span className="inline-flex items-center gap-2 bg-primary text-primary-foreground text-xs font-bold px-3 py-1 rounded">NỔI BẬT <Star className="w-3 h-3" /></span><h1 className="ed-heading text-4xl md:text-5xl mt-5">{animePreviews[0].title}</h1><p className="text-sm font-semibold mt-2 text-muted-foreground">TV Series · 2026 · 12 tập</p><p className="text-sm leading-relaxed mt-4 text-muted-foreground">{animePreviews[0].description}</p><div className="flex gap-2 mt-4">{animePreviews[0].genres.map(g => <span key={g} className="tag-pill bg-secondary">{g}</span>)}</div><div className="flex gap-3 mt-6"><Link to={'/watch/' + animePreviews[0].id + '/1'} className={button + ' bg-primary text-primary-foreground'}><Play className="w-4 h-4" />Xem ngay</Link><Link to={'/anime/' + animePreviews[0].id} className={button + ' bg-secondary'}>Chi tiết</Link></div></div></section>
      <Section title="Mới cập nhật"><Grid items={animePreviews} /></Section><Section title="Khám phá thể loại"><div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">{genres.map(g => <Link key={g} to={'/anime?genre=' + encodeURIComponent(g)} className="ed-card px-4 py-5 text-sm font-bold hover:text-primary">{g}<ArrowRight className="w-4 h-4 mt-3 text-primary" /></Link>)}</div></Section><Section title="Anime đã hoàn thành"><Grid items={animePreviews.filter(a => a.status === 'Hoàn thành')} /></Section>
    </> : <>
      <h1 className="ed-heading text-3xl">{title}</h1>
      {['/anime', '/search'].includes(location.pathname) && <div className="bg-card border border-border rounded-xl p-4 flex flex-wrap gap-3"><div className="flex items-center bg-secondary rounded-lg px-3 flex-1 min-w-40"><Search className="w-4 h-4 text-muted-foreground" /><input aria-label="Tìm theo tên anime" placeholder="Tìm theo tên anime…" value={params.get('q') || ''} onChange={e => filter('q', e.target.value)} className="bg-transparent p-2 text-sm outline-none w-full" /></div><select aria-label="Sắp xếp" value={sort} onChange={e => filter('sort', e.target.value)} className="bg-secondary rounded-lg p-2 text-sm"><option value="latest">Mới nhất</option><option value="alphabetical">Tên A–Z</option><option value="episodes">Số tập</option></select><select aria-label="Thể loại" value={genre} onChange={e => filter('genre', e.target.value)} className="bg-secondary rounded-lg p-2 text-sm"><option value="">Tất cả thể loại</option>{genres.map(g => <option key={g}>{g}</option>)}</select><select aria-label="Trạng thái" value={status} onChange={e => filter('status', e.target.value)} className="bg-secondary rounded-lg p-2 text-sm"><option value="">Tất cả trạng thái</option><option>Đang phát sóng</option><option>Hoàn thành</option></select></div>}
      <p className="text-xs text-muted-foreground">{items.length} anime{location.pathname === '/history' ? ' · Lịch sử sẽ được ghi nhận khi có video thực tế.' : ' · Giao diện xem trước'}</p><Grid items={items} />
    </>}
  </div>;
}
