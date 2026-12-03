const { randomUUID } = require("node:crypto");
const {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    SlashCommandBuilder
} = require("discord.js");

const PREVIEW_TTL_MS = 5 * 60 * 1000;
const previews = new Map();

function safeText(value, maxLength = 100) {
    return String(value || "").replace(/[@`\r\n]/g, " ").slice(0, maxLength);
}

async function getBotOwnerId(client) {
    const configuredId = process.env.BOT_OWNER_ID?.trim();
    if (configuredId) return configuredId;

    let application = client.application;
    if (!application) return null;
    if (!application.owner) {
        try {
            application = await application.fetch();
        } catch {
            return null;
        }
    }

    const owner = application.owner;
    return owner?.ownerId || owner?.id || null;
}

async function isBotOwner(client, userId) {
    const ownerId = await getBotOwnerId(client);
    return Boolean(ownerId && ownerId === userId);
}

function cleanExpiredPreviews() {
    const now = Date.now();
    for (const [token, preview] of previews) {
        if (preview.expiresAt <= now) previews.delete(token);
    }
}

function previewButtons(token) {
    return [new ActionRowBuilder().addComponents(
        new ButtonBuilder()
            .setCustomId(`leaveall:confirm:${token}`)
            .setLabel("Alle Server verlassen")
            .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
            .setCustomId(`leaveall:cancel:${token}`)
            .setLabel("Abbrechen")
            .setStyle(ButtonStyle.Secondary)
    )];
}

function shortGuildList(guilds) {
    const names = guilds.slice(0, 8).map(guild => safeText(guild.name, 50));
    return names.length ? `\nServer: ${names.join(", ")}${guilds.length > names.length ? " …" : ""}` : "";
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName("leaveall")
        .setDescription("Lässt den Bot nach deiner Bestätigung alle Server verlassen."),

    async execute(interaction) {
        if (!interaction.inGuild()) {
            return interaction.reply({ content: "Nutze diesen Befehl in einem Server.", ephemeral: true });
        }
        if (!await isBotOwner(interaction.client, interaction.user.id)) {
            return interaction.reply({
                content: "Nur der Besitzer dieser Bot-Anwendung kann diesen Befehl benutzen.",
                ephemeral: true
            });
        }

        cleanExpiredPreviews();
        const guilds = [...interaction.client.guilds.cache.values()];
        if (!guilds.length) {
            return interaction.reply({ content: "Der Bot ist bereits auf keinem Server.", ephemeral: true });
        }

        const token = randomUUID();
        previews.set(token, {
            token,
            actorId: interaction.user.id,
            expiresAt: Date.now() + PREVIEW_TTL_MS
        });

        return interaction.reply({
            content: `⚠️ Der Bot ist auf **${guilds.length} Servern**. Nach deiner Bestätigung verlässt er alle davon.${shortGuildList(guilds)}\n\nNur du siehst diese Vorschau. Die Aktion kann nicht rückgängig gemacht werden; der Bot müsste anschließend neu eingeladen werden.`,
            components: previewButtons(token),
            allowedMentions: { parse: [] },
            ephemeral: true
        });
    },

    async handleButton(interaction) {
        const [, action, token] = interaction.customId.split(":");
        const preview = previews.get(token);

        if (!preview || preview.expiresAt <= Date.now()) {
            previews.delete(token);
            return interaction.update({ content: "Die Vorschau ist abgelaufen. Starte /leaveall erneut.", components: [] });
        }
        if (preview.actorId !== interaction.user.id || !await isBotOwner(interaction.client, interaction.user.id)) {
            return interaction.update({ content: "Nur der Bot-Besitzer kann diese Vorschau bestätigen.", components: [] });
        }
        if (action === "cancel") {
            previews.delete(token);
            return interaction.update({ content: "Abgebrochen. Der Bot bleibt auf allen Servern.", components: [] });
        }
        if (action !== "confirm") {
            return interaction.update({ content: "Unbekannte Aktion.", components: [] });
        }

        previews.delete(token);
        const guilds = [...interaction.client.guilds.cache.values()];
        const currentGuildId = interaction.guildId;
        const orderedGuilds = [
            ...guilds.filter(guild => guild.id !== currentGuildId),
            ...guilds.filter(guild => guild.id === currentGuildId)
        ];

        await interaction.update({
            content: `⏳ Der Bot verlässt jetzt ${orderedGuilds.length} Server. Diese Statusmeldung ist nur für dich sichtbar.`,
            components: [],
            allowedMentions: { parse: [] }
        });

        let left = 0;
        const failed = [];
        for (const guild of orderedGuilds) {
            try {
                await guild.leave();
                left++;
            } catch (error) {
                failed.push(`${safeText(guild.name, 40)}: ${safeText(error.message, 100)}`);
            }
        }

        const result = [`✅ Der Bot hat ${left} von ${orderedGuilds.length} Servern verlassen.`];
        if (failed.length) result.push(`Nicht verlassen: ${failed.slice(0, 5).join("; ")}`);
        return interaction.followUp({
            content: result.join("\n").slice(0, 1900),
            ephemeral: true,
            allowedMentions: { parse: [] }
        }).catch(error => {
            console.warn("Could not send the private leaveall result:", error.message);
        });
    }
};
