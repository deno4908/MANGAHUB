import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export interface Anime {
  id: string; title: string; originalTitle: string; description: string;
  genres: string[]; year: number; episodes: number; status: string; color: string;
}

// Interface previews only. Replace this adapter when the anime API is supplied.
export const animePreviews: Anime[] = [
  { id: 'thanh-pho-tren-may', title: 'Thành Phố Trên Mây', originalTitle: 'City Above the Clouds', genres: ['Phiêu lưu', 'Fantasy'], year: 2026, episodes: 12, status: 'Đang phát sóng', color: 'from-cyan-900 via-slate-800 to-indigo-950', description: 'Một chuyến tàu xuyên qua những thành phố trôi nổi, nơi mỗi điểm dừng mở ra một câu chuyện mới.' },
  { id: 'mua-ha-cuoi-cung', title: 'Mùa Hạ Cuối Cùng', originalTitle: 'Our Last Summer', genres: ['Đời thường', 'Tình cảm'], year: 2026, episodes: 8, status: 'Đang phát sóng', color: 'from-rose-900 via-orange-950 to-slate-950', description: 'Những người bạn gặp lại nhau ở thị trấn ven biển, cùng hoàn thành lời hẹn từ mùa hè năm trước.' },
  { id: 'nguoi-giu-vi-sao', title: 'Người Giữ Vì Sao', originalTitle: 'The Star Keeper', genres: ['Fantasy', 'Hành động'], year: 2025, episodes: 24, status: 'Hoàn thành', color: 'from-violet-900 via-indigo-950 to-slate-950', description: 'Người học việc trẻ tuổi nhận nhiệm vụ tìm lại những vì sao đang dần biến mất khỏi bầu trời.' },
  { id: 'quan-ca-phe-luc-nua-dem', title: 'Quán Cà Phê Lúc Nửa Đêm', originalTitle: 'Midnight Café', genres: ['Đời thường', 'Hài hước'], year: 2026, episodes: 6, status: 'Đang phát sóng', color: 'from-amber-900 via-stone-900 to-zinc-950', description: 'Một quán nhỏ chỉ mở khi thành phố đã ngủ, đón những vị khách cùng các câu chuyện chưa kể.' },
  { id: 'hanh-trinh-phia-bac', title: 'Hành Trình Phía Bắc', originalTitle: 'Northbound', genres: ['Phiêu lưu', 'Hành động'], year: 2025, episodes: 12, status: 'Hoàn thành', color: 'from-teal-900 via-slate-900 to-sky-950', description: 'Hai người đồng hành băng qua miền tuyết trắng để tìm một khu rừng chưa từng có trên bản đồ.' },
  { id: 'ban-nhac-binh-minh', title: 'Bản Nhạc Bình Minh', originalTitle: 'Melody of Dawn', genres: ['Âm nhạc', 'Đời thường'], year: 2026, episodes: 10, status: 'Đang phát sóng', color: 'from-fuchsia-950 via-rose-950 to-slate-950', description: 'Một ban nhạc sinh viên chuẩn bị cho buổi diễn đầu tiên, học cách lắng nghe chính mình và những người bạn.' },
];

interface AnimePreferences {
  autoNext: boolean; rememberPosition: boolean; defaultMuted: boolean; speed: string;
  bookmarks: Record<string, string[]>; follows: Record<string, string[]>;
  configure: (values: Partial<Pick<AnimePreferences, 'autoNext' | 'rememberPosition' | 'defaultMuted' | 'speed'>>) => void;
  toggle: (owner: string, kind: 'bookmarks' | 'follows', id: string) => void;
}
export const useAnimePreferences = create<AnimePreferences>()(persist((set) => ({
  autoNext: true, rememberPosition: true, defaultMuted: false, speed: '1', bookmarks: {}, follows: {},
  configure: values => set(values),
  toggle: (owner, kind, id) => set(state => {
    if (!owner) return {};
    const current = state[kind][owner] || [];
    return { [kind]: { ...state[kind], [owner]: current.includes(id) ? current.filter(x => x !== id) : [...current, id] } };
  }),
}), { name: 'mh-anime-interface-v1' }));
