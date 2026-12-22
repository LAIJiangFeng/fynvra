import { type Bot, ORCHESTRATOR_ROLE_ID, type Role } from '@fynvra/core';
import { useRolesStore } from '@/stores/roles';
import { roleChoices } from './roleChoices';

export { roleDescription } from './roleChoices';

/** 可选角色：角色库（含内置角色）；还没读到或读取失败时退回内置的 orchestrator / worker。 */
export function useRoles(): readonly Role[] {
  return roleChoices(useRolesStore((state) => state.roles));
}

/** 主 agent：内置 orchestrator，或工具策略为 orchestrator 的自定义角色。 */
export function isOrchestratorRole(roleId: string, roles: readonly Role[]): boolean {
  if (roleId === ORCHESTRATOR_ROLE_ID) return true;
  return roles.find((role) => role.id === roleId)?.tools === 'orchestrator';
}

/** 编排会话判断：带 bot 且 Bot 还在时看 Bot 配置的工具策略，否则按角色判断 */
export function isOrchestratorSession(
  session: { roleId: string; bot?: { id: string } } | undefined,
  roles: readonly Role[],
  bots: readonly Bot[] | null | undefined
): boolean {
  if (!session) return false;
  if (session.bot) {
    const bot = bots?.find((item) => item.id === session.bot?.id);
    if (bot) return bot.config.tools === 'orchestrator';
  }
  return isOrchestratorRole(session.roleId, roles);
}
