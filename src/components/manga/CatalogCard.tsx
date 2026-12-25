import type { ReactNode } from 'react';
import { ArrowRight, Eye, Star } from 'lucide-react';

export function CatalogMetrics({ rating, views, viewTitle }: {rating: string; views: string; viewTitle: string}) {
  return <div className="absolute top-2 right-2 flex flex-col items-end gap-1">
    <div className="flex items-center gap-0.5 bg-card/90 backdrop-blur-sm rounded px-1.5 py-0.5 border border-border"><Star className="w-3 h-3 text-manga-yellow fill-manga-yellow" /><span className="text-[10px] font-bold">{rating}</span></div>
    <div className="flex items-center gap-0.5 bg-card/90 backdrop-blur-sm rounded px-1.5 py-0.5 border border-border" title={viewTitle}><Eye className="w-3 h-3 text-primary" /><span className="text-[10px] font-bold">{views}</span></div>
  </div>;
}

export default function CatalogCard({ title, cover, status, metrics, meta, tags, action = 'Đọc ngay', extra }: {
  title: string; cover: ReactNode; status: ReactNode; metrics?: ReactNode;
  meta: ReactNode; tags: string[]; action?: string; extra?: ReactNode;
}) {
  return <div className="ed-card h-full flex flex-col">
    <div className="relative aspect-[2/3] overflow-hidden">
      {cover}
      <div className="absolute inset-0 bg-gradient-to-t from-foreground/90 via-foreground/40 to-transparent opacity-0 group-hover:opacity-100 transition-opacity duration-300 flex flex-col justify-end p-3">
        <span className="inline-flex items-center gap-1 text-[11px] font-bold text-primary-foreground bg-primary px-3 py-1 rounded w-fit">{action} <ArrowRight className="w-3 h-3" /></span>
      </div>
      <div className="absolute top-2 left-2">{status}</div>
      {metrics}
    </div>
    <div className="p-2.5 flex flex-col flex-1">
      <h3 className="text-[13px] font-semibold line-clamp-2 leading-snug min-h-[36px] group-hover:text-primary transition-colors">{title}</h3>
      <p className="text-[10px] text-muted-foreground font-medium mt-1 truncate min-h-[16px]">{meta}</p>
      {extra}
      <div className="flex flex-wrap gap-1 mt-auto pt-1.5 min-h-[24px]">{tags.slice(0, 2).map(tag => <span key={tag} className="px-1.5 py-0.5 rounded text-[8px] bg-muted text-muted-foreground font-medium uppercase tracking-wide">{tag}</span>)}</div>
    </div>
  </div>;
}
