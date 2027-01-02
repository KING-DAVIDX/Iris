export function welcomeMessage(model: string): string {
  return [
    '👋 *Hi, I’m Iris* — your WhatsApp AI assistant, here to help.',
    '',
    `🤖 Model: *${model}*`,
    'No API key needed to start — I run on the free keyless model by default. Add your own provider anytime for stronger tool use.',
    '',
    '✨ *Try me:*',
    '• Just DM me naturally — ask, plan, write, remember',
    '• In groups, mention *Iris*, @-mention me, or reply to my message (owner /commands work directly)',
    '',
    '⌨️ *Commands:*',
    '🟢 /status — check I’m online',
    '🤖 /model — list or switch models',
    '✅ /new — fresh session (this chat)',
    '🧹 /clearall — clear all sessions (owner only)',
    '🧠 /memory <query> — search memory',
    '🧩 /skills — available skills',
    '⏰ /schedule — recurring cron jobs',
    '🎙️ Voice notes work when transcription is configured',
    '❓ /help — all commands',
    '👋 /welcome — show this again',
    '⚡ /yolo — no-permission mode (owner only, /yolo off to disable)',
    '',
    'That’s it. Message me like a person — I’ll handle the rest. 🌿'
  ].join('\n')
}
