import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createCanvas } from '@napi-rs/canvas';
import { capture } from './capture.mjs';
import { boardStart, duration, frame, shellStart } from './demo.mjs';
import { poster } from './poster.mjs';

const out = join(import.meta.dirname, 'out');
const fps = 30;
await mkdir(out, { recursive: true });

async function encode(name, canvas, frames, options) {
  const dest = join(out, name);
  const ffmpeg = spawn(
    'ffmpeg',
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgba',
      '-s',
      `${canvas.width}x${canvas.height}`,
      '-r',
      String(fps),
      '-i',
      'pipe:0',
      ...options,
      dest,
    ],
    { stdio: ['pipe', 'ignore', 'inherit'] }
  );
  const [[code, signal]] = await Promise.all([
    once(ffmpeg, 'close'),
    pipeline(frames, ffmpeg.stdin),
  ]);
  if (code !== 0) throw new Error(`FFmpeg failed: ${signal ?? code}`);
  console.log(dest);
}

async function tile(name, w, h, scale) {
  const canvas = createCanvas(w * 2, h * 2);
  const c = canvas.getContext('2d');
  c.scale(scale, scale);
  poster(c, canvas.width / scale, canvas.height / scale, 1.6);
  await encode(
    `promo-${name}-${w}x${h}.png`,
    canvas,
    [canvas.data()],
    ['-vf', `scale=${w}:${h}:flags=lanczos`, '-pix_fmt', 'rgb24', '-frames:v', '1', '-update', '1']
  );
}

function* movie(canvas, media) {
  const c = canvas.getContext('2d');
  c.scale(canvas.width / 1400, canvas.width / 1400);
  for (let i = 0; i < fps * duration; i++) {
    frame(c, i / fps, media);
    yield Buffer.from(canvas.data());
  }
}

function footage(file, from = shellStart, to = boardStart) {
  const base = 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setsar=1';
  const tags = 'setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709';
  if (!file) return ['-vf', `${base},${tags}`];
  const path = resolve(file);
  const start = Number(from);
  const end = Number(to);
  if (!(start >= 0 && end > start && end <= duration))
    throw new Error('Invalid recording interval');
  const input = ['-protocol_whitelist', 'file', '-f', 'mov', '-i', path];
  const streams = execFileSync(
    'ffprobe',
    ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', ...input],
    { encoding: 'utf8' }
  );
  if (streams.trim() !== 'video') throw new Error('Supply a silent, video-only MP4');
  const clip = `fps=${fps},scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,setsar=1`;
  return [
    ...input,
    '-filter_complex',
    `[0:v]${base}[movie];[1:v]trim=duration=${end - start},${clip},setpts=PTS-STARTPTS+${start}/TB[clip];[movie][clip]overlay=eof_action=pass:enable='gte(t,${start})*lt(t,${end})',${tags}`,
    '-frames:v',
    String(fps * duration),
  ];
}

const args = process.argv.slice(2);
if (args[0] === '--install') {
  args.shift();
  execFileSync(
    process.execPath,
    [
      join(import.meta.dirname, 'node_modules/playwright-core/cli.js'),
      'install',
      'chromium',
      '--no-shell',
    ],
    {
      stdio: 'inherit',
      env: { ...process.env, PLAYWRIGHT_SKIP_BROWSER_GC: '1' },
    }
  );
}
const filters = footage(...args);
const media = await capture();
await tile('small', 440, 280, 1);
await tile('marquee', 1400, 560, 2);
const video = createCanvas(1920, 1080);
await encode('promo-video.mp4', video, movie(video, media), [
  ...filters,
  '-c:v',
  'libx264',
  '-profile:v',
  'high',
  '-crf',
  '15',
  '-g',
  '60',
  '-movflags',
  '+faststart',
]);
