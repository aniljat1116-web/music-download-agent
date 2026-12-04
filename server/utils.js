const VIDEO_ID_REGEX = /^[a-zA-Z0-9_-]{11}$/;

const ALLOWED_YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtu.be',
  'www.youtu.be'
]);

/**
 * Validates that the input is a real single-video YouTube URL
 * (youtube.com, youtu.be, music.youtube.com) and rejects playlists.
 *
 * @param {string} rawUrl
 * @returns {{ valid: true, videoId: string, canonicalUrl: string } | { valid: false, error: string, isPlaylist?: boolean }}
 */
function validateYouTubeUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { valid: false, error: 'A YouTube URL string is required.' };
  }

  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { valid: false, error: 'A YouTube URL string is required.' };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      valid: false,
      error: 'Invalid URL format. Please provide a valid YouTube link (e.g., https://www.youtube.com/watch?v=...).'
    };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { valid: false, error: 'URL must use http or https.' };
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_YOUTUBE_HOSTS.has(host)) {
    return {
      valid: false,
      error: 'Unsupported URL domain. Only youtube.com, youtu.be, and music.youtube.com links are allowed.'
    };
  }

  const pathParts = parsed.pathname.split('/').filter(Boolean);

  // Reject explicit playlist URLs
  if (pathParts[0] === 'playlist') {
    return {
      valid: false,
      isPlaylist: true,
      error: 'Playlist URLs are not supported. Please provide a single YouTube video URL.'
    };
  }

  let videoId = null;

  if (host === 'youtu.be' || host === 'www.youtu.be') {
    if (pathParts.length === 1 && VIDEO_ID_REGEX.test(pathParts[0])) {
      videoId = pathParts[0];
    }
  } else {
    if (pathParts[0] === 'watch' || pathParts.length === 0) {
      const v = parsed.searchParams.get('v');
      if (v && VIDEO_ID_REGEX.test(v)) {
        videoId = v;
      }
    } else if (['shorts', 'embed', 'live', 'v'].includes(pathParts[0]) && pathParts[1]) {
      if (VIDEO_ID_REGEX.test(pathParts[1])) {
        videoId = pathParts[1];
      }
    }
  }

  if (!videoId) {
    if (parsed.searchParams.has('list')) {
      return {
        valid: false,
        isPlaylist: true,
        error: 'Playlist URLs are not supported. Please provide a single YouTube video URL.'
      };
    }

    return {
      valid: false,
      error: 'Could not find a valid single YouTube video ID in the URL.'
    };
  }

  return {
    valid: true,
    videoId,
    canonicalUrl: `https://www.youtube.com/watch?v=${videoId}`
  };
}

function extractYouTubeId(url) {
  const result = validateYouTubeUrl(url);
  return result.valid ? result.videoId : null;
}

function isValidYouTubeUrl(url) {
  return validateYouTubeUrl(url).valid;
}

/**
 * Sanitize a string for safe cross-platform filenames.
 */
function sanitizeFilename(name, ext = 'mp3') {
  const baseName = (name && typeof name === 'string' ? name : 'audio')
    .replace(/[<>:"/\\|?*]+/g, '_')
    .replace(/[\x00-\x1F\x7F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100)
    .trim() || 'audio';

  const cleanExt = String(ext || 'mp3').replace(/^\./, '').toLowerCase();
  return `${baseName}.${cleanExt}`;
}

/**
 * Produce an ASCII-safe fallback filename for HTTP Content-Disposition header.
 */
function toAsciiHeaderFilename(filename) {
  const cleaned = String(filename || 'audio.mp3')
    .replace(/[^\x20-\x7E]/g, '_')
    .replace(/["\\;]/g, '_')
    .trim();
  return cleaned || 'audio.mp3';
}

function formatDuration(totalSeconds) {
  if (typeof totalSeconds !== 'number' || !Number.isFinite(totalSeconds) || totalSeconds < 0) {
    return 'unknown';
  }
  const secs = Math.round(totalSeconds);
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return `${mins}m ${String(rem).padStart(2, '0')}s`;
}

function formatFileSize(bytes) {
  if (!bytes || bytes <= 0) return '0 Bytes';
  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
}

module.exports = {
  validateYouTubeUrl,
  extractYouTubeId,
  isValidYouTubeUrl,
  sanitizeFilename,
  toAsciiHeaderFilename,
  formatDuration,
  formatFileSize
};
