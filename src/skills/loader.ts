import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
export interface SkillInfo { readonly name:string; readonly description:string; readonly dir:string; readonly permissions:readonly string[] }
function parseFrontmatter(text:string):{meta:Record<string,string>,body:string}{
  if(!text.startsWith('---')) return {meta:{},body:text}
  const end=text.indexOf('\n---',3); if(end<0) return {meta:{},body:text}
  const meta:Record<string,string>={}
  for(const line of text.slice(3,end).split('\n')){const i=line.indexOf(':'); if(i>0) meta[line.slice(0,i).trim()]=line.slice(i+1).trim().replace(/^["']|["']$/g,'')}
  return {meta,body:text.slice(end+4).trim()}
}
export class SkillLoader{
  private readonly dirs:readonly string[]
  constructor(dirs:readonly string[]){this.dirs=dirs}
  list():SkillInfo[]{
    const byName=new Map<string,SkillInfo>()
    for(const root of this.dirs){
      if(!existsSync(root)) continue
      for(const entry of readdirSync(root)){
        const dir=join(root,entry); const file=join(dir,'SKILL.md')
        try{ if(!statSync(dir).isDirectory()||!existsSync(file)) continue }catch{continue}
        const {meta}=parseFrontmatter(readFileSync(file,'utf8'))
        const name=(meta.name||entry).trim(); if(!name||byName.has(name)) continue
        byName.set(name,{name,description:meta.description||'',dir,permissions:(meta.permissions||'').split(',').map(s=>s.trim()).filter(Boolean)})
      }
    }
    return [...byName.values()].sort((a,b)=>a.name.localeCompare(b.name))
  }
  load(name:string):string|null{
    const skill=this.list().find(s=>s.name===name); if(!skill) return null
    const {body}=parseFrontmatter(readFileSync(join(skill.dir,'SKILL.md'),'utf8'))
    return `# Skill: ${skill.name}\n${skill.description}\nDeclared permissions (denied unless granted in iris.config.ts): ${skill.permissions.join(', ')||'none'}\n\n${body}`
  }
}
