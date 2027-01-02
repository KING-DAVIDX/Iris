import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { IrisConfig } from './config'
async function runHook(cmd:string,arg:string,stdin?:string,timeoutMs=120_000):Promise<string>{
  const proc=Bun.spawn(['sh','-c',`${cmd} "$@"`,'iris-hook',arg],{stdin:stdin?new TextEncoder().encode(stdin):'ignore',stdout:'pipe',stderr:'pipe'})
  const timer=setTimeout(()=>proc.kill(),timeoutMs)
  try{ const [out,err,code]=await Promise.all([new Response(proc.stdout).text(),new Response(proc.stderr).text(),proc.exited])
    if(code!==0) throw new Error(`voice hook exited ${code}: ${err.slice(0,300)}`)
    return out.trim()
  }finally{clearTimeout(timer)}
}
export function voiceConfigured(config:IrisConfig){return {stt:Boolean(config.env.WHISPER_CMD.trim()),tts:Boolean(config.env.TTS_CMD.trim())}}
/** WHISPER_CMD receives audio file path as last arg, prints transcript.
 * e.g. WHISPER_CMD="python3 scripts/whisper-faster.py" (needs faster-whisper). */
export async function transcribe(config:IrisConfig,bytes:Uint8Array,ext='ogg'):Promise<string|null>{
  const cmd=config.env.WHISPER_CMD.trim(); if(!cmd) return null
  const dir=join(config.dataDir,'voice'); mkdirSync(dir,{recursive:true})
  const file=join(dir,`in-${Date.now()}-${crypto.randomUUID()}.${ext.replace(/\W/g,'')||'ogg'}`); writeFileSync(file,bytes)
  try{ return (await runHook(cmd,file))||null }finally{ rmSync(file,{force:true}) }
}
/** TTS_CMD receives text on stdin + output file path as last arg, writes audio.
 * e.g. a piper/espeak wrapper. Returns audio bytes or null when unset. */
export async function synthesize(config:IrisConfig,text:string):Promise<Uint8Array|null>{
  const cmd=config.env.TTS_CMD.trim(); if(!cmd||!text.trim()) return null
  const dir=join(config.dataDir,'voice'); mkdirSync(dir,{recursive:true})
  const file=join(dir,`out-${Date.now()}-${crypto.randomUUID()}.ogg`)
  try{ await runHook(cmd,file,text.slice(0,2000)); return new Uint8Array(readFileSync(file)) }
  finally{ rmSync(file,{force:true}) }
}
