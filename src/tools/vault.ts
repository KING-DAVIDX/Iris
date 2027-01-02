import { join } from 'node:path'
import { z } from 'zod'
import { Vault } from '../security/vault'
import type { IrisTool, ToolContext } from './types'

const inputSchema = z.object({
  action: z
    .enum(['set', 'get', 'list', 'delete'])
    .describe('store a secret, reveal one, list names only, or delete one'),
  name: z
    .string()
    .max(128)
    .optional()
    .describe('Secret name, e.g. GITHUB_TOKEN (set/get/delete)'),
  value: z
    .string()
    .max(20_000)
    .optional()
    .describe('Secret value (set only). Never echoed back or written to the audit log.')
})

export interface VaultToolConfig {
  /** Iris data dir; the vault file defaults to <dataDir>/vault.json. */
  readonly dataDir?: string
  /** Explicit vault file path (overrides dataDir). */
  readonly vaultPath?: string
  /** Master key override; defaults to IRIS_VAULT_KEY from the environment. */
  readonly masterKey?: string
  /** Pre-opened vault instance (mainly for tests / shared wiring). */
  readonly vault?: Vault
}

/**
 * Owner-only access to the encrypted vault (src/security/vault.ts).
 * Reveal, store and delete all ask the owner to confirm in chat first;
 * listing shows names only. Secret values never reach the audit log or the
 * confirmation prompt — only the secret name does.
 *
 * The vault is opened lazily on first use so a missing IRIS_VAULT_KEY does
 * not stop Iris from starting; the tool reports the setup message instead.
 */
export function createVaultTool(config: VaultToolConfig): IrisTool<typeof inputSchema> {
  let vault: Vault | null = config.vault ?? null

  function openVault(): Vault {
    if (vault) return vault
    const filePath =
      config.vaultPath ?? (config.dataDir ? join(config.dataDir, 'vault.json') : null)
    if (!filePath) {
      throw new Error('Vault tool needs dataDir or vaultPath in its config.')
    }
    vault = new Vault(filePath, config.masterKey)
    return vault
  }

  return {
    name: 'vault',
    description:
      'Encrypted secret vault (AES-256-GCM). Owner-only. set/get/delete ask the owner to confirm first; list shows names only, never values. Requires IRIS_VAULT_KEY.',
    permission: 'vault',
    ownerOnly: true,
    schema: inputSchema,
    async execute(input, ctx: ToolContext): Promise<string> {
      if (!ctx.isOwner) {
        audit(ctx, input.action, input.name, false)
        return 'Denied: vault is owner-only.'
      }
      let store: Vault
      try {
        store = openVault()
      } catch (err) {
        audit(ctx, input.action, input.name, false)
        return `🔐 ${errorMessage(err)}`
      }

      if (input.action === 'list') {
        const names = store.list()
        audit(ctx, 'list', undefined, true)
        return names.length
          ? `🔐 Vault secrets (${names.length}):\n${names.map((n) => `- ${n}`).join('\n')}`
          : '🔐 Vault is empty.'
      }

      const name = input.name?.trim()
      if (!name) return `Vault ${input.action} needs a name.`

      if (input.action === 'get') {
        if (!store.has(name)) {
          audit(ctx, 'get', name, false)
          return `🔐 No secret named "${name}" in the vault.`
        }
        const ok = await ctx.confirm(
          `🔐 Reveal vault secret "${name}"? The value will be shown in this chat.`
        )
        if (!ok) {
          audit(ctx, 'get', name, false)
          return 'Cancelled: owner did not confirm.'
        }
        audit(ctx, 'get', name, true)
        return `🔐 ${name} = ${store.get(name) ?? ''}`
      }

      if (input.action === 'set') {
        if (input.value === undefined || input.value === '') {
          return 'Vault set needs a non-empty value.'
        }
        const replacing = store.has(name)
        const ok = await ctx.confirm(
          `🔐 ${replacing ? 'Replace' : 'Store'} vault secret "${name}"? (value hidden)`
        )
        if (!ok) {
          audit(ctx, 'set', name, false)
          return 'Cancelled: owner did not confirm.'
        }
        try {
          store.set(name, input.value)
        } catch (err) {
          audit(ctx, 'set', name, false)
          return `🔐 ${errorMessage(err)}`
        }
        audit(ctx, 'set', name, true)
        return `✅ Secret "${name}" ${replacing ? 'updated' : 'stored'} in the vault.`
      }

      // delete
      if (!store.has(name)) {
        audit(ctx, 'delete', name, false)
        return `🔐 No secret named "${name}" in the vault.`
      }
      const ok = await ctx.confirm(`🗑️ Delete vault secret "${name}" permanently?`)
      if (!ok) {
        audit(ctx, 'delete', name, false)
        return 'Cancelled: owner did not confirm.'
      }
      store.delete(name)
      audit(ctx, 'delete', name, true)
      return `🗑️ Secret "${name}" deleted from the vault.`
    }
  }
}

function audit(
  ctx: ToolContext,
  action: string,
  name: string | undefined,
  allowed: boolean
): void {
  // Name only — a secret value must never enter the audit log.
  ctx.audit.record({
    actor: ctx.actor,
    kind: 'tool',
    action: `vault_${action}`,
    target: name ?? 'vault',
    allowed,
    detail: {}
  })
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
