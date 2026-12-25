import CatalogCard, { CatalogMetrics } from '@/components/manga/CatalogCard';
import { Link } from 'react-router-dom';
import { Clapperboard } from 'lucide-react';
import type { Anime } from '@/lib/anime';
import { animeCover } from '@/lib/animePresentation';

export function AnimePoster({ anime, wide = false }: { anime: Anime; wide?: boolean }) {
  return <img src={animeCover(anime)} alt={anime.title} className={`w-full h-full object-cover transition-transform duration-500 group-hover:scale-105 ${wide ? 'min-h-72' : 'aspect-[2/3]'}`} decoding="async" />;
}

function Card({ anime }: { anime: Anime }) {
  return <Link to={'/anime/' + anime.id} className="group block h-full"><CatalogCard title={anime.title}
    cover={<AnimePoster anime={anime} />} action="Xem ngay"
    status={<span className={anime.status === 'Hoàn thành' ? 'tag-pill tag-completed' : 'tag-pill tag-ongoing'}>{anime.status === 'Hoàn thành' ? 'Hoàn thành' : 'Đang phát'}</span>}
    metrics={<CatalogMetrics rating="—" views="—" viewTitle="Chưa có dữ liệu từ API anime" />}
    meta={`Tập ${anime.episodes} · ${anime.year} · Dữ liệu mẫu`} tags={anime.genres} /></Link>;
}

export function AnimeGrid({ items }: { items: Anime[] }) {
  if (!items.length) return <div className="rounded-xl border border-border bg-card p-12 text-center"><Clapperboard className="mx-auto w-10 h-10 text-muted-foreground mb-4" /><p className="font-semibold">Chưa có anime trong danh sách này</p><p className="mt-2 text-sm text-muted-foreground">Bạn có thể khám phá giao diện mẫu trong lúc chờ kết nối nguồn phim.</p><Link to="/anime" className="inline-flex mt-5 text-sm text-primary font-bold">Khám phá anime</Link></div>;
  return <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3 md:gap-4">{items.map(a => <Card key={a.id} anime={a} />)}</div>;
}
