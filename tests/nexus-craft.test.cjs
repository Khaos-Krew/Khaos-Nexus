'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { PermissionFlagsBits } = require('discord.js');
const { SourceRcon } = require('../src/backend/transports/source-rcon.cjs');
const { decideCategory, realmDecisionAllowed } = require('../src/craft/access.cjs');
const { handleCraftInteraction } = require('../src/craft/bot.cjs');
const { startNexusCraft } = require('../src/craft/boot.cjs');
const { craftHelpText } = require('../src/craft/help.cjs');
const {
  decodeRconPackets,
  encodeRconPacket,
  parseBedrockPong,
  parseJavaStatusPacket,
  redactSecret
} = require('../src/craft/protocol.cjs');
const { CraftStore } = require('../src/craft/store.cjs');

const root = path.resolve(__dirname, '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');
const OWNER = '1516602943670059101';
const APPLICANT = '1516640233389822042';
const STRANGER = '1541540940471210128';
const CATEGORY = '1516602943670059108';

function writeVarInt(value) {
  const bytes = [];
  let num = value >>> 0;
  do {
    let next = num & 0x7f;
    num >>>= 7;
    if (num !== 0) next |= 0x80;
    bytes.push(next);
  } while (num !== 0);
  return Buffer.from(bytes);
}

function javaStatusPacket(json) {
  const body = Buffer.from(json, 'utf8');
  const payload = Buffer.concat([Buffer.from([0x00]), writeVarInt(body.length), body]);
  return Buffer.concat([writeVarInt(payload.length), payload]);
}

function bedrockPong(text) {
  const body = Buffer.from(text, 'utf8');
  const magic = Buffer.from('00ffff00fefefefefdfdfdfd12345678', 'hex');
  const packet = Buffer.alloc(35 + body.length);
  packet.writeUInt8(0x1c, 0);
  packet.writeBigInt64BE(5n, 1);
  packet.writeBigInt64BE(9n, 9);
  magic.copy(packet, 17);
  packet.writeUInt16BE(body.length, 33);
  body.copy(packet, 35);
  return packet;
}

function button(customId, userId, extra = {}) {
  const replies = [];
  const updates = [];
  const interaction = {
    customId,
    user: { id: userId },
    guildId: '100000000000000001',
    channelId: '100000000000000002',
    deferred: false,
    replied: false,
    isChatInputCommand: () => false,
    isButton: () => true,
    isModalSubmit: () => false,
    reply: async (payload) => {
      replies.push(payload);
      interaction.replied = true;
    },
    update: async (payload) => {
      updates.push(payload);
      interaction.replied = true;
    },
    followUp: async (payload) => {
      replies.push(payload);
    },
    replies,
    updates,
    ...extra
  };
  return interaction;
}

function contentOf(payload) {
  return String(payload?.content || '');
}

test('RCON packet encode and decode round-trip a Source packet', () => {
  const known = Buffer.from([
    0x0b, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x00, 0x00,
    0x03, 0x00, 0x00, 0x00,
    0x78, 0x00, 0x00
  ]);
  assert.deepEqual(encodeRconPacket(1, 3, 'x'), known);
  const decoded = decodeRconPackets(known);
  assert.equal(decoded.packets.length, 1);
  assert.equal(decoded.packets[0].requestId, 1);
  assert.equal(decoded.packets[0].type, 3);
  assert.equal(decoded.packets[0].body, 'x');
  assert.equal(decoded.remaining.length, 0);

  const encoded = encodeRconPacket(10, 2, 'list');
  const partial = decodeRconPackets(encoded.subarray(0, 4));
  assert.equal(partial.packets.length, 0);
  const rest = decodeRconPackets(Buffer.concat([partial.remaining, encoded.subarray(4)]));
  assert.equal(rest.packets[0].requestId, 10);
  assert.equal(rest.packets[0].type, 2);
  assert.equal(rest.packets[0].body, 'list');

  const failure = Buffer.alloc(14);
  failure.writeInt32LE(10, 0);
  failure.writeInt32LE(-1, 4);
  failure.writeInt32LE(2, 8);
  assert.equal(decodeRconPackets(failure).packets[0].requestId, -1);
  assert.equal(redactSecret('auth failed correct-horse-battery', 'correct-horse-battery'), 'auth failed [redacted]');
});

test('Java status packet parse reads MOTD, version, and player counts', () => {
  const simple = parseJavaStatusPacket(javaStatusPacket(
    '{"description":"§aHi","players":{"max":4,"online":1},"version":{"name":"1.21.1","protocol":767}}'
  ));
  assert.equal(simple.motd, 'Hi');
  assert.equal(simple.version, '1.21.1');
  assert.equal(simple.protocol, 767);
  assert.equal(simple.online, 1);
  assert.equal(simple.max, 4);

  const component = parseJavaStatusPacket(javaStatusPacket(
    '{"description":{"text":"Khaos","extra":[{"text":" Craft"}]},"players":{"online":0,"max":20},"version":{"name":"Paper","protocol":1}}'
  ));
  assert.equal(component.motd, 'Khaos Craft');
  assert.equal(component.version, 'Paper');
  assert.equal(component.online, 0);
  assert.equal(component.max, 20);
  assert.throws(() => parseJavaStatusPacket(Buffer.from([0x01])), /Incomplete Java status packet/);
});

test('Java status packet parse reads NeoForge and an advertised modpack', () => {
  const neo = parseJavaStatusPacket(javaStatusPacket(
    '{"isModded":true,"betterStatus":{"name":"ATM10: Aeronautics","version":"0.7.1"},"description":"A Minecraft Server","players":{"max":20,"online":0},"version":{"name":"1.21.1","protocol":767}}'
  ));
  assert.equal(neo.loader, 'NeoForge');
  assert.deepEqual(neo.pack, { name: 'ATM10: Aeronautics', version: '0.7.1' });
  const forge = parseJavaStatusPacket(javaStatusPacket('{"forgeData":{"mods":[]},"version":{"name":"1.20.1","protocol":763}}'));
  assert.equal(forge.loader, 'Forge');
  assert.equal(forge.pack, null);
  const vanilla = parseJavaStatusPacket(javaStatusPacket('{"betterStatus":{"version":"1"},"version":{"name":"1.21.1","protocol":767}}'));
  assert.equal(vanilla.loader, '');
  assert.equal(vanilla.pack, null);
});

test('Bedrock pong parse reads the semicolon MOTD fields', () => {
  const text = 'MCPE;Khaos Realm;800;1.21.50;4;10;12345;Survival line;Survival;1;19132;19133;';
  const parsed = parseBedrockPong(bedrockPong(text));
  assert.equal(parsed.edition, 'MCPE');
  assert.equal(parsed.motd, 'Khaos Realm');
  assert.equal(parsed.protocol, '800');
  assert.equal(parsed.version, '1.21.50');
  assert.equal(parsed.online, 4);
  assert.equal(parsed.max, 10);
  assert.equal(parsed.motd2, 'Survival line');
  assert.equal(parsed.gamemode, 'Survival');

  const broken = bedrockPong(text);
  broken[17] = 0x11;
  assert.throws(() => parseBedrockPong(broken), /Invalid Bedrock pong/);
});

test('RCON settings come from the Discord store and the password is not echoed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-craft-'));
  const previous = {
    NEXUS_CRAFT_RCON_HOST: process.env.NEXUS_CRAFT_RCON_HOST,
    NEXUS_CRAFT_RCON_PORT: process.env.NEXUS_CRAFT_RCON_PORT,
    NEXUS_CRAFT_RCON_PASSWORD: process.env.NEXUS_CRAFT_RCON_PASSWORD,
    MINECRAFT_RCON_PASSWORD: process.env.MINECRAFT_RCON_PASSWORD
  };
  process.env.NEXUS_CRAFT_RCON_HOST = 'env-host.example';
  process.env.NEXUS_CRAFT_RCON_PORT = '25575';
  process.env.NEXUS_CRAFT_RCON_PASSWORD = 'env-secret-should-not-load';
  process.env.MINECRAFT_RCON_PASSWORD = 'env-secret-should-not-load';
  try {
    const store = new CraftStore(dir, {});
    assert.equal(store.getServer('default'), null);
    const password = 'correct-horse-battery';
    const saved = store.saveServer({ name: 'survival', host: 'play.example', port: 25575, password, actorId: OWNER });
    assert.equal(saved.password, 'configured');
    assert.equal(saved.host, 'play.example');
    assert.equal(JSON.stringify(saved).includes(password), false);
    const loaded = store.getServer('survival');
    assert.equal(loaded.password, password);
    assert.equal(loaded.host, 'play.example');
    assert.equal(loaded.source, 'discord-store');
    const file = fs.readFileSync(store.rconFile, 'utf8');
    assert.equal(file.includes(password), false);
    assert.equal(file.includes('env-secret-should-not-load'), false);
    assert.equal(store.clearServer('survival'), true);
    assert.equal(store.getServer('survival'), null);
    const sources = ['store.cjs', 'query.cjs', 'bot.cjs', 'boot.cjs', 'access.cjs', 'embeds.cjs']
      .map((name) => read(`src/craft/${name}`))
      .join('\n');
    assert.doesNotMatch(sources, /RCON_PASSWORD|RCON_HOST|RCON_PORT|MINECRAFT_RCON/);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('RCON client times out instead of hanging', async () => {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.resume();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const client = new SourceRcon({ host: '127.0.0.1', port, password: 'secret-pass', timeoutMs: 1000 });
    const started = Date.now();
    let message = '';
    try {
      await client.execute('list');
    } catch (error) {
      message = error.message;
    }
    assert.match(message, /timed out/i);
    assert.equal(message.includes('secret-pass'), false);
    assert.ok(Date.now() - started < 3000);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Realm approve and deny are limited to the listing owner or staff', async () => {
  assert.equal(realmDecisionAllowed({ actorId: OWNER, listingOwnerId: OWNER, staff: false }), true);
  assert.equal(realmDecisionAllowed({ actorId: STRANGER, listingOwnerId: OWNER, staff: true }), true);
  assert.equal(realmDecisionAllowed({ actorId: APPLICANT, listingOwnerId: OWNER, staff: false }), false);
  assert.equal(realmDecisionAllowed({ actorId: '', listingOwnerId: OWNER, staff: true }), false);
  assert.equal(realmDecisionAllowed({ actorId: STRANGER, listingOwnerId: '', staff: true }), false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-craft-realm-'));
  try {
    const store = new CraftStore(dir, {});
    const listing = store.createListing({
      ownerId: OWNER,
      name: 'Khaos Realm',
      edition: 'java',
      description: 'Be kind',
      slots: 2
    });
    const application = store.addApplication({
      listingId: listing.id,
      applicantId: APPLICANT,
      gamertag: 'Steve',
      note: 'evening'
    });
    const context = {
      env: { NEXUS_CRAFT_DISCORD_CATEGORY_ID: CATEGORY },
      store,
      config: { discord: {} },
      client: { users: { fetch: async () => ({ send: async () => {} }) } }
    };
    const stranger = button(`craft:realm:approve:${application.id}`, STRANGER);
    await handleCraftInteraction(stranger, context);
    assert.match(contentOf(stranger.replies[0]), /Only the Realm owner or Nexus staff/);
    assert.equal(stranger.updates.length, 0);
    assert.equal(store.getApplication(application.id).status, 'pending');

    const applicant = button(`craft:realm:deny:${application.id}`, APPLICANT);
    await handleCraftInteraction(applicant, context);
    assert.equal(store.getApplication(application.id).status, 'pending');

    const owner = button(`craft:realm:approve:${application.id}`, OWNER);
    await handleCraftInteraction(owner, context);
    assert.equal(store.getApplication(application.id).status, 'approved');
    assert.equal(owner.updates[0].components[0].components[0].disabled, true);
    assert.equal(owner.updates[0].components[0].components[1].disabled, true);
    assert.match(contentOf(owner.replies.at(-1)), /still adds them inside Minecraft/);

    const again = button(`craft:realm:deny:${application.id}`, OWNER);
    await handleCraftInteraction(again, context);
    assert.match(contentOf(again.replies[0]), /already decided/);
    assert.equal(store.getApplication(application.id).status, 'approved');

    const second = store.addApplication({
      listingId: listing.id,
      applicantId: STRANGER,
      gamertag: 'Alex',
      note: ''
    });
    const staff = button(`craft:realm:deny:${second.id}`, '1541540961937526916', {
      memberPermissions: { has: (bit) => bit === PermissionFlagsBits.Administrator }
    });
    await handleCraftInteraction(staff, context);
    assert.equal(store.getApplication(second.id).status, 'denied');
    assert.equal(staff.updates.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('category gate says not configured until the category id is set', async () => {
  const unset = decideCategory({}, CATEGORY);
  assert.equal(unset.allow, false);
  assert.match(unset.message, /not configured/);
  assert.match(unset.message, /NEXUS_CRAFT_DISCORD_CATEGORY_ID/);
  const blank = decideCategory({ NEXUS_CRAFT_DISCORD_CATEGORY_ID: '   ' }, CATEGORY);
  assert.equal(blank.code, 'unset');
  const invalid = decideCategory({ NEXUS_CRAFT_DISCORD_CATEGORY_ID: 'nope' }, CATEGORY);
  assert.equal(invalid.allow, false);
  assert.match(invalid.message, /not configured/);
  const outside = decideCategory({ NEXUS_CRAFT_DISCORD_CATEGORY_ID: CATEGORY }, STRANGER);
  assert.equal(outside.allow, false);
  assert.match(outside.message, /Discord category/);
  const inside = decideCategory({ NEXUS_CRAFT_DISCORD_CATEGORY_ID: CATEGORY }, CATEGORY);
  assert.equal(inside.allow, true);

  // A comma/space separated list lets /mc work in a consolidated GAMES category.
  const GAMES = '1579965297606139974';
  const listEnv = { NEXUS_CRAFT_DISCORD_CATEGORY_ID: `${GAMES}, ${CATEGORY}` };
  assert.equal(decideCategory(listEnv, GAMES).allow, true);
  assert.equal(decideCategory(listEnv, CATEGORY).allow, true);
  assert.equal(decideCategory(listEnv, STRANGER).allow, false);
  assert.equal(decideCategory({ NEXUS_CRAFT_DISCORD_CATEGORY_ID: `${GAMES},nope` }, GAMES).code, 'invalid');
  assert.equal(decideCategory({ NEXUS_CRAFT_DISCORD_CATEGORY_ID: GAMES }, GAMES).allow, true);

  const replies = [];
  const interaction = {
    guildId: '100000000000000001',
    channel: { parentId: CATEGORY, type: 0 },
    commandName: 'craft',
    replied: false,
    deferred: false,
    isChatInputCommand: () => true,
    isButton: () => false,
    isModalSubmit: () => false,
    options: { getSubcommand: () => 'help', getSubcommandGroup: () => null },
    reply: async (payload) => replies.push(payload)
  };
  await handleCraftInteraction(interaction, { env: {}, store: {}, config: {} });
  assert.match(String(replies[0]?.content || ''), /not configured/);
  assert.match(String(replies[0]?.content || ''), /NEXUS_CRAFT_DISCORD_CATEGORY_ID/);
});

test('category gate allows staff, Manage Guild, and allowlisted channels outside the category', () => {
  const env = { NEXUS_CRAFT_DISCORD_CATEGORY_ID: CATEGORY };
  const adminChannel = '1541584820403179660';
  const outsideCat = '2000000000000000002';
  const member = { user: { id: STRANGER }, memberPermissions: { has: () => false } };
  const blocked = decideCategory(env, outsideCat, { channelId: adminChannel, interaction: member, config: { discord: {} } });
  assert.equal(blocked.allow, false);
  assert.equal(blocked.code, 'outside');
  assert.match(blocked.message, /Discord category/);

  const allowlisted = decideCategory(
    { ...env, SENTINAL_CRAFT_ALLOWED_CHANNEL_IDS: ` ${adminChannel}, 123 ` },
    outsideCat,
    { channelId: adminChannel, interaction: member, config: { discord: {} } }
  );
  assert.equal(allowlisted.allow, true);
  assert.equal(allowlisted.code, 'allowlist');

  const manage = decideCategory(env, outsideCat, {
    channelId: '3000000000000000003',
    interaction: {
      user: { id: STRANGER },
      memberPermissions: { has: (bit) => bit === PermissionFlagsBits.ManageGuild }
    },
    config: { discord: {} }
  });
  assert.equal(manage.allow, true);
  assert.equal(manage.code, 'staff');

  const operatorRole = '1550000000000000001';
  const operator = decideCategory(env, outsideCat, {
    channelId: '3000000000000000003',
    interaction: {
      user: { id: STRANGER },
      memberPermissions: { has: () => false },
      member: { roles: [{ id: operatorRole }] }
    },
    config: { discord: { operatorRoleIds: [operatorRole] } }
  });
  assert.equal(operator.allow, true);
  assert.equal(operator.code, 'staff');

  const admin = decideCategory(env, outsideCat, {
    interaction: {
      user: { id: STRANGER },
      memberPermissions: { has: (bit) => bit === PermissionFlagsBits.Administrator }
    },
    config: { discord: {} }
  });
  assert.equal(admin.allow, true);
  assert.equal(admin.code, 'staff');

  const stillUnset = decideCategory({}, outsideCat, {
    interaction: {
      user: { id: STRANGER },
      memberPermissions: { has: (bit) => bit === PermissionFlagsBits.Administrator }
    },
    config: { discord: {} }
  });
  assert.equal(stillUnset.allow, false);
  assert.equal(stillUnset.code, 'unset');
});

test('mcrcon stays staff-only even in an allowlisted channel outside the category', async () => {
  const adminChannel = '1541584820403179660';
  const replies = [];
  const interaction = {
    guildId: '1016059608789434408',
    channelId: adminChannel,
    channel: { parentId: '2000000000000000002', type: 0 },
    commandName: 'mcrcon',
    user: { id: STRANGER },
    memberPermissions: { has: () => false },
    replied: false,
    deferred: false,
    isChatInputCommand: () => true,
    isAutocomplete: () => false,
    isButton: () => false,
    isModalSubmit: () => false,
    options: {
      getSubcommand: () => 'status',
      getSubcommandGroup: () => null,
      getString: () => 'skyblock'
    },
    reply: async (payload) => {
      replies.push(payload);
      interaction.replied = true;
    }
  };
  await handleCraftInteraction(interaction, {
    env: { NEXUS_CRAFT_DISCORD_CATEGORY_ID: CATEGORY, SENTINAL_CRAFT_ALLOWED_CHANNEL_IDS: adminChannel },
    store: {},
    config: { discord: {} }
  });
  assert.match(String(replies[0]?.content || ''), /Only Nexus staff/);
});

test('help text covers setup and the edition matrix', () => {
  const help = craftHelpText();
  assert.ok(help.length <= 1900);
  assert.match(help, /\/craft help/);
  assert.match(help, /\/mcrcon setup/);
  assert.match(help, /NEXUS_CRAFT_DISCORD_CATEGORY_ID/);
  assert.match(help, /not configured/);
  assert.match(help, /Geyser/);
  assert.match(help, /no official Realms API/);
  assert.match(help, /Bedrock dedicated server: status ping only/);
  assert.match(help, /Java dedicated server: status ping and full RCON/);
});

test('minecraft economy loops start behind the flags without waiting for Discord', async () => {
  const play = Symbol.for('khaos.nexus.craft.mc.playtime');
  const delivery = Symbol.for('khaos.nexus.craft.mc.delivery');
  const sweep = Symbol.for('khaos.nexus.craft.mc.refund-sweep');
  delete globalThis[play];
  delete globalThis[delivery];
  delete globalThis[sweep];
  const env = {
    NEXUS_ECONOMY_URL: 'http://127.0.0.1:9',
    NEXUS_ECONOMY_CRAFT_TOKEN: 'craft-token-for-loops',
    MC_POINTS_ENABLED: 'true',
    MC_PLAYTIME_NP_ENABLED: 'true',
    MC_SHOP_ENABLED: 'true',
    MC_SHOP_DELIVERY_ENABLED: 'true',
    MC_PLAYTIME_DRY_RUN: 'false'
  };
  const started = await startNexusCraft({ env, port: 0, store: { getServer() { return null; } }, log: () => {} });
  try {
    assert.equal(started.idle, true);
    assert.equal(started.mcLoops.started, true);
    assert.equal(globalThis[play], true);
    assert.equal(globalThis[delivery], true);
    assert.equal(globalThis[sweep], true);
  } finally {
    for (const timer of started.mcLoops.timers || []) clearInterval(timer);
    delete globalThis[play];
    delete globalThis[delivery];
    delete globalThis[sweep];
    await new Promise((resolve) => started.server.close(resolve));
  }
});

test('boots healthy when NEXUS_CRAFT_TOKEN is missing', async () => {
  const lines = [];
  let started;
  try {
    started = await startNexusCraft({ env: {}, port: 0, log: (line) => lines.push(line) });
    assert.equal(started.idle, true);
    assert.equal(started.state.discord, 'idle');
    assert.deepEqual(lines, ['[Nexus Craft] token missing, Discord idle']);
    assert.match(read('src/craft/boot.cjs'), /console\.log\(line\)/);
    assert.match(read('src/railway/craft-service.cjs'), /startNexusCraft\(\)/);
    const address = started.server.address();
    const health = await new Promise((resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${address.port}/health`, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', reject);
    });
    assert.equal(health.status, 200);
    assert.deepEqual(JSON.parse(health.body), {
      ok: true,
      service: 'nexus-craft',
      bot: 'Nexus Craft',
      discord: 'idle'
    });
    const missing = await new Promise((resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${address.port}/other`, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
    });
    assert.equal(missing, 404);
  } finally {
    if (started?.server) await new Promise((resolve) => started.server.close(resolve));
  }
});

test('Craft image stays inside the Minecraft bot', {
  skip: fs.existsSync(path.join(root, 'Dockerfile.craft')) ? false : 'image does not include Dockerfile.craft'
}, () => {
  const dockerfile = read('Dockerfile.craft');
  assert.match(dockerfile, /src\/railway\/craft-service\.cjs/);
  assert.match(dockerfile, /docs\/ops\/NEXUS_CRAFT\.md/);
  assert.doesNotMatch(dockerfile, /RCON_PASSWORD|RCON_PORT|RCON_HOST|NEXUS_CRAFT_TOKEN=/);
});

test('Craft ops note stays with the Minecraft bot', {
  skip: fs.existsSync(path.join(root, 'docs/ops/NEXUS_CRAFT.md')) ? false : 'image does not include docs/ops/NEXUS_CRAFT.md'
}, () => {
  const doc = read('docs/ops/NEXUS_CRAFT.md');
  assert.match(doc, /Dockerfile\.craft/);
  assert.match(doc, /\/health/);
  assert.match(doc, /NEXUS_CRAFT_TOKEN/);
  assert.match(doc, /NEXUS_CRAFT_DISCORD_CATEGORY_ID/);
  assert.match(doc, /NEXUS_CRAFT_REALMS_CHANNEL_ID/);
  assert.match(doc, /src\/craft\/\*\*/);
  assert.match(doc, /src\/shared\/mc-\*\.cjs/);
  assert.match(doc, /src\/economy-worker\/mc-\*\.cjs/);
  assert.match(doc, /does not require `MC_PLAYTIME_NP_ENABLED`/);
  assert.match(doc, /MC_SHOP_DRY_RUN/);
});

test('Craft slash commands stay inside the Minecraft bot', () => {
  const { PermissionFlagsBits } = require('discord.js');
  const { craftCommands } = require('../src/craft/bot.cjs');
  const commands = craftCommands({}).map((command) => command.toJSON());
  assert.deepEqual(commands.map((command) => command.name), ['craft', 'mcrcon', 'mc', 'realm']);
  const hidden = commands.find((command) => command.name === 'mc').options.map((option) => option.name);
  assert.deepEqual(hidden.filter((name) => ['link', 'unlink', 'shop', 'starter', 'mcadmin'].includes(name)), []);
  const shown = craftCommands({
    MC_POINTS_ENABLED: 'true',
    MC_SHOP_ENABLED: 'true',
    MC_STARTER_KIT_ENABLED: 'true'
  }).map((command) => command.toJSON());
  assert.deepEqual(shown.map((command) => command.name), ['craft', 'mcrcon', 'mc', 'mcadmin', 'realm']);
  const member = shown.find((command) => command.name === 'mc').options.map((option) => option.name);
  assert.deepEqual(member.filter((name) => ['link', 'unlink', 'shop', 'starter'].includes(name)), ['link', 'unlink', 'shop', 'starter']);
  const mcadmin = shown.find((command) => command.name === 'mcadmin');
  assert.equal(mcadmin.default_member_permissions, String(PermissionFlagsBits.ModerateMembers));
  function walk(option, label) {
    assert.ok(option.description && option.description.length <= 100, label);
    for (const child of option.options || []) walk(child, `${label}.${child.name}`);
  }
  for (const command of commands) walk(command, command.name);
});

test('/mc status host is optional with autocomplete of saved servers', () => {
  const { craftCommands } = require('../src/craft/bot.cjs');
  const commands = craftCommands({}).map((command) => command.toJSON());
  const mc = commands.find((command) => command.name === 'mc');
  const status = mc.options.find((option) => option.name === 'status');
  const host = status.options.find((option) => option.name === 'host');
  assert.equal(host.required, false);
  assert.equal(host.autocomplete, true);
  assert.match(host.description, /All servers|saved/i);
  const panel = mc.options.find((option) => option.name === 'panel');
  const panelHost = panel.options.find((option) => option.name === 'host');
  assert.equal(panelHost.autocomplete, true);
  const mcrcon = commands.find((command) => command.name === 'mcrcon');
  const setup = mcrcon.options.find((option) => option.name === 'setup');
  const server = setup.options.find((option) => option.name === 'server');
  assert.equal(server.autocomplete, true);
});

test('/mc status replies with all saved servers or a typed address', async () => {
  const { handleCraftAutocomplete, handleCraftInteraction } = require('../src/craft/bot.cjs');
  const probes = [];
  const store = {
    getStatusPanel: () => ({
      host: 'play.khaosnexus.com',
      javaPort: 25614,
      bedrockPort: 19132,
      kind: 'geyser',
      rconName: 'skyblock'
    }),
    listPublicStatus: () => [
      { name: 'skyblock', host: 'play.khaosnexus.com', port: 25614 },
      { name: 'atm10', host: '172.240.47.65', port: 25588 }
    ]
  };
  const context = {
    env: { NEXUS_CRAFT_DISCORD_CATEGORY_ID: CATEGORY },
    store,
    config: {},
    probeServerStatus: async (input) => {
      probes.push(input);
      const online = input.host === 'play.khaosnexus.com';
      return {
        kind: input.kind,
        host: input.host,
        javaPort: input.javaPort,
        bedrockPort: input.bedrockPort,
        java: online
          ? { offline: false, version: '1.21.1', online: 2, max: 20, latencyMs: 12, motd: 'Khaos' }
          : { offline: true, error: 'timeout' }
      };
    }
  };

  function chat(sub, { host, autocomplete = false, focused = '' } = {}) {
    const replies = [];
    const choices = [];
    const interaction = {
      commandName: 'mc',
      customId: '',
      user: { id: OWNER },
      guildId: '100000000000000001',
      channelId: '100000000000000002',
      channel: { parentId: CATEGORY, type: 0 },
      deferred: false,
      replied: false,
      options: {
        getSubcommand: () => sub,
        getSubcommandGroup: () => null,
        getString: (name) => (name === 'host' ? host : name === 'edition' ? 'java' : ''),
        getInteger: () => null,
        getBoolean: () => false,
        getFocused: () => ({ name: 'host', value: focused })
      },
      isChatInputCommand: () => !autocomplete,
      isAutocomplete: () => autocomplete,
      isButton: () => false,
      isModalSubmit: () => false,
      deferReply: async () => {
        interaction.deferred = true;
      },
      editReply: async (payload) => {
        replies.push(payload);
      },
      reply: async (payload) => {
        replies.push(payload);
        interaction.replied = true;
      },
      respond: async (payload) => {
        choices.push(...payload);
      },
      replies,
      choices
    };
    return interaction;
  }

  const all = chat('status', { host: '' });
  await handleCraftInteraction(all, context);
  assert.equal(all.deferred, true);
  assert.equal(probes.length, 2);
  const allText = JSON.stringify(all.replies[0]);
  assert.match(allText, /play\.khaosnexus\.com:25614/);
  assert.match(allText, /172\.240\.47\.65:25588/);
  assert.match(allText, /ATM10/);
  assert.match(allText, /Online|2 \/ 20/);

  probes.length = 0;
  const raw = chat('status', { host: 'mc.example.com:25565' });
  await handleCraftInteraction(raw, context);
  assert.deepEqual(probes.map((item) => `${item.host}:${item.javaPort}`), ['mc.example.com:25565']);
  assert.equal(Array.isArray(raw.replies[0].embeds), true);

  const emptyStore = { getStatusPanel: () => null, listPublicStatus: () => [] };
  const empty = chat('status', { host: '' });
  await handleCraftInteraction(empty, { ...context, store: emptyStore });
  assert.match(String(empty.replies[0].content), /No servers are saved/);

  const autocomplete = chat('status', { autocomplete: true, focused: 'play' });
  await handleCraftAutocomplete(autocomplete, context);
  assert.equal(autocomplete.choices.some((choice) => choice.value === 'skyblock'), true);
  assert.equal(autocomplete.choices.some((choice) => choice.value === 'all' || choice.name === 'All servers'), false);
});
