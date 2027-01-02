import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { z } from 'zod'
import { SkillLoader } from '../skills/loader'
import type { IrisTool, ToolContext } from './types'

const inputSchema = z.object({
  action: z.enum(['create_skill', 'append_lesson', 'list']).describe('Learning operation'),
  name: z.string().max(100).optional().describe('Skill name (create_skill)'),
  description: z.string().max(500).optional().describe('One-line skill description (create_skill)'),
  body: z.string().max(50_000).optional().describe('Skill instructions in markdown (create_skill)'),
  skill: z.string().max(100).optional().describe('Existing skill name (append_lesson)'),
  lesson: z.string().max(20_000).optional().describe('Lesson learned, markdown (append_lesson)')
})

/** "My Cool Skill!" -> "my-cool-skill". Only [a-z0-9-], so no path traversal. */
export function slugifySkillName(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '')
}

/**
 * Self-improving skills: Iris writes/extends SKILL.md files under
 * <workspaceDir>/skills/<slug>/ so the SkillLoader picks them up.
 * Writes always ask the owner first; create never overwrites.
 */
export function createLearnTool(workspaceDir: string): IrisTool<typeof inputSchema> {
  const skillsRoot = join(workspaceDir, 'skills')

  function skillFile(slug: string): string | null {
    const dir = join(skillsRoot, slug)
    // Guard a pre-planted symlink pointing outside the skills root.
    if (existsSync(dir)) {
      const rootReal = existsSync(skillsRoot) ? realpathSync(skillsRoot) : resolve(skillsRoot)
      const dirReal = realpathSync(dir)
      if (dirReal !== rootReal && !dirReal.startsWith(rootReal + sep)) return null
    }
    return join(dir, 'SKILL.md')
  }

  return {
    name: 'learn',
    description:
      'Save what you learn as a reusable skill. create_skill writes workspace/skills/<name>/SKILL.md (appends instead if it exists), append_lesson adds a dated lesson to an existing skill, list shows learned skills. Owner confirms every write.',
    ownerOnly: true,
    permission: 'skill',
    schema: inputSchema,
    async execute(input, ctx: ToolContext): Promise<string> {
      if (!ctx.isOwner) return 'Denied: learn is owner-only.'

      if (input.action === 'list') {
        const skills = new SkillLoader([skillsRoot]).list()
        return skills.length
          ? skills.map((s) => `- ${s.name}: ${s.description}`).join('\n')
          : 'No learned skills yet.'
      }

      if (input.action === 'create_skill') {
        if (!input.name?.trim()) return 'name is required for create_skill.'
        if (!input.description?.trim()) return 'description is required for create_skill.'
        const slug = slugifySkillName(input.name)
        if (!slug) return `"${input.name}" does not produce a usable skill name.`
        const file = skillFile(slug)
        if (!file) return `Denied: skills/${slug} resolves outside the skills directory.`
        const body = (input.body?.trim() || input.description.trim())
        const exists = existsSync(file)
        const ok = await ctx.confirm(exists
          ? `⚠️ Skill \`${slug}\` already exists. Append this as an update instead of overwriting?`
          : `📚 Create new skill \`${slug}\` — ${oneLine(input.description)}?`)
        if (!ok) {
          audit(ctx, 'create_skill', slug, false)
          return 'Cancelled: owner did not confirm.'
        }
        mkdirSync(join(skillsRoot, slug), { recursive: true })
        if (exists) {
          appendSection(file, `Update — ${today()}`, body)
          audit(ctx, 'create_skill_append', slug, true)
          await ctx.notify?.(`💾 Self-improvement review: Skill '${slug}' patched`).catch(() => undefined)
          return `✅ Skill "${slug}" already existed; appended update to skills/${slug}/SKILL.md (nothing overwritten).`
        }
        writeFileSync(file, [
          '---',
          `name: ${slug}`,
          `description: ${oneLine(input.description)}`,
          '---',
          `# ${input.name.trim()}`,
          '',
          body,
          ''
        ].join('\n'))
        audit(ctx, 'create_skill', slug, true)
        await ctx.notify?.(`💾 Self-improvement review: Skill '${slug}' created`).catch(() => undefined)
        return `✅ Created skill "${slug}" at skills/${slug}/SKILL.md.`
      }

      // append_lesson
      if (!input.skill?.trim()) return 'skill is required for append_lesson.'
      if (!input.lesson?.trim()) return 'lesson is required for append_lesson.'
      const slug = slugifySkillName(input.skill)
      if (!slug) return `"${input.skill}" does not produce a usable skill name.`
      const file = skillFile(slug)
      if (!file) return `Denied: skills/${slug} resolves outside the skills directory.`
      if (!existsSync(file)) {
        return `Skill "${slug}" not found. Use learn list, or create_skill first.`
      }
      const ok = await ctx.confirm(`📚 Append lesson to skill \`${slug}\`?\n${truncate(input.lesson.trim(), 500)}`)
      if (!ok) {
        audit(ctx, 'append_lesson', slug, false)
        return 'Cancelled: owner did not confirm.'
      }
      appendSection(file, `Lesson — ${today()}`, input.lesson.trim())
      audit(ctx, 'append_lesson', slug, true)
      await ctx.notify?.(`💾 Self-improvement review: Skill '${slug}' patched`).catch(() => undefined)
      return `✅ Lesson appended to skills/${slug}/SKILL.md.`
    }
  }
}

function appendSection(file: string, heading: string, text: string): void {
  const existing = readFileSync(file, 'utf8')
  const gap = existing.endsWith('\n\n') ? '' : existing.endsWith('\n') ? '\n' : '\n\n'
  appendFileSync(file, `${gap}## ${heading}\n\n${text}\n`)
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim().replace(/^["']|["']$/g, '')
}

function today(): string {
  return new Date().toISOString().slice(0, 10)
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s
}

function audit(ctx: ToolContext, action: string, target: string, allowed: boolean): void {
  ctx.audit.record({ actor: ctx.actor, kind: 'tool', action: `learn_${action}`, target, allowed, detail: {} })
}
