import { useState } from 'react';
import { Bell } from 'lucide-react';
import { motion } from 'framer-motion';

export default function AnimeNotifications() {
  const [filter, setFilter] = useState('all');
  return <div className="container mx-auto px-4 py-8 max-w-3xl"><motion.div initial={{opacity: 0, y: 10}} animate={{opacity: 1, y: 0}}>
    <div className="flex items-center justify-between mb-6"><h1 className="text-2xl font-comic tracking-wide text-gradient">🔔 Thông Báo</h1></div>
    <div className="flex gap-1.5 mb-5 overflow-x-auto scrollbar-hide pb-1">{[{key: 'all', label: 'Tất cả'}, {key: 'unread', label: 'Chưa đọc (0)'}, {key: 'episode', label: 'Tập mới'}, {key: 'reply', label: 'Phản hồi'}, {key: 'system', label: 'Hệ thống'}, {key: 'follow', label: 'Theo dõi'}].map(f => <button key={f.key} onClick={() => setFilter(f.key)} className={`px-3 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap transition-all ${filter === f.key ? 'bg-primary text-primary-foreground' : 'bg-secondary/50 text-muted-foreground hover:text-foreground'}`}>{f.label}</button>)}</div>
    <div className="space-y-2"><div className="text-center py-16"><Bell className="w-10 h-10 text-muted-foreground/30 mx-auto mb-3" /><p className="text-muted-foreground">Chưa có thông báo.</p><p className="text-xs text-muted-foreground mt-2">Thông báo anime sẽ được kết nối khi có API phim.</p></div></div>
  </motion.div></div>;
}
