// Plain-JS mirror of lib/diagnostic-engine.ts's diagnoseOne/diagnosePool,
// run directly against the live DB with the service-role key — needed
// because the real module is TS with '@/...' path aliases and a
// 'server-only' guard that only resolve inside the Next.js build. Keep
// this in sync with lib/diagnostic-engine.ts by hand; it is a stand-in
// for calling the real app route (app/api/diagnose/route.ts), not a
// permanent second implementation.
import { createClient } from '@supabase/supabase-js'
import { computeStatus, todayISO } from './lib/opportunity-status.mjs'

const admin = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY)
// Re-pointed 19 Nov 2026 from the seeded user (de2223b9-…) to the real
// sign-in account by scripts/repoint-user.mjs. Override with ATLAS_USER_ID.
const USER_ID = process.env.ATLAS_USER_ID ?? 'f61c02d7-2bb3-4180-a7b6-dc62a1503a9e'

const INVENTORY_KEY = {
  sop: 'sop', research_proposal: 'research_statement', cv: 'cv', transcript: 'transcripts',
  lor: 'lor_commitments', writing_sample: 'writing_sample', portfolio: 'portfolio',
}

const CONNECTORS = new Set(['the','and','for','with','from','this','that','into','via','using','based','on','of','in','to','a','an','as','at','by','or','is','are'])
const WEAK_SINGLES = new Set(['policy','state','drive','direct','scientific','networks','learning','machine','deep','edge','deployment','estimation','simulated','datasets','prediction','healthcare','control','modelling','systems'])
const MIN_TOKEN_LENGTH = 3
function tokenize(text) { return text.split(/[\s,/()]+/).map((t) => t.trim().toLowerCase()).filter(Boolean) }
function extractFingerprintKeywords(fingerprint) {
  const singles = new Set(), bigrams = new Set(), bigramPairs = []
  for (const phrase of fingerprint ?? []) {
    const parenMatch = phrase.match(/\(([^)]+)\)/)
    const mainPart = phrase.replace(/\([^)]*\)/g, '')
    const parenPart = parenMatch?.[1] ?? ''
    for (const part of [mainPart, parenPart]) {
      const words = tokenize(part)
      for (const w of words) { if (w.length < MIN_TOKEN_LENGTH) continue; if (CONNECTORS.has(w)) continue; if (!WEAK_SINGLES.has(w)) singles.add(w) }
      for (let i = 0; i < words.length - 1; i++) {
        const [a, b] = [words[i], words[i + 1]]
        if (a.length < MIN_TOKEN_LENGTH || b.length < MIN_TOKEN_LENGTH || CONNECTORS.has(a) || CONNECTORS.has(b)) continue
        const key = `${a} ${b}`
        if (bigrams.has(key)) continue
        bigrams.add(key); bigramPairs.push([a, b])
      }
    }
  }
  return { singles: [...singles], bigrams: bigramPairs }
}
function overlapScore(candidateText, keywords) {
  const words = tokenize(candidateText).filter((w) => w.length >= MIN_TOKEN_LENGTH && !CONNECTORS.has(w))
  if (words.length === 0) return null
  const singleSet = new Set(keywords.singles)
  const bigramSet = new Set(keywords.bigrams.map(([a, b]) => `${a} ${b}`))
  const matched = new Set()
  for (let i = 0; i < words.length; i++) if (singleSet.has(words[i])) matched.add(i)
  for (let i = 0; i < words.length - 1; i++) if (bigramSet.has(`${words[i]} ${words[i + 1]}`)) { matched.add(i); matched.add(i + 1) }
  return Math.round((matched.size / words.length) * 100)
}
function fitScore(fieldTags, keywords) { if (!fieldTags?.length) return null; return overlapScore(fieldTags.join(' '), keywords) }

const GAP_TYPE_DEFAULTS = {
  credential: { time_estimate: 'weeks to months', cost_estimate: 'costs money' },
  document: { time_estimate: 'hours to days', cost_estimate: 'free — agent-assisted' },
  endorsement: { time_estimate: 'weeks, depends on others', cost_estimate: 'free' },
  record: { time_estimate: 'months, sometimes not closable before deadline', cost_estimate: 'varies' },
  experience: { time_estimate: 'months', cost_estimate: 'varies' },
  contact: { time_estimate: 'days — highest leverage per hour spent', cost_estimate: 'free' },
}
const REQUIREMENT_GAP_TYPE = { lor: 'endorsement', gre: 'credential', language_test: 'credential', aptitude_test: 'credential' }
// Mirror of lib/diagnostic-engine.ts: title → last day the late route is open.
// The MATS Winter 2027 entry had no end date and stayed open forever; removed.
const LATE_WINDOWS = new Map([])
const lateWindowOpen = (title, today) => { const until = LATE_WINDOWS.get(title); return !!until && today <= until }

function evalMechanicalCheck(check, facts) {
  if (!check) return null
  switch (check.kind) {
    case 'post_degree_hours_min': return facts.postDegreeHours >= check.value ? { pass: true } : { pass: false, detail: `has ${facts.postDegreeHours}h, needs ${check.value}h` }
    case 'enrollment_status_required': return facts.isCurrentlyUndergradEnrolled ? { pass: true } : { pass: false, detail: 'not currently enrolled as an undergraduate' }
    case 'no_completed_degree_required': return !facts.hasCompletedDegree ? { pass: true } : { pass: false, detail: 'already holds a completed degree' }
    case 'current_phd_student_required': return facts.isCurrentPhdStudent ? { pass: true } : { pass: false, detail: 'not currently enrolled in a PhD program' }
    case 'work_auth_countries': return check.value.includes(facts.citizenship) ? { pass: true } : { pass: false, detail: `citizenship is ${facts.citizenship}, not in [${check.value.join(', ')}], and no work authorization recorded` }
    case 'years_of_education_min': return facts.yearsOfEducation >= check.value ? { pass: true } : { pass: false, detail: `has ${facts.yearsOfEducation} years of education, needs ${check.value}` }
    case 'degree_field_excluded': { const hit = facts.degreeNames.find((n) => check.value.some((f) => n.includes(f.toLowerCase()))); return hit ? { pass: false, detail: `holds "${hit}", a field this programme excludes` } : { pass: true } }
  }
  return null
}

function diagnoseOne(opp, facts) {
  for (const rule of opp.eligibility_rules ?? []) {
    if (rule.rule_type !== 'mechanical' || !rule.check) continue
    const result = evalMechanicalCheck(rule.check, facts)
    if (result && !result.pass) {
      return { type: 'BLOCKED', rule_type: 'mechanical', reason: `${rule.rule_text} (${result.detail})`, blocking_rule_quote: rule.source_quote, blocking_rule_source_url: rule.source_url, fit_score: null, gaps: [], verification_required: false }
    }
  }
  const status = computeStatus(opp, facts.today)
  if (status === 'expired' || status === 'paused') {
    if (lateWindowOpen(opp.title, facts.today)) return { type: 'LATE_WINDOW', reason: "Late applications accepted — see the programme's own late-application route.", fit_score: null, gaps: [], verification_required: false }
    return { type: 'EXPIRED', fit_score: null, gaps: [], verification_required: false }
  }
  if (status === 'not_yet_open') return { type: 'NOT_YET_OPEN', fit_score: fitScore(opp.field_tags, facts.fingerprintKeywords), gaps: [], verification_required: false }

  const gaps = []
  let verification_required = false
  for (const req of opp.requirements ?? []) {
    const invKey = INVENTORY_KEY[req.type]
    const expired = !!req.valid_until && req.valid_until < facts.today
    const satisfied = invKey ? facts.documentInventory?.[invKey] === 'ready' : req.satisfied && !expired
    if (!satisfied) gaps.push({ type: REQUIREMENT_GAP_TYPE[req.type] ?? 'document', label: req.label, action_label: req.satisfying_action ?? req.label })
  }
  const acceptsBachelor = (opp.degree_levels_accepted ?? []).length === 0 || opp.degree_levels_accepted.includes('undergraduate')
  if (!acceptsBachelor) {
    const label = "Confirm this programme accepts bachelor's-only applicants — not stated on the official page"
    gaps.push({ type: 'record', label, action_label: label })
    verification_required = true
  }
  if ((opp.requirements ?? []).length === 0 && (opp.eligibility_rules ?? []).length === 0 && acceptsBachelor) {
    return { type: 'UNEXAMINED', reason: 'No eligibility rules or requirements are recorded for this row, so nothing has been checked. Not the same as ready.', fit_score: fitScore(opp.field_tags, facts.fingerprintKeywords), gaps: [], verification_required: false }
  }
  for (const rule of opp.eligibility_rules ?? []) {
    if (rule.rule_type !== 'discretionary') continue
    if (rule.informational) continue
    gaps.push({ type: 'record', label: rule.rule_text, action_label: rule.satisfying_action ?? rule.rule_text })
    if (rule.verification_only) verification_required = true
  }
  return { type: gaps.length > 0 ? 'GAP' : 'READY', fit_score: fitScore(opp.field_tags, facts.fingerprintKeywords), gaps, verification_required }
}

function computeReadySince(prev, newType) {
  if (newType === 'READY') return prev?.type === 'READY' && prev.ready_since ? prev.ready_since : new Date().toISOString()
  return prev?.ready_since ?? null
}

async function main() {
  const { data: snapshot, error: snapErr } = await admin.from('profile_snapshots').select('*').eq('is_current', true).eq('user_id', USER_ID).single()
  if (snapErr || !snapshot) throw new Error(`No current profile snapshot: ${snapErr?.message}`)

  const { data: postDegreeHours } = await admin.rpc('post_degree_hours', { p_user_id: USER_ID })
  const facts = {
    citizenship: snapshot.identity.citizenship,
    hasCompletedDegree: /completed/i.test(snapshot.identity.current_degree_level),
    isCurrentlyUndergradEnrolled: false,
    isCurrentPhdStudent: false,
    postDegreeHours: postDegreeHours ?? 0,
    yearsOfEducation: snapshot.identity.years_of_education,
    fingerprintKeywords: extractFingerprintKeywords(snapshot.research_fingerprint),
    documentInventory: snapshot.document_inventory ?? null,
    today: todayISO(),
    degreeNames: (snapshot.credentials?.degrees ?? []).map((d) => d.name.toLowerCase()),
  }

  const { data: opportunities, error: oppErr } = await admin.from('opportunities').select('*')
  if (oppErr) throw new Error(`Could not load opportunities: ${oppErr.message}`)
  // Write the date-computed status back so the stored column stops lying.
  const moves = {}
  for (const opp of opportunities) {
    const computed = computeStatus(opp, facts.today)
    if (computed === opp.status) continue
    const key = `${opp.status} → ${computed}`
    moves[key] = (moves[key] ?? 0) + 1
    const { error } = await admin.from('opportunities').update({ status: computed }).eq('id', opp.id)
    if (error) console.error(`status update failed for ${opp.title}:`, error.message)
    opp.status = computed
  }
  console.log(`Statuses recomputed against ${facts.today}:`, Object.keys(moves).length ? moves : 'no changes')
  console.log(`Re-diagnosing ${opportunities.length} rows against snapshot v${snapshot.version}...`)

  const diagnoses = opportunities.map((opp) => ({ opp, result: diagnoseOne(opp, facts) }))

  const [{ data: prevVerdicts }] = await Promise.all([
    admin.from('verdicts').select('id, opportunity_id, type, ready_since').eq('snapshot_version', snapshot.version).eq('user_id', USER_ID),
  ])
  const prevVerdictByOpp = new Map((prevVerdicts ?? []).map((v) => [v.opportunity_id, v]))

  const verdictRows = diagnoses.map(({ opp, result }) => ({
    user_id: USER_ID, opportunity_id: opp.id, snapshot_version: snapshot.version, type: result.type, rule_type: result.rule_type,
    reason: result.reason, blocking_rule_quote: result.blocking_rule_quote, blocking_rule_source_url: result.blocking_rule_source_url,
    fit_score: result.fit_score, ready_since: computeReadySince(prevVerdictByOpp.get(opp.id), result.type),
    verification_required: result.verification_required,
  }))
  const { data: insertedVerdicts, error: verdictErr } = await admin.from('verdicts').insert(verdictRows).select('id, opportunity_id')
  if (verdictErr) throw new Error(`Verdict batch insert failed: ${verdictErr.message}`)

  const verdictIdByOpp = new Map(insertedVerdicts.map((v) => [v.opportunity_id, v.id]))
  const gapRows = diagnoses.flatMap(({ opp, result }) => result.gaps.map((g) => ({ ...g, ...GAP_TYPE_DEFAULTS[g.type], user_id: USER_ID, opportunity_id: opp.id, verdict_id: verdictIdByOpp.get(opp.id) })))
  if (gapRows.length > 0) {
    const { error: gapErr } = await admin.from('gaps').insert(gapRows)
    if (gapErr) throw new Error(`Gap batch insert failed: ${gapErr.message}`)
  }

  const oldVerdictIds = (prevVerdicts ?? []).map((v) => v.id)
  if (oldVerdictIds.length > 0) await admin.from('verdicts').delete().in('id', oldVerdictIds)

  console.log(`Done. ${insertedVerdicts.length} verdicts written, ${gapRows.length} gaps written.`)

  const dist = await admin.from('verdicts').select('type, verification_required').eq('user_id', USER_ID)
  const counts = {}
  for (const r of dist.data) {
    const key = r.type === 'GAP' ? (r.verification_required ? 'GAP (pending verification)' : 'GAP (real)') : r.type
    counts[key] = (counts[key] ?? 0) + 1
  }
  console.log('\nNew verdict distribution:', counts)
}

main().catch((e) => { console.error(e); process.exit(1) })
