import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight } from 'lucide-react';

export default function CatalogSection({ title, link, children }: {title: string; link: string; children: ReactNode}) {
  return <section>
    <div className="flex items-center justify-between mb-5">
      <div className="flex items-center gap-3"><div className="accent-line" /><h2 className="ed-heading text-2xl">{title}</h2></div>
      <Link to={link} className="flex items-center gap-1 text-xs text-primary font-semibold hover:underline transition-all">Xem tất cả <ArrowRight className="w-3 h-3" /></Link>
    </div>
    {children}
  </section>;
}
