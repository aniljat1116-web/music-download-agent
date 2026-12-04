const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { formatDuration, sanitizeFilename } = require('./utils');

const DEFAULT_MAX_CONCURRENT = 2;
const DEFAULT_MAX_QUEUE_SIZE = 6;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 90_000;
const DEFAULT_QUEUE_WAIT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_DURATION_SECONDS = 600; // 10 minutes
const DEFAULT_UPDATE_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_CAPTURE_BYTES = 64 * 1024;

class DownloadError extends Error {
  constructor(message, statusCode = 500) {
    super(message);
    this.name = 'DownloadError';
    this.statusCode = statusCode;
  }
}

class QueueBusyError extends DownloadError {
  constructor(message = 'Server is busy processing other downloads. Please try again shortly.') {
    super(message, 429);
    this.name = 'QueueBusyError';
  }
}

/**
 * Append chunk to a capped string buffer to keep memory bounded.
 */
function appendCapped(current, chunk) {
  if (current.length >= MAX_CAPTURE_BYTES) return current;
  const remaining = MAX_CAPTURE_BYTES - current.length;
  return current + chunk.toString('utf8', 0, remaining);
}

/**
 * Default child_process runner supporting AbortSignal cancellation.
 */
function runProcess(command, args, { signal, timeoutMs } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });
    } catch (err) {
      return reject(err);
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    let killEscalationTimer = null;
    let localTimeoutTimer = null;

    const killChild = () => {
      if (!child || child.killed) return;
      try {
        child.kill('SIGTERM');
      } catch {}
      killEscalationTimer = setTimeout(() => {
        try {
          if (child && !child.killed) {
            child.kill('SIGKILL');
          }
        } catch {}
      }, 2000);
      if (killEscalationTimer.unref) killEscalationTimer.unref();
    };

    const onAbort = () => {
      killChild();
      if (!settled) {
        settled = true;
        cleanupTimers();
        const reason = signal?.reason;
        reject(reason instanceof Error ? reason : new DownloadError('Download aborted.', 499));
      }
    };

    const cleanupTimers = () => {
      if (localTimeoutTimer) clearTimeout(localTimeoutTimer);
      if (killEscalationTimer) clearTimeout(killEscalationTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    if (timeoutMs && timeoutMs > 0) {
      localTimeoutTimer = setTimeout(() => {
        killChild();
        if (!settled) {
          settled = true;
          cleanupTimers();
          reject(new DownloadError(`Process timed out after ${Math.round(timeoutMs / 1000)}s.`, 504));
        }
      }, timeoutMs);
      if (localTimeoutTimer.unref) localTimeoutTimer.unref();
    }

    child.stdout.on('data', (chunk) => {
      stdout = appendCapped(stdout, chunk);
    });

    child.stderr.on('data', (chunk) => {
      stderr = appendCapped(stderr, chunk);
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      resolve({ code, stdout, stderr });
    });
  });
}

/**
 * Translate raw yt-dlp stderr output into a clear HTTP error.
 */
function classifyYtDlpError(stderr, exitCode, { hasCookies = false } = {}) {
  const raw = (stderr || '').trim();
  const lower = raw.toLowerCase();

  if (
    lower.includes("sign in to confirm you're not a bot") ||
    lower.includes('sign in to confirm you’re not a bot') ||
    lower.includes("confirm you're not a bot")
  ) {
    if (!hasCookies) {
      console.warn('[yt-dlp hint] YouTube bot detection triggered and no YT_COOKIES_PATH is configured.');
    }
    return new DownloadError(
      'Video is blocked by YouTube bot verification. Please try again later or configure YT_COOKIES_PATH.',
      403
    );
  }

  if (lower.includes('private video') || lower.includes('this video is private')) {
    return new DownloadError('Video is private and cannot be downloaded.', 403);
  }

  if (
    lower.includes('video unavailable') ||
    lower.includes('this video has been removed') ||
    lower.includes('this video is no longer available') ||
    lower.includes('this video is not available') ||
    lower.includes('incomplete youtube id') ||
    lower.includes('does not exist')
  ) {
    return new DownloadError('Video is unavailable or has been removed.', 404);
  }

  if (
    lower.includes('confirm your age') ||
    lower.includes('age-restricted') ||
    lower.includes('inappropriate for some users')
  ) {
    return new DownloadError('Video is age-restricted and requires YouTube authentication.', 403);
  }

  if (
    lower.includes('not made this video available in your country') ||
    lower.includes('blocked it in your country')
  ) {
    return new DownloadError('Video is geo-blocked in the server region.', 403);
  }

  if (lower.includes('members-only') || lower.includes('join this channel')) {
    return new DownloadError('Video is restricted to channel members only.', 403);
  }

  if (lower.includes('copyright')) {
    return new DownloadError('Video is blocked due to copyright restrictions.', 403);
  }

  if (lower.includes('requested format is not available') || lower.includes('no video formats found')) {
    return new DownloadError('No downloadable audio stream found for this video.', 422);
  }

  if (lower.includes('file is larger than max-filesize')) {
    return new DownloadError('Audio file exceeds the maximum allowed size.', 400);
  }

  if (lower.includes('ffmpeg') && (lower.includes('not found') || lower.includes('postprocessing'))) {
    return new DownloadError('Audio conversion failed due to an ffmpeg error.', 500);
  }

  // Extract the last ERROR: line from yt-dlp output for concise reporting
  const errorLines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('ERROR:'));
  const concise = errorLines.length
    ? errorLines[errorLines.length - 1].replace(/^ERROR:\s*/i, '').slice(0, 220)
    : `yt-dlp exited with code ${exitCode}`;

  return new DownloadError(`Failed to extract audio from YouTube: ${concise}`, 502);
}

class YouTubeDownloader {
  constructor(options = {}) {
    this.ytDlpBin = options.ytDlpBin || process.env.YTDLP_PATH || 'yt-dlp';
    this.ffmpegPath = options.ffmpegPath || process.env.FFMPEG_PATH || '';
    this.pipBin = options.pipBin || process.env.YTDLP_PIP_BIN || '/opt/yt-dlp-venv/bin/pip';
    this.cookiesPath = options.cookiesPath !== undefined ? options.cookiesPath : (process.env.YT_COOKIES_PATH || '');
    this.cookiesBase64 = options.cookiesBase64 !== undefined ? options.cookiesBase64 : (process.env.YT_COOKIES_BASE64 || '');
    this.maxConcurrent = options.maxConcurrent ?? parseInt(process.env.MAX_CONCURRENT_DOWNLOADS || String(DEFAULT_MAX_CONCURRENT), 10);
    this.maxQueueSize = options.maxQueueSize ?? parseInt(process.env.MAX_QUEUE_SIZE || String(DEFAULT_MAX_QUEUE_SIZE), 10);
    this.downloadTimeoutMs = options.downloadTimeoutMs ?? parseInt(process.env.DOWNLOAD_TIMEOUT_MS || String(DEFAULT_DOWNLOAD_TIMEOUT_MS), 10);
    this.queueWaitTimeoutMs = options.queueWaitTimeoutMs ?? parseInt(process.env.QUEUE_WAIT_TIMEOUT_MS || String(DEFAULT_QUEUE_WAIT_TIMEOUT_MS), 10);
    this.maxDurationSeconds = options.maxDurationSeconds ?? parseInt(process.env.MAX_DURATION_SECONDS || String(DEFAULT_MAX_DURATION_SECONDS), 10);
    this.jsRuntimesConfig = options.jsRuntimesConfig ?? process.env.YTDLP_JS_RUNTIMES;
    this.forceIpv4 = options.forceIpv4 ?? (process.env.FORCE_IPV4 !== 'false');
    this.runProcess = options.runProcess || runProcess;

    this.activeCount = 0;
    this.waitQueue = [];
    this.updatePromise = null;
    this.updateTimer = null;
    this.jsRuntimesSupported = null;
  }

  getStats() {
    return {
      activeDownloads: this.activeCount,
      queuedDownloads: this.waitQueue.length,
      maxConcurrentDownloads: this.maxConcurrent,
      maxQueueSize: this.maxQueueSize
    };
  }

  /**
   * Acquire a concurrency slot, waiting in FIFO queue if busy up to maxQueueSize.
   */
  acquireSlot(signal) {
    if (this.activeCount < this.maxConcurrent) {
      this.activeCount++;
      return Promise.resolve();
    }

    if (this.waitQueue.length >= this.maxQueueSize) {
      return Promise.reject(new QueueBusyError());
    }

    return new Promise((resolve, reject) => {
      const entry = {
        resolve: null,
        reject: null,
        timer: null,
        onAbort: null
      };

      const cleanup = () => {
        if (entry.timer) clearTimeout(entry.timer);
        if (signal && entry.onAbort) {
          signal.removeEventListener('abort', entry.onAbort);
        }
      };

      entry.resolve = () => {
        cleanup();
        resolve();
      };

      entry.reject = (err) => {
        cleanup();
        reject(err);
      };

      if (signal) {
        if (signal.aborted) {
          return reject(new DownloadError('Request cancelled while waiting in queue.', 499));
        }
        entry.onAbort = () => {
          const idx = this.waitQueue.indexOf(entry);
          if (idx !== -1) this.waitQueue.splice(idx, 1);
          entry.reject(new DownloadError('Request cancelled while waiting in queue.', 499));
        };
        signal.addEventListener('abort', entry.onAbort, { once: true });
      }

      if (this.queueWaitTimeoutMs > 0) {
        entry.timer = setTimeout(() => {
          const idx = this.waitQueue.indexOf(entry);
          if (idx !== -1) this.waitQueue.splice(idx, 1);
          entry.reject(new QueueBusyError('Timed out waiting for a download slot. Please try again shortly.'));
        }, this.queueWaitTimeoutMs);
        if (entry.timer.unref) entry.timer.unref();
      }

      this.waitQueue.push(entry);
    });
  }

  releaseSlot() {
    if (this.waitQueue.length > 0) {
      const next = this.waitQueue.shift();
      next.resolve();
      return;
    }
    this.activeCount = Math.max(0, this.activeCount - 1);
  }

  /**
   * Copy optional cookies into the per-request temp directory so read-only mounts
   * (like Render Secret Files) and concurrent requests never conflict.
   */
  async prepareCookiesFile(tempDir) {
    if (this.cookiesPath) {
      try {
        const stat = await fs.promises.stat(this.cookiesPath);
        if (stat.isFile() && stat.size > 0) {
          const dest = path.join(tempDir, 'cookies.txt');
          await fs.promises.copyFile(this.cookiesPath, dest);
          return dest;
        }
        console.warn(`[yt-dlp cookies] YT_COOKIES_PATH (${this.cookiesPath}) is empty or not a file.`);
      } catch (err) {
        console.warn(`[yt-dlp cookies] YT_COOKIES_PATH (${this.cookiesPath}) could not be read: ${err.message}`);
      }
    }

    if (this.cookiesBase64) {
      try {
        const decoded = Buffer.from(this.cookiesBase64, 'base64').toString('utf8');
        if (decoded.trim().length > 0) {
          const dest = path.join(tempDir, 'cookies.txt');
          await fs.promises.writeFile(dest, decoded, { mode: 0o600 });
          return dest;
        }
      } catch (err) {
        console.warn(`[yt-dlp cookies] Failed to decode YT_COOKIES_BASE64: ${err.message}`);
      }
    }

    return null;
  }

  /**
   * Detect whether the installed yt-dlp binary supports `--js-runtimes` (yt-dlp >= 2025.11).
   */
  async supportsJsRuntimes() {
    if (this.jsRuntimesConfig === 'none' || this.jsRuntimesConfig === 'false') {
      return false;
    }
    if (this.jsRuntimesSupported !== null) {
      return this.jsRuntimesSupported;
    }

    try {
      const res = await this.runProcess(this.ytDlpBin, ['--help'], { timeoutMs: 5000 });
      this.jsRuntimesSupported = res.stdout.includes('--js-runtimes');
    } catch {
      this.jsRuntimesSupported = false;
    }
    return this.jsRuntimesSupported;
  }

  async buildCommonArgs(tempCookiesPath) {
    const args = [
      '--no-playlist',
      '--no-warnings',
      '--no-progress',
      '--socket-timeout', '15'
    ];

    if (this.forceIpv4) {
      args.push('--force-ipv4');
    }

    if (await this.supportsJsRuntimes()) {
      const runtime = this.jsRuntimesConfig || 'node';
      args.push('--js-runtimes', runtime);
    }

    if (tempCookiesPath) {
      args.push('--cookies', tempCookiesPath);
    }

    return args;
  }

  /**
   * Run yt-dlp in a per-request temp dir:
   * 1. Inspect metadata (duration <= 10 min, not live)
   * 2. Download best audio and convert to 128 kbps MP3
   */
  async downloadAudio(canonicalUrl, { requestId = 'req', signal: callerSignal } = {}) {
    // Wait briefly if a startup/scheduled yt-dlp update is mid-flight
    if (this.updatePromise) {
      await Promise.race([
        this.updatePromise.catch(() => {}),
        new Promise((r) => setTimeout(r, 15_000))
      ]);
    }

    await this.acquireSlot(callerSignal);

    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'tuneguessr-'));
    let cleanedUp = false;
    const cleanup = async () => {
      if (cleanedUp) return;
      cleanedUp = true;
      try {
        await fs.promises.rm(tempDir, { recursive: true, force: true });
      } catch (err) {
        console.warn(`[${requestId}] Failed to clean up temp dir ${tempDir}: ${err.message}`);
      }
    };

    const controller = new AbortController();
    const timeoutError = new DownloadError(
      `Download timed out after ${Math.round(this.downloadTimeoutMs / 1000)} seconds.`,
      504
    );

    const timeoutTimer = setTimeout(() => {
      controller.abort(timeoutError);
    }, this.downloadTimeoutMs);
    if (timeoutTimer.unref) timeoutTimer.unref();

    const onCallerAbort = () => {
      controller.abort(new DownloadError('Client disconnected before download completed.', 499));
    };

    if (callerSignal) {
      if (callerSignal.aborted) {
        clearTimeout(timeoutTimer);
        await cleanup();
        this.releaseSlot();
        throw new DownloadError('Client disconnected before download started.', 499);
      }
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }

    let released = false;
    const releaseOnce = () => {
      if (!released) {
        released = true;
        this.releaseSlot();
      }
    };

    try {
      const tempCookiesPath = await this.prepareCookiesFile(tempDir);
      const hasCookies = Boolean(tempCookiesPath);
      const commonArgs = await this.buildCommonArgs(tempCookiesPath);

      // Step 1: Fetch lightweight metadata to check duration and livestream status
      const metaArgs = [
        ...commonArgs,
        '--skip-download',
        '--print', '%(duration)s\t%(is_live)s\t%(live_status)s\t%(title)s',
        canonicalUrl
      ];

      let metaResult;
      try {
        metaResult = await this.runProcess(this.ytDlpBin, metaArgs, { signal: controller.signal });
      } catch (err) {
        if (err.code === 'ENOENT') {
          console.error(`[${requestId}] yt-dlp executable not found at "${this.ytDlpBin}"`);
          throw new DownloadError('Server audio tool (yt-dlp) is not installed.', 500);
        }
        throw err;
      }

      if (metaResult.code !== 0) {
        console.error(
          `[${requestId}] [yt-dlp metadata error] exit=${metaResult.code} url=${canonicalUrl}\n${metaResult.stderr || metaResult.stdout}`
        );
        throw classifyYtDlpError(metaResult.stderr || metaResult.stdout, metaResult.code, { hasCookies });
      }

      const metaLine = (metaResult.stdout || '')
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .pop() || '';

      const [durationRaw = '', isLiveRaw = '', liveStatusRaw = '', ...titleParts] = metaLine.split('\t');
      const title = titleParts.join('\t').trim() || 'audio';

      if (isLiveRaw === 'True' || liveStatusRaw === 'is_live') {
        throw new DownloadError(
          'Livestreams are not supported. Please provide a recorded YouTube video under 10 minutes.',
          400
        );
      }

      const durationSeconds = Number(durationRaw);
      if (Number.isFinite(durationSeconds) && durationSeconds > this.maxDurationSeconds) {
        const maxMins = Math.floor(this.maxDurationSeconds / 60);
        throw new DownloadError(
          `Video is too long (${formatDuration(durationSeconds)}). Maximum allowed duration is ${maxMins} minutes.`,
          400
        );
      }

      // Step 2: Download best audio and convert to 128 kbps MP3
      const outputTemplate = path.join(tempDir, 'audio.%(ext)s');
      const dlArgs = [
        ...commonArgs,
        '--no-part',
        '-f', 'bestaudio/best',
        '-x',
        '--audio-format', 'mp3',
        '--audio-quality', '128K',
        '--max-filesize', '100M'
      ];

      if (this.ffmpegPath) {
        dlArgs.push('--ffmpeg-location', this.ffmpegPath);
      }

      dlArgs.push('-o', outputTemplate, canonicalUrl);

      let dlResult;
      try {
        dlResult = await this.runProcess(this.ytDlpBin, dlArgs, { signal: controller.signal });
      } catch (err) {
        if (err.code === 'ENOENT') {
          console.error(`[${requestId}] yt-dlp executable not found at "${this.ytDlpBin}"`);
          throw new DownloadError('Server audio tool (yt-dlp) is not installed.', 500);
        }
        throw err;
      }

      if (dlResult.code !== 0) {
        console.error(
          `[${requestId}] [yt-dlp download error] exit=${dlResult.code} url=${canonicalUrl}\n${dlResult.stderr || dlResult.stdout}`
        );
        throw classifyYtDlpError(dlResult.stderr || dlResult.stdout, dlResult.code, { hasCookies });
      }

      // Locate MP3 file in tempDir
      let mp3Path = path.join(tempDir, 'audio.mp3');
      if (!fs.existsSync(mp3Path)) {
        const files = await fs.promises.readdir(tempDir);
        const mp3File = files.find((f) => f.toLowerCase().endsWith('.mp3'));
        if (!mp3File) {
          console.error(`[${requestId}] [yt-dlp output missing] Temp dir contents: ${files.join(', ')}`);
          throw new DownloadError('Audio conversion finished but no MP3 file was produced.', 500);
        }
        mp3Path = path.join(tempDir, mp3File);
      }

      const stat = await fs.promises.stat(mp3Path);
      if (!stat.isFile() || stat.size === 0) {
        throw new DownloadError('Converted MP3 file is empty.', 500);
      }

      return {
        filePath: mp3Path,
        filename: sanitizeFilename(title, 'mp3'),
        fileSizeBytes: stat.size,
        title,
        durationSeconds: Number.isFinite(durationSeconds) ? durationSeconds : null,
        cleanup
      };
    } catch (err) {
      await cleanup();
      throw err;
    } finally {
      clearTimeout(timeoutTimer);
      if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort);
      releaseOnce();
    }
  }

  /**
   * Update yt-dlp in place (via pip virtualenv in Docker, or `yt-dlp -U` otherwise).
   * Non-fatal: logs errors clearly without crashing the service.
   */
  updateYtDlp() {
    if (this.updatePromise) {
      return this.updatePromise;
    }

    this.updatePromise = (async () => {
      try {
        const usePip = this.pipBin && fs.existsSync(this.pipBin);
        console.log(`[yt-dlp updater] Checking for yt-dlp updates (${usePip ? 'pip' : 'self-update'})...`);

        const result = usePip
          ? await this.runProcess(
              this.pipBin,
              ['install', '--no-cache-dir', '--upgrade', 'yt-dlp[default]'],
              { timeoutMs: 60_000 }
            )
          : await this.runProcess(this.ytDlpBin, ['-U'], { timeoutMs: 60_000 });

        if (result.code === 0) {
          this.jsRuntimesSupported = null;
          const ver = await this.runProcess(this.ytDlpBin, ['--version'], { timeoutMs: 5000 }).catch(() => null);
          const versionStr = ver && ver.stdout ? ver.stdout.trim() : 'unknown';
          console.log(`[yt-dlp updater] yt-dlp is up to date (version: ${versionStr}).`);
        } else {
          console.warn(`[yt-dlp updater] Update exited with code ${result.code}: ${(result.stderr || result.stdout || '').trim()}`);
        }
      } catch (err) {
        console.warn(`[yt-dlp updater] Failed to update yt-dlp (non-fatal): ${err.message}`);
      } finally {
        this.updatePromise = null;
      }
    })();

    return this.updatePromise;
  }

  startScheduledUpdates(intervalMs = parseInt(process.env.YTDLP_UPDATE_INTERVAL_MS || String(DEFAULT_UPDATE_INTERVAL_MS), 10)) {
    if (process.env.AUTO_UPDATE_YTDLP === 'false') {
      console.log('[yt-dlp updater] Automatic yt-dlp updates disabled (AUTO_UPDATE_YTDLP=false).');
      return;
    }

    // Trigger startup update asynchronously so HTTP /health binds immediately
    this.updateYtDlp();

    if (Number.isFinite(intervalMs) && intervalMs > 0) {
      this.updateTimer = setInterval(() => {
        this.updateYtDlp();
      }, intervalMs);
      if (this.updateTimer.unref) {
        this.updateTimer.unref();
      }
    }
  }

  stopScheduledUpdates() {
    if (this.updateTimer) {
      clearInterval(this.updateTimer);
      this.updateTimer = null;
    }
  }
}

module.exports = {
  YouTubeDownloader,
  DownloadError,
  QueueBusyError,
  classifyYtDlpError,
  runProcess
};
