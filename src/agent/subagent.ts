import { z } from 'zod'
import type { ProviderManager } from '../providers/manager'
import type { ChatMessage } from '../providers/types'
import type { ToolRegistry } from '../tools/registry'
import type { IrisTool, ToolContext } from '../tools/types'
const schema=z.object({tasks:z.array(z.string().max(4000)).min(1).max(5),maxRounds:z.number().int().min(1).max(5).optional()})
/** Parallel sub-agents: independent provider+tool loops, no recursion (subagent tool excluded), results returned to parent agent. */
export function createSubagentTool(deps:{providers:ProviderManager,tools:ToolRegistry,systemPrompt:()=>string}):IrisTool<typeof schema>{
  async function runOne(task:string,ctx:ToolContext,maxRounds:number):Promise<string>{
    const messages:ChatMessage[]=[{role:'system',content:`${deps.systemPrompt()}\n\nYou are a focused Iris sub-agent. Complete only this task, use tools when needed, report concise result. Do not message the owner directly unless task says so.`},{role:'user',content:task}]
    const specs=deps.tools.specs(ctx.isOwner).filter(s=>s.name!=='subagent')
    for(let round=0;round<maxRounds;round++){
      const res=await deps.providers.chat(messages,specs,{chatJid:ctx.chatJid})
      if(!res.toolCalls.length) return res.text.trim()||'(no result)'
      messages.push({role:'assistant',content:res.text,toolCalls:res.toolCalls})
      const results=await Promise.all(res.toolCalls.map(c=>deps.tools.execute(c,ctx)))
      res.toolCalls.forEach((c,i)=>messages.push({role:'tool',toolCallId:c.id,toolName:c.name,content:results[i]??''}))
    }
    return '(sub-agent hit round limit)'
  }
  return {name:'subagent',ownerOnly:true,permission:'skill',schema,description:'Owner-only. Spawn 1-5 parallel sub-agents for independent tasks; returns each result. Use for parallel research/checks.',
  async execute(input,ctx){
    const results=await Promise.all(input.tasks.map(async(t,i)=>{try{return `## Sub-agent ${i+1}: ${t.slice(0,120)}\n${await runOne(t,ctx,input.maxRounds??3)}`}catch(err){return `## Sub-agent ${i+1} failed\n${err instanceof Error?err.message:String(err)}`}}))
    return results.join('\n\n')
  }}
}
