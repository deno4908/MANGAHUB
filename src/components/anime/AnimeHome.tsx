import { Link } from 'react-router-dom';
import { Clock, Eye, Star } from 'lucide-react';
import HeroSlider from '@/components/manga/HeroSlider';
import CatalogSection from '@/components/manga/CatalogSection';
import { GenreCloudView, GenreSection } from '@/components/manga/GenreCloud';
import { animePreviews } from '@/lib/anime';
import { animePresentation, animeCover } from '@/lib/animePresentation';
import { AnimeGrid } from './AnimeGrid';

export default function AnimeHome() {
  const items = animePreviews.map(animePresentation);
  const genres = [...new Set(animePreviews.flatMap(a => a.genres))];
  return <div className="min-h-screen">
    <section className="container mx-auto px-4 pt-5"><HeroSlider manga={items} presentation={{
      actionLabel: 'Xem ngay', detailPath: m => '/anime/' + m.id,
      playPath: m => '/watch/' + m.id + '/1', releaseLabel: m => `Tập ${m.chapters.length}`, ratingLabel: () => '—',
      cover: (m, className) => <img src={m.cover} alt={m.title} className={className} />,
    }} /></section>
    <div className="container mx-auto px-4 mt-10 space-y-10 pb-16">
      <p className="text-xs text-muted-foreground">Giao diện mẫu · Chưa kết nối API anime</p>
      <CatalogSection title="Mới cập nhật" link="/anime?sort=latest"><div className="grid grid-cols-1 md:grid-cols-2 gap-x-4">{[animePreviews.slice(0, 5), animePreviews.slice(5, 10)].map((group, i) => <div key={i}>{group.map(a => <Link key={a.id} to={'/anime/' + a.id} className="group flex gap-3.5 p-3 rounded-lg hover:bg-muted/60 transition-all border border-transparent hover:border-border">
        <img src={animeCover(a)} alt={a.title} className="w-14 h-[78px] object-cover rounded shrink-0 border border-border" />
        <div className="flex-1 min-w-0 py-0.5"><h3 className="text-sm font-semibold line-clamp-2 group-hover:text-primary transition-colors">{a.title}</h3><div className="flex items-center gap-2.5 mt-1.5 text-[11px] text-muted-foreground"><span className="flex items-center gap-1"><Star className="w-3 h-3 text-manga-yellow fill-manga-yellow" />—</span><span className="flex items-center gap-1"><Eye className="w-3 h-3" />—</span></div><p className="text-[11px] text-primary font-medium mt-1.5 flex items-center gap-1"><Clock className="w-3 h-3" />Tập {a.episodes} · Dữ liệu mẫu</p></div>
      </Link>)}</div>)}</div></CatalogSection>
      <CatalogSection title="Phổ biến nhất" link="/anime?sort=popular"><AnimeGrid items={animePreviews} /></CatalogSection>
      <CatalogSection title="Đánh giá cao" link="/anime?sort=rating"><AnimeGrid items={animePreviews} /></CatalogSection>
      <CatalogSection title="Mới thêm gần đây" link="/anime"><AnimeGrid items={animePreviews} /></CatalogSection>
      <GenreSection><GenreCloudView categories={genres.map(name => ({name, slug: name}))} linkFor={g => '/anime?genre=' + encodeURIComponent(g.slug)} /></GenreSection>
    </div>
  </div>;
}
