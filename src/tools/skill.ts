import { z } from 'zod'
import type { SkillLoader } from '../skills/loader'
import type { IrisTool } from './types'
const schema=z.object({action:z.enum(['list','load']),name:z.string().optional()})
export function createSkillTool(loader:SkillLoader):IrisTool<typeof schema>{
  return {name:'skill',permission:'skill',schema,description:'List installed skills or load a SKILL.md on demand by name before doing that kind of task.',
  async execute(input){ if(input.action==='list'){const s=loader.list(); return s.length?s.map(x=>`- ${x.name}: ${x.description}`).join('\n'):'No skills installed.'}
    if(!input.name) return 'name is required for load.'
    return loader.load(input.name)??`Skill "${input.name}" not found. Use skill list.`}}
}
