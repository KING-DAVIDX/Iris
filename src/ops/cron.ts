/** Minimal 5-field cron: minute hour day-of-month month day-of-week.
 * Supports star, step, range and comma lists, @hourly/@daily/@weekly/@monthly. Local time. */
const ALIASES:Record<string,string>={'@hourly':'0 * * * *','@daily':'0 0 * * *','@midnight':'0 0 * * *','@weekly':'0 0 * * 0','@monthly':'0 0 1 * *'}
export function normalizeCron(expr:string):string{return ALIASES[expr.trim().toLowerCase()]??expr.trim()}
function field(spec:string,min:number,max:number):Set<number>{
  const out=new Set<number>()
  for(const part of spec.split(',')){
    const [range,stepRaw]=part.split('/'); const step=stepRaw?Number(stepRaw):1
    if(!Number.isInteger(step)||step<1) throw new Error(`Bad cron step in "${spec}"`)
    let lo=min,hi=max
    if(range!=='*'){ if(range!.includes('-')){const[a,b]=range!.split('-');lo=Number(a);hi=Number(b)} else {lo=hi=Number(range)} }
    if(!Number.isInteger(lo)||!Number.isInteger(hi)||lo<min||hi>max||lo>hi) throw new Error(`Bad cron field "${spec}" (${min}-${max})`)
    for(let v=lo;v<=hi;v+=step) out.add(v)
  }
  return out
}
export function parseCron(expr:string){
  const parts=normalizeCron(expr).split(/\s+/)
  if(parts.length!==5) throw new Error('Cron must be 5 fields: minute hour day month weekday (or @daily etc)')
  return {minute:field(parts[0]!,0,59),hour:field(parts[1]!,0,23),dom:field(parts[2]!,1,31),month:field(parts[3]!,1,12),dow:field(parts[4]!,0,7),
    domRestricted:parts[2]!=='*',dowRestricted:parts[4]!=='*'}
}
export function cronMatches(expr:string,date:Date):boolean{
  const c=parseCron(expr); const dow=date.getDay()
  const domOk=c.dom.has(date.getDate())
  const dowOk=c.dow.has(dow)||(dow===0&&c.dow.has(7))
  // Standard cron: when BOTH day-of-month and day-of-week are restricted,
  // a day matches if EITHER matches (OR), not both (AND).
  const dayOk=c.domRestricted&&c.dowRestricted ? (domOk||dowOk) : (domOk&&dowOk)
  return c.minute.has(date.getMinutes())&&c.hour.has(date.getHours())&&dayOk&&c.month.has(date.getMonth()+1)
}
export function nextCronRun(expr:string,from=new Date()):Date{
  parseCron(expr); const d=new Date(from); d.setSeconds(0,0); d.setMinutes(d.getMinutes()+1)
  for(let i=0;i<366*24*60;i++){ if(cronMatches(expr,d)) return d; d.setMinutes(d.getMinutes()+1) }
  throw new Error('No cron run in next year')
}
