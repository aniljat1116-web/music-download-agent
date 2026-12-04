const express = require('express');
const cors = require('cors');
const fs = require('fs');
const {
  validateYouTubeUrl,
  toAsciiHeaderFilename,
  formatFileSize
} = require('./utils');
const {
  YouTubeDownloader,
  QueueBusyError
} = require('./downloader');

const PORT = parseInt(process.env.PORT || '5000', 10);
const HOST = process.env.HOST || '0.0.0.0';

const DEFAULT_ALLOWED_ORIGINS = [
  'https://music-party-game.onrender.com'
];

function isOriginAllowed(origin, extraOrigins = []) {
  if (!origin) return true; // Non-browser / server-to-server / curl requests

  if (DEFAULT_ALLOWED_ORIGINS.includes(origin) || extraOrigins.includes(origin)) {
    return true;
  }

  try {
    const parsed = new URL(origin);
    if (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
    ) {
      return true;
    }
  } catch {
    return false;
  }

  return false;
}

function createApp(options = {}) {
  const app = express();
  const downloader = options.downloader || new YouTubeDownloader();
  const apiKey = options.apiKey !== undefined ? options.apiKey : (process.env.API_KEY || null);

  const extraOrigins = (process.env.CORS_ORIGINS || '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  app.use(cors({
    origin: (origin, callback) => {
      if (isOriginAllowed(origin, extraOrigins)) {
        return callback(null, true);
      }
      return callback(null, false);
    },
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-api-key'],
    exposedHeaders: ['Content-Disposition', 'Content-Length']
  }));

  app.use(express.json({ limit: '16kb' }));

  // Handle malformed JSON cleanly instead of returning HTML error pages
  app.use((err, req, res, next) => {
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
      return res.status(400).json({ error: 'Invalid JSON request body.' });
    }
    return next(err);
  });

  function authenticate(req, res, next) {
    if (!apiKey) {
      return next();
    }
    const clientKey = req.headers['x-api-key'] ||
      (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : null);

    if (clientKey && clientKey === apiKey) {
      return next();
    }

    return res.status(401).json({ error: 'Unauthorized: Invalid or missing API key.' });
  }

  // Health check endpoint (wakes Render free-tier service)
  app.get('/health', (req, res) => {
    res.json({ status: 'ok' });
  });

  // Service root info
  app.get('/', (req, res) => {
    res.json({
      service: 'tuneguessr-music-agent',
      status: 'ok',
      endpoints: ['GET /health', 'POST /download']
    });
  });

  // Download YouTube audio as MP3 (128 kbps)
  app.post('/download', authenticate, async (req, res) => {
    const requestId = `dl_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const startTime = Date.now();
    const { url } = req.body || {};

    const validation = validateYouTubeUrl(url);
    if (!validation.valid) {
      return res.status(400).json({ error: validation.error });
    }

    console.log(`[${new Date().toISOString()}] [${requestId}] Download requested for video ${validation.videoId}`);

    const abortController = new AbortController();
    let streamingStarted = false;

    const onResponseClose = () => {
      if (!res.writableFinished && !streamingStarted) {
        abortController.abort();
      }
    };
    res.on('close', onResponseClose);

    let result = null;
    try {
      result = await downloader.downloadAudio(validation.canonicalUrl, {
        requestId,
        signal: abortController.signal
      });

      if (res.writableEnded || abortController.signal.aborted) {
        await result.cleanup();
        return;
      }

      streamingStarted = true;
      const asciiFilename = toAsciiHeaderFilename(result.filename);

      res.status(200);
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('Content-Length', String(result.fileSizeBytes));
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${asciiFilename}"; filename*=UTF-8''${encodeURIComponent(result.filename)}`
      );

      const readStream = fs.createReadStream(result.filePath);

      let cleaned = false;
      const finalizeCleanup = () => {
        if (cleaned) return;
        cleaned = true;
        result.cleanup().catch(() => {});
      };

      res.on('finish', () => {
        const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);
        console.log(
          `[${new Date().toISOString()}] [${requestId}] Sent ${result.filename} (${formatFileSize(result.fileSizeBytes)}) in ${elapsedSec}s`
        );
        finalizeCleanup();
      });

      res.on('close', () => {
        if (!readStream.destroyed) {
          readStream.destroy();
        }
        finalizeCleanup();
      });

      readStream.on('error', (streamErr) => {
        console.error(`[${new Date().toISOString()}] [${requestId}] File stream error:`, streamErr.message);
        finalizeCleanup();
        if (!res.headersSent) {
          res.status(500).json({ error: 'Failed to read converted MP3 file.' });
        } else if (!res.writableEnded) {
          res.destroy(streamErr);
        }
      });

      readStream.pipe(res);
    } catch (err) {
      res.removeListener('close', onResponseClose);

      if (result) {
        await result.cleanup().catch(() => {});
      }

      const elapsedSec = ((Date.now() - startTime) / 1000).toFixed(1);
      console.error(
        `[${new Date().toISOString()}] [${requestId}] Download failed (+${elapsedSec}s, status=${err.statusCode || 500}): ${err.message}`
      );

      if (res.headersSent || res.writableEnded) {
        return;
      }

      if (err instanceof QueueBusyError) {
        res.setHeader('Retry-After', '10');
      }

      const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
      return res.status(status).json({ error: err.message || 'Failed to download audio.' });
    }
  });

  app.locals.downloader = downloader;
  return app;
}

const app = createApp();
app.createApp = createApp;

if (require.main === module) {
  const downloader = app.locals.downloader;
  const server = app.listen(PORT, HOST, () => {
    const cookiesConfigured = Boolean(process.env.YT_COOKIES_PATH || process.env.YT_COOKIES_BASE64);
    console.log(`TuneGuessr Music Agent listening on http://${HOST}:${PORT}`);
    console.log(`Max concurrent downloads: ${downloader.maxConcurrent} (queue max: ${downloader.maxQueueSize})`);
    console.log(`Download timeout: ${Math.round(downloader.downloadTimeoutMs / 1000)}s | Max duration: ${Math.floor(downloader.maxDurationSeconds / 60)}m`);
    console.log(`YouTube cookies: ${cookiesConfigured ? 'Configured' : 'Not configured (optional)'}`);
    downloader.startScheduledUpdates();
  });

  const gracefulShutdown = () => {
    console.log('\nReceived shutdown signal. Closing server...');
    downloader.stopScheduledUpdates();
    server.close(() => {
      console.log('HTTP server closed.');
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };

  process.on('SIGTERM', gracefulShutdown);
  process.on('SIGINT', gracefulShutdown);
}

module.exports = app;
