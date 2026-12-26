import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import axios from 'axios';
import multer from 'multer';
import ffmpegPath from 'ffmpeg-static';
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { stat, readdir, rm, mkdtemp } from 'node:fs/promises';
import { detectPlatform } from './server/platforms.js';
import { getDouyinInfo } from './server/douyin.js';
import {
  getYtdlpInfo,
  downloadViaYtdlp,
  createYtdlpStream,
  createYtdlpTempDir,
  buildFormatSelector,
  scheduleYtdlpAutoUpdate,
  killProcessTree,
} from './server/ytdlp.js';

const TIKWM_API = 'https://www.tikwm.com/api/';
const TIKWM_ORIGIN = 'https://www.tikwm.com';
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const ALLOWED_URL_SCHEMES = new Set(['http:', 'https:']);
const BLOCKED_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]', 'metadata.google.internal']);
const IS_PROD = process.env.NODE_ENV === 'production';
const HOST = process.env.HOST || (IS_PROD ? '0.0.0.0' : '127.0.0.1');
const MAX_CONCURRENT_MERGES = Math.max(1, Number(process.env.MAX_CONCURRENT_MERGES) || (IS_PROD ? 1 : 2));

const app = express();
const PORT = Number(process.env.PORT) || 3001;

if (IS_PROD) {
  app.set('trust proxy', 1); // required on Render / reverse proxies for accurate rate-limit IPs
}

app.use(helmet({
  crossOriginResourcePolicy: { policy: 'cross-origin' }, // allow cross-origin video preview/streaming
}));

const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const ALLOWED_ORIGINS = new Set(
  (process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean)
);
app.use(cors({
  origin: (origin, cb) => {
    if (!origin) return cb(null, true);
    const normalized = origin.replace(/\/+$/, '');
    if (LOCAL_ORIGIN.test(normalized) || ALLOWED_ORIGINS.has(normalized)) {
      return cb(null, true);
    }
    return cb(null, false);
  },
}));
app.use(express.json({ limit: '8kb' }));

const infoLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many requests. Please wait a minute and try again.' },
});

const downloadLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many download requests. Please wait a minute and try again.' },
});

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, activeDownloads: downloadSlots.active });
});

// ---- Video sharpening via real ffmpeg (offline CFR encode, zero permanent storage) ----

const MAX_VIDEO_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB limit (safe for Render Free)
const SHARPEN_PRESETS = {
  '1080p': { maxEdge: 1920, unsharp: '5:5:0.75:5:5:0.0', crf: '20' },
  '2k': { maxEdge: 2560, unsharp: '5:5:1.0:5:5:0.0', crf: '21' },
  '4k': { maxEdge: 3840, unsharp: '5:5:1.25:5:5:0.0', crf: '22' },
};

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      mkdtemp(path.join(tmpdir(), 'videosave-sharpen-'))
        .then((dir) => cb(null, dir))
        .catch((err) => cb(err));
    },
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname || '').replace(/[^a-zA-Z0-9.]/g, '').slice(0, 10) || '.mp4';
      cb(null, `input${ext}`);
    },
  }),
  limits: { fileSize: MAX_VIDEO_UPLOAD_BYTES },
  fileFilter: (_req, file, cb) => {
    if (file.mimetype && file.mimetype.startsWith('video/')) {
      return cb(null, true);
    }
    return cb(new Error('Only video files are allowed'));
  },
});

function runFfmpegSharpen(inputPath, outputPath, preset, onSpawn) {
  return new Promise((resolve, reject) => {
    const bin = ffmpegPath || 'ffmpeg';
    // Keep orientation and aspect ratio; never downscale; always produce even dimensions for H.264 yuv420p
    const filter = `scale='if(gte(iw,ih),max(iw,${preset.maxEdge}),-2)':'if(gte(iw,ih),-2,max(ih,${preset.maxEdge}))':flags=lanczos,scale=trunc(iw/2)*2:trunc(ih/2)*2,unsharp=${preset.unsharp}`;
    const args = [
      '-y',
      '-i', inputPath,
      '-vf', filter,
      '-c:v', 'libx264',
      '-preset', IS_PROD ? 'ultrafast' : 'veryfast',
      '-threads', IS_PROD ? '1' : '0',
      '-crf', preset.crf,
      '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart',
      '-c:a', 'aac',
      '-b:a', '128k',
      outputPath,
    ];

    const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    if (onSpawn) onSpawn(child);

    let stderrTail = '';
    child.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-1500);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited with code ${code}: ${stderrTail.trim()}`));
    });
  });
}

app.post('/api/sharpen-video', downloadLimiter, (req, res) => {
  upload.single('video')(req, res, async (uploadErr) => {
    if (uploadErr) {
      const msg = uploadErr.code === 'LIMIT_FILE_SIZE'
        ? 'Video vượt quá giới hạn 50 MB.'
        : (uploadErr.message || 'Tải lên video thất bại.');
      return res.status(400).json({ error: msg });
    }
    if (!req.file) {
      return res.status(400).json({ error: 'Vui lòng chọn file video.' });
    }

    const modeKey = typeof req.body?.mode === 'string' && SHARPEN_PRESETS[req.body.mode]
      ? req.body.mode
      : '1080p';
    const preset = SHARPEN_PRESETS[modeKey];
    const tmpDir = path.dirname(req.file.path);
    const inputPath = req.file.path;
    const outputPath = path.join(tmpDir, 'output.mp4');
    const baseName = path.basename(req.file.originalname || 'video', path.extname(req.file.originalname || ''));
    const outName = sanitizeFilename(`${baseName}_${modeKey}.mp4`);

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
    };

    let ffmpegChild = null;
    let clientClosed = false;
    req.on('close', () => {
      if (!res.writableEnded) {
        clientClosed = true;
        if (ffmpegChild && !ffmpegChild.killed) {
          killProcessTree(ffmpegChild).catch(() => {});
        }
        cleanup();
      }
    });

    const jobId = `sharpen-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    jobs.set(jobId, { phase: 'queued' });
    let slotAcquired = false;
    try {
      await acquireSlot(jobId);
      slotAcquired = true;
      if (clientClosed) return;

      await runFfmpegSharpen(inputPath, outputPath, preset, (child) => { ffmpegChild = child; });
      if (clientClosed) return;

      const fileStat = await stat(outputPath);
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('Content-Disposition', `attachment; filename="${outName}"`);
      res.setHeader('Content-Length', fileStat.size);

      const stream = createReadStream(outputPath);
      stream.on('error', (err) => {
        console.error('Sharpen stream failed:', err.message);
        cleanup();
        if (res.headersSent) res.destroy();
        else res.status(500).json({ error: 'Không thể gửi video đã xử lý.' });
      });
      res.on('close', cleanup);
      stream.pipe(res);
    } catch (error) {
      console.error('Error sharpening video:', error.message);
      cleanup();
      if (!res.headersSent && !clientClosed) {
        res.status(500).json({
          error: IS_PROD ? 'Xử lý video thất bại. Hãy thử video ngắn hơn hoặc chế độ 1080p.' : error.message,
        });
      }
    } finally {
      if (slotAcquired) downloadSlots.active--;
      jobs.delete(jobId);
    }
  });
});

// ---- Download job tracking (SSE progress + simple FIFO queue) ----

const jobs = new Map(); // jobId -> { phase, percent, downloaded, expected, speed, error }

function setJobPhase(jobId, phase) {
  const job = jobs.get(jobId);
  if (job) {
    job.phase = phase;
    if (phase === 'done' || phase === 'error') {
      setTimeout(() => jobs.delete(jobId), 60000).unref();
    }
  }
}

async function dirSize(dir) {
  try {
    const entries = await readdir(dir);
    let total = 0;
    for (const name of entries) {
      try {
        total += (await stat(path.join(dir, name))).size;
      } catch { /* file vanished between readdir and stat */ }
    }
    return total;
  } catch {
    return 0;
  }
}

// Polls the temp dir once per second: yt-dlp writes partial files there while
// downloading, so directory size is a reliable progress signal without having
// to parse yt-dlp output.
function startProgressPoller(jobId, tmpDir, expectedSize) {
  const job = jobs.get(jobId);
  let lastBytes = 0;
  let lastTime = Date.now();
  const margin = 1.1; // selector also fetches the audio track (~10% more)
  const timer = setInterval(async () => {
    const bytes = await dirSize(tmpDir);
    const now = Date.now();
    if (bytes === lastBytes) {
      if (job.phase === 'downloading' && bytes > 0) job.phase = 'merging';
      return;
    }
    job.downloaded = bytes;
    job.speed = Math.max(0, Math.round((bytes - lastBytes) / ((now - lastTime) / 1000)));
    lastBytes = bytes;
    lastTime = now;
    if (expectedSize > 0) {
      const ratio = bytes / (expectedSize * margin);
      job.percent = Math.min(97, Math.round(ratio * 100));
      job.phase = ratio >= 0.97 ? 'merging' : 'downloading';
    } else {
      job.phase = 'downloading';
      job.percent = null;
    }
  }, 1000);
  return () => clearInterval(timer);
}

const downloadSlots = { active: 0, waiting: [] };

async function acquireSlot(jobId) {
  downloadSlots.waiting.push(jobId);
  while (true) {
    const job = jobs.get(jobId);
    // Cancelled while waiting: the cancel endpoint removes the id from the
    // queue, which we detect here to bail out instead of waiting forever.
    if (job?.phase === 'cancelled' || !downloadSlots.waiting.includes(jobId)) {
      if (downloadSlots.waiting[0] === jobId) downloadSlots.waiting.shift();
      throw new Error('cancelled');
    }
    if (downloadSlots.active < MAX_CONCURRENT_MERGES && downloadSlots.waiting[0] === jobId) {
      downloadSlots.waiting.shift();
      downloadSlots.active++;
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
}

const ALLOWED_MP3_BITRATES = new Set(['128', '192', '320']);

function runFfmpegToMp3(inputPath, outputPath, bitrate, onSpawn) {
  return new Promise((resolve, reject) => {
    const bin = ffmpegPath || 'ffmpeg';
    const args = [
      '-y',
      '-i', inputPath,
      '-vn',
      '-c:a', 'libmp3lame',
      '-b:a', `${bitrate}k`,
      outputPath,
    ];

    const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    if (onSpawn) onSpawn(child);

    let stderrTail = '';
    child.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-1500);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg mp3 exited with code ${code}: ${stderrTail.trim()}`));
    });
  });
}

app.post('/api/convert-mp3', downloadLimiter, (req, res) => {
  upload.single('video')(req, res, async (uploadErr) => {
    if (uploadErr) {
      const msg = uploadErr.code === 'LIMIT_FILE_SIZE'
        ? 'Video vượt quá giới hạn 50 MB.'
        : (uploadErr.message || 'Tải lên video thất bại.');
      return res.status(400).json({ error: msg });
    }
    if (!req.file) {
      return res.status(400).json({ error: 'Vui lòng chọn file video.' });
    }

    const rawBitrate = typeof req.body?.bitrate === 'string' ? req.body.bitrate : '192';
    const bitrate = ALLOWED_MP3_BITRATES.has(rawBitrate) ? rawBitrate : '192';
    const tmpDir = path.dirname(req.file.path);
    const inputPath = req.file.path;
    const outputPath = path.join(tmpDir, 'output.mp3');
    const baseName = path.basename(req.file.originalname || 'audio', path.extname(req.file.originalname || ''));
    const outName = sanitizeFilename(`${baseName}.mp3`);

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
    };

    let ffmpegChild = null;
    let clientClosed = false;
    req.on('close', () => {
      if (!res.writableEnded) {
        clientClosed = true;
        if (ffmpegChild && !ffmpegChild.killed) {
          killProcessTree(ffmpegChild).catch(() => {});
        }
        cleanup();
      }
    });

    const jobId = `mp3-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    jobs.set(jobId, { phase: 'queued' });
    let slotAcquired = false;
    try {
      await acquireSlot(jobId);
      slotAcquired = true;
      if (clientClosed) return;

      await runFfmpegToMp3(inputPath, outputPath, bitrate, (child) => { ffmpegChild = child; });
      if (clientClosed) return;

      const fileStat = await stat(outputPath);
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('Content-Disposition', `attachment; filename="${outName}"`);
      res.setHeader('Content-Length', fileStat.size);

      const stream = createReadStream(outputPath);
      stream.on('error', (err) => {
        console.error('MP3 stream failed:', err.message);
        cleanup();
        if (res.headersSent) res.destroy();
        else res.status(500).json({ error: 'Không thể gửi file MP3.' });
      });
      res.on('close', cleanup);
      stream.pipe(res);
    } catch (error) {
      console.error('Error converting to MP3:', error.message);
      cleanup();
      if (!res.headersSent && !clientClosed) {
        res.status(500).json({
          error: IS_PROD ? 'Chuyển đổi MP3 thất bại. Vui lòng thử video khác.' : error.message,
        });
      }
    } finally {
      if (slotAcquired) downloadSlots.active--;
      jobs.delete(jobId);
    }
  });
});

// Get video info from any supported platform URL
app.post('/api/video-info', infoLimiter, async (req, res) => {
  const { url } = req.body;

  if (!url) {
    return res.status(400).json({ error: 'URL is required' });
  }

  const platform = detectPlatform(url);
  if (!platform) {
    return res.status(400).json({
      error: 'Unsupported platform. Supported: TikTok, Douyin, YouTube, Facebook, Instagram.',
    });
  }

  try {
    let info;
    if (platform.engine === 'tikwm') {
      try {
        info = await fetchTikwmInfo(url);
      } catch (tikwmError) {
        console.warn(`tikwm failed (${tikwmError.message}), falling back to yt-dlp for TikTok`);
        info = await getYtdlpInfo(url);
      }
    } else if (platform.engine === 'douyin') {
      info = await getDouyinInfo(url);
    } else {
      info = await getYtdlpInfo(url);
    }
    res.json({ success: true, data: { ...info, platform: platform.id } });
  } catch (error) {
    console.error(`Error fetching ${platform.id} video info:`, error.message);
    res.status(500).json({
      error: IS_PROD ? 'Failed to fetch video info. Please try again.' : (error.message || 'Failed to fetch video info. Please try again.'),
    });
  }
});

async function fetchTikwmInfo(url) {
  const response = await axios.post(
    TIKWM_API,
    new URLSearchParams({ url, hd: '1' }),
    {
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': USER_AGENT,
      },
      timeout: 30000,
    }
  );

  const data = response.data;

  if (data.code !== 0) {
    throw new Error(data.msg || 'Failed to fetch video info');
  }

  const videoData = data.data;

  const formatUrl = (path) => {
    if (!path) return null;
    if (path.startsWith('http')) return path;
    return `${TIKWM_ORIGIN}${path.startsWith('/') ? '' : '/'}${path}`;
  };

  const playUrl = formatUrl(videoData.play);
  const hdUrl = formatUrl(videoData.hdplay);
  const playSize = Number(videoData.size) || 0;
  const hdSize = Number(videoData.hd_size) || 0;
  // Pick the higher-bitrate (larger) stream: tikwm's hdplay is sometimes a heavily compressed HEVC file.
  const bestUrl = playUrl && playSize > hdSize ? playUrl : (hdUrl || playUrl);

  return {
    id: videoData.id,
    title: videoData.title,
    duration: videoData.duration,
    author: {
      name: videoData.author?.nickname || videoData.author?.unique_id || 'Unknown',
      username: videoData.author?.unique_id || 'unknown',
      avatar: formatUrl(videoData.author?.avatar),
    },
    stats: {
      plays: videoData.play_count,
      likes: videoData.digg_count,
      comments: videoData.comment_count,
      shares: videoData.share_count,
    },
    cover: formatUrl(videoData.cover),
    // Video URLs
    videoUrl: playUrl,
    hdVideoUrl: bestUrl,
    wmVideoUrl: formatUrl(videoData.wmplay),
    // Photo slideshow (when the post is images only)
    images: videoData.images?.map(formatUrl) || [],
    // Music info
    music: {
      title: videoData.music_info?.title || 'Unknown',
      author: videoData.music_info?.author || 'Unknown',
      url: formatUrl(videoData.music_info?.play),
      cover: formatUrl(videoData.music_info?.cover),
    },
  };
}

// Proxy download endpoint to avoid CORS
app.get('/api/download', downloadLimiter, (req, res) => proxyMedia(req, res, true, 120000));

// Proxy for preview video (no download header)
app.get('/api/preview', infoLimiter, (req, res) => proxyMedia(req, res, false, 60000));

// Live download progress (SSE). The frontend picks the jobId itself and
// subscribes right after starting the download request.
app.get('/api/progress/:jobId', (req, res) => {
  const jobId = req.params.jobId;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  const send = () => {
    const job = jobs.get(jobId) || { phase: 'starting' };
    if (job.phase === 'queued') {
      job.position = downloadSlots.waiting.indexOf(jobId) + 1;
    }
    res.write(`data: ${JSON.stringify(job)}\n\n`);
    if (['done', 'error', 'cancelled'].includes(job.phase)) {
      clearInterval(timer);
      res.end();
    }
  };
  const timer = setInterval(send, 1000);
  send();
  req.on('close', () => clearInterval(timer));
});

// Cancel a queued or running download. For a running job this kills the
// whole yt-dlp process tree (yt-dlp may have spawned ffmpeg already).
app.post('/api/cancel/:jobId', async (req, res) => {
  const job = jobs.get(req.params.jobId);
  if (!job) {
    return res.json({ ok: false, reason: 'unknown or already finished' });
  }
  if (job.phase === 'queued') {
    const index = downloadSlots.waiting.indexOf(req.params.jobId);
    if (index !== -1) downloadSlots.waiting.splice(index, 1);
    job.phase = 'cancelled';
    setTimeout(() => jobs.delete(req.params.jobId), 60000).unref();
    return res.json({ ok: true, phase: 'cancelled' });
  }
  if (['done', 'error', 'cancelled'].includes(job.phase)) {
    return res.json({ ok: false, reason: 'already finished' });
  }
  job.phase = 'cancelling';
  await killProcessTree(job.child);
  res.json({ ok: true, phase: 'cancelling' });
});

// Download via yt-dlp (YouTube / Facebook / Instagram): the best-quality
// streams are separate video+audio, so yt-dlp merges them to a temp file first.
app.get('/api/download-ytdlp', downloadLimiter, async (req, res) => {
  const { url, selector, filename, job: jobId, expected } = req.query;

  const platform = typeof url === 'string' ? detectPlatform(url) : null;
  if (!platform || (platform.engine !== 'ytdlp' && platform.id !== 'tiktok')) {
    return res.status(400).json({ error: 'A supported video URL is required' });
  }
  if (typeof selector !== 'string' || !selector || selector.length > 200 || selector.startsWith('-')) {
    return res.status(400).json({ error: 'A valid format selector is required' });
  }

  const tracked = typeof jobId === 'string' && /^[a-f0-9-]{8,64}$/i.test(jobId);
  let slotAcquired = false; // only decrement after acquireSlot actually granted one
  const releaseSlot = () => {
    if (slotAcquired) {
      downloadSlots.active--;
      slotAcquired = false;
    }
  };
  let stopPoller = () => {};
  let tmpDir = null;

  if (tracked) {
    const expectedSize = Number(expected) || 0;
    jobs.set(jobId, { phase: 'queued', percent: 0, downloaded: 0, expected: expectedSize, speed: 0, child: null });
    await acquireSlot(jobId);
    slotAcquired = true;
    setJobPhase(jobId, 'downloading');
    tmpDir = await createYtdlpTempDir();
    stopPoller = startProgressPoller(jobId, tmpDir, expectedSize);
  }

  const onSpawn = tracked ? (child) => { const job = jobs.get(jobId); if (job) job.child = child; } : null;

  try {
    const { filePath, cleanup } = await downloadViaYtdlp(url, buildFormatSelector(selector), tmpDir, onSpawn);
    try {
      const fileStat = await stat(filePath);
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('Content-Disposition', `attachment; filename="${sanitizeFilename(filename)}"`);
      res.setHeader('Content-Length', fileStat.size);
      res.on('close', () => {
        stopPoller();
        if (tracked) {
          setJobPhase(jobId, 'done');
          releaseSlot();
        }
        cleanup();
      });
      if (tracked) setJobPhase(jobId, 'saving');
      createYtdlpStream(filePath).pipe(res);
    } catch (streamError) {
      stopPoller();
      cleanup();
      if (tracked) releaseSlot();
      throw streamError;
    }
  } catch (error) {
    stopPoller();
    if (tracked) {
      const job = jobs.get(jobId);
      const cancelled = job?.phase === 'cancelled' || job?.phase === 'cancelling';
      if (job) {
        if (cancelled) {
          job.phase = 'cancelled';
          setTimeout(() => jobs.delete(jobId), 60000).unref();
        } else {
          job.phase = 'error';
          job.error = error.message;
          setTimeout(() => jobs.delete(jobId), 60000).unref();
        }
      }
      releaseSlot();
      if (tmpDir) {
        await rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => {});
      }
    }
    console.error('Error downloading via yt-dlp:', error.message);
    if (!res.headersSent) {
      if (error.message === 'cancelled') {
        return res.status(499).json({ error: 'Download cancelled' });
      }
      res.status(500).json({
        error: IS_PROD ? 'Download failed. Please try again.' : (error.message || 'Download failed. Please try again.'),
      });
    }
  }
});

app.listen(PORT, HOST, () => {
  scheduleYtdlpAutoUpdate();
  console.log(`VideoSave API running on http://localhost:${PORT} (bound to ${HOST})`);
});

function isPrivateHostname(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (BLOCKED_HOSTS.has(host)) return true;
  if (/^(0|10|127)\.\d+\.\d+\.\d+$/.test(host)) return true;
  if (/^169\.254\.\d+\.\d+$/.test(host)) return true; // link-local / cloud metadata
  if (/^192\.168\.\d+\.\d+$/.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\.\d+\.\d+$/.test(host)) return true;
  if (host.startsWith('fe80:') || host.startsWith('fc00:') || host.startsWith('fd') || host.startsWith('::ffff:')) return true;
  if (host.endsWith('.local') || host.endsWith('.internal')) return true;
  return false;
}

function isAllowedMediaUrl(value) {
  try {
    const parsed = new URL(value);
    return ALLOWED_URL_SCHEMES.has(parsed.protocol) && !isPrivateHostname(parsed.hostname);
  } catch {
    return false;
  }
}

function sanitizeFilename(value) {
  const fallback = 'video.mp4';
  if (typeof value !== 'string' || !value.trim()) return fallback;
  const cleaned = value.replace(/[\r\n\"\\\\/]/g, '').replace(/[^\w.-]/g, '_').slice(0, 80);
  if (/\.(mp4|mp3|m4a|jpg|jpeg|png|webp|zip)$/i.test(cleaned)) {
    return cleaned.replace(/\.jpeg$/i, '.jpg');
  }
  return `${cleaned}.mp4`;
}

function mediaReferer(value) {
  try {
    const host = new URL(value).hostname.toLowerCase();
    if (['douyin.com', 'iesdouyin.com', 'douyinvod.com', 'douyinstatic.com', 'zjcdn.com'].some((domain) => host === domain || host.endsWith(`.${domain}`))) {
      return 'https://www.douyin.com/';
    }
  } catch { /* validated before this helper is called */ }
  return TIKWM_ORIGIN;
}

async function proxyMedia(req, res, asAttachment, timeout) {
  const { url, filename } = req.query;

  if (!url || typeof url !== 'string' || !isAllowedMediaUrl(url)) {
    return res.status(400).json({ error: 'A valid media URL is required' });
  }

  try {
    const response = await axios({
      method: 'GET',
      url,
      responseType: 'stream',
      timeout,
      headers: {
        'User-Agent': USER_AGENT,
        Referer: mediaReferer(url),
        ...(req.headers.range ? { Range: req.headers.range } : {}),
      },
    });

    res.status(response.status);
    res.setHeader('Content-Type', response.headers['content-type'] || 'video/mp4');
    if (asAttachment) {
      res.setHeader('Content-Disposition', `attachment; filename="${sanitizeFilename(filename)}"`);
    } else {
      res.setHeader('Accept-Ranges', 'bytes');
    }
    if (response.headers['content-length']) {
      res.setHeader('Content-Length', response.headers['content-length']);
    }
    if (response.headers['content-range']) {
      res.setHeader('Content-Range', response.headers['content-range']);
    }
    // A CDN connection dropping mid-stream emits 'error' on the pipe source;
    // without a handler the unhandled event would crash the whole process.
    response.data.on('error', (streamError) => {
      console.error(asAttachment ? 'Download stream failed:' : 'Preview stream failed:', streamError.message);
      if (res.headersSent) {
        res.destroy();
      } else {
        res.status(500).json({ error: asAttachment ? 'Download failed. Please try again.' : 'Preview failed' });
      }
    });
    response.data.pipe(res);
  } catch (error) {
    console.error(asAttachment ? 'Error downloading:' : 'Error proxying preview:', error.message);
    res.status(500).json({ error: asAttachment ? 'Download failed. Please try again.' : 'Preview failed' });
  }
}
