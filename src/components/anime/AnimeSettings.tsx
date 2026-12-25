import { useAnimePreferences } from '@/lib/anime';
import { useUserStore } from '@/store/userStore';
import { Switch } from '@/components/ui/switch';

export default function AnimeSettings() {
  const prefs = useAnimePreferences();
  const isAdmin = useUserStore(s => String(s.user?.role || '').toLowerCase() === 'admin');
  return <div className="space-y-6"><div><h2 className="text-lg font-bold">Trình xem anime</h2><p className="text-xs text-muted-foreground mt-1">Tùy chỉnh trình phát phim MangaHub.</p></div>
    {isAdmin && <div className="flex justify-between items-center gap-4 border-b border-border pb-4"><div><label htmlFor="showAdult" className="text-sm font-semibold">Hiển thị nội dung 18+</label><p className="text-xs text-muted-foreground mt-1">Chỉ quản trị viên: hiện mục 18+ trong trang chủ, khám phá và tìm kiếm.</p></div><Switch id="showAdult" checked={!!prefs.showAdult} onCheckedChange={value => prefs.configure({showAdult: value})} /></div>}
    <div className="flex items-center justify-between gap-4"><div><label htmlFor="anime-data" className="text-sm font-semibold">Chất lượng và dữ liệu</label><p className="text-xs text-muted-foreground mt-1">Tự điều chỉnh chất lượng theo đường truyền và màn hình.</p></div><select id="anime-data" value={prefs.dataMode} onChange={e=>prefs.configure({dataMode:e.target.value as typeof prefs.dataMode})} className="bg-secondary border border-border rounded-lg p-2 text-sm"><option value="balanced">Cân bằng</option><option value="quality">Ưu tiên đẹp</option><option value="saver">Tiết kiệm</option></select></div>
    {([{ key: 'autoNext', title: 'Tự động chuyển tập', description: 'Chuyển sang tập kế tiếp khi tập hiện tại kết thúc.' },
      { key: 'rememberPosition', title: 'Ghi nhớ vị trí xem', description: 'Tiếp tục tại thời điểm đã rời khỏi video.' },
      { key: 'defaultMuted', title: 'Bắt đầu với âm thanh tắt', description: 'Chủ động bật âm thanh khi sẵn sàng xem.' }] as const).map(row => <div key={row.key} className="flex justify-between items-center gap-4 border-b border-border pb-4"><div><label htmlFor={row.key} className="text-sm font-semibold">{row.title}</label><p className="text-xs text-muted-foreground mt-1">{row.description}</p></div><Switch id={row.key} checked={prefs[row.key]} onCheckedChange={value => prefs.configure({[row.key]: value})} /></div>)}
    <div className="flex items-center justify-between gap-4"><label htmlFor="anime-speed" className="text-sm font-semibold">Tốc độ phát mặc định</label><select id="anime-speed" value={prefs.speed} onChange={e => prefs.configure({speed: e.target.value})} className="bg-secondary border border-border rounded-lg p-2 text-sm">{['0.75', '1', '1.25', '1.5', '2'].map(s => <option key={s} value={s}>{s}×</option>)}</select></div>
  </div>;
}
