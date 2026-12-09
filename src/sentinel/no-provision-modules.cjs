'use strict';

// Owner-approved game cleanup (2026-10-01): SENTINEL OPS deleted these game
// categories/channels from Discord but kept every game role. Sentinal must not
// recreate the categories or channels from any provisioning path (/nexus setup,
// /nexus repair, /nexus repair-all, admin HTTP /v1/repair and
// /v1/channels/reconcile, role-menu auto-provision, module auto-provision).
//
// This list is checked independently of `config.modules[id].enabled` (repair-all
// ignores enabled flags). It only gates channel/category provisioning: access
// roles and the self-role menu still include these games.
//
// To rebuild a game later, remove its key here (and redeploy), then run
// `/nexus repair module:<id>`.
const NO_PROVISION_CHANNEL_MODULES = Object.freeze({
  '7daystodie': '7 Days to Die',
  conanexiles: 'Conan Exiles',
  oncehuman: 'Once Human',
  idleon: 'Legends of IdleOn',
  osrs: 'Old School RuneScape',
  runescape3: 'RuneScape 3',
  rust: 'Rust',
  satisfactory: 'Satisfactory',
  dnd: 'Nexus D&D',
  callofduty: 'Call of Duty',
  deadbydaylight: 'Dead by Daylight'
});
const REMOVED_GAME_MODULE_IDS = Object.freeze(new Set(Object.keys(NO_PROVISION_CHANNEL_MODULES)));

// Owner-approved games consolidation (2026-12-08): the per-game categories were
// merged into one GAMES category. Sentinal must not rebuild those categories or
// their channels. Unlike the removed games above, these games keep their hub
// channels, consoles, panels and feeds, so only the provisioning paths check
// this list (isNoProvisionChannelModule). Feeds and panels use
// isRemovedGameModule. Access roles, the self-role menu and channel overwrites
// are unchanged. To bring a per-game category back, remove its key and redeploy.
const CONSOLIDATED_GAME_MODULES = Object.freeze({
  minecraft: 'Minecraft',
  ark: 'ARK: Survival Ascended',
  destiny2: 'Destiny 2',
  diablo4: 'Diablo IV',
  palworld: 'Palworld',
  pokemongo: 'Pokemon GO',
  division2: 'The Division 2',
  warframe: 'Warframe'
});
const NO_PROVISION_CHANNEL_MODULE_IDS = Object.freeze(new Set([...Object.keys(NO_PROVISION_CHANNEL_MODULES), ...Object.keys(CONSOLIDATED_GAME_MODULES)]));
const CONSOLIDATED_GAME_MODULE_IDS = Object.freeze(new Set(Object.keys(CONSOLIDATED_GAME_MODULES)));
const MODULE_CHANNELS_NOT_PROVISIONED = 'MODULE_CHANNELS_NOT_PROVISIONED';

function normalizeModuleId(value) {
  return String(value || '').trim().toLowerCase();
}

// True only for games whose channels were removed outright (feeds and panels stop).
function isRemovedGameModule(moduleId) {
  return REMOVED_GAME_MODULE_IDS.has(normalizeModuleId(moduleId));
}

// Set SENTINAL_REPROVISION_GAME_CATEGORIES=true (no code change) to let Sentinal
// rebuild the per-game categories of the consolidated games again.
function reprovisionGameCategoriesAllowed(env = process.env) {
  return /^(1|true|yes|on)$/i.test(String(env?.SENTINAL_REPROVISION_GAME_CATEGORIES || '').trim());
}

function isNoProvisionChannelModule(moduleId, env = process.env) {
  const id = normalizeModuleId(moduleId);
  if (REMOVED_GAME_MODULE_IDS.has(id)) return true;
  return CONSOLIDATED_GAME_MODULE_IDS.has(id) && !reprovisionGameCategoriesAllowed(env);
}

class ModuleChannelsNotProvisionedError extends Error {
  constructor(moduleId, message = '') {
    const id = normalizeModuleId(moduleId);
    const name = NO_PROVISION_CHANNEL_MODULES[id] || CONSOLIDATED_GAME_MODULES[id] || id;
    super(message || `${name} channels are not provisioned: the category was removed by owner-approved cleanup (2026-10-01). Game roles stay available.`);
    this.name = 'ModuleChannelsNotProvisionedError';
    this.code = MODULE_CHANNELS_NOT_PROVISIONED;
    this.moduleId = id;
  }
}

function arkModuleRetired(config = null, env = process.env) {
  if (/^(1|true|yes|on)$/i.test(String(env?.NEXUS_ARK_MODULE_RETIRED || '').trim())) return true;
  return config?.modules?.ark?.retired === true;
}

function assertModuleChannelsProvisionable(moduleId, config = null) {
  const id = normalizeModuleId(moduleId);
  if (id === 'ark' && arkModuleRetired(config)) {
    throw new ModuleChannelsNotProvisionedError(id, 'ARK channels are retired: the category stays hidden and is not provisioned. The ARK role is left unchanged.');
  }
  if (isNoProvisionChannelModule(moduleId)) throw new ModuleChannelsNotProvisionedError(moduleId);
}

function isModuleChannelsNotProvisionedError(error) {
  return error?.code === MODULE_CHANNELS_NOT_PROVISIONED;
}

module.exports = {
  NO_PROVISION_CHANNEL_MODULES,
  CONSOLIDATED_GAME_MODULES,
  NO_PROVISION_CHANNEL_MODULE_IDS,
  REMOVED_GAME_MODULE_IDS,
  MODULE_CHANNELS_NOT_PROVISIONED,
  ModuleChannelsNotProvisionedError,
  isNoProvisionChannelModule,
  isRemovedGameModule,
  reprovisionGameCategoriesAllowed,
  arkModuleRetired,
  assertModuleChannelsProvisionable,
  isModuleChannelsNotProvisionedError
};
