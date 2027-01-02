import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { Database } from 'bun:sqlite'

export interface ToolCallRecord {
  readonly id: string
  readonly name: string
  readonly arguments: Record<string, unknown>
}

export interface ChatMessage {
  readonly role: 'system' | 'user' | 'assistant' | 'tool'
  readonly content: string
  readonly name?: string
  readonly toolCallId?: string
  readonly toolName?: string
  readonly toolCalls?: readonly ToolCallRecord[]
}

export interface SessionRow {
  readonly chatJid: string
  readonly messages: ChatMessage[]
  readonly summary: string
  readonly updatedAtMs: number
}

export interface MemoryRow {
  readonly id: number
  readonly text: string
  readonly tags: readonly string[]
  readonly createdAtMs: number
}

export interface AuditRow {
  readonly tsMs: number
  readonly actor: string
  readonly kind: string
  readonly action: string
  readonly target: string
  readonly allowed: boolean
  readonly detail: Record<string, unknown>
}

export interface ScheduleRow {
  readonly id: string
  readonly chatJid: string
  readonly cron: string
  readonly prompt: string
  readonly createdAtMs: number
  readonly enabled: boolean
  readonly lastRunMs?: number | null
  /** Who created the job; fired turns run as this actor (delegate stays gated). */
  readonly actor?: string | null
}

export interface MediaCacheRow {
  readonly chatJid: string
  readonly messageId: string
  readonly kind: string
  readonly description: string
  readonly filePath: string | null
  readonly mime: string | null
  readonly caption: string
  readonly model: string
  readonly createdAtMs: number
}

export class IrisDb {
  private readonly db: Database

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true })
    this.db = new Database(path)
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;')
    this.migrate()
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS iris_sessions (
        chat_jid TEXT PRIMARY KEY,
        messages_json TEXT NOT NULL DEFAULT '[]',
        summary TEXT NOT NULL DEFAULT '',
        updated_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS iris_memory (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        text TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        created_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS iris_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts_ms INTEGER NOT NULL,
        actor TEXT NOT NULL,
        kind TEXT NOT NULL,
        action TEXT NOT NULL,
        target TEXT NOT NULL DEFAULT '',
        allowed INTEGER NOT NULL,
        detail_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE TABLE IF NOT EXISTS iris_schedules (
        id TEXT PRIMARY KEY,
        chat_jid TEXT NOT NULL,
        cron TEXT NOT NULL,
        prompt TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS iris_allowlist (
        jid TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        label TEXT NOT NULL DEFAULT '',
        created_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS iris_jid_map (
        jid TEXT PRIMARY KEY,
        paired_jid TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS iris_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS iris_media_cache (
        chat_jid TEXT NOT NULL,
        message_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        file_path TEXT,
        mime TEXT,
        caption TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        created_at_ms INTEGER NOT NULL,
        PRIMARY KEY (chat_jid, message_id)
      );
      CREATE INDEX IF NOT EXISTS iris_media_cache_created ON iris_media_cache (created_at_ms DESC);
      CREATE INDEX IF NOT EXISTS iris_audit_ts ON iris_audit (ts_ms DESC);
      CREATE INDEX IF NOT EXISTS iris_memory_created ON iris_memory (created_at_ms DESC);
      CREATE TABLE IF NOT EXISTS iris_identities (
        channel TEXT NOT NULL, external_id TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'guest', label TEXT NOT NULL DEFAULT '',
        created_at_ms INTEGER NOT NULL, PRIMARY KEY (channel, external_id)
      );
      CREATE TABLE IF NOT EXISTS iris_seen_messages (
        channel TEXT NOT NULL,
        chat_jid TEXT NOT NULL,
        message_id TEXT NOT NULL,
        seen_at_ms INTEGER NOT NULL,
        PRIMARY KEY (channel, chat_jid, message_id)
      );
      CREATE INDEX IF NOT EXISTS iris_seen_messages_seen ON iris_seen_messages (seen_at_ms);
    `)
    try {
      this.db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS iris_memory_fts USING fts5(text, tags, memory_id UNINDEXED);
        CREATE VIRTUAL TABLE IF NOT EXISTS iris_session_fts USING fts5(content, chat_jid UNINDEXED, role UNINDEXED);`)
      const mf=this.db.query<{c:number},[]>('SELECT COUNT(*) c FROM iris_memory_fts').get()?.c??0
      if(!mf) this.db.exec(`INSERT INTO iris_memory_fts(text,tags,memory_id) SELECT text,tags_json,id FROM iris_memory`)
    } catch { /* FTS5 unavailable: LIKE fallback stays */ }
    const cols=this.db.query<{name:string},[]>('PRAGMA table_info(iris_schedules)').all().map(r=>r.name)
    if(!cols.includes('last_run_ms')) this.db.exec('ALTER TABLE iris_schedules ADD COLUMN last_run_ms INTEGER')
    if(!cols.includes('actor')) this.db.exec('ALTER TABLE iris_schedules ADD COLUMN actor TEXT')
  }

  close(): void {
    this.db.close()
  }

  /**
   * At-most-once inbound claim. Returns true the first time a
   * (channel, chat, message id) is seen, false on any replay — including
   * after a restart / box suspend-thaw backlog redelivery, so old commands
   * never execute twice. Claimed before handling on purpose: a crash
   * mid-turn loses that one message rather than replaying its side effects.
   * Empty ids cannot be deduped and always pass. Rows prune after 30 days.
   */
  claimInboundMessage(channel: string, chatJid: string, messageId: string | undefined | null): boolean {
    const id = (messageId ?? '').trim()
    if (!id) return true
    const now = Date.now()
    const claimed = this.db
      .query('INSERT OR IGNORE INTO iris_seen_messages (channel, chat_jid, message_id, seen_at_ms) VALUES (?, ?, ?, ?)')
      .run(channel, chatJid, id, now).changes > 0
    if (claimed && Math.random() < 0.01) {
      this.db.query('DELETE FROM iris_seen_messages WHERE seen_at_ms < ?').run(now - 30 * 24 * 60 * 60 * 1000)
    }
    return claimed
  }

  // ---- Sessions ----
  getSession(chatJid: string): SessionRow {
    const row = this.db
      .query<{
        chat_jid: string
        messages_json: string
        summary: string
        updated_at_ms: number
      }, [string]>('SELECT * FROM iris_sessions WHERE chat_jid = ?')
      .get(chatJid)
    if (!row) {
      return { chatJid, messages: [], summary: '', updatedAtMs: Date.now() }
    }
    let messages: ChatMessage[] = []
    try {
      messages = JSON.parse(row.messages_json) as ChatMessage[]
    } catch {
      messages = []
    }
    return {
      chatJid: row.chat_jid,
      messages,
      summary: row.summary,
      updatedAtMs: row.updated_at_ms
    }
  }

  saveSession(chatJid: string, messages: readonly ChatMessage[], summary: string): void {
    this.db
      .query(
        `INSERT INTO iris_sessions (chat_jid, messages_json, summary, updated_at_ms)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(chat_jid) DO UPDATE SET
           messages_json = excluded.messages_json,
           summary = excluded.summary,
           updated_at_ms = excluded.updated_at_ms`
      )
      .run(chatJid, JSON.stringify(messages), summary, Date.now())
    try {
      this.db.query('DELETE FROM iris_session_fts WHERE chat_jid=?').run(chatJid)
      const ins=this.db.query('INSERT INTO iris_session_fts(content,chat_jid,role) VALUES (?,?,?)')
      for(const m of messages) if(m.content) ins.run(m.content.slice(0,8000),chatJid,m.role)
      if(summary) ins.run(summary.slice(0,8000),chatJid,'summary')
    } catch {}
  }

  /** Delete every chat session; returns how many were cleared. Memory/schedules untouched. */
  clearAllSessions(): number {
    const n=this.db.query('DELETE FROM iris_sessions').run().changes; try{this.db.exec('DELETE FROM iris_session_fts')}catch{}; return n
  }

  resetSession(chatJid: string): void {
    this.db.query('DELETE FROM iris_sessions WHERE chat_jid = ?').run(chatJid); try{this.db.query('DELETE FROM iris_session_fts WHERE chat_jid=?').run(chatJid)}catch{}
  }

  wipeAll(): void {
    this.db.exec(`
      DELETE FROM iris_sessions;
      DELETE FROM iris_memory;
      DELETE FROM iris_schedules;
      DELETE FROM iris_allowlist;
      DELETE FROM iris_jid_map;
      DELETE FROM iris_state;
      DELETE FROM iris_media_cache;
      DELETE FROM iris_identities;
      DELETE FROM iris_seen_messages;
    `)
  }

  // ---- Long-term memory ----
  saveMemory(text: string, tags: readonly string[] = []): number {
    const result = this.db
      .query('INSERT INTO iris_memory (text, tags_json, created_at_ms) VALUES (?, ?, ?)')
      .run(text, JSON.stringify(tags), Date.now())
    const id=Number(result.lastInsertRowid)
    try{this.db.query('INSERT INTO iris_memory_fts(text,tags,memory_id) VALUES (?,?,?)').run(text,tags.join(' '),id)}catch{}
    return id
  }

  recallMemory(query: string, limit = 20): readonly MemoryRow[] {
    const fts=this.searchMemoryFts(query,limit)
    if(fts.length) return fts
    // Filter in SQL before LIMIT: limiting first only searched the newest
    // `limit` memories, so older matches were never recalled.
    const q = query.trim().toLowerCase()
    const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`
    const rows = this.db
      .query<
        { id: number; text: string; tags_json: string; created_at_ms: number },
        [string, string, number]
      >(
        `SELECT * FROM iris_memory
         WHERE lower(text) LIKE ? ESCAPE '\\' OR lower(tags_json) LIKE ? ESCAPE '\\'
         ORDER BY created_at_ms DESC LIMIT ?`
      )
      .all(like, like, Math.min(Math.max(1, limit), 200))
    return rows.map((r) => ({
      id: r.id,
      text: r.text,
      tags: JSON.parse(r.tags_json) as string[],
      createdAtMs: r.created_at_ms
    }))
  }

  forgetMemory(id: number): boolean {
    const ok=this.db.query('DELETE FROM iris_memory WHERE id = ?').run(id).changes > 0; try{this.db.query('DELETE FROM iris_memory_fts WHERE memory_id=?').run(id)}catch{}; return ok
  }

  // ---- Audit JSONL + SQLite ----
  appendAudit(entry: AuditRow): void {
    this.db
      .query(
        `INSERT INTO iris_audit (ts_ms, actor, kind, action, target, allowed, detail_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        entry.tsMs,
        entry.actor,
        entry.kind,
        entry.action,
        entry.target,
        entry.allowed ? 1 : 0,
        JSON.stringify(entry.detail)
      )
  }

  // ---- Schedules ----
  upsertSchedule(row: ScheduleRow): void {
    this.db
      .query(
        `INSERT INTO iris_schedules (id, chat_jid, cron, prompt, created_at_ms, enabled, actor)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           cron = excluded.cron, prompt = excluded.prompt, enabled = excluded.enabled,
           actor = COALESCE(excluded.actor, iris_schedules.actor)`
      )
      .run(row.id, row.chatJid, row.cron, row.prompt, row.createdAtMs, row.enabled ? 1 : 0, row.actor ?? null)
  }

  listSchedules(chatJid?: string): readonly ScheduleRow[] {
    const rows = chatJid
      ? this.db
          .query<{
            id: string
            chat_jid: string
            cron: string
            prompt: string
            created_at_ms: number
            enabled: number
            actor: string | null
            last_run_ms: number | null
          }, [string]>('SELECT * FROM iris_schedules WHERE chat_jid = ?')
          .all(chatJid)
      : this.db
          .query<
            {
              id: string
              chat_jid: string
              cron: string
              prompt: string
              created_at_ms: number
              enabled: number
              actor: string | null
              last_run_ms: number | null
            },
            []
          >('SELECT * FROM iris_schedules')
          .all()
    return rows.map((r) => ({
      id: r.id,
      chatJid: r.chat_jid,
      cron: r.cron,
      prompt: r.prompt,
      createdAtMs: r.created_at_ms,
      enabled: r.enabled === 1,
      actor: r.actor,
      lastRunMs: r.last_run_ms
    }))
  }

  markScheduleRun(id: string, tsMs: number): void {
    this.db.query('UPDATE iris_schedules SET last_run_ms = ? WHERE id = ?').run(tsMs, id)
  }

  deleteSchedule(id: string): boolean {
    return this.db.query('DELETE FROM iris_schedules WHERE id = ?').run(id).changes > 0
  }

  // ---- Allowlist ----
  upsertAllowlist(jid: string, kind: 'pn' | 'lid', label = ''): void {
    this.db
      .query(
        `INSERT INTO iris_allowlist (jid, kind, label, created_at_ms)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(jid) DO UPDATE SET label = excluded.label`
      )
      .run(jid, kind, label, Date.now())
  }

  listAllowlist(): readonly { readonly jid: string; readonly kind: string }[] {
    return this.db
      .query<{ jid: string; kind: string }, []>('SELECT jid, kind FROM iris_allowlist')
      .all()
  }

  // ---- PN <-> LID resolution cache ----
  linkJids(a: string, b: string): void {
    if (!a || !b || a === b) return
    const now = Date.now()
    this.db
      .query(
        `INSERT INTO iris_jid_map (jid, paired_jid, updated_at_ms) VALUES (?, ?, ?)
         ON CONFLICT(jid) DO UPDATE SET paired_jid = excluded.paired_jid, updated_at_ms = excluded.updated_at_ms`
      )
      .run(a, b, now)
    this.db
      .query(
        `INSERT INTO iris_jid_map (jid, paired_jid, updated_at_ms) VALUES (?, ?, ?)
         ON CONFLICT(jid) DO UPDATE SET paired_jid = excluded.paired_jid, updated_at_ms = excluded.updated_at_ms`
      )
      .run(b, a, now)
  }

  resolveJid(jid: string): string | null {
    const row = this.db
      .query<{ paired_jid: string }, [string]>(
        'SELECT paired_jid FROM iris_jid_map WHERE jid = ?'
      )
      .get(jid)
    return row?.paired_jid ?? null
  }

  // ---- Vision media cache (Hermes-style auxiliary descriptions) ----
  saveMediaCache(row: MediaCacheRow): void {
    this.db.query(`INSERT INTO iris_media_cache
      (chat_jid,message_id,kind,description,file_path,mime,caption,model,created_at_ms)
      VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(chat_jid,message_id) DO UPDATE SET
        kind=excluded.kind, description=excluded.description,
        file_path=excluded.file_path, mime=excluded.mime,
        caption=excluded.caption, model=excluded.model,
        created_at_ms=excluded.created_at_ms`)
      .run(row.chatJid,row.messageId,row.kind,row.description,row.filePath,row.mime,row.caption,row.model,row.createdAtMs)
  }

  getMediaCache(chatJid: string, messageId: string): MediaCacheRow | null {
    const r=this.db.query<any,[string,string]>('SELECT * FROM iris_media_cache WHERE chat_jid=? AND message_id=?').get(chatJid,messageId)
      ?? this.db.query<any,[string]>('SELECT * FROM iris_media_cache WHERE message_id=? ORDER BY created_at_ms DESC LIMIT 1').get(messageId)
    if(!r) return null
    return {chatJid:r.chat_jid,messageId:r.message_id,kind:r.kind,description:r.description,filePath:r.file_path,mime:r.mime,caption:r.caption,model:r.model,createdAtMs:r.created_at_ms}
  }

  /** Drop cache rows older than maxAgeMs / beyond keep newest; returns file paths to delete. */
  pruneMediaCache(maxAgeMs: number, keep = 500): string[] {
    const cutoff=Date.now()-maxAgeMs
    const rows=this.db.query<{chat_jid:string;message_id:string;file_path:string|null},[number,number]>(
      `SELECT chat_jid,message_id,file_path FROM iris_media_cache
       WHERE created_at_ms < ? OR rowid NOT IN
         (SELECT rowid FROM iris_media_cache ORDER BY created_at_ms DESC LIMIT ?)`)
      .all(cutoff,keep)
    for(const r of rows) this.db.query('DELETE FROM iris_media_cache WHERE chat_jid=? AND message_id=?').run(r.chat_jid,r.message_id)
    return rows.map(r=>r.file_path).filter((x):x is string=>!!x)
  }

  private ftsQuery(q:string):string{return q.toLowerCase().replace(/[^a-z0-9 ]/g,' ').split(/\s+/).filter(Boolean).map(w=>`"${w}"*`).join(' OR ')}
  searchMemoryFts(query:string,limit=20):MemoryRow[]{
    const q=this.ftsQuery(query); if(!q) return []
    try{
      const rows=this.db.query<any,[string,number]>(`SELECT m.* FROM iris_memory_fts f JOIN iris_memory m ON m.id=f.memory_id WHERE iris_memory_fts MATCH ? ORDER BY rank LIMIT ?`).all(q,Math.min(Math.max(1,limit),200))
      return rows.map(r=>({id:r.id,text:r.text,tags:JSON.parse(r.tags_json),createdAtMs:r.created_at_ms}))
    }catch{return []}
  }
  searchSessions(query:string,limit=10):{chatJid:string;role:string;snippet:string}[]{
    const q=this.ftsQuery(query); if(!q) return []
    try{
      return this.db.query<any,[string,number]>(`SELECT chat_jid,role,snippet(iris_session_fts,0,'[',']','…',12) snip FROM iris_session_fts WHERE iris_session_fts MATCH ? ORDER BY rank LIMIT ?`).all(q,limit)
        .map(r=>({chatJid:r.chat_jid,role:r.role,snippet:r.snip}))
    }catch{return []}
  }
  linkIdentity(channel:string,externalId:string,role:'owner'|'guest',label=''):void{
    this.db.query(`INSERT INTO iris_identities(channel,external_id,role,label,created_at_ms) VALUES (?,?,?,?,?) ON CONFLICT(channel,external_id) DO UPDATE SET role=excluded.role,label=excluded.label`).run(channel,externalId,role,label,Date.now())
  }
  identityRole(channel:string,externalId:string):'owner'|'guest'|null{
    const r=this.db.query<{role:string},[string,string]>('SELECT role FROM iris_identities WHERE channel=? AND external_id=?').get(channel,externalId)
    return r?.role==='owner'?'owner':r?'guest':null
  }
  listIdentities():{channel:string;externalId:string;role:string;label:string}[]{
    return this.db.query<any,[]>('SELECT * FROM iris_identities ORDER BY channel,external_id').all().map(r=>({channel:r.channel,externalId:r.external_id,role:r.role,label:r.label}))
  }
  unlinkIdentity(channel:string,externalId:string):boolean{
    return this.db.query('DELETE FROM iris_identities WHERE channel=? AND external_id=?').run(channel,externalId).changes>0
  }
  counts(): { readonly sessions: number; readonly memories: number; readonly schedules: number } {
    const one = (table: string): number =>
      Number(
        this.db.query<{ count: number }, []>(`SELECT COUNT(*) AS count FROM ${table}`).get()
          ?.count ?? 0
      )
    return {
      sessions: one('iris_sessions'),
      memories: one('iris_memory'),
      schedules: one('iris_schedules')
    }
  }

  // ---- Generic state ----
  getState(key: string): string | null {
    return (
      this.db.query<{ value: string }, [string]>('SELECT value FROM iris_state WHERE key = ?')
        .get(key)?.value ?? null
    )
  }

  setState(key: string, value: string): void {
    this.db
      .query(
        `INSERT INTO iris_state (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      )
      .run(key, value)
  }
}
