import { Link } from 'react-router-dom';
import { Clock, Eye, Star } from 'lucide-react';
import HeroSlider from '@/components/manga/HeroSlider';
import CatalogSection from '@/components/manga/CatalogSection';
import { GenreCloudView, GenreSection } from '@/components/manga/GenreCloud';
import { useAnimeHome, useAnimeGenres, useAnimeStats, withAnimeStats, animeStars, useAdultEnabled, useAdultHome } from '@/hooks/useAnimeApi';
import AnimeLoadState from './AnimeLoadState';
import { animePresentation, animeCover } from '@/lib/animePresentation';
import { AnimeGrid } from './AnimeGrid';
import { uniqueAnime, animeHomeSectionLimit } from '@/lib/animeSort';

export default function AnimeHome() {
  const query = useAnimeHome();
  const genres = useAnimeGenres();
  const adultEnabled = useAdultEnabled();
  const adultHome = useAdultHome(adultEnabled);
  const adultSections = adultEnabled ? (adultHome.data?.sections || []) : [];
  const adultSectionItems = adultEnabled ? uniqueAnime(adultSections.find(s => s.items.length)?.items || adultHome.data?.hero || [], 12) : [];
  const adultHeroItems = adultEnabled ? (adultHome.data?.hero?.length ? adultHome.data.hero : adultSectionItems) : [];
  const sections = (query.data?.sections || []).slice(1).map(section => ({...section, items: uniqueAnime(section.items, animeHomeSectionLimit(section.title))}));
  const recent = uniqueAnime(query.data?.sections[0]?.items || query.data?.hero || [], 12);
  const heroBase = uniqueAnime(query.data?.hero.length ? query.data.hero : recent, 10);
  const stats = useAnimeStats(uniqueAnime([...heroBase, ...recent, ...sections.flatMap(s => s.items), ...adultSectionItems, ...adultHeroItems.slice(0, 5)]));
  if (query.isPending) return <AnimeLoadState />;
  if (!query.data) return <AnimeLoadState error retry={() => void query.refetch()} />;
  const adultItems = withAnimeStats(adultSectionItems, stats.data);
  const adultHero = withAnimeStats(adultHeroItems, stats.data);
  const latestAnime = withAnimeStats(recent,stats.data);
  // When 18+ is enabled, fresh 18+ updates appear in the regular "Mới cập nhật" list too.
  const latest = uniqueAnime(adultEnabled && adultItems.length ? [...adultItems.slice(0, 5), ...latestAnime] : latestAnime, 12);
  const heroSource = uniqueAnime(adultEnabled && adultHero.length ? [...adultHero.slice(0, 5), ...heroBase] : heroBase, 10);
  const items = withAnimeStats(heroSource,stats.data).map(animePresentation);
  return <div className="min-h-screen">
    <section className="container mx-auto px-4 pt-5"><HeroSlider manga={items} presentation={{
      actionLabel: 'Xem ngay', detailPath: m => '/anime/' + m.id,
      playPath: m => '/watch/' + m.id + '/1', releaseLabel: m => `Tập ${m.chapters.length}`, ratingLabel: m => m.rating.toFixed(1),
      cover: (m, className) => <img src={m.cover} alt={m.title} className={className} />,
    }} /></section>
    <div className="container mx-auto px-4 mt-10 space-y-10 pb-16">
      {query.data.offline && <p className="text-xs text-muted-foreground">Nguồn đang gián đoạn, hiển thị dữ liệu đã lưu gần nhất.</p>}
      <CatalogSection title="Mới cập nhật" link="/anime?sort=latest"><div className="grid grid-cols-1 md:grid-cols-2 gap-x-4">{[latest.slice(0, 5), latest.slice(5, 10)].map((group, i) => <div key={i}>{group.map(a => <Link key={a.id} to={'/anime/' + a.id} className="group flex gap-3.5 p-3 rounded-lg hover:bg-muted/60 transition-all border border-transparent hover:border-border">
        <img src={animeCover(a)} alt={a.title} className="w-14 h-[78px] object-cover rounded shrink-0 border border-border" />
        <div className="flex-1 min-w-0 py-0.5"><h3 className="text-sm font-semibold line-clamp-2 group-hover:text-primary transition-colors">{a.title}</h3><div className="flex items-center gap-2.5 mt-1.5 text-[11px] text-muted-foreground"><span className="flex items-center gap-1"><Star className="w-3 h-3 text-manga-yellow fill-manga-yellow" />{animeStars(a).toFixed(1)}</span><span className="flex items-center gap-1"><Eye className="w-3 h-3" />{a.views == null ? "…" : a.views.toLocaleString("vi-VN")}</span></div><p className="text-[11px] text-primary font-medium mt-1.5 flex items-center gap-1"><Clock className="w-3 h-3" />{a.episodeLabel || 'Đang cập nhật'}</p></div>
      </Link>)}</div>)}</div></CatalogSection>
      {sections.map(section => <CatalogSection key={section.title} title={section.title} link="/anime"><AnimeGrid items={withAnimeStats(section.items,stats.data)} /></CatalogSection>)}
      <CatalogSection title="Mới thêm gần đây" link="/anime"><AnimeGrid items={latest.slice(0, 12)} /></CatalogSection>
      {adultEnabled && adultItems.length > 0 && <CatalogSection title="18+ Mới cập nhật" link="/anime?source=adult"><AnimeGrid items={adultItems.slice(0, 12)} /></CatalogSection>}
      <GenreSection><GenreCloudView categories={genres.data?.genres || []} linkFor={g => '/anime?genre=' + encodeURIComponent(g.slug)} /></GenreSection>
    </div>
  </div>;
}
