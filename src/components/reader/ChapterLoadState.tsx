import { Loader2 } from 'lucide-react';
import { Link } from 'react-router-dom';

export default function ChapterLoadState({ loading, missing, retry }: {
  loading?: boolean; missing?: boolean; retry?: () => void;
}) {
  const action = 'rounded-lg bg-primary px-4 py-2 text-sm font-bold text-primary-foreground';
  return (
    <div className="min-h-screen flex items-center justify-center flex-col gap-3 bg-background px-4 text-center">
      {loading ? <>
        <Loader2 className="w-8 h-8 animate-spin text-primary" />
        <p className="text-muted-foreground text-sm">Đang tải chương...</p>
      </> : <>
        <p className="text-4xl">😕</p>
        <p role="alert" className="text-muted-foreground font-medium">
          {missing ? 'Không tìm thấy chương này.' : 'Chưa tải được chương. Vui lòng thử lại sau.'}
        </p>
        {!missing && retry && <button onClick={retry} className={action}>Thử tải lại chương</button>}
        <Link to="/" className="text-primary text-sm font-bold hover:underline">← Về trang chủ</Link>
      </>}
    </div>
  );
}
