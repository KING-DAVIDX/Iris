import { z } from 'zod'
import type { IrisDb } from '../db'
import { nextCronRun } from '../ops/cron'
import type { IrisTool } from './types'
const schema=z.object({action:z.enum(['create','list','delete','enable','disable']),id:z.string().optional(),cron:z.string().optional().describe('5-field cron or @daily/@hourly/@weekly'),prompt:z.string().max(4000).optional()})
export function createScheduleTool(db:IrisDb):IrisTool<typeof schema>{
  return {name:'schedule',ownerOnly:true,permission:'schedule',schema,description:'Owner-only. Create/list/delete/enable/disable recurring cron jobs. At fire time Iris runs the prompt as an agent turn in this chat and reports to owner.',
  async execute(input,ctx){
    if(input.action==='list'){const rows=db.listSchedules(); return rows.length?rows.map(r=>`${r.enabled?'🟢':'⚪'} ${r.id} \`${r.cron}\` next ${r.enabled?nextCronRun(r.cron).toISOString():'-'} — ${r.prompt}`).join('\n'):'No scheduled jobs.'}
    if(input.action==='delete'){ if(!input.id) return 'id required.'; return db.deleteSchedule(input.id)?`✅ Deleted ${input.id}.`:`Job ${input.id} not found.`}
    if(input.action==='enable'||input.action==='disable'){ if(!input.id) return 'id required.'; const row=db.listSchedules().find(r=>r.id===input.id); if(!row) return 'Job not found.'; db.upsertSchedule({...row,enabled:input.action==='enable'}); return `✅ ${input.id} ${input.action}d.`}
    if(!input.cron||!input.prompt) return 'cron and prompt are required for create.'
    const next=nextCronRun(input.cron); const id=input.id||`job-${Date.now().toString(36)}`
    db.upsertSchedule({id,chatJid:ctx.chatJid,cron:input.cron,prompt:input.prompt,createdAtMs:Date.now(),enabled:true,actor:ctx.actor})
    return `✅ Scheduled ${id} \`${input.cron}\`, next ${next.toISOString()}: ${input.prompt}`
  }}
}
