import { handleTranscribe } from '../rf/commands/transcribe.js';

export default {
  name: 'transcribe',
  aliases: ['vn'],
  description: 'Transcribe a replied voice note or audio message into text',
  usage: 'transcribe (reply to voice note)',
  category: 'redflag',
  ownerOnly: false,
  execute: handleTranscribe,
};
