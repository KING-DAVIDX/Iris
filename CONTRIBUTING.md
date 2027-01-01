# Contributing to Iris
Thanks for helping Iris stay lean and WhatsApp-native.
- Bun + TypeScript strict; `bun test` and `bun run typecheck` must pass.
- One tool per file in `src/tools/`, zod schema, permission tag, audit via registry.
- Skills are `skills/<name>/SKILL.md` (frontmatter name/description/permissions).
- No secrets, numbers, or session data in commits. `.env`, `data/` stay gitignored.
- Keep RAM lean: no heavy deps without measuring. Prefer Bun built-ins.
- WhatsApp-visible/destructive actions confirm with owner unless YOLO.
