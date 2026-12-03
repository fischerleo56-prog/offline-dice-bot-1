const { randomUUID } = require("node:crypto");
const { ActionRowBuilder, ButtonBuilder, ButtonStyle, PermissionFlagsBits } = require("discord.js");
const fs = require("node:fs");
const path = require("node:path");
const localMassKick = path.join(__dirname, "massKick.js");
const rootMassKick = path.join(__dirname, "..", "massKick.js");
const massKick = require(fs.existsSync(localMassKick) ? localMassKick : rootMassKick);

const PREVIEW_TTL_MS = 5 * 60 * 1000;
const BAN_DELAY_MS = 500;
const previews = new Map();
const jobs = new Map();
const activeJobsByGuild = new Map();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function safeText(value, maxLength = 120) {
    return String(value || "").replace(/[@`\r\n]/g, " ").slice(0, maxLength);
}

function publicJob(job) {
    if (!job) return null;
    return {
        token: job.token,
        status: job.status,
        total: job.total,
        done: job.done,
        failed: job.failed,
        skipped: job.skipped,
        skipReasons: { ...job.skipReasons },
        errors: job.errors.slice(0, 8),
        stopReason: job.stopReason || null,
        startedAt: job.startedAt,
        finishedAt: job.finishedAt || null
    };
}

async function getActor(guild, actorId) {
    const actor = await guild.members.fetch(actorId).catch(() => null);
    if (!actor) throw new Error("Dein Discord-Mitglied konnte im Server nicht gefunden werden.");
    if (!actor.permissions.has(PermissionFlagsBits.BanMembers)) {
        throw new Error("Du brauchst die Berechtigung „Mitglieder bannen“.");
    }
    if (!guild.members.me?.permissions.has(PermissionFlagsBits.BanMembers)) {
        throw new Error("Der Bot braucht die Berechtigung „Mitglieder bannen“.");
    }
    return actor;
}

function protectionReason(guild, member, actor, whitelist) {
    if (member.id === guild.client.user.id || member.user.bot) return "bot";
    if (member.id === guild.ownerId) return "owner";
    if (whitelist.users.includes(member.id)
        || member.roles.cache.some(role => whitelist.roles.includes(role.id))) return "whitelist";
    if (member.permissions.has(PermissionFlagsBits.Administrator)) return "admin";
    if (member.id === actor.id) return "actor";
    if (actor.id !== guild.ownerId && member.roles.highest.position >= actor.roles.highest.position) return "hierarchy";
    if (!member.bannable) return "unbannable";
    return null;
}

async function buildTargets(guild, actorId, { targetIds = null, limit = null } = {}) {
    const actor = await getActor(guild, actorId);
    const whitelist = massKick.getWhitelist(guild.id);
    const members = await massKick.fetchMembers(guild);
    const selected = targetIds ? new Set(targetIds) : null;
    const skipped = { whitelist: 0, owner: 0, admin: 0, bot: 0, actor: 0, hierarchy: 0, unbannable: 0 };
    const candidates = [];

    for (const member of members) {
        if (selected && !selected.has(member.id)) continue;
        const reason = protectionReason(guild, member, actor, whitelist);
        if (reason) {
            skipped[reason]++;
            continue;
        }
        candidates.push(member);
    }

    const totalEligible = candidates.length;
    const boundedLimit = Number.isInteger(limit) && limit > 0 ? limit : null;
    const targets = boundedLimit ? candidates.slice(0, boundedLimit) : candidates;
    return { actor, targets, totalEligible, skipped, memberCount: members.length };
}

function cleanExpiredPreviews() {
    const now = Date.now();
    for (const [token, preview] of previews) {
        if (preview.expiresAt <= now) previews.delete(token);
    }
    for (const [token, job] of jobs) {
        if (job.status !== "running" && job.finishedAt && now - job.finishedAt > 60 * 60 * 1000) jobs.delete(token);
    }
}

async function createPreview(guild, actorId, options = {}) {
    cleanExpiredPreviews();
    const result = await buildTargets(guild, actorId, options);
    if (!result.targets.length) throw new Error("Es gibt keine bannbaren Mitglieder, die nicht geschützt oder auf der Whitelist sind.");

    const token = randomUUID();
    const preview = {
        token,
        guildId: guild.id,
        actorId,
        targetIds: result.targets.map(member => member.id),
        reason: safeText(options.reason, 400),
        createdAt: Date.now(),
        expiresAt: Date.now() + PREVIEW_TTL_MS
    };
    previews.set(token, preview);

    return {
        token,
        targetCount: result.targets.length,
        totalEligible: result.totalEligible,
        memberCount: result.memberCount,
        skipped: result.skipped,
        limited: result.targets.length < result.totalEligible,
        sample: result.targets.slice(0, 8).map(member => safeText(member.user.tag, 64))
    };
}

function previewFor(token, guildId, actorId) {
    const preview = previews.get(token);
    if (!preview || preview.expiresAt <= Date.now()) {
        previews.delete(token);
        return null;
    }
    if (preview.guildId !== guildId || preview.actorId !== actorId) return null;
    return preview;
}

function formatJob(job) {
    const status = job.status === "running"
        ? `⏳ Bannvorgang läuft: ${job.done}/${job.total} gebannt, ${job.failed} fehlgeschlagen.`
        : job.status === "cancelled"
            ? `⏹️ Bannvorgang gestoppt: ${job.done}/${job.total} gebannt, ${job.failed} fehlgeschlagen.`
            : job.status === "failed"
                ? `❌ Bannvorgang abgebrochen: ${job.done}/${job.total} gebannt, ${job.failed} fehlgeschlagen.`
                : `✅ Bannvorgang fertig: ${job.done}/${job.total} gebannt, ${job.failed} fehlgeschlagen.`;
    const protectedCount = Object.values(job.skipReasons).reduce((sum, count) => sum + count, 0) + job.skipped;
    const details = [`Geschützte/zwischenzeitlich entfernte Mitglieder übersprungen: ${protectedCount}.`];
    if (job.stopReason) details.push(`Grund: ${safeText(job.stopReason, 160)}`);
    if (job.errors.length) details.push(`Fehler: ${job.errors.slice(0, 4).map(error => safeText(error, 130)).join("; ")}`);
    return [status, ...details].join("\n").slice(0, 1900);
}

function jobButtons(token, running) {
    if (!running) return [];
    return [new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`massban:status:${token}`).setLabel("Status aktualisieren").setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`massban:cancel:${token}`).setLabel("Abbrechen").setStyle(ButtonStyle.Danger)
    )];
}

async function runJob(guild, actor, job, targets) {
    for (const target of targets) {
        if (job.cancel) break;

        const currentActor = guild.members.cache.get(job.actorId);
        if (!currentActor?.permissions.has(PermissionFlagsBits.BanMembers)) {
            job.cancel = true;
            job.stopReason = "Deine Berechtigung zum Bannen wurde während des Vorgangs entfernt.";
            break;
        }
        if (!guild.members.me?.permissions.has(PermissionFlagsBits.BanMembers)) {
            job.cancel = true;
            job.stopReason = "Dem Bot fehlt während des Vorgangs die Berechtigung zum Bannen.";
            break;
        }

        try {
            const member = await guild.members.fetch(target.id).catch(() => null);
            if (!member) {
                job.skipped++;
                continue;
            }
            const reason = protectionReason(guild, member, currentActor || actor, massKick.getWhitelist(guild.id));
            if (reason) {
                job.skipped++;
                job.skipReasons[reason] = (job.skipReasons[reason] || 0) + 1;
                continue;
            }

            const note = job.reason ? `Mass ban: ${job.reason}` : "Mass ban";
            await member.ban({ reason: safeText(note, 500) });
            job.done++;
        } catch (error) {
            job.failed++;
            job.errors.push(`${safeText(target.user.tag, 48)}: ${safeText(error.message, 120)}`);
        }
        await sleep(BAN_DELAY_MS);
    }

    job.status = job.cancel ? "cancelled" : "finished";
    job.finishedAt = Date.now();
    if (activeJobsByGuild.get(guild.id) === job.token) activeJobsByGuild.delete(guild.id);
    console.log(`Mass ban ${job.status} in ${guild.name} (${guild.id}) by ${job.actorTag}: ${job.done} banned, ${job.failed} failed.`);
}

async function startJob(guild, token, actorId) {
    const preview = previewFor(token, guild.id, actorId);
    if (!preview) throw new Error("Diese Vorschau ist abgelaufen oder gehört nicht zu dir. Starte /massban erneut.");
    if (activeJobsByGuild.has(guild.id)) throw new Error("Auf diesem Server läuft bereits ein Massban-Vorgang.");

    // Reserve the server before fetching members so two confirmations cannot start parallel jobs.
    activeJobsByGuild.set(guild.id, token);
    try {
        const result = await buildTargets(guild, actorId, { targetIds: preview.targetIds });
        if (!result.targets.length) throw new Error("Es sind keine Ziele mehr übrig; Whitelist und Schutzregeln wurden erneut geprüft.");

        const job = {
            token,
            guildId: guild.id,
            actorId,
            actorTag: safeText(result.actor.user.tag, 64),
            reason: preview.reason,
            status: "running",
            total: result.targets.length,
            done: 0,
            failed: 0,
            skipped: 0,
            skipReasons: {},
            errors: [],
            cancel: false,
            startedAt: Date.now(),
            finishedAt: null
        };
        previews.delete(token);
        jobs.set(token, job);
        void runJob(guild, result.actor, job, result.targets).catch(error => {
            job.status = "failed";
            job.stopReason = safeText(error.message, 160);
            job.finishedAt = Date.now();
            if (activeJobsByGuild.get(guild.id) === token) activeJobsByGuild.delete(guild.id);
        });
        return publicJob(job);
    } catch (error) {
        if (activeJobsByGuild.get(guild.id) === token) activeJobsByGuild.delete(guild.id);
        throw error;
    }
}

function getJob(token, guildId, actorId) {
    const job = jobs.get(token);
    if (!job || job.guildId !== guildId || job.actorId !== actorId) return null;
    return publicJob(job);
}

function cancelJob(token, guildId, actorId) {
    const job = jobs.get(token);
    if (!job || job.guildId !== guildId || job.actorId !== actorId) throw new Error("Dieser Bannvorgang gehört nicht zu dir.");
    if (job.status !== "running") throw new Error("Der Bannvorgang läuft nicht mehr.");
    job.cancel = true;
    return publicJob(job);
}

async function handleButton(interaction) {
    const [, action, token] = interaction.customId.split(":");
    if (!interaction.guild || !token) {
        return interaction.update({ content: "Diese Aktion ist nur im Server verfügbar.", components: [] });
    }

    if (action === "confirm") {
        const preview = previewFor(token, interaction.guildId, interaction.user.id);
        if (!preview) {
            return interaction.update({ content: "Die Vorschau ist abgelaufen. Starte /massban erneut.", components: [] });
        }
        await interaction.deferUpdate();
        try {
            const job = await startJob(interaction.guild, token, interaction.user.id);
            return interaction.editReply({
                content: `${formatJob(job)}\nDie Statusmeldung ist nur für dich sichtbar.`,
                components: jobButtons(token, job.status === "running"),
                allowedMentions: { parse: [] }
            });
        } catch (error) {
            return interaction.editReply({ content: `❌ ${safeText(error.message, 300)}`, components: [] });
        }
    }

    if (action === "discard") {
        const preview = previewFor(token, interaction.guildId, interaction.user.id);
        if (preview) previews.delete(token);
        return interaction.update({ content: "Vorschau verworfen. Es wurde niemand gebannt.", components: [] });
    }

    const job = getJob(token, interaction.guildId, interaction.user.id);
    if (!job) return interaction.update({ content: "Dieser Bannvorgang gehört nicht zu dir.", components: [] });

    if (action === "cancel") {
        try {
            cancelJob(token, interaction.guildId, interaction.user.id);
        } catch (error) {
            return interaction.update({ content: `❌ ${safeText(error.message, 300)}`, components: [] });
        }
    } else if (action !== "status") {
        return interaction.update({ content: "Unbekannte Aktion.", components: [] });
    }

    const current = getJob(token, interaction.guildId, interaction.user.id);
    return interaction.update({
        content: `${formatJob(current)}\nDie Statusmeldung ist nur für dich sichtbar.`,
        components: jobButtons(token, current.status === "running"),
        allowedMentions: { parse: [] }
    });
}

module.exports = { createPreview, handleButton };
