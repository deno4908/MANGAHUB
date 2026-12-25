import { useState, type ReactNode } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { SlidersHorizontal, X } from 'lucide-react';

export default function BrowseLayout({ title, filters, tabs, children, ready = true }: {
  title: string; filters: ReactNode; tabs?: ReactNode; children: ReactNode; ready?: boolean;
}) {
  const [showFilter, setShowFilter] = useState(false);
  return <div className="container mx-auto px-4 py-8" data-browse-scroll data-browse-ready={ready}>
    <div className="flex items-center justify-between mb-6">
      <div className="flex items-center gap-3"><div className="accent-line" /><h1 className="ed-heading text-2xl">{title}</h1></div>
      <button onClick={() => setShowFilter(!showFilter)} aria-expanded={showFilter} aria-label="Mở bộ lọc" className="lg:hidden flex items-center gap-2 px-3 py-2 rounded-lg bg-muted text-sm font-medium text-muted-foreground hover:text-foreground transition-colors border border-border">
        {showFilter ? <X className="w-4 h-4" /> : <SlidersHorizontal className="w-4 h-4" />} Bộ lọc
      </button>
    </div>
    {tabs}
    <div className="flex gap-8">
      <div className="hidden lg:block w-64 shrink-0"><div className="sticky top-20 ed-card p-4">{filters}</div></div>
      <AnimatePresence>{showFilter && <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} className="lg:hidden fixed inset-x-0 top-0 z-40 bg-card/95 backdrop-blur-md border-b border-border p-4 overflow-y-auto max-h-[70vh] pt-16">
        <div className="flex items-center justify-between mb-3"><span className="text-sm font-bold">Bộ lọc</span><button aria-label="Đóng bộ lọc" onClick={() => setShowFilter(false)} className="p-1.5 rounded-lg hover:bg-secondary transition-colors"><X className="w-4 h-4" /></button></div>
        {filters}
      </motion.div>}</AnimatePresence>
      <div className="flex-1 min-w-0">{children}</div>
    </div>
  </div>;
}
