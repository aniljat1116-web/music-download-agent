const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const appModule = require('../server/index');
const { DownloadError, QueueBusyError } = require('../server/downloader');

async function testApi() {
  console.log('--- Running Express API Tests ---');

  const fakeMp3Bytes = Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00FAKE_MP3_PAYLOAD');
  let lastTempDir = null;

  const mockDownloader = {
    maxConcurrent: 2,
    maxQueueSize: 6,
    downloadTimeoutMs: 90000,
    maxDurationSeconds: 600,
    async downloadAudio(canonicalUrl) {
      if (canonicalUrl.includes('privateVid1')) {
        throw new DownloadError('Video is private and cannot be downloaded.', 403);
      }
      if (canonicalUrl.includes('busyVideo11')) {
        throw new QueueBusyError();
      }
      const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'tuneguessr-api-test-'));
      lastTempDir = tempDir;
      const filePath = path.join(tempDir, 'audio.mp3');
      await fs.promises.writeFile(filePath, fakeMp3Bytes);
      return {
        filePath,
        filename: 'Rick Astley.mp3',
        fileSizeBytes: fakeMp3Bytes.length,
        title: 'Rick Astley',
        durationSeconds: 212,
        cleanup: () => fs.promises.rm(tempDir, { recursive: true, force: true })
      };
    }
  };

  const testApp = appModule.createApp({ downloader: mockDownloader, apiKey: null });
  const server = await new Promise((resolve) => {
    const s = testApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. GET /health
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.strictEqual(healthRes.status, 200);
    const healthJson = await healthRes.json();
    assert.deepStrictEqual(healthJson, { status: 'ok' });
    console.log('✅ GET /health returns { "status": "ok" }');

    // 2. CORS headers for TuneGuessr production & localhost
    const corsProdRes = await fetch(`${baseUrl}/health`, {
      headers: { Origin: 'https://music-party-game.onrender.com' }
    });
    assert.strictEqual(
      corsProdRes.headers.get('access-control-allow-origin'),
      'https://music-party-game.onrender.com'
    );

    const corsLocalRes = await fetch(`${baseUrl}/health`, {
      headers: { Origin: 'http://localhost:5173' }
    });
    assert.strictEqual(
      corsLocalRes.headers.get('access-control-allow-origin'),
      'http://localhost:5173'
    );

    const corsDisallowedRes = await fetch(`${baseUrl}/health`, {
      headers: { Origin: 'https://unauthorized-site.example' }
    });
    assert.strictEqual(corsDisallowedRes.headers.get('access-control-allow-origin'), null);
    console.log('✅ CORS configured for TuneGuessr & localhost');

    // 3. Invalid JSON body -> 400 JSON
    const badJsonRes = await fetch(`${baseUrl}/download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{bad json'
    });
    assert.strictEqual(badJsonRes.status, 400);
    const badJsonBody = await badJsonRes.json();
    assert(typeof badJsonBody.error === 'string');
    console.log('✅ Malformed JSON returns 400 JSON error');

    // 4. Playlist rejection -> 400 JSON
    const playlistRes = await fetch(`${baseUrl}/download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://www.youtube.com/playlist?list=PL123456' })
    });
    assert.strictEqual(playlistRes.status, 400);
    const playlistJson = await playlistRes.json();
    assert(playlistJson.error.toLowerCase().includes('playlist'));
    console.log('✅ Playlist URL rejected with 400 JSON');

    // 5. Non-YouTube URL rejection -> 400 JSON
    const nonYtRes = await fetch(`${baseUrl}/download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/song.mp3' })
    });
    assert.strictEqual(nonYtRes.status, 400);
    console.log('✅ Non-YouTube URL rejected with 400 JSON');

    // 6. Successful MP3 download + temp dir cleanup
    const dlRes = await fetch(`${baseUrl}/download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' })
    });
    assert.strictEqual(dlRes.status, 200);
    assert.strictEqual(dlRes.headers.get('content-type'), 'audio/mpeg');
    const dlBuf = Buffer.from(await dlRes.arrayBuffer());
    assert.deepStrictEqual(dlBuf, fakeMp3Bytes);
    // Give finish event a brief tick to unlink temp dir
    await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(fs.existsSync(lastTempDir), false, 'Temp directory must be deleted after response');
    console.log('✅ POST /download returns audio/mpeg and cleans up temp directory');

    // 7. Error mapping (403 private, 429 busy)
    const privRes = await fetch(`${baseUrl}/download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=privateVid1' })
    });
    assert.strictEqual(privRes.status, 403);
    const privJson = await privRes.json();
    assert(privJson.error.toLowerCase().includes('private'));

    const busyRes = await fetch(`${baseUrl}/download`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://www.youtube.com/watch?v=busyVideo11' })
    });
    assert.strictEqual(busyRes.status, 429);
    assert.strictEqual(busyRes.headers.get('retry-after'), '10');
    console.log('✅ Error responses return proper HTTP status codes and JSON { error }');

    console.log('\n🎉 ALL API TESTS PASSED!');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

testApi().catch((err) => {
  console.error('API Test Error:', err);
  process.exit(1);
});
