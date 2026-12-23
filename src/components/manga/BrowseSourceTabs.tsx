import { useFmpOwner } from '@/hooks/useFmpOwner';
import { useLibraryOwner } from '@/hooks/usePrivateLibrary';

export type BrowseSource = 'all' | 'truyenqq' | 'mangadex' | 'damconuong' | 'fapmanga';

const sources: Array<{ value: BrowseSource; label: string }> = [
  { value: 'all', label: 'Tất cả truyện' },
  { value: 'truyenqq', label: 'TruyenQQ' },
  { value: 'mangadex', label: 'MangaDex' },
];

export default function BrowseSourceTabs({ active, onChange }: {
  active: BrowseSource;
  onChange: (source: BrowseSource) => void;
}) {
  const owner = useLibraryOwner();
  const fmp = useFmpOwner();
  const visible = [...sources];
  if (owner) visible.push({ value: 'damconuong', label: 'Dâm Cô Nương' });
  if (fmp) visible.push({ value: 'fapmanga', label: 'FapManga' });
  return (
    <div className="mb-6 flex flex-wrap items-center gap-2" aria-label="Nguồn truyện">
      {visible.map(source => (
        <button key={source.value} type="button"
          aria-pressed={active === source.value}
          onClick={() => { if (active !== source.value) onChange(source.value); }}
          className={`px-3 py-1.5 rounded-lg text-sm font-semibold transition-all ${
            active === source.value ? 'bg-primary text-primary-foreground comic-shadow'
              : 'bg-secondary text-muted-foreground hover:text-foreground border border-border/50'
          }`}
        >{source.label}</button>
      ))}
    </div>
  );
}
