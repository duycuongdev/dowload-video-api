// Platform detection shared by the API routes.

// Subdomains (m.facebook.com, m.youtube.com, ...) are covered by the
// endsWith('.' + host) match — only distinct domains are listed here.
export const PLATFORMS = {
  tiktok: {
    id: 'tiktok',
    name: 'TikTok',
    engine: 'tikwm',
    hosts: ['tiktok.com'],
  },
  douyin: {
    id: 'douyin',
    name: 'Douyin',
    engine: 'douyin',
    hosts: ['douyin.com', 'iesdouyin.com'],
  },
  youtube: {
    id: 'youtube',
    name: 'YouTube',
    engine: 'ytdlp',
    hosts: ['youtube.com', 'youtu.be', 'youtube-nocookie.com'],
  },
  facebook: {
    id: 'facebook',
    name: 'Facebook',
    engine: 'ytdlp',
    hosts: ['facebook.com', 'fb.watch'],
  },
  instagram: {
    id: 'instagram',
    name: 'Instagram',
    engine: 'ytdlp',
    hosts: ['instagram.com', 'instagr.am', 'ddinstagram.com'],
  },
};

export function detectPlatform(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (!['http:', 'https:'].includes(url.protocol)) return null;
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  for (const platform of Object.values(PLATFORMS)) {
    if (platform.hosts.some((h) => host === h || host.endsWith(`.${h}`))) {
      return platform;
    }
  }
  return null;
}
