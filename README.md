# TuneGuessr Music Download Agent

Lightweight audio downloader service for **TuneGuessr** (`https://music-party-game.onrender.com/`).  
Built with **Node.js + Express**, using **yt-dlp** and **ffmpeg** directly to extract YouTube audio and stream 128 kbps MP3 files with automatic per-request temp directory cleanup.

---

## Features

- **Direct `yt-dlp` + `ffmpeg` extraction**: No headless browser or third-party converter scraping.
- **MP3 (128 kbps) streaming**: Downloads best audio and converts to MP3, returning `Content-Type: audio/mpeg`.
- **Single-video validation**: Accepts `youtube.com`, `youtu.be`, and `music.youtube.com` video links; rejects playlists and non-YouTube URLs.
- **10-minute duration cap**: Rejects videos longer than 10 minutes and livestreams before downloading.
- **Zero disk accumulation**: Creates an isolated temp directory per request and deletes it after the response completes or fails.
- **Free-tier safe concurrency**: Limits active downloads (default `2`) with a bounded queue (`6`) and returns `429 Too Many Requests` when busy.
- **90-second download timeout**: Prevents hung requests from exhausting Render resources.
- **Optional YouTube cookies**: Supports `YT_COOKIES_PATH` (or `YT_COOKIES_BASE64`) to handle YouTube datacenter IP bot checks.
- **Automatic `yt-dlp` updates**: Updates `yt-dlp` at startup and every 24 hours so YouTube changes don't break extraction.

---

## API Reference

### `GET /health`

Health check endpoint for Render and waking the free-tier service.

**Response (`200 OK`):**
```json
{ "status": "ok" }
```

### `POST /download`

Validates a single YouTube video URL, converts the audio to 128 kbps MP3, and streams the MP3 file back.

**Request:**
```json
{
  "url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
}
```

**Success (`200 OK`):**
- Headers: `Content-Type: audio/mpeg`, `Content-Disposition: attachment; filename="..."`
- Body: Raw MP3 audio bytes

**Error (`400`, `403`, `404`, `422`, `429`, `502`, `504`):**
```json
{
  "error": "Video is private and cannot be downloaded."
}
```

---

## Running Locally

### Prerequisites

- **Node.js** `>= 20`
- **yt-dlp** (`pip install "yt-dlp[default]"`)
- **ffmpeg** installed and available on `PATH`

### Start the Server

```bash
npm install
npm start
```

The server listens on `http://localhost:5000` by default.

### Test with `curl`

```bash
curl -X POST http://localhost:5000/download \
  -H "Content-Type: application/json" \
  -d '{"url":"https://www.youtube.com/watch?v=dQw4w9WgXcQ"}' \
  --output test.mp3
```

Check health:
```bash
curl http://localhost:5000/health
```

### Run with Docker Locally

```bash
docker build -t tuneguessr-music-agent .
docker run --rm -p 5000:5000 -e PORT=5000 tuneguessr-music-agent
```

---

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `5000` | Port to listen on (Render sets this automatically) |
| `HOST` | `0.0.0.0` | Network interface to bind |
| `MAX_CONCURRENT_DOWNLOADS` | `2` | Maximum parallel `yt-dlp` downloads |
| `MAX_QUEUE_SIZE` | `6` | Maximum waiting requests before returning `429` |
| `DOWNLOAD_TIMEOUT_MS` | `90000` | Max time (ms) allowed per download + conversion |
| `QUEUE_WAIT_TIMEOUT_MS` | `60000` | Max time (ms) a request waits in queue before returning `429` |
| `MAX_DURATION_SECONDS` | `600` | Max allowed video duration in seconds (10 minutes) |
| `YT_COOKIES_PATH` | *(unset)* | Optional path to a Netscape-format `cookies.txt` file |
| `YT_COOKIES_BASE64` | *(unset)* | Optional base64-encoded `cookies.txt` contents (alternative to file mount) |
| `AUTO_UPDATE_YTDLP` | `true` | Set to `false` to disable startup/scheduled `yt-dlp` updates |
| `YTDLP_UPDATE_INTERVAL_MS` | `86400000` | Scheduled update interval in ms (default: 24 hours) |
| `YTDLP_PATH` | `yt-dlp` | Custom path to `yt-dlp` executable |
| `FFMPEG_PATH` | *(auto)* | Optional path to `ffmpeg` binary or directory |
| `CORS_ORIGINS` | *(unset)* | Optional comma-separated extra allowed CORS origins |
| `API_KEY` | *(unset)* | Optional shared secret (`x-api-key` or `Authorization: Bearer <key>`) |

> CORS is enabled by default for `https://music-party-game.onrender.com` and `http(s)://localhost:*` / `127.0.0.1:*`.

---

## Deploying on Render (Docker)

1. Set the service **Runtime** to **Docker** (uses the root `Dockerfile`, or deploy via `render.yaml`).
2. Do **not** hardcode `PORT` if Render provides it dynamically, or ensure your app reads `process.env.PORT` (already configured).
3. If YouTube blocks Render's datacenter IP with *"Sign in to confirm you're not a bot"*:
   - Export YouTube cookies to `cookies.txt`.
   - Upload it as a Render **Secret File** (e.g. `/etc/secrets/cookies.txt`) and set `YT_COOKIES_PATH=/etc/secrets/cookies.txt`, **or** base64-encode it into `YT_COOKIES_BASE64`.

---

## Running Tests

```bash
npm test
```
