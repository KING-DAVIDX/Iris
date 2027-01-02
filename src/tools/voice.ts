import { z } from 'zod'
import type { IrisConfig } from '../config'
import { synthesize, voiceConfigured } from '../voice'
import type { IrisTool } from './types'
import { wa } from './whatsapp/helpers'
const schema=z.object({text:z.string().max(2000),to:z.string().optional()})
export function createVoiceTool(config:IrisConfig):IrisTool<typeof schema>{
  return {name:'voice',ownerOnly:true,permission:'whatsapp',schema,description:'Speak text as a WhatsApp voice note via TTS_CMD hook. ONLY use when the user explicitly asks for a voice note — default replies are text.',
  async execute(input,ctx){
    if(!voiceConfigured(config).tts) return 'Voice out not configured: set TTS_CMD in .env (text on stdin, audio path as last arg).'
    const audio=await synthesize(config,input.text); if(!audio) return 'TTS produced no audio.'
    const res=await wa(ctx).message.send(input.to||ctx.chatJid,{type:'audio',media:audio,ptt:true} as never)
    return `🎙️ Sent voice note (${res.id}).`
  }}
}
