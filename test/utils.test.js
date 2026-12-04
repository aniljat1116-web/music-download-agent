const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  validateYouTubeUrl,
  extractYouTubeId,
  isValidYouTubeUrl,
  sanitizeFilename,
  toAsciiHeaderFilename,
  formatDuration
} = require('../server/utils');
const {
  YouTubeDownloader,
  DownloadError,
  QueueBusyError,
  classifyYtDlpError
} = require('../server/downloader');

async function runTests() {
  let passed = 0;
  let total = 0;

  function test(name, fn) {
    total++;
    try {
      fn();
      console.log(`✅ [PASS] ${name}`);
      passed++;
    } catch (err) {
      console.error(`❌ [FAIL] ${name}: ${err.message}`);
    }
  }

  async function asyncTest(name, fn) {
    total++;
    try {
      await fn();
      console.log(`✅ [PASS] ${name}`);
      passed++;
    } catch (err) {
      console.error(`❌ [FAIL] ${name}: ${err.message}`);
    }
  }

  console.log('--- 1. URL Validation Tests ---');
  test('Accepts standard youtube.com watch URL', () => {
    const res = validateYouTubeUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    assert.strictEqual(res.valid, true);
    assert.strictEqual(res.videoId, 'dQw4w9WgXcQ');
    assert.strictEqual(res.canonicalUrl, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  });

  test('Accepts youtu.be short URL', () => {
    const res = validateYouTubeUrl('https://youtu.be/dQw4w9WgXcQ?si=abc123');
    assert.strictEqual(res.valid, true);
    assert.strictEqual(res.videoId, 'dQw4w9WgXcQ');
  });

  test('Accepts music.youtube.com URL', () => {
    const res = validateYouTubeUrl('https://music.youtube.com/watch?v=dQw4w9WgXcQ');
    assert.strictEqual(res.valid, true);
    assert.strictEqual(res.videoId, 'dQw4w9WgXcQ');
  });

  test('Accepts shorts, embed, and live URLs', () => {
    assert.strictEqual(extractYouTubeId('https://www.youtube.com/shorts/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
    assert.strictEqual(extractYouTubeId('https://www.youtube.com/embed/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
    assert.strictEqual(extractYouTubeId('https://www.youtube.com/live/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  });

  test('Rejects YouTube playlist URLs', () => {
    const p1 = validateYouTubeUrl('https://www.youtube.com/playlist?list=PL1234567890');
    assert.strictEqual(p1.valid, false);
    assert.strictEqual(p1.isPlaylist, true);

    const p2 = validateYouTubeUrl('https://music.youtube.com/playlist?list=OLAK5uy_abc');
    assert.strictEqual(p2.valid, false);
    assert.strictEqual(p2.isPlaylist, true);

    const p3 = validateYouTubeUrl('https://www.youtube.com/watch?list=PL1234567890');
    assert.strictEqual(p3.valid, false);
    assert.strictEqual(p3.isPlaylist, true);
  });

  test('Rejects non-YouTube URLs, raw IDs, and channel URLs', () => {
    assert.strictEqual(isValidYouTubeUrl('https://vimeo.com/123456'), false);
    assert.strictEqual(isValidYouTubeUrl('https://notyoutube.com/watch?v=dQw4w9WgXcQ'), false);
    assert.strictEqual(isValidYouTubeUrl('dQw4w9WgXcQ'), false);
    assert.strictEqual(isValidYouTubeUrl('https://www.youtube.com/@RickAstleyYT'), false);
    assert.strictEqual(isValidYouTubeUrl('ftp://youtube.com/watch?v=dQw4w9WgXcQ'), false);
    assert.strictEqual(isValidYouTubeUrl(''), false);
    assert.strictEqual(isValidYouTubeUrl(null), false);
  });

  console.log('\n--- 2. Filename & Duration Formatting Tests ---');
  test('Sanitize filenames and ASCII header fallback', () => {
    const safe = sanitizeFilename('Artist: "Song" / Test? *<>', 'mp3');
    assert.strictEqual(safe, 'Artist_ _Song_ _ Test_ _.mp3');
    const ascii = toAsciiHeaderFilename('Café — Song "1".mp3');
    assert(!ascii.includes('"'));
    assert(!/[^\x20-\x7E]/.test(ascii));
  });

  test('Format duration', () => {
    assert.strictEqual(formatDuration(212), '3m 32s');
    assert.strictEqual(formatDuration(605), '10m 05s');
  });

  console.log('\n--- 3. Error Classification Tests ---');
  test('Classifies private, unavailable, bot-blocked, and age-restricted errors', () => {
    const priv = classifyYtDlpError('ERROR: [youtube] abc: Private video. Sign in if you have access', 1);
    assert.strictEqual(priv.statusCode, 403);

    const unavail = classifyYtDlpError('ERROR: [youtube] abc: Video unavailable', 1);
    assert.strictEqual(unavail.statusCode, 404);

    const bot = classifyYtDlpError("ERROR: [youtube] abc: Sign in to confirm you're not a bot", 1);
    assert.strictEqual(bot.statusCode, 403);
    assert(bot.message.includes('YT_COOKIES_PATH'));

    const age = classifyYtDlpError('ERROR: [youtube] abc: Sign in to confirm your age', 1);
    assert.strictEqual(age.statusCode, 403);
  });

  console.log('\n--- 4. Downloader Behavior & Cleanup Tests ---');
  await asyncTest('Downloads MP3 to temp dir and cleans up afterwards', async () => {
    let seenTempDir = null;
    const mockRunner = async (_bin, args) => {
      if (args.includes('--help')) {
        return { code: 0, stdout: '--js-runtimes', stderr: '' };
      }
      if (args.includes('--skip-download')) {
        return { code: 0, stdout: '212\tFalse\tnot_live\tTest Song\n', stderr: '' };
      }
      const outIdx = args.indexOf('-o');
      const outTemplate = args[outIdx + 1];
      seenTempDir = path.dirname(outTemplate);
      const mp3Path = path.join(seenTempDir, 'audio.mp3');
      fs.writeFileSync(mp3Path, Buffer.from('ID3-MOCK-MP3-DATA'));
      assert(args.includes('--audio-format') && args.includes('mp3'));
      assert(args.includes('--audio-quality') && args.includes('128K'));
      assert(args.includes('--no-playlist'));
      assert(args.includes('--js-runtimes') && args.includes('node'));
      return { code: 0, stdout: '', stderr: '' };
    };

    const dl = new YouTubeDownloader({ runProcess: mockRunner });
    const result = await dl.downloadAudio('https://www.youtube.com/watch?v=dQw4w9WgXcQ');

    assert.strictEqual(result.filename, 'Test Song.mp3');
    assert(fs.existsSync(result.filePath));
    assert(seenTempDir && fs.existsSync(seenTempDir));

    await result.cleanup();
    assert.strictEqual(fs.existsSync(seenTempDir), false, 'Temp directory must be deleted after cleanup');
  });

  await asyncTest('Rejects videos longer than 10 minutes and cleans up temp dir', async () => {
    const beforeDirs = new Set(fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith('tuneguessr-')));
    const mockRunner = async (_bin, args) => {
      if (args.includes('--help')) return { code: 0, stdout: '', stderr: '' };
      return { code: 0, stdout: '601\tFalse\tnot_live\tToo Long Video\n', stderr: '' };
    };

    const dl = new YouTubeDownloader({ runProcess: mockRunner, maxDurationSeconds: 600 });
    await assert.rejects(
      () => dl.downloadAudio('https://www.youtube.com/watch?v=dQw4w9WgXcQ'),
      (err) => err instanceof DownloadError && err.statusCode === 400 && err.message.includes('10 minutes')
    );

    const afterDirs = fs.readdirSync(os.tmpdir()).filter((d) => d.startsWith('tuneguessr-'));
    const leaked = afterDirs.filter((d) => !beforeDirs.has(d));
    assert.strictEqual(leaked.length, 0, 'No temp dir should leak after error');
  });

  await asyncTest('Rejects livestreams', async () => {
    const mockRunner = async (_bin, args) => {
      if (args.includes('--help')) return { code: 0, stdout: '', stderr: '' };
      return { code: 0, stdout: 'NA\tTrue\tis_live\tLive Radio\n', stderr: '' };
    };

    const dl = new YouTubeDownloader({ runProcess: mockRunner });
    await assert.rejects(
      () => dl.downloadAudio('https://www.youtube.com/watch?v=dQw4w9WgXcQ'),
      (err) => err instanceof DownloadError && err.statusCode === 400 && err.message.includes('Livestreams')
    );
  });

  await asyncTest('Copies optional YT_COOKIES_PATH into per-request temp dir', async () => {
    const cookieSrc = path.join(os.tmpdir(), `yt-cookie-test-${Date.now()}.txt`);
    fs.writeFileSync(cookieSrc, '# Netscape HTTP Cookie File\n');
    let passedCookiePath = null;

    const mockRunner = async (_bin, args) => {
      if (args.includes('--help')) return { code: 0, stdout: '', stderr: '' };
      const cIdx = args.indexOf('--cookies');
      assert(cIdx !== -1, '--cookies flag should be passed');
      passedCookiePath = args[cIdx + 1];
      assert.notStrictEqual(passedCookiePath, cookieSrc, 'Should copy cookies to temp dir rather than mutating source');
      assert(fs.existsSync(passedCookiePath));
      if (args.includes('--skip-download')) {
        return { code: 0, stdout: '60\tFalse\tnot_live\tCookie Song\n', stderr: '' };
      }
      const outDir = path.dirname(args[args.indexOf('-o') + 1]);
      fs.writeFileSync(path.join(outDir, 'audio.mp3'), Buffer.from('MP3'));
      return { code: 0, stdout: '', stderr: '' };
    };

    try {
      const dl = new YouTubeDownloader({ runProcess: mockRunner, cookiesPath: cookieSrc });
      const res = await dl.downloadAudio('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
      await res.cleanup();
      assert.strictEqual(fs.existsSync(passedCookiePath), false, 'Temp cookie copy must be cleaned up');
    } finally {
      fs.rmSync(cookieSrc, { force: true });
    }
  });

  await asyncTest('Enforces concurrency limit and throws 429 when queue is full', async () => {
    let releaseFirst;
    let calls = 0;
    const mockRunner = async (_bin, args) => {
      if (args.includes('--help')) return { code: 0, stdout: '', stderr: '' };
      calls++;
      if (args.includes('--skip-download')) {
        await new Promise((r) => { releaseFirst = r; });
        return { code: 0, stdout: '30\tFalse\tnot_live\tSong\n', stderr: '' };
      }
      const outDir = path.dirname(args[args.indexOf('-o') + 1]);
      fs.writeFileSync(path.join(outDir, 'audio.mp3'), Buffer.from('MP3'));
      return { code: 0, stdout: '', stderr: '' };
    };

    const dl = new YouTubeDownloader({
      runProcess: mockRunner,
      maxConcurrent: 1,
      maxQueueSize: 0
    });

    const firstPromise = dl.downloadAudio('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    // Wait a tick for first request to enter runProcess
    await new Promise((r) => setTimeout(r, 20));
    assert.strictEqual(calls >= 1, true);

    await assert.rejects(
      () => dl.downloadAudio('https://www.youtube.com/watch?v=dQw4w9WgXcQ'),
      (err) => err instanceof QueueBusyError && err.statusCode === 429
    );

    releaseFirst();
    const res = await firstPromise;
    await res.cleanup();
  });

  console.log(`\n🏁 UTILS & DOWNLOADER TESTS: ${passed}/${total} PASSED`);
  if (passed !== total) process.exit(1);
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
