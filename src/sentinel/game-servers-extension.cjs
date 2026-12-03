'use strict';

const { Client, Events } = require('discord.js');
const { loadConfig } = require('../shared/config.cjs');
const { BackendClient } = require('./backend-client.cjs');
const {
  ensureGameServersChannel,
  renderGameServersPanel,
  reconcileGameServersPanel,
  groupTrackedServers,
  groupPrivateServersByRank
} = require('./game-servers-panel.cjs');
const { collectLivePublicServers, mergePanelServers, moduleIdFor } = require('./game-servers-live.cjs');
const { arkEnabled } = require('../shared/ark-switch.cjs');
const { ServerAlertMonitor, alertsEnabled, runServerAlerts } = require('./server-down-alerts.cjs');

const INSTALLED = Symbol.for('khaos.nexus.gameServers.extension');
const INITIAL_DELAY_MS = 15_000;
const REFRESH_MS = 60_000;

function logServerAlerts(reason, alerts) {
  if (alerts?.events?.length) console.log(`[Nexus Sentinal] server alerts (${reason}): ${alerts.events.map((event) => `${event.type}:${event.name}`).join(', ').slice(0, 300)} dms=${alerts.delivery?.dms || 0} channel=${alerts.delivery?.channel ? 'yes' : 'no'}${alerts.delivery?.failures?.length ? ` failures=${alerts.delivery.failures.join('; ').slice(0, 200)}` : ''}`);
  else if (alerts?.error) console.warn(`[Nexus Sentinal] server alerts (${reason}) failed: ${alerts.error}`);
}

// NEXUS_GAME_SERVERS_TOPIC (optional): keeps the #game-servers channel topic on this
// text. Unset means the topic is left alone. A failed edit never stops the panel.
async function reconcileGameServersTopic(channel, env = process.env) {
  const desired = String(env.NEXUS_GAME_SERVERS_TOPIC || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 1000);
  if (!desired || typeof channel?.setTopic !== 'function') return { updated: false };
  if (String(channel.topic || '') === desired) return { updated: false };
  try {
    await channel.setTopic(desired, 'Nexus Sentinal: keep the game-servers directory topic current');
    return { updated: true };
  } catch (error) {
    console.warn(`[Nexus Sentinal] game-servers topic update failed: ${String(error?.message || error).replace(/[\r\n]+/g, ' ').slice(0, 160)}`);
    return { updated: false };
  }
}

async function refreshGameServersPanel(client, config = {}, options = {}) {
  const env = options.env || process.env;
  const guildId = String(config?.discord?.guildId || '');
  let guild = null;
  let guildError = '';
  if (guildId) {
    try { guild = await client.guilds.fetch(guildId); }
    catch (error) { guildError = String(error?.message || error).slice(0, 200); }
  }

  // Same live inventory + status as the public server list (#717). Alerts run
  // before any panel/channel step so a missing #game-servers never mutes them.
  const collect = options.collectLive || collectLivePublicServers;
  let liveRows = [];
  let liveError = '';
  try { liveRows = await collect({ env, config }); }
  catch (error) { liveError = String(error?.message || error).slice(0, 200); }

  let alerts = null;
  if (!liveError && options.alertMonitor) {
    try { alerts = await runServerAlerts(client, liveRows, { env, config, guild, monitor: options.alertMonitor }); }
    catch (error) { alerts = { error: String(error?.message || error).slice(0, 200) }; }
    if (typeof options.onAlerts === 'function') options.onAlerts(alerts);
  }
  const liveResult = { live: liveRows.length, liveError, alerts };

  if (!guildId) return { ...liveResult, skipped: 'guild-unconfigured' };
  if (!guild) return { ...liveResult, skipped: `guild-unavailable: ${guildError}` };
  const backend = options.backend || new BackendClient(config);
  const channelResult = await ensureGameServersChannel(guild);
  if (!channelResult.channel) return { ...liveResult, skipped: 'information-category-missing' };
  const topicResult = await reconcileGameServersTopic(channelResult.channel, env);

  const registry = await backend.trackedServers();
  if (registry?.ok === false || Number(registry?.status || 200) >= 400) {
    throw new Error(registry?.message || `Tracked-server registry returned HTTP ${registry?.status || 'error'}.`);
  }

  const registryServers = registry.servers || [];
  // ARK paused (NEXUS_ARK_ENABLED=false): keep registry ARK entries off the panel too.
  const showArk = arkEnabled(env);
  const panelRegistry = showArk ? registryServers : registryServers.filter((entry) => moduleIdFor(entry?.game || entry?.gameName || entry?.moduleId) !== 'ark' && String(entry?.moduleId || '') !== 'ark');
  const publicServers = mergePanelServers(liveRows, panelRegistry);
  const privateServers = registry.privateServers || [];
  const payload = renderGameServersPanel({ servers: publicServers, privateServers });
  const panel = await reconcileGameServersPanel(channelResult.channel, payload, { botId: client.user?.id });
  return {
    ...panel,
    ...liveResult,
    channelId: String(channelResult.channel.id || ''),
    channelCreated: Boolean(channelResult.created),
    topicUpdated: topicResult.updated,
    channelMoved: Boolean(channelResult.moved),
    tracked: Array.isArray(publicServers) ? publicServers.length : 0,
    privateTracked: Array.isArray(privateServers) ? privateServers.length : 0,
    groups: groupTrackedServers(publicServers).length,
    privateRankGroups: groupPrivateServersByRank(privateServers).length
  };
}

function installGameServersExtension() {
  if (Client.prototype[INSTALLED]) return;
  Client.prototype[INSTALLED] = true;
  const config = loadConfig();
  const originalLogin = Client.prototype.login;

  Client.prototype.login = function nexusGameServersLogin(...args) {
    this.once(Events.ClientReady, () => {
      let running = false;
      let alertMonitor = null;
      try { alertMonitor = new ServerAlertMonitor(); }
      catch (error) { console.warn(`[Nexus Sentinal] server alerts unavailable: ${String(error?.message || error).slice(0, 200)}`); }
      const run = async (reason) => {
        if (running) return;
        running = true;
        try {
          const result = await refreshGameServersPanel(this, config, {
            alertMonitor: alertsEnabled(process.env) ? alertMonitor : null,
            onAlerts: (alerts) => logServerAlerts(reason, alerts)
          });
          if (result.skipped) {
            console.warn(`[Nexus Sentinal] game servers registry (${reason}) skipped: ${result.skipped}`);
            return;
          }
          console.log(`[Nexus Sentinal] game servers registry (${reason}): channel=${result.channelId} channelCreated=${result.channelCreated} channelMoved=${result.channelMoved} panelCreated=${result.created} panelUpdated=${result.updated} public=${result.tracked} private=${result.privateTracked} gameGroups=${result.groups} rankGroups=${result.privateRankGroups} duplicatesRemoved=${result.duplicatesRemoved} pinned=${result.pinned} live=${result.live}${result.liveError ? ` liveError=${result.liveError}` : ''}`);
        } catch (error) {
          console.warn(`[Nexus Sentinal] game servers registry (${reason}) unavailable: ${String(error?.message || error).slice(0, 240)}`);
        } finally {
          running = false;
        }
      };

      const initialTimer = setTimeout(() => void run('startup'), INITIAL_DELAY_MS);
      initialTimer.unref?.();
      const periodicTimer = setInterval(() => void run('periodic'), REFRESH_MS);
      periodicTimer.unref?.();
    });
    return originalLogin.apply(this, args);
  };
}

module.exports = {
  reconcileGameServersTopic,
  INITIAL_DELAY_MS,
  REFRESH_MS,
  refreshGameServersPanel,
  installGameServersExtension
};
