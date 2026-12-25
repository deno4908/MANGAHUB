import { Heart, Bookmark } from 'lucide-react';

interface Props {
  isFollowed: boolean;
  isBookmarked: boolean;
  handleToggleFollow: () => void;
  handleToggleBookmark: () => void;
  disabled?: boolean;
  bookmarkLabel?: string;
}

export default function LibraryActions({
  isFollowed, isBookmarked, handleToggleFollow, handleToggleBookmark, disabled, bookmarkLabel = 'Lưu truyện',
}: Props) {
  return <>
    <button
      disabled={disabled}
      onClick={handleToggleFollow}
      className={`flex items-center gap-2 px-4 py-2.5 rounded-xl text-sm font-bold transition-all border-2 comic-shadow ${
        isFollowed ? 'bg-manga-red/20 border-manga-red/50 text-manga-red' : 'bg-secondary border-border text-muted-foreground hover:text-foreground hover:border-primary/30'
      }`}
    >
      <Heart className={`w-4 h-4 ${isFollowed ? 'fill-current' : ''}`} />
      {isFollowed ? 'Đang theo dõi' : 'Theo dõi'}
    </button>
    <button
      disabled={disabled}
      onClick={handleToggleBookmark}
      className={`flex items-center gap-2 px-4 py-2.5 rounded-xl text-sm font-bold transition-all border-2 comic-shadow ${
        isBookmarked ? 'bg-manga-yellow/20 border-manga-yellow/50 text-manga-yellow' : 'bg-secondary border-border text-muted-foreground hover:text-foreground hover:border-primary/30'
      }`}
    >
      <Bookmark className={`w-4 h-4 ${isBookmarked ? 'fill-current' : ''}`} />
      {isBookmarked ? 'Đã lưu' : bookmarkLabel}
    </button>
  </>;
}
