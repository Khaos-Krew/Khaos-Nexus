'use strict';

const { configuredTrackedServers } = require('../backend/tracked-servers.cjs');
const { HostedServerStore } = require('../backend/core/hosted-server-store.cjs');
const { publicJoinInfo } = require('../shared/game-server-catalog.cjs');
const { joinValue } = require('../craft/embeds.cjs');
const { CraftStore, openCraftStore } = require('../craft/store.cjs');
const { ArkClusterRegistry } = require('./ark-cluster-registry.cjs');
const { ArkRconConfigStore } = require('./ark-rcon-config-store.cjs');
const { arkEnabled } = require('../shared/ark-switch.cjs');

const SECRET_TEXT = /password|rcon|token|secret|api[_-]?key|credential/i;

function clean(value, max = 180) {
  return String(value ?? '').replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

function keyOf(game, name) {
  return `${clean(game, 80).toLowerCase()}|${clean(name, 80).toLowerCase()}`;
}

function safePublicText(value, forbidden = []) {
  const text = clean(value, 300);
  if (!text || SECRET_TEXT.test(text)) return '';
  for (const secret of forbidden) {
    const token = clean(secret, 255);
    if (token.length >= 4 && text.toLowerCase().includes(token.toLowerCase())) return '';
  }
  return text;
}

function statusLabel(value) {
  const state = clean(value, 40).toLowerCase();
  if (state === 'online') return 'Online';
  if (state === 'offline') return 'Offline';
  if (state === 'maintenance') return 'Maintenance';
  return '';
}

function playersLabel(count, max) {
  if (count === null || count === undefined || count === '') return '';
  if (!Number.isFinite(Number(count))) return '';
  const shown = Math.max(0, Math.trunc(Number(count)));
  if (Number.isFinite(Number(max))) return `${shown}/${Math.max(0, Math.trunc(Number(max)))}`;
  return String(shown);
}

function arkForbiddenHosts(registry) {
  const forbidden = [];
  try {
    const store = new ArkRconConfigStore(registry?.dir);
    for (const record of Object.values(store.read().servers || {})) {
      if (record?.host) forbidden.push(String(record.host));
    }
  } catch {}
  return forbidden;
}

function craftStoreFor(env, explicit) {
  if (explicit) return explicit;
  const dir = clean(env.NEXUS_CRAFT_DATA_DIR, 400);
  if (dir) return new CraftStore(dir, env);
  return openCraftStore(env);
}

function minecraftJoins(panel) {
  const kind = panel.kind === 'bedrock' || panel.kind === 'geyser' ? panel.kind : (panel.kind ? 'java' : 'geyser');
  const joins = [];
  if (kind === 'bedrock') {
    const join = joinValue(panel.host, panel.bedrockPort);
    if (join) joins.push(`Bedrock ${join}`);
  } else if (kind === 'geyser') {
    const java = joinValue(panel.host, panel.javaPort);
    const bedrock = joinValue(panel.host, panel.bedrockPort);
    if (java) joins.push(`Java ${java}`);
    if (bedrock) joins.push(`Bedrock ${bedrock}`);
  } else {
    const java = joinValue(panel.host, panel.javaPort);
    if (java) joins.push(`Java ${java}`);
  }
  return { kind, joins };
}

function copyPublicRow(row) {
  const game = clean(row.game, 80);
  const name = clean(row.name, 80);
  const copy = {
    id: clean(row.id, 80) || keyOf(game, name),
    game,
    name,
    kind: clean(row.kind, 40),
    joins: (Array.isArray(row.joins) ? row.joins : []).map((item) => clean(item, 200)).filter(Boolean).slice(0, 4),
    description: clean(row.description, 240),
    status: statusLabel(row.status),
    players: clean(row.players, 40),
    pack: clean(row.pack, 80),
    packVersion: clean(row.packVersion, 40),
    mcVersion: clean(row.mcVersion, 40)
  };
  const port = Number(row.probePort);
  const host = clean(row.probeHost, 255);
  if (host && Number.isInteger(port) && port >= 1 && port <= 65535) {
    copy.probeHost = host;
    copy.probePort = port;
    copy.probeKind = row.probeKind === 'bedrock' ? 'bedrock' : 'java';
  }
  if (Array.isArray(row.servers) && row.servers.length) {
    copy.servers = row.servers.slice(0, 12).map((child) => copyPublicRow(child)).filter((child) => child.game && child.name);
  }
  return copy;
}

function pushRow(rows, seen, row) {
  const game = clean(row.game, 80);
  const name = clean(row.name, 80);
  if (!game || !name) return;
  const key = keyOf(game, name);
  if (seen.has(key)) return;
  seen.add(key);
  rows.push(copyPublicRow({ ...row, game, name }));
}

function collectArkRows(registry, env) {
  const rows = [];
  // NEXUS_ARK_ENABLED=false (ARK paused) keeps ARK off the public lists too.
  if (!arkEnabled(env)) return rows;
  if (!registry || typeof registry.list !== 'function') return rows;
  const forbidden = arkForbiddenHosts(registry);
  for (const server of registry.list({ includeDisabled: false })) {
    // Display the server's registry name (same label Ascended's ARK panel uses);
    // fall back to the map name only when no name is set.
    const name = clean(server.name || server.mapName, 80);
    const prefix = clean(server.envPrefix, 64);
    const configuredJoin = safePublicText(env[`${prefix}_PUBLIC_JOIN`] || env[`${prefix}_JOIN`] || '', forbidden);
    const joins = configuredJoin ? [configuredJoin] : (name ? [`In-game server list: ${name}`] : []);
    const checked = Boolean(clean(server.runtime?.lastCheckedAt, 40));
    rows.push({
      id: `ark:${server.id}`,
      game: 'ARK: Survival Ascended',
      name,
      kind: 'ark',
      joins,
      status: checked ? server.runtime?.state : '',
      players: checked ? playersLabel(server.runtime?.playerCount) : ''
    });
  }
  return rows;
}

// Nexus Craft runs in its own service with its own volume, so Sentinal usually
// cannot see the Craft status panel. NEXUS_CRAFT_PUBLIC_JOIN ("host:port", Java)
// lists the official server anyway; NEXUS_CRAFT_PUBLIC_NAME overrides the label.
// NEXUS_CRAFT_PUBLIC_PACK / NEXUS_CRAFT_PUBLIC_PACK_VERSION name the modpack it runs
// (optional; the live status ping fills them in when the server advertises a pack).
// NEXUS_MINECRAFT_PUBLIC_SERVERS is an optional JSON array of additional public
// Minecraft servers. Entries group under the Nexus Craft row unless group is
// set to something other than "nexus-craft". A host-less entry names the
// existing NEXUS_CRAFT_PUBLIC_JOIN line. bedrockJoin, when set, is the Bedrock
// join text (a URL is fine) and is not used for the status ping. Invalid JSON
// is logged and ignored. When the env var is unset, the single join row is unchanged.
function envCraftPack(env = {}) {
  return {
    pack: safePublicText(clean(env.NEXUS_CRAFT_PUBLIC_PACK, 80)),
    packVersion: safePublicText(clean(env.NEXUS_CRAFT_PUBLIC_PACK_VERSION, 40))
  };
}

function envCraftRow(env = {}) {
  const raw = clean(env.NEXUS_CRAFT_PUBLIC_JOIN, 300).replace(/^java\s+/i, '');
  const split = raw.lastIndexOf(':');
  if (split < 1) return null;
  const join = joinValue(raw.slice(0, split), raw.slice(split + 1));
  if (!join || !safePublicText(join)) return null;
  return {
    id: 'minecraft:env',
    game: 'Minecraft',
    name: clean(env.NEXUS_CRAFT_PUBLIC_NAME, 80) || 'Nexus Craft',
    kind: 'java',
    joins: [`Java ${join}`],
    ...envCraftPack(env)
  };
}

function minecraftEnvSlug(name) {
  const slug = clean(name, 80).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
  return slug || 'server';
}

function minecraftEnvId(name, used) {
  const slug = minecraftEnvSlug(name);
  let id = `minecraft:env:${slug}`;
  let suffix = 2;
  while (used.has(id)) {
    id = `minecraft:env:${slug}-${suffix}`;
    suffix += 1;
  }
  used.add(id);
  return id;
}

function joinAddress(join) {
  return clean(join, 200).replace(/^(Java|Bedrock)\s+/i, '').toLowerCase();
}

function rowAddresses(row) {
  return (row?.joins || []).map(joinAddress).filter(Boolean);
}

function addressesOverlap(left, right) {
  const known = new Set(rowAddresses(left));
  return rowAddresses(right).some((address) => known.has(address));
}

function integerPort(value) {
  const port = Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 0;
}

function minecraftPublicGroup(entry) {
  if (!Object.prototype.hasOwnProperty.call(entry, 'group') || entry.group === undefined || entry.group === null) return 'nexus-craft';
  if (typeof entry.group !== 'string') return 'nexus-craft';
  return clean(entry.group, 40).toLowerCase() === 'nexus-craft' ? 'nexus-craft' : '';
}

function customBedrockJoin(value) {
  if (typeof value !== 'string') return '';
  const text = clean(value, 200)
    .replace(/^bedrock\s+/i, '')
    .replace(/@(?=everyone|here)/gi, '\uff20')
    .replace(/<@/g, '<\uff20')
    .replace(/<#/g, '<\uff03');
  if (!text || !safePublicText(text)) return '';
  return `Bedrock ${text}`;
}

function withBedrockJoin(joins, bedrockJoin) {
  const custom = customBedrockJoin(bedrockJoin);
  if (!custom) return joins;
  return [...joins.filter((join) => !join.startsWith('Bedrock ')), custom].slice(0, 4);
}

function probeFromJoins(kind, joins) {
  const list = Array.isArray(joins) ? joins : [];
  const java = list.find((join) => join.startsWith('Java '));
  const bedrock = list.find((join) => join.startsWith('Bedrock '));
  const chosen = kind === 'bedrock' ? bedrock : (java || bedrock);
  if (!chosen) return {};
  const address = chosen.replace(/^(Java|Bedrock)\s+/, '');
  if (address.includes('://')) return {};
  const split = address.lastIndexOf(':');
  if (split < 1) return {};
  const host = address.slice(0, split);
  const port = Number(address.slice(split + 1));
  if (!host || host.includes('/') || !Number.isInteger(port) || port < 1 || port > 65535) return {};
  return { probeHost: host, probePort: port, probeKind: kind === 'bedrock' ? 'bedrock' : 'java' };
}

function craftSubLabel(craft, parentName, overrideName) {
  const override = clean(overrideName, 80);
  if (override) return override;
  const pack = clean(craft.pack, 80);
  if (pack) return pack;
  const own = clean(craft.name, 80);
  if (own && own.toLowerCase() !== clean(parentName, 80).toLowerCase()) return own;
  return 'Minecraft';
}

function nexusCraftTitle(craft, env) {
  if (craft && craft.id === 'minecraft:env' && clean(craft.name, 80)) return clean(craft.name, 80);
  return clean(env.NEXUS_CRAFT_PUBLIC_NAME, 80) || 'Nexus Craft';
}

function parseMinecraftPublicServers(raw) {
  if (typeof raw !== 'string') {
    if (raw === undefined || raw === null) return [];
    console.warn('[Nexus Sentinal] NEXUS_MINECRAFT_PUBLIC_SERVERS must be a JSON array and was ignored.');
    return [];
  }
  const text = raw.trim();
  if (!text) return [];
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const message = String(error?.message || error).replace(/[\r\n]+/g, ' ').slice(0, 200);
    console.warn(`[Nexus Sentinal] NEXUS_MINECRAFT_PUBLIC_SERVERS is invalid JSON and was ignored: ${message}`);
    return [];
  }
  if (!Array.isArray(parsed)) {
    console.warn('[Nexus Sentinal] NEXUS_MINECRAFT_PUBLIC_SERVERS must be a JSON array and was ignored.');
    return [];
  }
  return parsed;
}

function minecraftPublicEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  if (typeof entry.name !== 'string') return null;
  const name = clean(entry.name, 80);
  if (!name) return null;
  const group = minecraftPublicGroup(entry);
  const requested = typeof entry.kind === 'string' ? clean(entry.kind, 40).toLowerCase() : '';
  const kind = requested || 'java';
  const host = typeof entry.host === 'string' || typeof entry.host === 'number' ? entry.host : '';
  const named = minecraftJoins({
    kind,
    host,
    javaPort: entry.javaPort,
    bedrockPort: entry.bedrockPort
  });
  const bedrockText = customBedrockJoin(entry.bedrockJoin);
  const joins = withBedrockJoin(named.joins.filter((join) => safePublicText(join)), entry.bedrockJoin);
  const mcVersion = typeof entry.mcVersion === 'string' ? safePublicText(clean(entry.mcVersion, 40)) : '';
  const probeHost = clean(host, 255);
  const javaPort = integerPort(entry.javaPort);
  const bedrockPort = integerPort(entry.bedrockPort);
  let probe = {};
  if (probeHost && javaPort && (named.kind !== 'bedrock' || bedrockText)) probe = { probeHost, probePort: javaPort, probeKind: 'java' };
  else if (probeHost && named.kind === 'bedrock' && bedrockPort) probe = { probeHost, probePort: bedrockPort, probeKind: 'bedrock' };
  if (!joins.length) {
    if (group !== 'nexus-craft') return null;
    return { game: 'Minecraft', name, kind: 'java', joins: [], group, labelOnly: true, mcVersion };
  }
  return {
    game: 'Minecraft',
    name,
    kind: named.kind,
    joins,
    group,
    labelOnly: false,
    mcVersion,
    ...probe
  };
}

function envMinecraftPublicRows(env = {}) {
  let entries = [];
  try {
    entries = parseMinecraftPublicServers(env.NEXUS_MINECRAFT_PUBLIC_SERVERS);
  } catch (error) {
    const message = String(error?.message || error).replace(/[\r\n]+/g, ' ').slice(0, 200);
    console.warn(`[Nexus Sentinal] NEXUS_MINECRAFT_PUBLIC_SERVERS was ignored: ${message}`);
    return [];
  }
  const rows = [];
  for (const entry of entries) {
    try {
      const row = minecraftPublicEntry(entry);
      if (row) rows.push(row);
    } catch (error) {
      const message = String(error?.message || error).replace(/[\r\n]+/g, ' ').slice(0, 200);
      console.warn(`[Nexus Sentinal] NEXUS_MINECRAFT_PUBLIC_SERVERS entry was ignored: ${message}`);
    }
  }
  return rows;
}

function foldNexusCraftGroup(rows, grouped, env) {
  const members = grouped.filter((entry) => entry && entry.group === 'nexus-craft');
  if (!members.length) return;
  const index = rows.findIndex((row) => row.id === 'minecraft:env' || row.id === 'minecraft:panel');
  const craft = index >= 0 ? rows[index] : null;
  const title = nexusCraftTitle(craft, env);
  const labelOnly = members.find((entry) => entry.labelOnly);
  const children = [];
  const usedIds = new Set(rows.map((row) => clean(row.id, 80)).filter(Boolean));
  if (craft && rowAddresses(craft).length) {
    const child = {
      id: 'minecraft:env:join',
      game: 'Minecraft',
      name: craftSubLabel(craft, title, labelOnly ? labelOnly.name : ''),
      kind: craft.kind === 'bedrock' || craft.kind === 'geyser' ? craft.kind : 'java',
      joins: craft.joins,
      pack: craft.pack,
      packVersion: craft.packVersion,
      mcVersion: labelOnly ? labelOnly.mcVersion : '',
      ...probeFromJoins(craft.kind, craft.joins)
    };
    children.push(child);
    usedIds.add(child.id);
  }
  const names = new Set(children.map((child) => clean(child.name, 80).toLowerCase()));
  const addresses = new Set(children.flatMap((child) => rowAddresses(child)));
  for (const extra of members) {
    if (extra.labelOnly) continue;
    if (craft && addressesOverlap(craft, extra)) continue;
    const nameKey = clean(extra.name, 80).toLowerCase();
    const extraAddresses = rowAddresses(extra);
    if (!nameKey || names.has(nameKey) || extraAddresses.some((address) => addresses.has(address))) continue;
    names.add(nameKey);
    for (const address of extraAddresses) addresses.add(address);
    children.push({
      id: minecraftEnvId(extra.name, usedIds),
      game: 'Minecraft',
      name: extra.name,
      kind: extra.kind,
      joins: extra.joins,
      mcVersion: extra.mcVersion,
      probeHost: extra.probeHost,
      probePort: extra.probePort,
      probeKind: extra.probeKind
    });
  }
  if (!children.length) return;
  const parent = {
    id: craft?.id || 'minecraft:env',
    game: 'Minecraft',
    name: title,
    kind: 'group',
    joins: [],
    servers: children
  };
  if (index >= 0) rows.splice(index, 1, parent);
  else rows.push(parent);
}

function appendEnvMinecraftRows(rows, env) {
  const entries = envMinecraftPublicRows(env);
  const names = new Set();
  const addresses = new Set();
  const usedIds = new Set();
  for (const row of rows) {
    const id = clean(row.id, 80);
    if (id) usedIds.add(id);
    if (clean(row.game, 80).toLowerCase() !== 'minecraft') continue;
    const name = clean(row.name, 80).toLowerCase();
    if (name) names.add(name);
    for (const address of rowAddresses(row)) addresses.add(address);
  }
  for (const extra of entries) {
    if (extra.group === 'nexus-craft') continue;
    const name = clean(extra.name, 80).toLowerCase();
    if (!name || names.has(name)) continue;
    const extraAddresses = rowAddresses(extra);
    if (extraAddresses.some((address) => addresses.has(address))) continue;
    names.add(name);
    for (const address of extraAddresses) addresses.add(address);
    rows.push({ ...extra, id: minecraftEnvId(extra.name, usedIds) });
  }
  foldNexusCraftGroup(rows, entries, env);
}

// NEXUS_CRAFT_RETIRED_PANEL_HOSTS (comma list of hostnames) hides a saved Craft
// status panel whose host was shut down, so the public list stops showing it
// without touching the saved Craft state.
function retiredPanelHosts(env = {}) {
  return new Set(clean(env.NEXUS_CRAFT_RETIRED_PANEL_HOSTS, 600).toLowerCase().split(',').map((item) => item.trim()).filter(Boolean));
}

function visibleStatusPanel(store, env = {}) {
  const panel = store && typeof store.getStatusPanel === 'function' ? store.getStatusPanel() : null;
  if (!panel?.host) return panel;
  return retiredPanelHosts(env).has(clean(panel.host, 255).toLowerCase()) ? null : panel;
}

function collectCraftRows(store, env = {}) {
  const rows = [];
  const panel = visibleStatusPanel(store, env);
  if (!panel?.host) {
    const fallback = envCraftRow(env);
    if (fallback) rows.push(fallback);
  }
  if (!store || typeof store.getStatusPanel !== 'function') {
    appendEnvMinecraftRows(rows, env);
    return rows;
  }
  if (panel?.host) {
    const named = minecraftJoins(panel);
    rows.push({
      id: 'minecraft:panel',
      game: 'Minecraft',
      name: clean(panel.host, 80),
      kind: named.kind,
      joins: named.joins,
      ...envCraftPack(env)
    });
  }
  const listings = typeof store.listListings === 'function' ? store.listListings() : [];
  for (const listing of listings) {
    if (!listing || listing.status === 'closed') continue;
    rows.push({
      id: `realm:${listing.id}`,
      game: 'Minecraft',
      name: listing.name,
      kind: 'realm',
      description: safePublicText(listing.description),
      joins: []
    });
  }
  appendEnvMinecraftRows(rows, env);
  return rows;
}

function collectHostedRows(store) {
  const rows = [];
  if (!store || typeof store.list !== 'function') return rows;
  for (const server of store.list({ includePrivate: false, includeUnlisted: false })) {
    if (server.public === false || server.listingState === 'hidden' || server.listingState === 'suspended') continue;
    const join = safePublicText(publicJoinInfo(server));
    rows.push({
      id: `hosted:${server.id}`,
      game: server.game || server.gameName,
      name: server.name,
      kind: server.serverType || 'hosted',
      joins: join ? [join] : [],
      description: safePublicText(server.description),
      status: server.trackingState,
      players: playersLabel(server.playerCount, server.playerMax)
    });
  }
  return rows;
}

function collectConfiguredRows(runtime) {
  const rows = [];
  if (!runtime?.config) return rows;
  for (const server of configuredTrackedServers(runtime)) {
    rows.push({
      id: `config:${server.id}`,
      game: server.game,
      name: server.name,
      kind: 'configured',
      joins: [],
      status: server.trackingState
    });
  }
  return rows;
}

function collectPublicServers(options = {}) {
  const env = options.env || process.env;
  const seen = new Set();
  const rows = [];
  const sources = [
    ...collectCraftRows(craftStoreFor(env, options.craftStore), env),
    ...collectArkRows(options.arkRegistry || new ArkClusterRegistry(), env),
    ...collectHostedRows(options.hostedStore || new HostedServerStore()),
    ...collectConfiguredRows(options.runtime || null)
  ];
  for (const row of sources) pushRow(rows, seen, row);
  rows.sort((left, right) => left.game.localeCompare(right.game) || left.name.localeCompare(right.name));
  return rows;
}

module.exports = {
  collectPublicServers,
  minecraftJoins,
  safePublicText,
  statusLabel
};
