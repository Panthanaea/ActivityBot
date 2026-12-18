const cron = require('node-cron');
const {
  getGuildConfig,
  getAllEnabledGuildConfigs,
  getAllNoRolePruneGuildConfigs,
  getExcludedRoles,
  getActivity,
  ensureActivityRow,
  markInactive,
  clearInactive,
  getAllInactiveMarked,
  deleteActivity,
} = require('./database');
const { buildInactiveDm, buildFarewellMessage, buildNoRoleKickDm } = require('./utils/messages');

const DAY_MS = 24 * 60 * 60 * 1000;
const PRUNE_AFTER_DAYS = Number(process.env.PRUNE_AFTER_DAYS) || 90;
const SWEEP_CRON = process.env.SWEEP_CRON || '0 3 * * *';
const PRUNE_CRON = process.env.PRUNE_CRON || '0 4 1 * *';
const NOROLES_CRON = process.env.NOROLES_CRON || '30 3 * * *';

/**
 * Run the inactivity sweep for a single guild: tags newly-inactive members
 * with the configured role, and un-tags anyone who no longer qualifies
 * (e.g. threshold was raised, or they were manually reset).
 */
async function sweepGuild(guild) {
  const config = getGuildConfig(guild.id);
  const result = { tagged: 0, reactivated: 0, skipped: 0 };

  if (!config.inactive_role_id) return result;

  const inactiveRole = await guild.roles.fetch(config.inactive_role_id).catch(() => null);
  if (!inactiveRole) {
    console.warn(`[sweep] Guild ${guild.id}: configured inactive role no longer exists.`);
    return result;
  }

  const excludedRoleIds = getExcludedRoles(guild.id);
  const cutoff = Date.now() - config.threshold_days * DAY_MS;

  const members = await guild.members.fetch();

  for (const member of members.values()) {
    if (member.user.bot) continue;

    const isExcluded = excludedRoleIds.length > 0 && member.roles.cache.some((r) => excludedRoleIds.includes(r.id));
    if (isExcluded) {
      result.skipped += 1;
      // If they're excluded but still holding the role (e.g. excluded after being tagged), free them.
      if (member.roles.cache.has(inactiveRole.id)) {
        await member.roles.remove(inactiveRole, 'ActivityBot: role excluded from tracking').catch(() => null);
        clearInactive(guild.id, member.id);
      }
      continue;
    }

    // Members we have no record for (they were here before the bot, or joined while it was offline)
    // start their clock now. Falling back to their join date would wrongly tag long-time members
    // as inactive on the very first sweep, since we can't see what they did before we arrived.
    const activity = ensureActivityRow(guild.id, member.id, Date.now());
    const hasRole = member.roles.cache.has(inactiveRole.id);

    if (activity.last_active_at < cutoff) {
      if (!hasRole) {
        await member.roles.add(inactiveRole, `ActivityBot: no activity in ${config.threshold_days}+ days`).catch((err) => {
          console.error(`[sweep] Failed to add inactive role to ${member.id} in ${guild.id}:`, err);
        });
        markInactive(guild.id, member.id, Date.now());
        result.tagged += 1;

        const dmText = buildInactiveDm({
          username: member.user.username,
          guildName: guild.name,
          thresholdDays: config.threshold_days,
          pruneAfterDays: PRUNE_AFTER_DAYS,
        });
        await member.send(dmText).catch((err) => {
          console.warn(`[sweep] Could not DM ${member.id} (${member.user.tag}) in ${guild.id} - DMs likely closed: ${err.message}`);
        });
      }
    } else if (hasRole) {
      // They have recent activity but still hold the role (threshold changed, etc). Free them.
      await member.roles.remove(inactiveRole, 'ActivityBot: activity detected within threshold').catch(() => null);
      clearInactive(guild.id, member.id);
      result.reactivated += 1;
    }
  }

  return result;
}

/**
 * Kick anyone who has held the inactive role for PRUNE_AFTER_DAYS or more.
 */
async function pruneGuild(guild) {
  const config = getGuildConfig(guild.id);
  const result = { kicked: 0, failed: 0 };

  if (!config.inactive_role_id) return result;

  const cutoff = Date.now() - PRUNE_AFTER_DAYS * DAY_MS;
  const candidates = getAllInactiveMarked(guild.id).filter((row) => row.inactive_marked_at <= cutoff);

  for (const row of candidates) {
    const member = await guild.members.fetch(row.user_id).catch(() => null);
    if (!member) {
      // They already left; just clean up our records.
      deleteActivity(guild.id, row.user_id);
      continue;
    }

    if (!member.kickable) {
      console.warn(`[prune] Cannot kick ${member.id} (${member.user.tag}) in ${guild.id} - check the bot's Kick Members permission/role position.`);
      result.failed += 1;
      continue;
    }

    const farewellText = buildFarewellMessage({
      template: config.farewell_message,
      username: member.user.username,
      guildName: guild.name,
    });
    await member.send(farewellText).catch((err) => {
      console.warn(`[prune] Could not DM farewell to ${member.id} (${member.user.tag}) in ${guild.id} - DMs likely closed: ${err.message}`);
    });

    try {
      await member.kick(`ActivityBot: inactive role held for ${PRUNE_AFTER_DAYS}+ days`);
      deleteActivity(guild.id, row.user_id);
      result.kicked += 1;
    } catch (err) {
      console.error(`[prune] Failed to kick ${row.user_id} in ${guild.id}:`, err);
      result.failed += 1;
    }
  }

  return result;
}

async function runSweepForAllGuilds(client) {
  const configs = getAllEnabledGuildConfigs();
  for (const config of configs) {
    const guild = await client.guilds.fetch(config.guild_id).catch(() => null);
    if (!guild) continue;
    try {
      const result = await sweepGuild(guild);
      console.log(
        `[sweep] Guild ${guild.id} (${guild.name}): tagged=${result.tagged} reactivated=${result.reactivated} skipped=${result.skipped}`
      );
    } catch (err) {
      console.error(`[sweep] Error sweeping guild ${guild.id}:`, err);
    }
  }
}

async function runPruneForAllGuilds(client) {
  const configs = getAllEnabledGuildConfigs();
  for (const config of configs) {
    const guild = await client.guilds.fetch(config.guild_id).catch(() => null);
    if (!guild) continue;
    try {
      const result = await pruneGuild(guild);
      console.log(`[prune] Guild ${guild.id} (${guild.name}): kicked=${result.kicked} failed=${result.failed}`);
    } catch (err) {
      console.error(`[prune] Error pruning guild ${guild.id}:`, err);
    }
  }
}

/**
 * Members who have been in the server at least `days` days and hold no roles
 * at all (everyone implicitly has @everyone, which doesn't count). Bots and the
 * server owner are never candidates.
 */
async function getRolelessPruneCandidates(guild, days) {
  const cutoff = Date.now() - days * DAY_MS;
  const members = await guild.members.fetch();

  return [...members.values()].filter((member) => {
    if (member.user.bot) return false;
    if (member.id === guild.ownerId) return false;
    if (!member.joinedTimestamp) return false;
    if (member.joinedTimestamp > cutoff) return false;
    return member.roles.cache.filter((role) => role.id !== guild.id).size === 0;
  });
}

/**
 * Kick everyone returned by getRolelessPruneCandidates, DMing them first.
 */
async function pruneRolelessGuild(guild) {
  const config = getGuildConfig(guild.id);
  const result = { kicked: 0, failed: 0 };
  const candidates = await getRolelessPruneCandidates(guild, config.noroles_days);

  for (const member of candidates) {
    // Check first so we never DM "you've been removed" to someone we can't actually kick
    // (e.g. the bot lacks Kick Members), which would repeat every day.
    if (!member.kickable) {
      console.warn(`[noroles] Cannot kick ${member.id} (${member.user.tag}) in ${guild.id} - check the bot's Kick Members permission/role position.`);
      result.failed += 1;
      continue;
    }

    await member
      .send(buildNoRoleKickDm({ username: member.user.username, guildName: guild.name, days: config.noroles_days }))
      .catch((err) => {
        console.warn(`[noroles] Could not DM ${member.id} (${member.user.tag}) in ${guild.id} - DMs likely closed: ${err.message}`);
      });

    try {
      await member.kick(`ActivityBot: no role acquired within ${config.noroles_days} days of joining`);
      deleteActivity(guild.id, member.id);
      result.kicked += 1;
    } catch (err) {
      console.error(`[noroles] Failed to kick ${member.id} in ${guild.id}:`, err);
      result.failed += 1;
    }
  }

  return result;
}

async function runNoRolePruneForAllGuilds(client) {
  for (const config of getAllNoRolePruneGuildConfigs()) {
    const guild = await client.guilds.fetch(config.guild_id).catch(() => null);
    if (!guild) continue;
    try {
      const result = await pruneRolelessGuild(guild);
      console.log(`[noroles] Guild ${guild.id} (${guild.name}): kicked=${result.kicked} failed=${result.failed}`);
    } catch (err) {
      console.error(`[noroles] Error pruning guild ${guild.id}:`, err);
    }
  }
}

function startScheduler(client) {
  cron.schedule(SWEEP_CRON, () => {
    console.log('[scheduler] Running daily inactivity sweep...');
    runSweepForAllGuilds(client);
  });

  cron.schedule(PRUNE_CRON, () => {
    console.log('[scheduler] Running monthly inactive-member prune...');
    runPruneForAllGuilds(client);
  });

  cron.schedule(NOROLES_CRON, () => {
    console.log('[scheduler] Running no-role member prune...');
    runNoRolePruneForAllGuilds(client);
  });

  console.log(`[scheduler] No-role prune cron: "${NOROLES_CRON}"`);
  console.log(`[scheduler] Sweep cron: "${SWEEP_CRON}" | Prune cron: "${PRUNE_CRON}" (kick after ${PRUNE_AFTER_DAYS}d)`);
}

module.exports = {
  startScheduler,
  sweepGuild,
  pruneGuild,
  runSweepForAllGuilds,
  runPruneForAllGuilds,
  getRolelessPruneCandidates,
  pruneRolelessGuild,
  runNoRolePruneForAllGuilds,
};
