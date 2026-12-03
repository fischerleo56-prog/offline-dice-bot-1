const fs = require("fs");
const path = require("path");
const { PermissionFlagsBits } = require("discord.js");

// Whitelist is stored per server. Set DATA_DIR to a persistent volume so it survives deploys.
const dataDirectory = process.env.DATA_DIR || path.join(__dirname, "..", "data");
const file = path.join(dataDirectory, "kick-whitelist.json");

const ID = /^\d{15,25}$/;
const KICK_DELAY_MS = 400; // gentle pace so Discord rate limits are not hit
let state = null;

function load() {
    if (state) return state;
    try {
        state = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (error) {
        state = {};
    }
    return state;
}

function save() {
    fs.mkdirSync(dataDirectory, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(state, null, 2), "utf8");
}

function cleanIds(list) {
    return [...new Set((Array.isArray(list) ? list : []).map(String).filter(id => ID.test(id)))];
}

function getWhitelist(guildId) {
    const entry = load()[guildId] || {};
    return { users: cleanIds(entry.users), roles: cleanIds(entry.roles) };
}

function setWhitelist(guildId, input) {
    load()[guildId] = { users: cleanIds(input?.users), roles: cleanIds(input?.roles) };
    save();
    return getWhitelist(guildId);
}

// Returns why a member must NOT be kicked, or null when the member may be kicked.
function protectionReason(guild, member, whitelist, { skipBots = true } = {}) {
    if (member.id === guild.client.user.id) return "bot";
    if (member.id === guild.ownerId) return "owner";
    if (whitelist.users.includes(member.id)) return "whitelist";
    if (member.roles.cache.some(role => whitelist.roles.includes(role.id))) return "whitelist";
    if (member.permissions.has(PermissionFlagsBits.Administrator)) return "admin";
    if (skipBots && member.user.bot) return "bot";
    if (!member.kickable) return "unkickable";
    return null;
}

async function fetchMembers(guild) {
    const members = new Map();
    let after;

    // Use Discord's REST member-list route instead of Gateway opcode 8.
    // Discord rate-limits full member requests over the Gateway.
    while (true) {
        const options = { limit: 1000 };
        if (after) options.after = after;

        const page = await guild.members.list(options);
        const batch = [...page.values()];
        for (const member of batch) members.set(member.id, member);

        if (batch.length < 1000) break;
        const nextAfter = batch[batch.length - 1]?.id;
        if (!nextAfter || nextAfter === after) {
            throw new Error("Discord returned an incomplete member list; try again shortly.");
        }
        after = nextAfter;
    }

    return [...members.values()];
}

function shuffle(list) {
    for (let i = list.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [list[i], list[j]] = [list[j], list[i]];
    }
    return list;
}

function requireKickPermission(guild) {
    if (!guild.members.me?.permissions.has(PermissionFlagsBits.KickMembers)) {
        throw new Error("The bot does not have the “Kick Members” permission on this server.");
    }
}

/**
 * options: { mode: "all" | "count" | "selected", count, order: "random"|"newest"|"oldest", userIds, skipBots }
 */
async function buildTargets(guild, options) {
    requireKickPermission(guild);
    const whitelist = getWhitelist(guild.id);
    const skipBots = options.skipBots !== false;
    const members = await fetchMembers(guild);

    const skipped = { whitelist: 0, owner: 0, admin: 0, bot: 0, unkickable: 0 };
    let candidates = [];
    const selected = options.mode === "selected" ? new Set(cleanIds(options.userIds)) : null;

    for (const member of members) {
        if (selected && !selected.has(member.id)) continue;
        const reason = protectionReason(guild, member, whitelist, { skipBots });
        if (reason) {
            if (reason !== "bot" || member.id !== guild.client.user.id) skipped[reason]++;
            continue;
        }
        candidates.push(member);
    }

    const totalEligible = candidates.length;

    if (options.mode === "count") {
        const wanted = Math.floor(Number(options.count));
        if (!wanted || wanted < 1) throw new Error("Please enter how many members to kick (at least 1).");
        const count = Math.min(wanted, candidates.length);
        if (options.order === "newest") candidates.sort((a, b) => (b.joinedTimestamp || 0) - (a.joinedTimestamp || 0));
        else if (options.order === "oldest") candidates.sort((a, b) => (a.joinedTimestamp || 0) - (b.joinedTimestamp || 0));
        else shuffle(candidates);
        candidates = candidates.slice(0, count);
    }

    if (options.mode === "selected" && !selected.size) throw new Error("No members selected.");

    return { targets: candidates, totalEligible, skipped, memberCount: members.length };
}

// ----- Background job (one per server) -----
const jobs = new Map();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function publicJob(job) {
    if (!job) return null;
    return {
        status: job.status,
        total: job.total,
        done: job.done,
        failed: job.failed,
        errors: job.errors.slice(0, 20),
        startedAt: job.startedAt,
        finishedAt: job.finishedAt || null
    };
}

function getJob(guildId) {
    return publicJob(jobs.get(guildId));
}

async function startJob(guild, options, reason, by) {
    const existing = jobs.get(guild.id);
    if (existing?.status === "running") throw new Error("A mass kick is already running on this server.");

    const { targets } = await buildTargets(guild, options);
    if (!targets.length) throw new Error("Nobody to kick – everyone matching is whitelisted or protected.");

    const job = {
        status: "running",
        total: targets.length,
        done: 0,
        failed: 0,
        errors: [],
        cancel: false,
        startedAt: Date.now()
    };
    jobs.set(guild.id, job);
    console.log(`👢 Mass kick started on ${guild.name} (${guild.id}) by ${by}: ${targets.length} members.`);

    (async () => {
        const whitelist = () => getWhitelist(guild.id);
        for (const member of targets) {
            if (job.cancel) break;
            try {
                // Re-check right before kicking (whitelist may have changed meanwhile).
                const live = whitelist();
                if (live.users.includes(member.id) || member.roles.cache.some(role => live.roles.includes(role.id))) {
                    job.total--;
                    continue;
                }
                await member.kick(reason);
                job.done++;
            } catch (error) {
                job.failed++;
                job.errors.push(`${member.user.tag}: ${error.message}`);
            }
            await sleep(KICK_DELAY_MS);
        }
        job.status = job.cancel ? "cancelled" : "finished";
        job.finishedAt = Date.now();
        console.log(`👢 Mass kick ${job.status} on ${guild.name}: ${job.done} kicked, ${job.failed} failed.`);
    })().catch(error => {
        job.status = "failed";
        job.errors.push(error.message);
        job.finishedAt = Date.now();
    });

    return publicJob(job);
}

function cancelJob(guildId) {
    const job = jobs.get(guildId);
    if (!job || job.status !== "running") throw new Error("No mass kick is running.");
    job.cancel = true;
    return publicJob(job);
}

module.exports = {
    getWhitelist,
    setWhitelist,
    protectionReason,
    fetchMembers,
    buildTargets,
    startJob,
    cancelJob,
    getJob,
    requireKickPermission
};
