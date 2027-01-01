import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { IrisLogger } from '../log'
/** Reads workspace/HEARTBEAT.md every interval; silent unless agent reports action needed. */
export class Heartbeat{
  private timer:ReturnType<typeof setInterval>|null=null; private busy=false
  constructor(private workspaceDir:string,private intervalMs:number,private log:IrisLogger,private run:(prompt:string)=>Promise<string>,private notify:(text:string)=>Promise<void>){}
  start(){ if(this.timer||this.intervalMs<=0) return; this.timer=setInterval(()=>void this.tick(),this.intervalMs) }
  stop(){ if(this.timer) clearInterval(this.timer); this.timer=null }
  async tick():Promise<void>{
    if(this.busy) return
    const file=join(this.workspaceDir,'HEARTBEAT.md'); if(!existsSync(file)) return
    const checks=readFileSync(file,'utf8').trim(); if(!checks) return
    this.busy=true
    try{
      const reply=await this.run(`Heartbeat check. Follow these instructions:\n\n${checks}\n\nIf nothing needs attention reply exactly HEARTBEAT_OK. Otherwise report only what needs action, briefly.`)
      if(reply.trim()&&reply.trim()!=='HEARTBEAT_OK') await this.notify(`💓 *Heartbeat*\n${reply.trim()}`)
    }catch(err){this.log.warn({err},'heartbeat failed')}finally{this.busy=false}
  }
}
