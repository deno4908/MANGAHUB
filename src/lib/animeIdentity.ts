export const animeIdentity = (slug: string) => 'anime--' + slug;
export const animeEpisodeIdentity = (name: string) => 'anime-ep--' + (/^\d+$/.test(name) ? String(Number(name)) : name);
