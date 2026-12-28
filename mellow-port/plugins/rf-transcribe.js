import { handleTranscribe } from '../rf/commands/transcribe.js';

const command = {
  name: 'transcribe',
  aliases: ['vn'],
  description: 'Transcribe a replied voice note or audio message into text',
  usage: 'transcribe (reply to voice note)',
  category: 'redflag',
  ownerOnly: false,
  execute: handleTranscribe,
};

export default command;

// Win over Mellow's stock transcribe no matter the plugin load order.
setTimeout(async () => {
  try {
    const { commandHandler } = await import("../lib/command.js");
    commandHandler.registerCommand(command, "rf-transcribe.js");
  } catch {}
}, 5000);
