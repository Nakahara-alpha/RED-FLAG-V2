import { downloadContentFromMessage } from '@whiskeysockets/baileys';
import { reply, PREFIX, unwrapMessage } from '../lib/helpers.js';
import { transcribeAudio } from '../services/ai-client.js';

const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
const TOO_LARGE = '🎙️ That audio is too large. Send a shorter clip (max 20 MB).';

async function downloadAudio(audio) {
  let stream, timer, expired = false;
  try {
    // Some Baileys versions ignore HTTP timeout options. Bound the complete
    // download here, including the wait for headers and the streaming body.
    return await Promise.race([
      (async () => {
        stream = await downloadContentFromMessage(audio, 'audio');
        if (expired) { stream.destroy?.(); return; }
        const chunks = [];
        let size = 0;
        for await (const chunk of stream) {
          if (expired) return;
          size += chunk.length;
          if (size > MAX_AUDIO_BYTES) {
            const error = new Error('Audio size limit');
            error.transcriptionMessage = TOO_LARGE;
            throw error;
          }
          chunks.push(chunk);
        }
        return Buffer.concat(chunks);
      })(),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          expired = true;
          stream?.destroy?.();
          reject(new Error('Audio download timeout'));
        }, 60000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    stream?.destroy?.();
  }
}

function unwrapAll(message) {
  for (let i = 0; message && i < 8; i++) {
    const next = unwrapMessage(message);
    if (next === message) break;
    message = next;
  }
  return message;
}

export async function handleTranscribe(sock, msg, args = [], mellow = {}) {
  const message = unwrapAll(msg.message);
  const context = Object.values(message || {}).find(node => node?.contextInfo?.quotedMessage)?.contextInfo;
  const quoted = unwrapAll(mellow.quotedMessage || context?.quotedMessage);
  const audio = quoted?.audioMessage;
  if (!audio) return reply(sock, msg, `🎙️ Reply to a *voice note or audio message* with *${PREFIX()}transcribe* (or *${PREFIX()}vn*).`);
  if (!process.env.GROQ_API_KEY?.trim()) {
    return reply(sock, msg, '🎙️ Transcription needs GROQ_API_KEY in config.env. Add it and restart the bot.');
  }
  const declaredSize = Number(audio.fileLength?.toString?.() ?? audio.fileLength ?? 0);
  if (declaredSize > MAX_AUDIO_BYTES) return reply(sock, msg, TOO_LARGE);

  try {
    const buffer = await downloadAudio(audio);
    if (!buffer.length) return reply(sock, msg, '🎙️ WhatsApp returned an empty audio file. Reply to the voice note again.');
    const text = await transcribeAudio(buffer, audio.mimetype || 'audio/ogg');
    if (!text) return reply(sock, msg, '🎙️ No speech could be transcribed from that audio.');
    for (let offset = 0; offset < text.length; offset += 3500) {
      await reply(sock, msg, `🎙️ *Transcript${offset ? ' (continued)' : ''}:*\n\n${text.slice(offset, offset + 3500)}`);
    }
  } catch (err) {
    console.error('[RF] transcription failed:', err.name || 'Error');
    return reply(sock, msg, err.transcriptionMessage || '🎙️ Could not transcribe that audio. It may be unavailable, or the service timed out. Try again.');
  }
}

export const commands = [{ name: 'transcribe', aliases: ['vn'], execute: handleTranscribe }];
