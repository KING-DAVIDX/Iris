// RAM benchmark: adapter construction + import cost (no network).
const rss=()=>Math.round(process.memoryUsage().rss/1024/1024)
console.log(`baseline RSS ${rss()}MB`)
let t=performance.now(); const tg=await import('../src/channels/telegram')
const a=new tg.TelegramAdapter('123456:fake-token-for-bench-only')
console.log(`telegram import+construct ${(performance.now()-t).toFixed(1)}ms RSS ${rss()}MB`)
t=performance.now(); const dc=await import('../src/channels/discord')
const b=new dc.DiscordAdapter('fake-token-for-bench-only')
console.log(`discord import+construct ${(performance.now()-t).toFixed(1)}ms RSS ${rss()}MB`)
void a; void b

export {}
