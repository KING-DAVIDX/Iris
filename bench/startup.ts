const t0 = performance.now()
await import('../src/config')
console.log(`config import: ${(performance.now() - t0).toFixed(1)}ms, RSS ${Math.round(process.memoryUsage().rss / 1024 / 1024)}MB`)
export {}
