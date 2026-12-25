#!/usr/bin/env node
/**
 * Repairs only the invalid session-sync record keys written by the 0.2.0
 * build. Run with Node while DSH is closed, then restart DSH. A backup is
 * written beside the credentials file; unrelated records are left untouched.
 */
import { copyFile, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const target = process.argv[2] || join(process.env.DSH_HOME?.trim() || join(homedir(), '.dsh'), '.credentials.yaml')
const original = await readFile(target, 'utf8')
const repaired = original
  .replace(/^(  )dsh-session-sync\/connection\/([0-9a-f-]+)(:)$/gm, '$1dsh-session-sync/connection-$2$3')
  .replace(/^(  )dsh-session-sync\/destination\/([0-9a-f-]+)(:)$/gm, '$1dsh-session-sync/destination-$2$3')
if (repaired === original) {
  console.log('No session-sync credential keys need repair.')
} else {
  const backup = `${target}.before-session-sync-repair.bak`
  await copyFile(target, backup)
  await writeFile(target, repaired, 'utf8')
  console.log(`Repaired session-sync credential keys. Backup: ${backup}`)
}
