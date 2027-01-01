// Pure pieces of the adapter: initial values, the store's keys, the step
// plan, scope updates, phase and experiment outcomes, and fixed texts.
// The engine requires every use of `$` to stay inside the hooks module
// itself (register.tsx), so whatever can be computed without `$` lives here,
// where it is unit-tested directly.

import type {
  AgentRoute,
  Analysis,
  Category,
  CheckKind,
  Decision,
  Effort,
  ExperimentArm,
  History,
  Phase,
  PhaseOutcome,
  Prefs,
  ProjectConfig,
  Purpose,
  Role,
  RouterMode,
  RouterState,
  Runtime,
  ScopeRoute,
  Validation,
} from '../types'
import { zeroTokens } from './accounting'
import { checkStatus, scopeFloor, verdict } from './escalation'
import { decide, resumeTask } from './policy'
import { compareExperiment } from './savings'
import { tierOfModel } from './settings'

export const PANE = 'quality-router'
export const MAIN = 'main'

export const EMPTY_RUNTIME: Runtime = {
  epoch: 0,
  code: { source: 0, test: 0 },
  phase: null,
  agents: {},
  active: {},
  sessionModel: null,
  observedModel: null,
  sessionEffort: null,
  lastEffort: { sent: null, applied: null },
  lastPromptTokens: 0,
  lastRoutedTier: null,
  manual: null,
  degraded: null,
  unavailableModels: [],
  reviewSuggested: null,
  reviewsRequested: 0,
}

export const EMPTY_PROJECT: ProjectConfig = {
  checks: [],
  required: [],
  acceptance: [],
  riskPaths: [],
  floor: null,
  loadedFrom: null,
  problems: [],
}

export const EMPTY_HISTORY: History = { decisions: [], requests: [], phases: [] }

export const STORE = {
  prefs: 'prefs',
  /** The last settings a guarded copy wrote: what an older copy's overwrite is undone to. */
  prefsGood: 'prefs-good',
  /** When an older copy's overwrite was undone, and what it had changed. */
  prefsRestored: 'prefs-restored',
  limits: 'limits',
  experiments: 'experiments',
  ledgerIndex: 'ledger-index',
  ledger: (sessionId: string) => `ledger:${sessionId}`,
} as const

export const STATE_NOTE: Record<RouterState, string> = {
  on: 'Router ON: decisions apply from the next model request; a request already in flight is not changed.',
  off: 'Router OFF: Claude Code selects the model from the next request. Usage tracking and the band stay; nothing is cancelled or replayed.',
  'dry-run': 'Router DRY RUN: decisions are logged, never applied. Paid classifier calls stay off unless you enable them (/quality-router classifier dry-run on).',
}

/**
 * What each mode changes, as the tables in policy.ts, effort.ts and
 * escalation.ts actually define it. Shown when the mode is switched.
 */
export const MODE_NOTE: Record<RouterMode, string> = {
  'quality-first':
    'Quality-first mode: only mechanical, extraction, summarize and classify work runs on the cheap tier; a choice under 0.6 confidence moves up a tier; critical work gets at least high effort. Applies from the next model request.',
  balanced:
    'Balanced mode: docs join the cheap tier; a choice under 0.5 confidence moves up a tier; critical work gets at least medium effort. Applies from the next model request.',
  economy:
    'Economy mode: docs and questions join the cheap tier; strong-tier work that is not architecture, diagnosis or review drops to middle; a choice under 0.4 confidence moves up a tier; no effort floor. Applies from the next model request.',
}

export const REVIEW_PROMPT_HEAD = 'Quality Router review request: please do a security review'

/**
 * Claude Code in an SDK host (the desktop app, `-p`) refuses `$.session.compact`
 * and compacts only through the `/compact` command; its refusal says so.
 */
export function needsCompactCommand(refusal: string): boolean {
  return /headless|\bSDK\b/i.test(refusal)
}

/** Whether `/compact`'s own output reports that it did not compact. */
export function compactCommandFailed(output: string): boolean {
  return /error|fail|not enough|cannot|can't|nothing to compact/i.test(output)
}

const BUG_FOCUS = 'For the bug: how to reproduce it, each hypothesis tested and what it showed, and the failing output verbatim.'
const CODE_FOCUS = 'For the code: the names and interfaces settled on, which steps are written, which are tested, and which remain.'
const REVIEW_FOCUS = 'For the review: each finding with its file and line, which are fixed, and what is left to check.'

/** What each kind of task is called in a summary, and what it most needs carried over beyond what every task does. */
const CATEGORY_FOCUS: Partial<Record<Category, { label: string; focus: string }>> = {
  debug: { label: 'debugging', focus: BUG_FOCUS },
  diagnosis: { label: 'diagnosis', focus: BUG_FOCUS },
  implement: { label: 'implementation', focus: CODE_FOCUS },
  refactor: { label: 'refactoring', focus: CODE_FOCUS },
  test: { label: 'testing', focus: CODE_FOCUS },
  architecture: { label: 'design', focus: 'For the design: the options weighed, the one chosen and why, and the constraints it must meet.' },
  review: { label: 'review', focus: REVIEW_FOCUS },
  security: { label: 'security', focus: REVIEW_FOCUS },
  docs: { label: 'writing', focus: 'For the writing: who it is for, the tone and format asked for, and which parts are done.' },
}

/**
 * What a summary should keep, for every compaction the router starts or
 * shapes: the task's goal, decisions, files, open problems and next steps,
 * the plan in full when there is one, and what summaries tend to lose (the
 * person's stated preferences and constraints, what they approved, approaches
 * already rejected, unresolved errors word for word).
 *
 * From the recorded sessions: most compactions happen with a build, test run
 * or monitor still going in the background, and after about one in twelve of
 * those the same one was started again with nothing changed; and a side effect
 * (a push) was re-run once. So the summary also keeps work still running, side
 * effects already done, and how far an interrupted step got.
 *
 * In a run with hundreds of compactions each summary carried the last one
 * forward and grew from about 35k to 80k characters, so the context started
 * bigger after every one and filled again sooner. So a summary of a summary
 * is rewritten, not extended; what guards the work is exempt.
 */
export function compactInstructions(analysis: Pick<Analysis, 'category' | 'risk' | 'signals'> | null, keepPlan: boolean): string {
  const kind = analysis ? CATEGORY_FOCUS[analysis.category] : undefined
  const plan = keepPlan ? ' Keep any plan in full: every phase or step, which are done, which is current and what comes next.' : ''
  const release = analysis?.signals.includes('store release') ? ' For the release: what is uploaded, submitted or approved, and the checklist items left.' : ''
  const risky = analysis?.risk === 'high' ? ' This work is high risk: keep what cannot be undone and is already done, the safeguards it needs, and what it must not break.' : ''
  return [
    `Keep the current ${kind ? `${kind.label} ` : ''}task: its goal and what the person counts as done, the decisions made, the files involved, open problems and next steps.${plan}`,
    "Keep, in the person's own words where possible, the preferences and constraints they stated, what they approved and how far that approval goes, the approaches already tried and rejected (and why), and any unresolved error messages verbatim.",
    'Keep where the work stands: changes not yet committed or not yet verified, the last checks run (each command and whether it passed), how far any step interrupted part-way had got, and the side effects already done (commits, pushes, uploads, submissions, deployments, messages sent) with their ids, so none is repeated by mistake.',
    'Keep work still running: each background command, monitor, agent or workflow not yet finished, with its id, what it does and where its output goes, so it is checked on rather than started again.',
    `Copy exact values verbatim: version and build numbers, branch names, commit hashes, ids, paths and settings.${kind ? ` ${kind.focus}` : ''}${release}${risky}`,
    'If the conversation opens with an earlier summary, rewrite it, do not add to it: give a finished step one line with its result; replace reference detail already saved in a file with that file\'s path and what it holds; keep only the latest result of each check. Detail the remaining work needs and no file holds stays in full, as do all approvals, constraints, rejected approaches and side effects.',
    'Drop superseded detail and finished side quests.',
  ].join(' ')
}

export function reviewPrompt(files: string): string {
  return `${REVIEW_PROMPT_HEAD} of the changes just made${files ? ` to ${files}` : ''}. Check correctness, authentication, data handling and error paths. Report findings first; change code only to fix a defect you can demonstrate.`
}

export type StepPlan = {
  rewrite: boolean
  model: string
  effort?: Effort
  purpose: Purpose
  role: Role
  phaseId: string | null
  proposed: Decision | null
  /** The model the router chose (ON) or would have chosen (DRY RUN), as it would be sent. */
  proposedModel: string | null
}

export function passThrough(e: { model: string; agentId?: string }, phaseId: string | null = null): StepPlan {
  return { rewrite: false, model: e.model, purpose: 'normal', role: e.agentId ? 'subagent' : 'main', phaseId, proposed: null, proposedModel: null }
}

/**
 * Whether a request is rewritten, given the decision for its scope. Only ON
 * rewrites; never while the person's own model choice holds; never with a
 * decision from an older epoch; never to a model that failed this session.
 * A decision for the tier the session's own model already belongs to keeps
 * that exact model (its context-window variant included).
 */
export function planStep(args: {
  prefs: Prefs
  rt: Runtime
  e: { model: string; effort?: Effort | number; agentId?: string }
  decision: Decision | null
  applies: boolean
}): StepPlan {
  const { prefs, rt, e, decision } = args
  const plan = passThrough(e, rt.phase?.id ?? null)
  if (!decision) return plan
  plan.proposed = decision
  plan.purpose = decision.source === 'escalation' ? 'escalated' : 'normal'
  const sameTier = decision.source !== 'override' && tierOfModel(e.model, prefs) === decision.tier
  plan.proposedModel = sameTier ? e.model : decision.model
  if (prefs.state !== 'on' || !args.applies) return plan
  if (rt.unavailableModels.includes(decision.model)) return plan
  if (!e.agentId && decision.epoch !== rt.epoch) return plan
  const model = sameTier ? e.model : decision.model
  const effort = decision.effort
  const rewrite = model !== e.model || (effort !== undefined && effort !== e.effort)
  return { ...plan, rewrite, model, ...(effort ? { effort } : {}) }
}

export function isPaused(rt: Runtime, prefs: Prefs): boolean {
  return rt.manual !== null && prefs.respectManual && prefs.override.kind === 'auto'
}

/**
 * Applies a change to one scope: the main phase (whose decision is dropped so
 * the next request decides again, with the escalation) or one subagent (whose
 * decision is recomputed at once: a subagent has no phase boundary).
 */
export function withScope(
  r: Runtime,
  scopeId: string,
  prefs: Prefs,
  project: ProjectConfig,
  now: number,
  change: (s: ScopeRoute) => ScopeRoute,
  riskEdit: string | null,
): Runtime {
  if (scopeId === MAIN) {
    if (!r.phase) return r
    const before = r.phase.escalations
    const s = change(r.phase)
    const tierNow = r.phase.decision?.tier ?? tierOfModel(r.sessionModel, prefs)
    const editsBelowStrong =
      riskEdit && tierNow !== 'strong' ? [...new Set([...r.phase.editsBelowStrong, riskEdit])].slice(-6) : r.phase.editsBelowStrong
    const phase: Phase = { ...r.phase, ...s, editsBelowStrong, decision: s.escalations > before ? null : r.phase.decision }
    return { ...r, phase }
  }
  const agent = r.agents[scopeId]
  if (!agent) return r
  const s = change(agent)
  let decision = agent.decision
  if (s.escalations > agent.escalations && decision && decision.source !== 'explicit') {
    decision = decide({
      prefs,
      analysis: agent.analysis,
      verdict: null,
      escalations: s.escalations,
      escalationReason: s.escalationReasons[s.escalationReasons.length - 1],
      projectFloor: project.floor,
      scopeFloor: scopeFloor(s),
      previousTier: decision.tier,
      promptTokens: 0,
      epoch: r.epoch,
      now,
      sessionEffort: decision.baseEffort ?? r.sessionEffort,
    })
  }
  const next: AgentRoute = { ...agent, ...s, decision }
  return { ...r, agents: { ...r.agents, [scopeId]: next } }
}

export function newPhase(id: string, now: number, promptDigest: string, analysis: Phase['analysis'], startContext = 0, ordinal = 0): Phase {
  return {
    decision: null,
    escalations: 0,
    escalationReasons: [],
    sourceVersion: 0,
    testVersion: 0,
    startSourceVersion: 0,
    repair: {},
    riskTouched: [],
    tdd: analysis?.tdd ?? false,
    id,
    startedAt: now,
    promptDigest,
    analysis,
    classified: 'none',
    verdict: null,
    tokens: zeroTokens(),
    unknown: 0,
    editsBelowStrong: [],
    startContext,
    ordinal,
    requests: 0,
    analysisSource: 'prompt',
    planPrompt: false,
    tasksDigest: null,
    promptRisk: analysis?.risk ?? 'low',
  }
}

/**
 * What a question arriving now sets aside: the task under way, or the one an
 * earlier question already had (a second question does not replace it).
 */
export function heldTask(phase: Phase | null): Phase['held'] {
  if (!phase?.analysis) return null
  if (phase.held) return phase.held
  return { analysis: phase.analysis, riskTouched: phase.riskTouched, escalations: phase.escalations, escalationReasons: phase.escalationReasons }
}

/** The phase once a reply carries on the task a question interrupted: its judgement, floors and escalations are back. */
export function resumeHeld(phase: Phase, mode: RouterMode): Phase {
  const { held, analysis } = phase
  if (!held || !analysis) return phase
  const longer = held.escalations > phase.escalations
  const resumed = resumeTask(analysis, held.analysis, mode)
  return {
    ...phase,
    analysis: resumed,
    // A routine-looking task list may not lower what the task carried.
    promptRisk: resumed.risk,
    riskTouched: [...new Set([...held.riskTouched, ...phase.riskTouched])],
    escalations: longer ? held.escalations : phase.escalations,
    escalationReasons: longer ? held.escalationReasons : phase.escalationReasons,
    held: null,
    // A verdict on the question says nothing about the work.
    verdict: null,
    classified: 'skipped',
    decision: null,
  }
}

export function codeVersions(rt: Runtime): { sourceVersion: number; testVersion: number } {
  return { sourceVersion: rt.code.source, testVersion: rt.code.test }
}

export function phaseOutcome(phase: Phase, v: Validation, rt: Runtime): PhaseOutcome {
  return {
    phaseId: phase.id,
    tier: phase.decision?.tier ?? null,
    escalations: phase.escalations,
    verdict: verdict(v, codeVersions(rt)),
    requests: phase.requests,
    tokens: phase.tokens,
    unknown: phase.unknown,
  }
}

/**
 * How large the prompt is taken to be right after a compaction. Claude Code
 * reports the conversation alone (or nothing, for a /compact run as a command)
 * while each request also carries the system prompt, tools and skills. Too
 * small a size would make a model switch look nearly free, so this is never
 * below what earlier compactions really left.
 */
export function sizeAfter(reported: number | null, basePrompt: number | undefined, learned: number | null): number {
  if (learned !== null) return Math.max(learned, reported ?? 0)
  if (reported === null) return (basePrompt ?? 60_000) + 25_000
  return basePrompt !== undefined && reported < basePrompt ? basePrompt + reported : reported
}

/** A turn that started, its prompt not judged yet. */
export type WaitingTurn = { turnId: string; text: string }

/**
 * Whose turn a request (or a turn's end) belongs to. `turn.start` does not say
 * whether the main loop or a subagent is starting, but each request does, so a
 * turn's prompt waits until then: the main loop's own is handed back to be
 * judged (`begin`), a subagent's is dropped. Anything else keeps waiting.
 */
export function claimTurn(waiting: readonly WaitingTurn[], e: { turnId: string; agentId?: string }): { waiting: WaitingTurn[]; begin: WaitingTurn | null } {
  const own = waiting.find(t => t.turnId === e.turnId) ?? null
  return { waiting: own ? waiting.filter(t => t !== own) : [...waiting], begin: e.agentId ? null : own }
}

export function checkOutcome(v: Validation, rt: Runtime): ExperimentArm['outcome'] {
  const kinds = v.required.length > 0 ? v.required : (Object.keys(v.checks) as CheckKind[])
  const outcome = { passed: 0, failed: 0, notRun: 0 }
  for (const k of kinds) {
    const s = checkStatus(v, k, codeVersions(rt))
    if (s === 'passed') outcome.passed++
    else if (s === 'failed') outcome.failed++
    else outcome.notRun++
  }
  return outcome
}

export function emptyArm(
  args: Omit<ExperimentArm, 'tokens' | 'requests' | 'unknown' | 'classifierTokens' | 'escalations' | 'retries' | 'durationMs' | 'outcome' | 'endedAt'>,
): ExperimentArm {
  return {
    ...args,
    endedAt: null,
    tokens: zeroTokens(),
    requests: 0,
    unknown: 0,
    classifierTokens: zeroTokens(),
    escalations: 0,
    retries: 0,
    durationMs: 0,
    outcome: { passed: 0, failed: 0, notRun: 0 },
  }
}

export function experimentReport(list: ExperimentArm[], label: string): string {
  const c = compareExperiment(list, label)
  if (c.status === 'no-baseline') return `No comparable baseline: ${c.reason}.`
  if (c.status === 'not-comparable') return `No comparable baseline: ${c.reason} (${c.mismatched.join(', ')}).`
  const r = c.reduction
  const fmt = (n: number) => (n >= 0 ? `${n} fewer` : `${-n} MORE`)
  const lines = [
    `Experiment "${label}": ${c.runs.routed} routed run(s) vs ${c.runs.baseline} baseline run(s), mean per run`,
    `  input ${fmt(r.input)} · output ${fmt(r.output)} · cache read ${fmt(r.cacheRead)} · cache write ${fmt(r.cacheWrite)}`,
    `  combined volume: ${fmt(r.all)}${r.allPercent === null ? '' : ` (${r.allPercent}%)`} (negative means routing used more)`,
    `  routing overhead (classifier): in ${c.routed.classifierTokens.input} · out ${c.routed.classifierTokens.output}`,
    `  retries routed ${c.routed.retries} vs ${c.baseline.retries} · escalations ${c.routed.escalations} · duration ${Math.round(c.routed.durationMs / 1000)}s vs ${Math.round(c.baseline.durationMs / 1000)}s`,
    `  validation routed: passed ${c.routed.outcome.passed} failed ${c.routed.outcome.failed} not run ${c.routed.outcome.notRun}; baseline: passed ${c.baseline.outcome.passed} failed ${c.baseline.outcome.failed} not run ${c.baseline.outcome.notRun}`,
  ]
  if (c.routedFailedValidation) lines.push('  The routed runs failed validation where the baseline passed: this is not a successful optimization.')
  for (const l of c.limitations) lines.push(`  - ${l}`)
  return lines.join('\n')
}
