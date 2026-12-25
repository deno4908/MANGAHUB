export const isAnimeSite = typeof window !== 'undefined' &&
  (window.location.hostname === 'anime.mangahub.art' ||
    (import.meta.env.DEV && new URLSearchParams(window.location.search).get('site') === 'anime'));
