/**
 * MetasteerTeams for DeepSeek Harness.
 *
 * A host-plane plugin that registers the `metasteer_teams_*` tools and one usage
 * agent-scoped usage section. Each session keeps a stable tool set and core
 * instructions. Existing business tools cover the complete team lifecycle.
 * After installation any session can
 * run multi-agent teamwork through natural language (e.g. "use MetasteerTeams to research X"):
 * the model creates a team (it becomes the captain), spawns members as
 * durable continuable subagents, breaks the goal into tasks with
 * dependencies, wakes members with messages, relays reports, and collects
 * results.
 *
 * Installation (bundle): `dsh plugin --profile <name> add @nanmicoder/metasteer-teams`
 * (or a local path). The bundle patch mounts this plugin row into the host
 * composition; the tools register into the shared `tools` registry and the
 * usage section into the global system prompt, so the plugin needs no realm.
 *
 * @module metasteer-teams
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
// Declaration merges make ctx.subagents and ctx.systemPrompt visible.
import type {} from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type { WorkspaceRegistry } from '@deepseek-ai/dsh-workspace'
import {
  haltTeamWork,
  stagedPlanApprovedContext,
  registerMetasteerTeamsTools,
  type StagedPlanMutation,
  type ToolsConfig,
} from './tools.js'
import { installMetasteerTeamsGestureBoundary, registerMetasteerTeamsCommand } from './command.js'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { collectArchivedTeamsActivity, collectTeamsActivity } from './snapshot.js'
import { findTeamByCaptain, readTeam } from './state.js'
import { leadIdentityOfAsync } from './lineage.js'
import { formatProfilesForPrompt, type TeamProfileConfig } from './profiles.js'
import { parseToolPolicies, type MemberToolPolicy } from './tool-policies.js'
import { installTeamCapabilities } from './capabilities.js'
import { installOfficialTeamBridge } from './official-bridge.js'
import { metasteerTeamsSource, observedSessionFormatVersion } from './harness-compat.js'
import { TEAM_TOOL_NAMES } from './tool-names.js'
import type { TeamState } from './types.js'

import { authenticatedWebRoutes, readJsonRequest, RequestBodyError, type BrowserRequestGate, type WebRouteHost } from './web-routes.js'

/** Web-server service key candidates, newest first. */
const WEB_SERVER_KEYS = ['webServer', 'httpServer'] as const
/** Workspace registry service key candidates, newest first. */
const WORKSPACE_KEYS = ['workspaceRegistry', 'workspace'] as const

export const name = 'metasteer-teams'
export const inject = ['tools', 'llm', 'subagents', 'systemPrompt', 'agents']

/** Plugin configuration. */
export interface Config {
  /**
   * State directory name under the captain's workspace; team state lives at
   * `<workspace>/<stateDir>/<teamId>/` (default `.metasteer-teams`).
   */
  stateDir?: string
  /** `ctx.subagents` provider used to spawn members; must support continuable children and personas (default `spawn`). */
  memberProvider?: string
  /**
   * Optional model override applied to every member. The id is used verbatim.
   * When the captain's provider does not advertise it, the provider that does
   * is resolved from the live catalogs (only if exactly one advertises it);
   * set `memberLlmProvider` to name the owner explicitly instead.
   */
  memberModel?: string
  /**
   * LLM provider route that owns `memberModel`. Set this when the member model
   * is served by a different provider than the captain's session; without it
   * the captain's provider is only used if it actually advertises the model,
   * and an ambiguous or unowned model fails with the provider catalogs instead
   * of being silently paired with the captain's route (issue #189).
   * Distinct from `memberProvider`, which is the subagent runtime backend.
   */
  memberLlmProvider?: string
  /** Prompt injected into member personas and automatic task assignments. */
  executionPrompt?: string
  /** Plugin-wide fallback route for unavailable member models. */
  fallback?: import('./profiles.ts').TeamModelFallbackConfig
  /** Member delegation depth cap (default `0`; `0` forbids delegation entirely). */
  memberMaxDepth?: number
  /** Team size cap in members (default `8`). */
  maxMembers?: number
  /** Named multi-role team profiles. */
  profiles?: Record<string, TeamProfileConfig>
  /**
   * Reusable per-member tool policies declared by the deployment owner (#59),
   * keyed by policy id. A member selects one by id (`tool_policy` on
   * `metasteer_teams_add_member`, a plan member, or a profile member row); the
   * Captain model can select an existing policy but never submit raw lists.
   * `allow` keeps only the named global tools (the four coordination tools are
   * always added); `deny` removes the named global tools. Captain-only tools
   * stay denied either way.
   */
  toolPolicies?: Record<string, MemberToolPolicy>
  /** Prompt-section order for the usage policy (default `117`, after delegation policy). */
  promptSectionOrder?: number
  /**
   * Register the deterministic `/metasteer-teams` activation surfaces (the
   * closed-namespace slash command and the plain-text gesture boundary).
   * Disable to keep the natural-language trigger as the only entry point.
   */
  slashCommand?: boolean
}

// `z.object()` has an implicit `{}` default in Schemastery.  Fallback routes
// are optional, so model absence explicitly; otherwise a missing route is
// validated as an empty object and fails on the required provider/model keys.
const fallbackRouteConfig = z.union([
  z.object({ provider: z.string().required(), model: z.string().required() }),
  z.const(undefined),
])

// Same Schemastery defaulting trap for a tool policy: an `allow`-only policy
// would materialize `deny: []` and fail a `.min(1)` on an absent list. Model
// each accepted combination explicitly, so a policy that declares only one
// side stays valid while an empty side is still rejected.
const toolPolicyConfig = z.union([
  z.object({ allow: z.array(z.string()).min(1).required(), deny: z.const(undefined) }),
  z.object({ allow: z.const(undefined), deny: z.array(z.string()).min(1).required() }),
  z.object({ allow: z.array(z.string()).min(1).required(), deny: z.array(z.string()).min(1).required() }),
])

export const Config: z<Config> = z.object({
  stateDir: z.string().default('.metasteer-teams'),
  memberProvider: z.string().default('spawn'),
  memberModel: z.string(),
  memberLlmProvider: z.string(),
  executionPrompt: z.string(),
  fallback: fallbackRouteConfig,
  profiles: z.dict(z.object({
    description: z.string(),
    protocol: z.string(),
    executionPrompt: z.string(),
    fallback: fallbackRouteConfig,
    members: z.array(z.object({
      name: z.string().required(),
      role: z.string(),
      provider: z.string(),
      model: z.string(),
      reasoning_effort: z.string(),
      executionPrompt: z.string(),
      fallback: fallbackRouteConfig,
      // Owner-declared tool-policy id this profile member selects (#59).
      tool_policy: z.string(),
    })).min(1).required(),
    taskPlanning: z.union([z.const('captain'), z.const('seed')]),
    reviewPolicy: z.object({
      requirementsMinRounds: z.natural().min(1),
      requirementsMaxRounds: z.natural().min(1),
      codeMaxRounds: z.natural().min(1),
      maxRepairAttempts: z.natural().min(1),
      requiredReviewers: z.array(z.string()),
    }),
    tasks: z.array(z.object({
      id: z.string().required(),
      subject: z.string().required(),
      description: z.string(),
      assignee: z.string(),
      dependencies: z.array(z.string()),
    })),
  })).default({}),
  toolPolicies: z.dict(toolPolicyConfig).default({}),
  memberMaxDepth: z.natural().default(0),
  maxMembers: z.natural().min(1).default(8),
  promptSectionOrder: z.natural().default(117),
  slashCommand: z.boolean().default(true),
})

/** The model-facing usage policy: when and how to drive MetasteerTeams. */
export function usageSectionText(toolNames: string, profilesText = ''): string {
  return `MetasteerTeams captain protocol:
1. Inspect current team state when needed, using metasteer_teams_status. Continue existing work without duplicating its roster/tasks. Create only when no current team exists, with the user's goal as description and approval="required"; automatic approval requires an explicit request to run immediately. Staged plans never spawn or schedule work.
2. Add each needed role once; members inherit your model route unless another is requested/needed. A requested profile goes to create({profile}); it supplies its roster. Seed profiles also supply tasks; captain-planning profiles require your DAG. Do not duplicate either. A member may also select one owner-declared tool policy by id (tool_policy on add_member, a plan member, or a profile member): it is the only way to change which global tools that member sees and may invoke, and you can never pass raw allow/deny lists.
3. Build the complete smallest useful DAG while staged. For an ordinary research/audit plan, pass the roster and dependency graph together in create({plan:{members,tasks}}) to avoid repeated setup rounds. Every task needs a subject; pass kind and assignee explicitly when the plan specifies them. Titles, descriptions and member roles do not set these fields. Dependencies represent prerequisites. Give every required contributor a task or explicit message. Present the plan and end your turn for review; never approve in that planning turn. Approve only after a later explicit user approval or the Web action.
4. Respect Web approve/return/discard control messages. On return, ask what to change before editing; after the answer, use one atomic metasteer_teams_edit_plan batch (edit downstream references before removals), summarize and await review again. Never inspect or edit .metasteer-teams state files or plugin source code to revise plans. Discard does not authorize a replacement.
5. The scheduler dispatches ready tasks after approval. Delegate; do not duplicate slow work or send messages merely to start a stage. Handle reports/user work, then yield when waiting is all that remains: reports wake you automatically. Use status after a delivery or user request, never busy-poll or wait for unassigned members.
6. Tasks carry attempt_id capabilities. Use the current attempt_id; stale means ownership changed. Pause members only on explicit request; later guidance via send_message continues that same attempt. Retry, transfer or take over through reassign_task first; it revokes the old attempt and waits for quiescence. Prefer a member. Captain implementation/review takeover requires a user request. Every takeover is one ready task at a time, finished in this turn; never yield with captain-owned work open.
7. In a running team, correct never-started pending tasks with edit_plan update_task; preserve dependency and ownership contracts instead of cancelling and recreating the graph. A captain can cancel a never-started pending task directly. Active attempts still require reassign_task. Quality kinds (requirements, implementation, verification, review, repair, integration) require objective + acceptance; implementation/repair also require inScope + verify. Derive paths/commands from the workspace/profile, never assume src/ or pnpm test. Review/requirements complete only with verdict=pass; needs_revision/reject fail with findings. Never approve your own implementation or ask for a deliberate failure. When a quality contract itself is wrong (a verify command that cannot pass, an inScope that forbids the file the objective requires), fix it with metasteer_teams_amend_task — captain-only, non-terminal tasks only, frozen after a passing review, and every amendment is recorded in the task's revisions ledger — instead of letting the worker dead-lock or game the gate.
8. When full quality mode is requested: requirements → implementation → verification → review → integration. Plan the entire DAG while staged, including implementation before requirements finishes and integration depending on review round 1. Failed review automatically adds repair + next review and rewires pending downstream gates. Do not recreate this loop, omit integration or depend on a failed task. Review acceptance judges the latest implementation. Do not put smoke-test scripts into task instructions.
9. Halted means the user stopped work (including the captain turn). Resume only on a later explicit user request with a reason, via metasteer_teams_resume or create_task({resume:true,resumeReason}); creating tasks alone never resumes. Escalated means the review loop hit its limit, not a halt. Deployment requires explicit user confirmation.
10. Wait for all required tasks to be terminal and members idle/ready, present results, then delete/archive unless the user wants to continue. Never discard unfinished work without authorization.
11. Official Agent Teams interop: when the host provides the official Agent Teams service, approved teams enable official Team mode and mirror this task DAG to the official shared mission board. Keep metasteer_teams_* as the orchestration source of truth and do not duplicate tasks with team_task_*; tasks created or completed on the official board are reconciled back automatically, and the official board remains the same single source visible to DSH's built-in Team UI and external clients.
12. Use the status orchestration block as your scheduling cockpit: dispatch several ready tasks in parallel when waves show independent work, follow the critical path, rebalance overloaded members using workload and suggested assignments, fix dependency cycles/stalls/failed tasks before adding new work, and use the shared blackboard facts to keep members aligned. Treat official_bridge pending/conflict diagnostics as mirror health; resolve them through metasteer_teams_* actions rather than editing official tasks directly.
Tools: ${toolNames}${profilesText === '' ? '' : `\n\n${profilesText}`}`
}

export function apply(ctx: Context, config: Config): void {
  const resolved: ToolsConfig = {
    stateDir: config.stateDir ?? '.metasteer-teams',
    memberProvider: config.memberProvider ?? 'spawn',
    memberModel: config.memberModel,
    memberLlmProvider: config.memberLlmProvider,
    executionPrompt: config.executionPrompt,
    fallback: config.fallback,
    memberMaxDepth: config.memberMaxDepth ?? 0,
    maxMembers: config.maxMembers ?? 8,
    profiles: config.profiles ?? {},
    // Owner configuration is validated once, at mount: an empty or malformed
    // policy must never reach a member creation path.
    toolPolicies: parseToolPolicies(config.toolPolicies),
  }

  // Provider registration is a sibling plugin's effect (`subagent-spawn` /
  // `subagent-fork` rows), which can land after this mount under the Loader's
  // concurrent activation — so capability validation happens at the first
  // member spawn (`spawnMember`), the earliest point the provider list is
  // settled, rather than here.

  const metasteerTeamsRuntime = registerMetasteerTeamsTools(ctx, resolved)
  installTeamCapabilities(ctx, {
    stateDir: resolved.stateDir,
    isPendingMember: metasteerTeamsRuntime.isPendingMember,
    order: config.promptSectionOrder,
    // Keep the bounded profile directory available without extra tool calls.
    // installTeamCapabilities snapshots this once; no business state rewrites it.
    captainPrompt: () => usageSectionText(TEAM_TOOL_NAMES.join(', '), formatProfilesForPrompt(config.profiles)),
  })
  // 与 DSH 官方 Agent Teams 共享任务板；旧版 Harness 没有该服务时自动降级为仅本地任务板。
  ctx.effect(
    () => installOfficialTeamBridge(ctx, resolved.stateDir),
    'metasteer-teams: official Agent Teams bridge',
  )

  /** Shared Host-side team actions used by native Web routes and the E2E mobile control bridge. */
  const handleTeamsHalt = async (payload: Record<string, unknown>): Promise<{ status: number; body: unknown }> => {
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : ''
    const teamId = typeof payload.teamId === 'string' ? payload.teamId.trim() : ''
    if (sessionId === '' || teamId === '') return { status: 400, body: { error: 'sessionId and teamId are required' } }
    const resolvedCaptain = await resolveRouteCaptain(ctx, sessionId, teamId, resolved.stateDir)
    if (resolvedCaptain === undefined) return { status: 409, body: { error: 'captain session is not attached and could not be resumed' } }
    try {
      const result = await haltTeamWork({ ctx, stateRoot: resolvedCaptain.stateRoot, teamId, captain: resolvedCaptain.captain })
      return { status: 200, body: result }
    } catch (error: unknown) {
      ctx.logger.warn(`metasteer-teams: halt failed for ${teamId}: ${String(error)}`)
      return { status: 500, body: { error: 'failed to stop the team' } }
    }
  }

  const handleTeamsPlan = async (payload: Record<string, unknown>): Promise<{ status: number; body: unknown }> => {
    const sessionId = typeof payload['sessionId'] === 'string' ? payload['sessionId'].trim() : ''
    const teamId = typeof payload['teamId'] === 'string' ? payload['teamId'].trim() : ''
    const action = typeof payload['action'] === 'string' ? payload['action'] : ''
    if (sessionId === '' || teamId === '' || action === '') {
      return { status: 400, body: { error: 'sessionId, teamId, and action are required' } }
    }
    let resolvedCaptain: Awaited<ReturnType<typeof resolveRouteCaptain>>
    try {
      resolvedCaptain = await resolveRouteCaptain(ctx, sessionId, teamId, resolved.stateDir)
    } catch (error: unknown) {
      return { status: 409, body: { error: `route resolve: ${error instanceof Error ? error.message : String(error)}` } }
    }
    if (resolvedCaptain === undefined) {
      return { status: 409, body: { error: 'captain session is not attached and could not be resumed' } }
    }
    const { captain, team, stateRoot } = resolvedCaptain
    try {
      if (action === 'approve') {
        const approved = await metasteerTeamsRuntime.approveStagedTeam(captain, teamId)
        try {
          captain.steer(createUserMessage({
            content: [{ type: 'text', text: stagedPlanApprovedContext(team.name) }],
            source: metasteerTeamsSource({ kind: 'metasteer-teams' }, observedSessionFormatVersion(captain)),
          }))
        } catch (error) {
          ctx.logger.warn(`metasteer-teams: approval notification failed for ${teamId}: ${String(error)}`)
        }
        return { status: 200, body: { ok: true, phase: 'running', ...approved } }
      }
      if (action === 'continue') {
        const continued = await metasteerTeamsRuntime.continueStagedPlanning(captain, teamId)
        return { status: 200, body: { ok: true, phase: 'staged', review: 'awaiting_feedback', ...continued } }
      }
      if (action === 'discard') {
        const discarded = await metasteerTeamsRuntime.discardStagedTeam(captain, teamId)
        return { status: 200, body: { ok: true, phase: 'archived', ...discarded } }
      }
      const dependencies = Array.isArray(payload['dependencies'])
        ? payload['dependencies'].filter((item): item is string => typeof item === 'string')
        : []
      let mutation: StagedPlanMutation
      if (action === 'update_member') {
        if (typeof payload['memberName'] !== 'string' || typeof payload['provider'] !== 'string' || typeof payload['model'] !== 'string') {
          throw new Error('memberName, provider, and model are required')
        }
        mutation = {
          action,
          memberName: payload['memberName'],
          provider: payload['provider'],
          model: payload['model'],
          ...typeof payload['role'] === 'string' || payload['role'] === null ? { role: payload['role'] as string | null } : {},
          ...typeof payload['reasoningEffort'] === 'string' || payload['reasoningEffort'] === null
            ? { reasoningEffort: payload['reasoningEffort'] as string | null } : {},
          ...typeof payload['executionPrompt'] === 'string' || payload['executionPrompt'] === null
            ? { executionPrompt: payload['executionPrompt'] as string | null } : {},
          ...typeof payload['tool_policy'] === 'string' ? { toolPolicy: payload['tool_policy'] } : {},
        }
      } else if (action === 'update_task') {
        if (typeof payload['taskId'] !== 'string' || typeof payload['subject'] !== 'string') throw new Error('taskId and subject are required')
        mutation = {
          action, taskId: payload['taskId'], subject: payload['subject'], dependencies,
          ...typeof payload['description'] === 'string' || payload['description'] === null
            ? { description: payload['description'] as string | null } : {},
          ...typeof payload['assignee'] === 'string' || payload['assignee'] === null
            ? { assignee: payload['assignee'] as string | null } : {},
        }
      } else if (action === 'add_task') {
        if (typeof payload['subject'] !== 'string') throw new Error('subject is required')
        mutation = {
          action, subject: payload['subject'], dependencies,
          ...typeof payload['description'] === 'string' || payload['description'] === null
            ? { description: payload['description'] as string | null } : {},
          ...typeof payload['assignee'] === 'string' || payload['assignee'] === null
            ? { assignee: payload['assignee'] as string | null } : {},
        }
      } else if (action === 'remove_task') {
        if (typeof payload['taskId'] !== 'string') throw new Error('taskId is required')
        mutation = { action, taskId: payload['taskId'] }
      } else {
        throw new Error(`unknown plan action "${action}"`)
      }
      const updated = await metasteerTeamsRuntime.updateStagedPlan(captain, teamId, mutation)
      return { status: 200, body: { ok: true, phase: updated.phase, members: updated.members.length, tasks: updated.tasks.length } }
    } catch (error: unknown) {
      return { status: 409, body: { error: error instanceof Error ? error.message : 'plan operation failed' } }
    }
  }

  // Deterministic activation surfaces: the closed-namespace `/metasteer-teams`
  // host command (surfaces in the Web GUI slash menu via the Harness
  // ui-commands client) and the plain-text gesture boundary for surfaces
  // without command adjudication (headless CLI). Both default on; a profile
  // can disable them to keep the natural-language trigger exclusive.
  //
  // `commands` is registered lazily (not a required inject): it ships in the
  // base bundle of every standard profile, but a minimal composition that
  // omits the command registry keeps the plugin fully functional — the fiber
  // never pends on it and simply never gains the slash command.
  if (config.slashCommand ?? true) {
    ctx.inject(['commands'], (commandCtx) => {
      registerMetasteerTeamsCommand(commandCtx, () => config.profiles ?? {})
    })
    installMetasteerTeamsGestureBoundary(ctx, () => config.profiles ?? {})
  }

  // The activity panel data/artwork routes need the Web server and the
  // workspace registry, which headless profiles do not mount; under
  // concurrent activation they may also bind after this plugin. Register the
  // routes lazily: try now, then on each service binding event. In a webless
  // profile the plugin stays tool-only and never blocks boot.
  let webRegistered = false

/**
 * Resolve the captain Agent for a web route even when the session is cold.
 *
 * An App can invoke approve/halt after a Host restart, when the captain has
 * not been opened in this process yet. The former route returned 409
 * `captain session is not attached`, which made a real staged plan impossible
 * to approve from the phone. Resolve the team snapshot from the same
 * workspace roots used by `/state`, then resume the recorded captain through
 * the public session controller without sending a prompt.
 */
async function resolveRouteCaptain(
  ctx: Context,
  sessionId: string,
  teamId: string,
  stateDir: string,
): Promise<{ captain: import('@deepseek-ai/dsh-session').Agent; team: TeamState; stateRoot: string } | undefined> {
  const resident = ctx.agents.get(sessionId as import('@deepseek-ai/dsh-session').SessionId)
  const registry = (ctx.get('workspaceRegistry') ?? ctx.get('workspace')) as {
    list?: () => Array<{ path?: string }>
    create?: (path: string, title?: string) => Promise<{ id: string }>
  } | undefined
  const controller = ctx.get('sessionController') as {
    resolveAgent?: (sessionId: string) => Promise<
      | { agent: import('@deepseek-ai/dsh-session').Agent }
      | { error: { code?: string; message?: string } }
    >
  } | undefined

  let stateRoot: string | undefined
  let team: TeamState | undefined
  if (resident !== undefined) {
    const cwd = resident.session.header.cwd ?? process.cwd()
    stateRoot = join(cwd, stateDir)
    team = await findTeamByCaptain(stateRoot, resident.id, await leadIdentityOfAsync(ctx, resident.session))
  } else if (registry?.list !== undefined) {
    for (const workspace of registry.list()) {
      if (typeof workspace.path !== 'string' || workspace.path === '') continue
      const candidateRoot = join(workspace.path, stateDir)
      const candidate = await readTeam(candidateRoot, teamId)
      ctx.logger.info(`metasteer-teams route candidate: root=${candidateRoot} team=${teamId} found=${candidate !== undefined} captain=${candidate?.captainSessionId ?? 'none'}`)
      if (candidate !== undefined && candidate.captainSessionId === sessionId) {
        stateRoot = candidateRoot
        team = candidate
        break
      }
    }
  }
  if (team === undefined || stateRoot === undefined || team.id !== teamId) {
    throw new Error(`team snapshot ${teamId} not found in registered workspace roots (root=${stateRoot ?? 'none'}, readId=${team?.id ?? 'none'})`)
  }
  if (resident !== undefined) return { captain: resident, team, stateRoot }
  if (controller?.resolveAgent === undefined) {
    throw new Error('session controller does not expose resolveAgent for cold captain activation')
  }
  try {
    const result = await controller.resolveAgent(sessionId)
    if ('error' in result) {
      throw new Error(`${result.error.code ?? 'session_error'}: ${result.error.message ?? 'agent activation failed'}`)
    }
    const resumed = result.agent ?? ctx.agents.get(sessionId as import('@deepseek-ai/dsh-session').SessionId)
    if (resumed === undefined) throw new Error('session controller resolved without publishing the captain agent')
    return { captain: resumed, team, stateRoot }
  } catch (error: unknown) {
    throw new Error(`resume failed for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

  const registerWebSurface = (): void => {
    if (webRegistered) return
    const anyCtx = ctx as unknown as Record<string, unknown>
    const rawWebServer = ((ctx.get(WEB_SERVER_KEYS[0]) ?? ctx.get(WEB_SERVER_KEYS[1]))
      ?? anyCtx.webServer ?? anyCtx.httpServer) as WebRouteHost | undefined
    const workspaceRegistry = ((ctx.get(WORKSPACE_KEYS[0]) ?? ctx.get(WORKSPACE_KEYS[1]))
      ?? anyCtx.workspaceRegistry ?? anyCtx.workspace) as WorkspaceRegistry | undefined
    if (rawWebServer === undefined || workspaceRegistry === undefined) return
    const webServer = authenticatedWebRoutes(rawWebServer, () => {
      const gate = (ctx.get('connection') ?? anyCtx.connection) as BrowserRequestGate | undefined
      return gate
    })
    webRegistered = true

    // Activity panel data route: the browser floater polls this for team
    // snapshots (disk truth + live subagent activity). Mirrors the Claude
    // Code desktop watcher's server-side snapshot pattern.
    ctx.effect(() => webServer.register({
    kind: 'exact',
    path: '/plugins/metasteer-teams/state',
    handler: async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://x')
      const roots = workspaceRegistry.list().map((workspace) => ({
        workspace: workspace.title,
        // The panel audits the same current bytes as metasteer_teams_status, so it
        // cannot advertise a passing gate over a changed revision (#161).
        workspacePath: workspace.path,
        stateRoot: join(workspace.path, resolved.stateDir),
      }))
      // ?archived=1 serves teams moved to archive/ (post-delete review).
      const snapshots = url.searchParams.get('archived') === '1'
        ? await collectArchivedTeamsActivity(ctx, roots)
        : await collectTeamsActivity(ctx, roots)
      const body = JSON.stringify({ teams: snapshots })
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(body)
    },
  }), 'metasteer-teams: activity route')

    ctx.effect(() => webServer.register({
      kind: 'exact',
      path: '/plugins/metasteer-teams/halt',
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST', 'cache-control': 'no-store' })
          res.end()
          return
        }
        let payload: Record<string, unknown>
        try {
          payload = await readJsonRequest(req)
        } catch (error: unknown) {
          res.writeHead(error instanceof RequestBodyError ? error.status : 400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : 'invalid request body' }))
          return
        }
        const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : ''
        const teamId = typeof payload.teamId === 'string' ? payload.teamId.trim() : ''
        if (sessionId === '' || teamId === '') {
          res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ error: 'sessionId and teamId are required' }))
          return
        }
        const resolvedCaptain = await resolveRouteCaptain(ctx, sessionId, teamId, resolved.stateDir)
        if (resolvedCaptain === undefined) {
          res.writeHead(409, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ error: 'captain session is not attached and could not be resumed' }))
          return
        }
        const { captain, team, stateRoot } = resolvedCaptain
        try {
          const result = await haltTeamWork({
            ctx,
            stateRoot,
            teamId,
            captain,
          })
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify(result))
        } catch (error: unknown) {
          ctx.logger.warn(`metasteer-teams: halt failed for ${teamId}: ${String(error)}`)
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ error: 'failed to stop the team' }))
        }
      },
    }), 'metasteer-teams: halt route')

    ctx.effect(() => webServer.register({
      kind: 'exact',
      path: '/plugins/metasteer-teams/plan',
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST', 'cache-control': 'no-store' })
          res.end()
          return
        }
        let payload: Record<string, unknown>
        try {
          payload = await readJsonRequest(req)
        } catch (error: unknown) {
          res.writeHead(error instanceof RequestBodyError ? error.status : 400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : 'invalid request body' }))
          return
        }
        const sessionId = typeof payload['sessionId'] === 'string' ? payload['sessionId'].trim() : ''
        const teamId = typeof payload['teamId'] === 'string' ? payload['teamId'].trim() : ''
        const action = typeof payload['action'] === 'string' ? payload['action'] : ''
        if (sessionId === '' || teamId === '' || action === '') {
          res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ error: 'sessionId, teamId, and action are required' }))
          return
        }
        let resolvedCaptain: Awaited<ReturnType<typeof resolveRouteCaptain>>
        try {
          resolvedCaptain = await resolveRouteCaptain(ctx, sessionId, teamId, resolved.stateDir)
        } catch (error: unknown) {
          res.writeHead(409, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ error: `route resolve: ${error instanceof Error ? error.message : String(error)}` }))
          return
        }
        if (resolvedCaptain === undefined) {
          res.writeHead(409, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ error: 'captain session is not attached and could not be resumed' }))
          return
        }
        const { captain, team, stateRoot } = resolvedCaptain
        try {
          if (action === 'approve') {
            const approved = await metasteerTeamsRuntime.approveStagedTeam(captain, teamId)
            // The browser receives the HTTP result, so the model needs its own
            // control message. steer wakes an idle captain or joins its next
            // step; the tool approve path already returns to the model itself.
            try {
              captain.steer(createUserMessage({
                content: [{ type: 'text', text: stagedPlanApprovedContext(team.name) }],
                source: metasteerTeamsSource({ kind: 'metasteer-teams' }, observedSessionFormatVersion(captain)),
              }))
            } catch (error) {
              // Approval is already committed. Do not report a failed approval
              // and invite a retry that could duplicate the user's action.
              ctx.logger.warn(`metasteer-teams: approval notification failed for ${teamId}: ${String(error)}`)
            }
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
            res.end(JSON.stringify({ ok: true, phase: 'running', ...approved }))
            return
          }
          if (action === 'continue') {
            const continued = await metasteerTeamsRuntime.continueStagedPlanning(captain, teamId)
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
            res.end(JSON.stringify({ ok: true, phase: 'staged', review: 'awaiting_feedback', ...continued }))
            return
          }
          if (action === 'discard') {
            const discarded = await metasteerTeamsRuntime.discardStagedTeam(captain, teamId)
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
            res.end(JSON.stringify({ ok: true, phase: 'archived', ...discarded }))
            return
          }
          const dependencies = Array.isArray(payload['dependencies'])
            ? payload['dependencies'].filter((item): item is string => typeof item === 'string')
            : []
          let mutation: StagedPlanMutation
          if (action === 'update_member') {
            if (typeof payload['memberName'] !== 'string'
              || typeof payload['provider'] !== 'string'
              || typeof payload['model'] !== 'string') throw new Error('memberName, provider, and model are required')
            mutation = {
              action,
              memberName: payload['memberName'],
              provider: payload['provider'],
              model: payload['model'],
              ...typeof payload['role'] === 'string' || payload['role'] === null ? { role: payload['role'] as string | null } : {},
              ...typeof payload['reasoningEffort'] === 'string' || payload['reasoningEffort'] === null
                ? { reasoningEffort: payload['reasoningEffort'] as string | null }
                : {},
              ...typeof payload['executionPrompt'] === 'string' || payload['executionPrompt'] === null
                ? { executionPrompt: payload['executionPrompt'] as string | null }
                : {},
              ...typeof payload['tool_policy'] === 'string' ? { toolPolicy: payload['tool_policy'] } : {},
            }
          } else if (action === 'update_task') {
            if (typeof payload['taskId'] !== 'string' || typeof payload['subject'] !== 'string') {
              throw new Error('taskId and subject are required')
            }
            mutation = {
              action,
              taskId: payload['taskId'],
              subject: payload['subject'],
              dependencies,
              ...typeof payload['description'] === 'string' || payload['description'] === null
                ? { description: payload['description'] as string | null }
                : {},
              ...typeof payload['assignee'] === 'string' || payload['assignee'] === null
                ? { assignee: payload['assignee'] as string | null }
                : {},
            }
          } else if (action === 'add_task') {
            if (typeof payload['subject'] !== 'string') throw new Error('subject is required')
            mutation = {
              action,
              subject: payload['subject'],
              dependencies,
              ...typeof payload['description'] === 'string' || payload['description'] === null
                ? { description: payload['description'] as string | null }
                : {},
              ...typeof payload['assignee'] === 'string' || payload['assignee'] === null
                ? { assignee: payload['assignee'] as string | null }
                : {},
            }
          } else if (action === 'remove_task') {
            if (typeof payload['taskId'] !== 'string') throw new Error('taskId is required')
            mutation = { action, taskId: payload['taskId'] }
          } else {
            throw new Error(`unknown plan action "${action}"`)
          }
          const updated = await metasteerTeamsRuntime.updateStagedPlan(captain, teamId, mutation)
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ ok: true, phase: updated.phase, members: updated.members.length, tasks: updated.tasks.length }))
        } catch (error: unknown) {
          res.writeHead(409, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : 'plan operation failed' }))
        }
      },
    }), 'metasteer-teams: plan route')

  // Whale mascot artwork: serve the packaged V2 role/action images to the
  // activity panel. An explicit allowlist guards the route (no path
  // traversal); the images ship with the bundle (files: assets/).
  const artDir = fileURLToPath(new URL('../assets/metasteer-teams/', import.meta.url))
  const ART_ALLOWLIST = new Set([
    'team-lead-v2.png',
    'member-researcher-v2.png', 'member-engineer-v2.png',
    'member-qa-v2.png', 'member-designer-v2.png',
    'member-security-v2.png', 'member-docs-v2.png',
    'member-data-v2.png', 'member-operator-v2.png',
    'action-working-v2.png', 'action-thinking-v2.png',
    'action-reporting-v2.png', 'action-celebrating-v2.png',
    'action-sleeping-v2.png', 'action-sending-v2.png',
  ])
    ctx.effect(() => webServer.register({
      kind: 'prefix',
      path: '/plugins/metasteer-teams/assets',
    handler: async (req, res) => {
      let name: string
      try {
        name = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname.split('/').pop() ?? '')
      } catch {
        // Malformed percent-encoding: treat as an unknown asset, not a 400.
        res.writeHead(404)
        res.end()
        return
      }
      if (!ART_ALLOWLIST.has(name)) {
        res.writeHead(404)
        res.end()
        return
      }
      try {
        const data = await readFile(join(artDir, name))
        res.writeHead(200, {
          'content-type': 'image/png',
          'cache-control': 'public, max-age=86400',
        })
        res.end(data)
      } catch (error: unknown) {
        ctx.logger.warn(`metasteer-teams: artwork read failed for ${name}: ${String(error)}`)
        res.writeHead(404)
        res.end()
      }
      },
    }), 'metasteer-teams: artwork route')
  }

  try {
    const hooks = ctx as unknown as Record<string, unknown>
    hooks.__metasteerTeamsActivity =
      (roots: readonly { workspace: string; stateRoot: string; workspacePath?: string }[]) =>
        collectTeamsActivity(ctx, roots)
    hooks.__metasteerTeamsArchivedActivity =
      (roots: readonly { workspace: string; stateRoot: string; workspacePath?: string }[]) =>
        collectArchivedTeamsActivity(ctx, roots)
    hooks.__metasteerTeamsPlan = handleTeamsPlan
    hooks.__metasteerTeamsHalt = handleTeamsHalt
  } catch {}
  registerWebSurface()
  ctx.on('internal/service', (name) => {
    if (WEB_SERVER_KEYS.includes(name as (typeof WEB_SERVER_KEYS)[number])
      || WORKSPACE_KEYS.includes(name as (typeof WORKSPACE_KEYS)[number])) {
      registerWebSurface()
    }
  })
}
