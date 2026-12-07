require('dotenv').config();
const ffmpegPath = require('ffmpeg-static');
if (ffmpegPath) {
  process.env.FFMPEG_PATH = ffmpegPath;
}

const {
  Client,
  Events,
  GatewayIntentBits,
  Partials,
  SlashCommandBuilder,
  REST,
  Routes,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  PermissionFlagsBits,
  ChannelType,
  MessageFlags,
} = require('discord.js');

const {
  joinVoiceChannel,
  createAudioPlayer,
  createAudioResource,
  AudioPlayerStatus,
  VoiceConnectionStatus,
  entersState,
  getVoiceConnection,
} = require('@discordjs/voice');

const discordTTS = require('discord-tts');

const BOT_NAME = 'SCRT-BOT';
const ACCENT_COLOR = 0xdc2626;
const CLIENT_ID = process.env.CLIENT_ID || '1579309532985954384';
// Optional fallback channel ID if WELCOME_CHANNEL_ID isn't set in .env:
const DEFAULT_WELCOME_CHANNEL_ID = '';
const NUMBER_EMOJIS = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣'];

if (!process.env.DISCORD_TOKEN) {
  console.error('Missing DISCORD_TOKEN in .env');
  process.exit(1);
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.DirectMessages,
  ],
  partials: [Partials.Channel],
});

// Per-guild welcome channel override set via /setwelcome: Map<guildId, channelId>
const guildWelcomeChannels = new Map();

function getWelcomeChannelId(guildId) {
  return (
    guildWelcomeChannels.get(guildId) ||
    process.env.WELCOME_CHANNEL_ID ||
    DEFAULT_WELCOME_CHANNEL_ID ||
    null
  );
}

// Track recent /direct recipients so DM replies can be routed to the right guild's mod log:
// Map<userId, { guildId, staffTag, lastSentAt }>
const activeDirectChats = new Map();

// Per-guild TTS queue & player state: Map<guildId, { connection, player, queue, playing }>
const voiceStates = new Map();

function getGuildVoiceState(guildId) {
  if (!voiceStates.has(guildId)) {
    voiceStates.set(guildId, {
      connection: null,
      player: null,
      queue: [],
      playing: false,
    });
  }
  return voiceStates.get(guildId);
}

async function ensureVoiceConnection(guild, voiceChannel) {
  const state = getGuildVoiceState(guild.id);
  const existing = getVoiceConnection(guild.id);

  if (existing && existing.joinConfig.channelId === voiceChannel.id) {
    state.connection = existing;
  } else {
    if (existing) {
      existing.destroy();
    }

    const connection = joinVoiceChannel({
      channelId: voiceChannel.id,
      guildId: guild.id,
      adapterCreator: guild.voiceAdapterCreator,
      selfDeaf: true,
    });

    connection.on(VoiceConnectionStatus.Disconnected, async () => {
      try {
        await Promise.race([
          entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
          entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
        ]);
      } catch {
        cleanupVoiceState(guild.id);
      }
    });

    connection.on(VoiceConnectionStatus.Destroyed, () => {
      cleanupVoiceState(guild.id);
    });

    state.connection = connection;
  }

  if (!state.player) {
    const player = createAudioPlayer();

    player.on(AudioPlayerStatus.Idle, () => {
      state.playing = false;
      processTtsQueue(guild.id).catch(console.error);
    });

    player.on('error', (err) => {
      console.error(`Audio player error in guild ${guild.id}:`, err);
      state.playing = false;
      processTtsQueue(guild.id).catch(console.error);
    });

    state.player = player;
  }

  state.connection.subscribe(state.player);
  return state;
}

function cleanupVoiceState(guildId) {
  const state = voiceStates.get(guildId);
  if (!state) return;
  state.queue = [];
  state.playing = false;
  if (state.player) {
    state.player.stop(true);
  }
  if (state.connection && state.connection.state.status !== VoiceConnectionStatus.Destroyed) {
    state.connection.destroy();
  }
  voiceStates.delete(guildId);
}

async function processTtsQueue(guildId) {
  const state = voiceStates.get(guildId);
  if (!state || state.playing) return;

  const nextItem = state.queue.shift();
  if (!nextItem) return;

  state.playing = true;

  try {
    const stream = discordTTS.getVoiceStream(nextItem.spokenText, {
      lang: nextItem.lang || 'en',
      slow: false,
    });
    const resource = createAudioResource(stream);
    state.player.play(resource);
  } catch (err) {
    console.error('Failed to synthesize TTS audio:', err);
    state.playing = false;
    await processTtsQueue(guildId);
  }
}

async function queueTtsMessage(guild, voiceChannel, spokenText, lang = 'en') {
  const state = await ensureVoiceConnection(guild, voiceChannel);
  state.queue.push({ spokenText, lang });
  const position = state.queue.length;
  await processTtsQueue(guild.id);
  return position;
}

async function getModLogChannelForGuild(guild) {
  const logChannelId = process.env.MODLOG_CHANNEL_ID;
  if (!logChannelId || !guild) return null;

  const channel = guild.channels.cache.get(logChannelId);
  if (!channel || !channel.isTextBased()) return null;
  return channel;
}

async function sendModLog(guild, title, fields, color = ACCENT_COLOR) {
  const channel = await getModLogChannelForGuild(guild);
  if (!channel) return;

  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle(`Mod Log • ${title}`)
    .addFields(fields)
    .setFooter({ text: BOT_NAME })
    .setTimestamp();

  await channel.send({ embeds: [embed] }).catch(console.error);
}

function resolveGuildForDmUser(userId) {
  const tracked = activeDirectChats.get(userId);
  if (tracked) {
    const guild = client.guilds.cache.get(tracked.guildId);
    if (guild) {
      return { guild, staffTag: tracked.staffTag };
    }
  }

  const logChannelId = process.env.MODLOG_CHANNEL_ID;
  if (logChannelId) {
    for (const guild of client.guilds.cache.values()) {
      if (guild.channels.cache.has(logChannelId)) {
        return { guild, staffTag: null };
      }
    }
  }

  return { guild: null, staffTag: null };
}

// Slash Command Definitions
const commands = [
  new SlashCommandBuilder()
    .setName('help')
    .setDescription('View all SCRT-BOT commands across support, voice TTS, utility, and moderation'),

  new SlashCommandBuilder()
    .setName('ping')
    .setDescription('Check bot WebSocket latency and API roundtrip time'),

  new SlashCommandBuilder()
    .setName('serverinfo')
    .setDescription('Display information about this community server'),

  new SlashCommandBuilder()
    .setName('userinfo')
    .setDescription('View details about a member')
    .addUserOption((opt) =>
      opt.setName('user').setDescription('Target member (defaults to you)')
    ),

  new SlashCommandBuilder()
    .setName('poll')
    .setDescription('Create a community poll (separate options with |)')
    .addStringOption((opt) =>
      opt.setName('question').setDescription('Poll question').setRequired(true)
    )
    .addStringOption((opt) =>
      opt
        .setName('options')
        .setDescription('Up to 6 options separated by | (e.g. Option A | Option B | Option C)')
        .setRequired(true)
    ),

  new SlashCommandBuilder()
    .setName('setwelcome')
    .setDescription('Set the channel where automatic welcome messages are posted')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addChannelOption((opt) =>
      opt
        .setName('channel')
        .setDescription('Text channel for welcome messages')
        .addChannelTypes(ChannelType.GuildText)
        .setRequired(true)
    ),

  // Voice & TTS Commands
  new SlashCommandBuilder()
    .setName('tts')
    .setDescription('Join your voice channel and speak text aloud with your name')
    .addStringOption((opt) =>
      opt
        .setName('text')
        .setDescription('Message to read aloud (max 300 chars)')
        .setMaxLength(300)
        .setRequired(true)
    )
    .addStringOption((opt) =>
      opt
        .setName('lang')
        .setDescription('Language code (e.g. en, es, fr, ja, th)')
        .setMaxLength(10)
    ),

  new SlashCommandBuilder()
    .setName('say')
    .setDescription('Speak text in your voice channel without announcing your name')
    .addStringOption((opt) =>
      opt
        .setName('text')
        .setDescription('Message to speak aloud (max 300 chars)')
        .setMaxLength(300)
        .setRequired(true)
    )
    .addStringOption((opt) =>
      opt
        .setName('lang')
        .setDescription('Language code (e.g. en, es, fr, ja, th)')
        .setMaxLength(10)
    ),

  new SlashCommandBuilder()
    .setName('skip')
    .setDescription('Skip the currently playing TTS message'),

  new SlashCommandBuilder()
    .setName('leave')
    .setDescription('Clear the TTS queue and disconnect SCRT-BOT from the voice channel'),

  // Support & Ticket Commands
  new SlashCommandBuilder()
    .setName('ticket')
    .setDescription('Open a private support thread with claim and close controls')
    .addStringOption((opt) =>
      opt
        .setName('topic')
        .setDescription('Brief summary of what you need help with')
        .setRequired(true)
    ),

  new SlashCommandBuilder()
    .setName('claim')
    .setDescription('Claim the current support ticket thread')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageThreads),

  new SlashCommandBuilder()
    .setName('close')
    .setDescription('Close and lock the current support ticket thread')
    .addStringOption((opt) =>
      opt.setName('reason').setDescription('Reason for closing the ticket')
    ),

  // Direct Messaging & Moderation Commands
  new SlashCommandBuilder()
    .setName('direct')
    .setDescription('Send a direct message to a member and log replies in the mod log')
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
    .addUserOption((opt) =>
      opt.setName('user').setDescription('Member to message').setRequired(true)
    )
    .addStringOption((opt) =>
      opt
        .setName('message')
        .setDescription('Message to send to the member (max 1500 chars)')
        .setMaxLength(1500)
        .setRequired(true)
    ),

  new SlashCommandBuilder()
    .setName('warn')
    .setDescription('Issue a formal warning to a member')
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
    .addUserOption((opt) =>
      opt.setName('user').setDescription('Member to warn').setRequired(true)
    )
    .addStringOption((opt) =>
      opt.setName('reason').setDescription('Reason for the warning').setRequired(true)
    ),

  new SlashCommandBuilder()
    .setName('timeout')
    .setDescription('Temporarily mute a member')
    .setDefaultMemberPermissions(PermissionFlagsBits.ModerateMembers)
    .addUserOption((opt) =>
      opt.setName('user').setDescription('Member to timeout').setRequired(true)
    )
    .addIntegerOption((opt) =>
      opt
        .setName('minutes')
        .setDescription('Duration in minutes (1–40320)')
        .setMinValue(1)
        .setMaxValue(40320)
        .setRequired(true)
    )
    .addStringOption((opt) =>
      opt.setName('reason').setDescription('Reason for timeout')
    ),

  new SlashCommandBuilder()
    .setName('kick')
    .setDescription('Kick a member from the server')
    .setDefaultMemberPermissions(PermissionFlagsBits.KickMembers)
    .addUserOption((opt) =>
      opt.setName('user').setDescription('Member to kick').setRequired(true)
    )
    .addStringOption((opt) =>
      opt.setName('reason').setDescription('Reason for kicking')
    ),

  new SlashCommandBuilder()
    .setName('ban')
    .setDescription('Ban a member from the server')
    .setDefaultMemberPermissions(PermissionFlagsBits.BanMembers)
    .addUserOption((opt) =>
      opt.setName('user').setDescription('Member to ban').setRequired(true)
    )
    .addStringOption((opt) =>
      opt.setName('reason').setDescription('Reason for banning')
    ),

  new SlashCommandBuilder()
    .setName('purge')
    .setDescription('Delete recent messages in this channel')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
    .addIntegerOption((opt) =>
      opt
        .setName('amount')
        .setDescription('Number of messages to delete (1–100)')
        .setMinValue(1)
        .setMaxValue(100)
        .setRequired(true)
    ),
].map((cmd) => cmd.toJSON());

async function registerCommands() {
  const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);

  if (process.env.GUILD_ID) {
    await rest.put(
      Routes.applicationGuildCommands(CLIENT_ID, process.env.GUILD_ID),
      { body: commands }
    );
    console.log(`Registered ${commands.length} guild slash commands for server ${process.env.GUILD_ID}.`);
  } else {
    await rest.put(Routes.applicationCommands(CLIENT_ID), { body: commands });
    console.log(`Registered ${commands.length} global slash commands (may take a few minutes to appear).`);
  }
}

async function claimTicketChannel(channel, staffMember) {
  if (!channel || !channel.isThread()) {
    return { ok: false, message: 'Use this inside a ticket thread.' };
  }

  await channel.send({
    embeds: [
      new EmbedBuilder()
        .setColor(0x16a34a)
        .setDescription(`Ticket claimed by ${staffMember}.`)
        .setTimestamp(),
    ],
  });

  return { ok: true, message: `You claimed ${channel}.` };
}

async function closeTicketChannel(channel, closedByUser, reason = 'Ticket resolved') {
  if (!channel || !channel.isThread()) {
    return { ok: false, message: 'Use this inside a ticket thread.' };
  }

  await channel.send({
    embeds: [
      new EmbedBuilder()
        .setColor(ACCENT_COLOR)
        .setTitle('Ticket Closed')
        .addFields(
          { name: 'Closed By', value: `${closedByUser}`, inline: true },
          { name: 'Reason', value: reason }
        )
        .setTimestamp(),
    ],
  });

  await channel.setLocked(true).catch(() => {});
  await channel.setArchived(true);

  return { ok: true, message: 'Ticket closed and archived.' };
}

client.once(Events.ClientReady, async (readyClient) => {
  console.log(`${BOT_NAME} is online as ${readyClient.user.tag}`);
  readyClient.user.setActivity('the community | /help', { type: 3 });

  try {
    await registerCommands();
  } catch (err) {
    console.error('Slash command registration failed:', err);
  }
});

client.on(Events.GuildMemberAdd, async (member) => {
  const channelId = getWelcomeChannelId(member.guild.id);
  if (!channelId) return;

  const channel =
    member.guild.channels.cache.get(channelId) ||
    (await member.guild.channels.fetch(channelId).catch(() => null));

  if (!channel || !channel.isTextBased()) return;

  const embed = new EmbedBuilder()
    .setColor(ACCENT_COLOR)
    .setTitle(`Welcome to ${member.guild.name}!`)
    .setDescription(
      `Hey ${member}, welcome to **${member.guild.name}**! Feel free to introduce yourself, check out the rules, and use \`/help\` if you need anything.`
    )
    .setThumbnail(member.user.displayAvatarURL())
    .addFields(
      { name: 'Member Count', value: `${member.guild.memberCount}`, inline: true },
      {
        name: 'Account Created',
        value: `<t:${Math.floor(member.user.createdTimestamp / 1000)}:R>`,
        inline: true,
      }
    )
    .setFooter({ text: BOT_NAME })
    .setTimestamp();

  await channel.send({ content: `${member}`, embeds: [embed] }).catch(console.error);
});

// Forward DM replies from users to the server's Mod Log channel
client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;
  if (message.channel.type !== ChannelType.DM) return;

  const { guild, staffTag } = resolveGuildForDmUser(message.author.id);
  const logChannel = await getModLogChannelForGuild(guild);
  if (!logChannel) return;

  const attachmentUrls = message.attachments.map((att) => att.url);
  const fields = [
    {
      name: 'From',
      value: `${message.author.tag} (${message.author.id})`,
      inline: true,
    },
  ];

  if (staffTag) {
    fields.push({ name: 'Last Staff Contact', value: staffTag, inline: true });
  }

  fields.push({
    name: 'Reply Message',
    value: message.content?.trim() ? message.content.slice(0, 1024) : '*[No text content]*',
  });

  if (attachmentUrls.length > 0) {
    fields.push({
      name: 'Attachments',
      value: attachmentUrls.join('\n').slice(0, 1024),
    });
  }

  const embed = new EmbedBuilder()
    .setColor(0x2563eb)
    .setTitle('Mod Log • Direct Message Reply')
    .setThumbnail(message.author.displayAvatarURL())
    .addFields(fields)
    .setFooter({ text: `${BOT_NAME} • Reply with /direct` })
    .setTimestamp();

  await logChannel.send({ embeds: [embed] }).catch(console.error);
});

// Handle Ticket Buttons & Slash Commands
client.on(Events.InteractionCreate, async (interaction) => {
  if (interaction.isButton()) {
    if (interaction.customId === 'ticket_claim') {
      const hasStaffPerm = interaction.memberPermissions?.has(PermissionFlagsBits.ManageThreads);
      if (!hasStaffPerm) {
        await interaction.reply({
          content: 'Only members with **Manage Threads** permission can claim tickets.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const result = await claimTicketChannel(interaction.channel, interaction.user);
      await interaction.reply({ content: result.message, flags: MessageFlags.Ephemeral });
      return;
    }

    if (interaction.customId === 'ticket_close') {
      const result = await closeTicketChannel(
        interaction.channel,
        interaction.user,
        'Closed via ticket button'
      );
      await interaction.reply({ content: result.message, flags: MessageFlags.Ephemeral });
      return;
    }
  }

  if (!interaction.isChatInputCommand()) return;

  const { commandName } = interaction;

  try {
    if (commandName === 'setwelcome') {
      const channel = interaction.options.getChannel('channel', true);
      guildWelcomeChannels.set(interaction.guild.id, channel.id);

      await interaction.reply({
        content: `Auto-welcome channel set to ${channel} (\`${channel.id}\`).`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (commandName === 'help') {
      const embed = new EmbedBuilder()
        .setColor(ACCENT_COLOR)
        .setTitle(`${BOT_NAME} — Command Directory`)
        .setDescription(
          'Your community companion, built to assist members, support moderation, and keep the community running smoothly.'
        )
        .addFields(
          {
            name: 'Support & Tickets',
            value: '`/ticket <topic>` • `/claim` • `/close [reason]`',
          },
          {
            name: 'Voice & TTS',
            value: '`/tts <text> [lang]` • `/say <text> [lang]` • `/skip` • `/leave`',
          },
          {
            name: 'Community & Utility',
            value:
              '`/help` • `/ping` • `/serverinfo` • `/userinfo [user]` • `/poll <question> <options>` • `/setwelcome <channel>`',
          },
          {
            name: 'Direct & Moderation',
            value:
              '`/direct <user> <message>` • `/warn <user> <reason>` • `/timeout <user> <minutes> [reason]`\n`/kick <user> [reason]` • `/ban <user> [reason]` • `/purge <1-100>`',
          }
        )
        .setFooter({ text: `${BOT_NAME} • App ID: ${CLIENT_ID}` });

      await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
      return;
    }

    if (commandName === 'ping') {
      const sent = await interaction.reply({
        content: 'Measuring latency...',
        flags: MessageFlags.Ephemeral,
        withResponse: true,
      });
      const wsPing = Math.round(client.ws.ping);
      const roundtrip = sent.resource?.message
        ? sent.resource.message.createdTimestamp - interaction.createdTimestamp
        : 'N/A';

      await interaction.editReply({
        content: `Pong! WebSocket: **${wsPing}ms** | Roundtrip: **${roundtrip}ms**.`,
      });
      return;
    }

    if (commandName === 'serverinfo') {
      const { guild } = interaction;
      const embed = new EmbedBuilder()
        .setColor(ACCENT_COLOR)
        .setTitle(guild.name)
        .setThumbnail(guild.iconURL())
        .addFields(
          { name: 'Members', value: `${guild.memberCount}`, inline: true },
          { name: 'Boost Level', value: `Level ${guild.premiumTier}`, inline: true },
          { name: 'Server ID', value: guild.id, inline: true },
          {
            name: 'Created',
            value: `<t:${Math.floor(guild.createdTimestamp / 1000)}:R>`,
            inline: true,
          }
        );

      await interaction.reply({ embeds: [embed] });
      return;
    }

    if (commandName === 'userinfo') {
      const targetUser = interaction.options.getUser('user') || interaction.user;
      const member = await interaction.guild.members.fetch(targetUser.id).catch(() => null);

      const embed = new EmbedBuilder()
        .setColor(ACCENT_COLOR)
        .setTitle(targetUser.tag)
        .setThumbnail(targetUser.displayAvatarURL())
        .addFields(
          { name: 'User ID', value: targetUser.id, inline: true },
          {
            name: 'Account Created',
            value: `<t:${Math.floor(targetUser.createdTimestamp / 1000)}:R>`,
            inline: true,
          },
          {
            name: 'Joined Server',
            value: member?.joinedTimestamp
              ? `<t:${Math.floor(member.joinedTimestamp / 1000)}:R>`
              : 'Not in server',
            inline: true,
          },
          {
            name: 'Top Role',
            value: member?.roles?.highest ? `${member.roles.highest}` : 'None',
            inline: true,
          }
        );

      await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
      return;
    }

    if (commandName === 'poll') {
      const question = interaction.options.getString('question', true);
      const rawOptions = interaction.options.getString('options', true);
      const options = rawOptions
        .split('|')
        .map((s) => s.trim())
        .filter(Boolean);

      if (options.length < 2 || options.length > NUMBER_EMOJIS.length) {
        await interaction.reply({
          content: `Please provide between **2** and **${NUMBER_EMOJIS.length}** options separated by \`|\`.`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const description = options
        .map((opt, idx) => `${NUMBER_EMOJIS[idx]} ${opt}`)
        .join('\n\n');

      const pollEmbed = new EmbedBuilder()
        .setColor(ACCENT_COLOR)
        .setTitle(`📊 ${question}`)
        .setDescription(description)
        .setFooter({ text: `Poll by ${interaction.user.tag}` })
        .setTimestamp();

      const replyMsg = await interaction.reply({
        embeds: [pollEmbed],
        withResponse: true,
      });

      const message = replyMsg.resource?.message;
      if (message) {
        for (let i = 0; i < options.length; i += 1) {
          await message.react(NUMBER_EMOJIS[i]).catch(() => {});
        }
      }
      return;
    }

    if (commandName === 'tts' || commandName === 'say') {
      const voiceChannel = interaction.member?.voice?.channel;
      if (!voiceChannel) {
        await interaction.reply({
          content: 'Join a voice channel first so I can speak there.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const perms = voiceChannel.permissionsFor(client.user);
      if (!perms?.has(PermissionFlagsBits.Connect) || !perms?.has(PermissionFlagsBits.Speak)) {
        await interaction.reply({
          content: 'I need **Connect** and **Speak** permissions in your voice channel.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const text = interaction.options.getString('text', true);
      const lang = (interaction.options.getString('lang') || 'en').toLowerCase();
      const spokenText =
        commandName === 'tts'
          ? `${interaction.member.displayName} says: ${text}`
          : text;

      await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      const queuePos = await queueTtsMessage(
        interaction.guild,
        voiceChannel,
        spokenText,
        lang
      );

      await interaction.editReply({
        content:
          queuePos === 1
            ? `Speaking in **${voiceChannel.name}** (${lang}): *"${text}"*`
            : `Added to TTS queue (#${queuePos}) in **${voiceChannel.name}** (${lang}).`,
      });
      return;
    }

    if (commandName === 'skip') {
      const state = voiceStates.get(interaction.guild.id);
      if (!state || !state.player || !state.playing) {
        await interaction.reply({
          content: 'Nothing is currently playing in TTS.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      state.player.stop();
      await interaction.reply({
        content: 'Skipped current TTS message.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (commandName === 'leave') {
      const existing = getVoiceConnection(interaction.guild.id);
      if (!existing && !voiceStates.has(interaction.guild.id)) {
        await interaction.reply({
          content: 'I am not in a voice channel right now.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      cleanupVoiceState(interaction.guild.id);
      await interaction.reply({
        content: 'Cleared the TTS queue and left the voice channel.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (commandName === 'ticket') {
      const topic = interaction.options.getString('topic', true);
      if (!interaction.channel || !interaction.channel.isTextBased()) {
        await interaction.reply({
          content: 'Please run `/ticket` inside a server text channel.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const thread = await interaction.channel.threads.create({
        name: `ticket-${interaction.user.username}`.slice(0, 100),
        type: ChannelType.PrivateThread,
        reason: `Support ticket opened by ${interaction.user.tag}`,
      });

      await thread.members.add(interaction.user.id);

      const ticketEmbed = new EmbedBuilder()
        .setColor(ACCENT_COLOR)
        .setTitle('Support Ticket Opened')
        .addFields(
          { name: 'Opened By', value: `${interaction.user}`, inline: true },
          { name: 'Topic', value: topic }
        )
        .setFooter({ text: 'Use /claim or /close or the buttons below.' })
        .setTimestamp();

      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder()
          .setCustomId('ticket_claim')
          .setLabel('Claim Ticket')
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId('ticket_close')
          .setLabel('Close Ticket')
          .setStyle(ButtonStyle.Danger)
      );

      await thread.send({ embeds: [ticketEmbed], components: [row] });
      await interaction.reply({
        content: `Created your support thread: ${thread}`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (commandName === 'claim') {
      const result = await claimTicketChannel(interaction.channel, interaction.user);
      await interaction.reply({ content: result.message, flags: MessageFlags.Ephemeral });
      return;
    }

    if (commandName === 'close') {
      const reason = interaction.options.getString('reason') || 'Ticket closed by user/staff';
      const result = await closeTicketChannel(interaction.channel, interaction.user, reason);
      await interaction.reply({ content: result.message, flags: MessageFlags.Ephemeral });
      return;
    }

    if (commandName === 'direct') {
      const target = interaction.options.getUser('user', true);
      const dmText = interaction.options.getString('message', true);

      if (target.bot) {
        await interaction.reply({
          content: 'You cannot send a direct message to a bot account.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const dmEmbed = new EmbedBuilder()
        .setColor(ACCENT_COLOR)
        .setTitle(`Message from ${interaction.guild.name}`)
        .setDescription(dmText)
        .setFooter({
          text: `${BOT_NAME} • Reply directly here to message the team`,
        })
        .setTimestamp();

      try {
        await target.send({ embeds: [dmEmbed] });
      } catch {
        await interaction.reply({
          content: `Could not DM **${target.tag}**. They may have DMs disabled or share no mutual server with the bot.`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      activeDirectChats.set(target.id, {
        guildId: interaction.guild.id,
        staffTag: interaction.user.tag,
        lastSentAt: Date.now(),
      });

      await sendModLog(
        interaction.guild,
        'Direct Message Sent',
        [
          { name: 'Recipient', value: `${target.tag} (${target.id})`, inline: true },
          { name: 'Sent By', value: `${interaction.user.tag}`, inline: true },
          { name: 'Message', value: dmText.slice(0, 1024) },
        ],
        0x2563eb
      );

      await interaction.reply({
        content: `Sent direct message to **${target.tag}**. Any reply they send will be posted to your mod log.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (commandName === 'warn') {
      const target = interaction.options.getUser('user', true);
      const reason = interaction.options.getString('reason', true);

      const member = await interaction.guild.members.fetch(target.id).catch(() => null);
      if (!member) {
        await interaction.reply({ content: 'Member not found in this server.', flags: MessageFlags.Ephemeral });
        return;
      }

      await member
        .send({
          embeds: [
            new EmbedBuilder()
              .setColor(ACCENT_COLOR)
              .setTitle(`Warning in ${interaction.guild.name}`)
              .addFields({ name: 'Reason', value: reason })
              .setTimestamp(),
          ],
        })
        .catch(() => {});

      await sendModLog(interaction.guild, 'Member Warned', [
        { name: 'User', value: `${target.tag} (${target.id})`, inline: true },
        { name: 'Moderator', value: `${interaction.user.tag}`, inline: true },
        { name: 'Reason', value: reason },
      ]);

      await interaction.reply({
        content: `Warned **${target.tag}** — *${reason}*.`,
      });
      return;
    }

    if (commandName === 'timeout') {
      const target = interaction.options.getUser('user', true);
      const minutes = interaction.options.getInteger('minutes', true);
      const reason =
        interaction.options.getString('reason') || 'No reason provided';

      const member = await interaction.guild.members.fetch(target.id).catch(() => null);
      if (!member) {
        await interaction.reply({ content: 'Member not found.', flags: MessageFlags.Ephemeral });
        return;
      }
      if (!member.moderatable) {
        await interaction.reply({
          content: 'I cannot timeout this member due to role hierarchy or permissions.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      await member.timeout(minutes * 60 * 1000, reason);
      await sendModLog(interaction.guild, 'Member Timed Out', [
        { name: 'User', value: `${target.tag} (${target.id})`, inline: true },
        { name: 'Duration', value: `${minutes} minute(s)`, inline: true },
        { name: 'Moderator', value: `${interaction.user.tag}`, inline: true },
        { name: 'Reason', value: reason },
      ]);

      await interaction.reply({
        content: `Timed out **${target.tag}** for **${minutes} minute(s)** — *${reason}*.`,
      });
      return;
    }

    if (commandName === 'kick') {
      const target = interaction.options.getUser('user', true);
      const reason =
        interaction.options.getString('reason') || 'No reason provided';

      const member = await interaction.guild.members.fetch(target.id).catch(() => null);
      if (!member) {
        await interaction.reply({ content: 'Member not found.', flags: MessageFlags.Ephemeral });
        return;
      }
      if (!member.kickable) {
        await interaction.reply({
          content: 'I cannot kick this member due to role hierarchy or permissions.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      await member.kick(reason);
      await sendModLog(interaction.guild, 'Member Kicked', [
        { name: 'User', value: `${target.tag} (${target.id})`, inline: true },
        { name: 'Moderator', value: `${interaction.user.tag}`, inline: true },
        { name: 'Reason', value: reason },
      ]);

      await interaction.reply({
        content: `Kicked **${target.tag}** — *${reason}*.`,
      });
      return;
    }

    if (commandName === 'ban') {
      const target = interaction.options.getUser('user', true);
      const reason =
        interaction.options.getString('reason') || 'No reason provided';

      const member = await interaction.guild.members.fetch(target.id).catch(() => null);
      if (member && !member.bannable) {
        await interaction.reply({
          content: 'I cannot ban this member due to role hierarchy or permissions.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      await interaction.guild.members.ban(target.id, { reason });
      await sendModLog(interaction.guild, 'Member Banned', [
        { name: 'User', value: `${target.tag} (${target.id})`, inline: true },
        { name: 'Moderator', value: `${interaction.user.tag}`, inline: true },
        { name: 'Reason', value: reason },
      ]);

      await interaction.reply({
        content: `Banned **${target.tag}** — *${reason}*.`,
      });
      return;
    }

    if (commandName === 'purge') {
      const amount = interaction.options.getInteger('amount', true);
      if (!interaction.channel || !interaction.channel.isTextBased() || !interaction.channel.bulkDelete) {
        await interaction.reply({
          content: 'Cannot bulk-delete messages in this channel type.',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      const deleted = await interaction.channel.bulkDelete(amount, true);
      await sendModLog(interaction.guild, 'Messages Purged', [
        { name: 'Channel', value: `${interaction.channel}`, inline: true },
        { name: 'Deleted Count', value: `${deleted.size}`, inline: true },
        { name: 'Moderator', value: `${interaction.user.tag}`, inline: true },
      ]);

      await interaction.reply({
        content: `Deleted **${deleted.size}** message(s).`,
        flags: MessageFlags.Ephemeral,
      });
    }
  } catch (err) {
    console.error(`Error handling /${commandName}:`, err);
    const payload = {
      content: 'Something went wrong while running that command.',
      flags: MessageFlags.Ephemeral,
    };
    if (interaction.replied || interaction.deferred) {
      await interaction.followUp(payload).catch(console.error);
    } else {
      await interaction.reply(payload).catch(console.error);
    }
  }
});

client.on(Events.Error, (err) => {
  console.error('Discord client error:', err);
});

process.on('unhandledRejection', (err) => {
  console.error('Unhandled promise rejection:', err);
});

client.login(process.env.DISCORD_TOKEN);

const http = require('http');

const PORT = process.env.PORT || 10000;
http
  .createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(`${BOT_NAME} is running`);
  })
  .listen(PORT, '0.0.0.0', () => {
    console.log(`HTTP keep-alive server listening on port ${PORT}`);
  });
