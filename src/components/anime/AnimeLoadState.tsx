import { Loader2 } from 'lucide-react';

export default function AnimeLoadState({error = false, retry}: {error?: boolean; retry?: () => void}) {
  return <div className="container mx-auto px-4 py-20 text-center" role={error ? 'alert' : 'status'}>
    {error ? <><p className="text-muted-foreground font-medium">Chưa tải được anime. Vui lòng thử lại.</p><button className="mt-4 text-primary font-semibold" onClick={retry}>Thử lại</button></> : <Loader2 aria-label="Đang tải anime" className="w-8 h-8 animate-spin text-primary mx-auto" />}
  </div>;
}
