/** Stable business API names; exposure changes never rename these operations. */
export const TEAM_TOOL_NAMES = [
  'metasteer_teams_create', 'metasteer_teams_approve', 'metasteer_teams_edit_plan',
  'metasteer_teams_add_member', 'metasteer_teams_remove_member', 'metasteer_teams_create_task',
  'metasteer_teams_reassign_task', 'metasteer_teams_claim_task', 'metasteer_teams_update_task',
  'metasteer_teams_amend_task',
  'metasteer_teams_send_message', 'metasteer_teams_status', 'metasteer_teams_resume', 'metasteer_teams_delete',
] as const

export const MEMBER_TOOL_NAMES: readonly string[] = [
  'metasteer_teams_claim_task', 'metasteer_teams_update_task', 'metasteer_teams_send_message', 'metasteer_teams_status',
]

export const CAPTAIN_TOOL_NAMES = TEAM_TOOL_NAMES.filter(name => !MEMBER_TOOL_NAMES.includes(name))
