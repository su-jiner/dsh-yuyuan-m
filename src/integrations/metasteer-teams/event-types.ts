/**
 * MetasteerTeams session event types — pure types only, zero imports.
 *
 * This file intentionally imports nothing: both the host program (the
 * emitter in `events.ts`) and the browser program (the Conversation Node
 * definition) must be able to load these types and the `SessionEventMap`
 * declaration merge without pulling in host-side `Context` augmentations
 * (dsh-session's index declares `Context.sessions: SessionStore`, which
 * collides with the browser runtime's `ISessions` under the same name).
 * @module metasteer-teams/event-types
 */

/** Opens one team record: the captain created the team. */
export interface MetasteerTeamsTeamCreatedData {
  readonly teamId: string
  /** The captain session that owns this team (UI follows it). */
  readonly captainSessionId: string
  readonly name: string
  readonly description?: string
  readonly profile?: string
}

/** Records one member after its continuable subagent is spawned. */
export interface MetasteerTeamsMemberAddedData {
  readonly teamId: string
  readonly memberId: string
  readonly name: string
  readonly role?: string
}

/** Marks one member removed. */
export interface MetasteerTeamsMemberRemovedData {
  readonly teamId: string
  readonly memberId: string
}

/** Records one task in the team's task list. */
export interface MetasteerTeamsTaskCreatedData {
  readonly teamId: string
  readonly taskId: string
  readonly subject: string
  readonly dependencies: readonly string[]
  readonly assignee?: string
  readonly kind?: string
  readonly round?: number
}

/** Records one task status/assignee/output transition. */
export interface MetasteerTeamsTaskUpdatedData {
  readonly teamId: string
  readonly taskId: string
  readonly status: string
  readonly assignee?: string
  readonly output?: string
  readonly attempt?: number
  readonly attemptId?: string
  readonly verdict?: string
  readonly round?: number
}

/** Records one captain-only contract amendment on a task. */
export interface MetasteerTeamsTaskAmendedData {
  readonly teamId: string
  readonly taskId: string
  /** Amended contract field names (`objective`, `inScope`, …). */
  readonly fields: readonly string[]
  /** Why the previous contract was wrong. */
  readonly reason: string
}

/** Records a human halt from the captain chat. */
export interface MetasteerTeamsTeamHaltedData {
  readonly teamId: string
  readonly cancelledTasks: number
}

/** Records an explicit captain resume of a halted team. */
export interface MetasteerTeamsTeamResumedData {
  readonly teamId: string
  readonly reason: string
}

/** Closes one team record: the team was deleted. */
export interface MetasteerTeamsTeamDeletedData {
  readonly teamId: string
}

/** Records a staged plan that the user rejected before any member was spawned. */
export interface MetasteerTeamsPlanDiscardedData {
  readonly teamId: string
}

/** Records one mailbox message sent between team agents. */
export interface MetasteerTeamsMessageSentData {
  readonly teamId: string
  readonly messageId: string
  /** `captain` or a member name. */
  readonly from: string
  /** `captain` or a member name. */
  readonly to: string
  readonly content: string
  readonly ts: number
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /**
     * Opens one team record.
     * @param data - stable team identity and display name.
     */
    'metasteer-teams/team-created': MetasteerTeamsTeamCreatedData
    /**
     * Records one team member.
     * @param data - team identity, member child session, and display identity.
     */
    'metasteer-teams/member-added': MetasteerTeamsMemberAddedData
    /**
     * Records one member removal.
     * @param data - team identity and the member's child session id.
     */
    'metasteer-teams/member-removed': MetasteerTeamsMemberRemovedData
    /**
     * Records one task creation.
     * @param data - team identity, task id, subject, dependencies, assignee.
     */
    'metasteer-teams/task-created': MetasteerTeamsTaskCreatedData
    /**
     * Records one task transition.
     * @param data - team identity, task id, and the new status/assignee/output.
     */
    'metasteer-teams/task-updated': MetasteerTeamsTaskUpdatedData
    /**
     * Records one captain-only contract amendment.
     * @param data - team identity, task id, amended field names, and reason.
     */
    'metasteer-teams/task-amended': MetasteerTeamsTaskAmendedData
    /**
     * Records one mailbox message.
     * @param data - team identity, sender, recipient, and content.
     */
    'metasteer-teams/message-sent': MetasteerTeamsMessageSentData
    /**
     * Records a human halt from the captain chat.
     * @param data - team identity and how many unfinished tasks were cancelled.
     */
    'metasteer-teams/team-halted': MetasteerTeamsTeamHaltedData
    /**
     * Records an explicit captain resume.
     * @param data - team identity and the resume reason.
     */
    'metasteer-teams/team-resumed': MetasteerTeamsTeamResumedData
    /**
     * Closes one team record after deletion.
     * @param data - stable team identity.
     */
    'metasteer-teams/team-deleted': MetasteerTeamsTeamDeletedData
    /**
     * Closes a staged plan rejected during pre-run review.
     * @param data - stable team identity.
     */
    'metasteer-teams/plan-discarded': MetasteerTeamsPlanDiscardedData
  }
}

/** The full set of `metasteer-teams/*` event names. */
export type MetasteerTeamsEventType =
  | 'metasteer-teams/team-created'
  | 'metasteer-teams/member-added'
  | 'metasteer-teams/member-removed'
  | 'metasteer-teams/task-created'
  | 'metasteer-teams/task-updated'
  | 'metasteer-teams/task-amended'
  | 'metasteer-teams/message-sent'
  | 'metasteer-teams/team-halted'
  | 'metasteer-teams/team-resumed'
  | 'metasteer-teams/team-deleted'
  | 'metasteer-teams/plan-discarded'
