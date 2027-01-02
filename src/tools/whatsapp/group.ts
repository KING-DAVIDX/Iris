import { z } from 'zod'
import type { IrisTool } from '../types'
import { requireConfirm, wa } from './helpers'

const inputSchema = z.object({
  action: z.enum(['info', 'list', 'create', 'set_subject', 'set_description', 'add', 'remove', 'promote', 'demote', 'leave', 'invite_code', 'revoke_invite', 'set_setting']),
  groupJid: z.string().optional().describe('Group JID, e.g. 120363…@g.us'),
  subject: z.string().max(100).optional().describe('Group subject for create/set_subject'),
  description: z.string().max(1000).optional(),
  participants: z.array(z.string()).optional().describe('Participant JIDs for create/add/remove/promote/demote'),
  setting: z.enum(['announcement', 'restrict', 'membership_approval_mode']).optional(),
  enabled: z.boolean().optional()
})

export function createWhatsAppGroupTool(): IrisTool<typeof inputSchema> {
  return {
    name: 'whatsapp_group',
    description:
      'Manage WhatsApp groups: info, list, create, set_subject/description, add/remove/promote/demote participants, leave, invite_code, revoke_invite, set_setting (announcement/restrict/membership_approval_mode). Member and destructive changes ask owner confirmation.',
    ownerOnly: true,
    permission: 'whatsapp',
    schema: inputSchema,
    async execute(input, ctx) {
      const client = wa(ctx)
      const jid = input.groupJid ?? ''
      const people = input.participants ?? []
      switch (input.action) {
        case 'list': {
          const groups = await client.group.queryAllGroups()
          if (!groups.length) return 'No groups.'
          return groups.map((g) => `${g.subject} — ${g.jid} — ${g.participants.length} participants`).join('\n')
        }
        case 'info': {
          if (!jid) return 'groupJid is required for info.'
          const g = await client.group.queryGroupMetadata(jid)
          return JSON.stringify({
            jid: g.jid, subject: g.subject, announce: g.announce, restrict: g.restrict,
            participants: g.participants.map((p) => ({ jid: p.jid, admin: p.isAdmin, superAdmin: p.isSuperAdmin }))
          })
        }
        case 'create': {
          if (!input.subject) return 'subject is required for create.'
          const denied = await requireConfirm(ctx, `Create group "${input.subject}" with ${people.length} participants?`)
          if (denied) return denied
          const g = await client.group.createGroup(input.subject, people)
          return `Group created: ${g.subject} — ${g.jid}.`
        }
        case 'set_subject': {
          if (!jid || !input.subject) return 'groupJid and subject are required.'
          await client.group.setSubject(jid, input.subject)
          return 'Group subject updated.'
        }
        case 'set_description': {
          if (!jid || input.description === undefined) return 'groupJid and description are required.'
          await client.group.setDescription(jid, input.description || null)
          return 'Group description updated.'
        }
        case 'add':
        case 'remove':
        case 'promote':
        case 'demote': {
          if (!jid || !people.length) return `groupJid and participants are required for ${input.action}.`
          const denied = await requireConfirm(ctx, `${input.action} ${people.join(', ')} in group ${jid}?`)
          if (denied) return denied
          const fn = {
            add: client.group.addParticipants,
            remove: client.group.removeParticipants,
            promote: client.group.promoteParticipants,
            demote: client.group.demoteParticipants
          }[input.action]
          const results = await fn(jid, people)
          return results.map((r) => `${r.jid}: ${r.status} (${r.code})`).join('\n')
        }
        case 'leave': {
          if (!jid) return 'groupJid is required for leave.'
          const denied = await requireConfirm(ctx, `Leave group ${jid}?`)
          if (denied) return denied
          await client.group.leaveGroup([jid])
          return 'Left group.'
        }
        case 'invite_code': {
          if (!jid) return 'groupJid is required for invite_code.'
          const code = await client.group.queryInviteCode(jid)
          return `Invite link: https://chat.whatsapp.com/${code}`
        }
        case 'revoke_invite': {
          if (!jid) return 'groupJid is required for revoke_invite.'
          const denied = await requireConfirm(ctx, `Revoke invite link for group ${jid}?`)
          if (denied) return denied
          await client.group.revokeInvite(jid)
          return 'Invite link revoked.'
        }
        case 'set_setting': {
          if (!jid || !input.setting || input.enabled === undefined) return 'groupJid, setting and enabled are required.'
          await client.group.setSetting(jid, input.setting, input.enabled)
          return `Setting ${input.setting} ${input.enabled ? 'on' : 'off'}.`
        }
      }
    }
  }
}
