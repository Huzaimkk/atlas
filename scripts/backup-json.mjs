// Full JSON snapshot of every Atlas table into backups/ (gitignored).
// pg_dump isn't installed on this machine; this needs only DATABASE_URL.
// Written after the Supabase project went unreachable for a month
// (Nov–Dec 2026) with no backup on disk.
//
// Usage: node --env-file=.env.local scripts/backup-json.mjs
import { mkdirSync, writeFileSync } from 'fs'
import { createPgClient } from './lib/pg-client.mjs'

const TABLES = [
  'opportunities', 'profile_snapshots', 'verdicts', 'gaps', 'gap_closures',
  'applications', 'referees', 'command_log', 'outreach_log', 'inbox_leads',
]
const db = createPgClient()
await db.connect()
const out = { taken_at: new Date().toISOString(), tables: {} }
for (const t of TABLES) {
  const { rows } = await db.query(`select * from ${t}`)
  out.tables[t] = rows
  console.log(t.padEnd(18), rows.length)
}
await db.end()
mkdirSync('backups', { recursive: true })
const file = `backups/atlas-${out.taken_at.slice(0, 10)}.json`
writeFileSync(file, JSON.stringify(out))
console.log(`\nwrote ${file}`)
