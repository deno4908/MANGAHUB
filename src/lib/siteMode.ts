import { siteHosts } from '@/lib/siteHosts';
export const isAnimeSite = typeof window !== 'undefined' &&
  (window.location.hostname === siteHosts.animeHost ||
    (import.meta.env.DEV && new URLSearchParams(window.location.search).get('site') === 'anime'));
