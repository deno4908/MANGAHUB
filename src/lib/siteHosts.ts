const roots = ['mangahub.art', 'mangahub.cloud'] as const;
const frontendLabels = ['', 'www.', 'standby.', 'anime.'];

// Only these exact, application-owned hosts select a production environment.
// User input, query strings and lookalike domains cannot choose API targets.
export function hostsFor(hostname: string, configuredApi = '', configuredAuth = '') {
  const root = roots.find(domain => frontendLabels.some(prefix => hostname === prefix + domain)) || roots[0];
  const cloud = root === 'mangahub.cloud';
  return {
    root, frontend: 'https://' + root, standby: 'https://standby.' + root,
    api: 'https://api.' + root, auth: 'https://auth.' + root,
    animeHost: 'anime.' + root, standbyHost: 'standby.' + root,
    apiBase: cloud ? 'https://api.' + root : configuredApi || import.meta.env.VITE_API_URL || 'http://localhost:8000',
    authBase: cloud ? 'https://auth.' + root : configuredAuth || import.meta.env.VITE_AUTH_URL || 'http://localhost:5000',
    sharedSession: frontendLabels.filter(label => label !== 'www.').some(prefix => hostname === prefix + root),
  };
}

export const siteHosts = hostsFor(typeof window === 'undefined' ? '' : window.location.hostname,
  import.meta.env.VITE_API_URL, import.meta.env.VITE_AUTH_URL);
