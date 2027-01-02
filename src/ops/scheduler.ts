import type { IrisDb } from '../db'
import type { IrisLogger } from '../log'
import { cronMatches } from './cron'
export class Scheduler{
  private timer:ReturnType<typeof setInterval>|null=null; private running=new Set<string>()
  constructor(private db:IrisDb,private log:IrisLogger,private run:(chatJid:string,prompt:string,id:string,actor?:string|null)=>Promise<void>){}
  start(tickMs=30_000){ if(this.timer) return; this.timer=setInterval(()=>void this.tick(),tickMs); void this.tick() }
  stop(){ if(this.timer) clearInterval(this.timer); this.timer=null }
  async tick(now=new Date()):Promise<void>{
    for(const job of this.db.listSchedules()){
      if(!job.enabled||this.running.has(job.id)) continue
      let due=false; try{due=cronMatches(job.cron,now)}catch(err){this.log.warn({err,id:job.id},'bad cron');continue}
      const minuteKey=`${job.id}:${now.getFullYear()}-${now.getMonth()}-${now.getDate()}-${now.getHours()}-${now.getMinutes()}`
      if(!due||this.db.getState(`sched_fired:${job.id}`)===minuteKey) continue
      this.db.setState(`sched_fired:${job.id}`,minuteKey); this.running.add(job.id)
      this.db.markScheduleRun(job.id,now.getTime())
      this.run(job.chatJid,job.prompt,job.id,job.actor).catch(err=>this.log.error({err,id:job.id},'scheduled job failed')).finally(()=>this.running.delete(job.id))
    }
  }
}
