import type { IrisConfigOverrides } from './src/config'

/**
 * Iris user configuration. Values here override or extend `.env` settings.
 * Keep identities, numbers, and secrets in `.env` only.
 */
export const irisConfig: IrisConfigOverrides = {
  // Additional safe command prefixes for the exec tool. Chaining is always rejected.
  execApproved: [],

  // Permission tags enabled for the agent. Denied by default when omitted.
  toolPermissions: ['exec', 'network', 'fs', 'whatsapp', 'memory', 'schedule', 'skill'],

  // Per-skill permission grants, keyed by skill name. Everything else is denied.
  skillPermissions: {
    'channel-manager': ['whatsapp', 'network'],
    sysinfo: ['exec'],
    research: ['network'],
    reminders: ['schedule']
  },

  maxToolRounds: 10,
  compactAfterMessages: 40,
  compactKeepRecent: 12,
  heartbeatMs: 3_600_000,
  outgoingMinDelayMs: 800,
  outgoingJitterMs: 600
}
