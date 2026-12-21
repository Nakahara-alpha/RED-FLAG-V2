// Make downloaded songs play on every phone.
//
// Mellow's YouTube downloader (lib/yt.js ytAudio) converts songs to MP3, and
// both .play and stock .yta then sent that MP3 labelled "audio/mp4". Some
// phones guess past the wrong label; others (iPhones especially) show "can't
// play this audio". WhatsApp's own audio format is AAC in an MP4 container, so
// we re-encode to that with ffmpeg and label it to match. If ffmpeg fails for
// any reason, the original file goes out with its CORRECT label instead.
import { runFfmpeg } from './audio-sticker.js';

const MIME_BY_EXT = { mp3: 'audio/mpeg', m4a: 'audio/mp4', mp4: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', opus: 'audio/ogg', webm: 'audio/webm', wav: 'audio/wav' };

/** The right MIME type for an audio file, from its extension. */
export function audioMimeFor(file) {
  const ext = String(file || '').split('.').pop().toLowerCase();
  return MIME_BY_EXT[ext] || 'audio/mpeg';
}

// AAC 128 kb/s stereo at 44.1 kHz: what WhatsApp itself produces. -vn drops an
// embedded cover picture (MP3s carry it as a "video" stream), -map_metadata
// keeps title/artist, +faststart lets phones start playing before the end.
export const AAC_ARGS = ['-map', '0:a:0', '-vn', '-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-ac', '2', '-map_metadata', '0', '-movflags', '+faststart'];

/**
 * @param {Buffer} buffer the downloaded audio
 * @param {string} file   its path (only the extension is used)
 * @returns {Promise<{ buffer: Buffer, mimetype: string, converted: boolean }>}
 */
export async function toWhatsAppAudio(buffer, file, { run = runFfmpeg } = {}) {
  const ext = String(file || '').split('.').pop().toLowerCase() || 'mp3';
  try {
    const out = await run(buffer, AAC_ARGS, ext, 'm4a', { timeoutMs: 180000 });
    if (out?.length) return { buffer: out, mimetype: 'audio/mp4', converted: true };
    throw new Error('ffmpeg produced an empty file');
  } catch (e) {
    console.warn(`[RF-AUDIO] couldn't convert to AAC (${e?.message || e}); sending the original ${ext} with its correct label`);
    return { buffer, mimetype: audioMimeFor(file), converted: false };
  }
}
