const {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    PermissionFlagsBits,
    SlashCommandBuilder
} = require("discord.js");
const massBan = require("../utils/massBan");

module.exports = {
    data: new SlashCommandBuilder()
        .setName("massban")
        .setDescription("Zeigt eine private Vorschau und startet erst nach Bestätigung einen Massban.")
        .addIntegerOption(option => option
            .setName("limit")
            .setDescription("Optional: höchstens so viele Mitglieder bannen (1–1000). Ohne Limit alle passenden.")
            .setMinValue(1)
            .setMaxValue(1000)
            .setRequired(false))
        .addStringOption(option => option
            .setName("grund")
            .setDescription("Grund für den Eintrag im Discord-Audit-Log.")
            .setMaxLength(400)
            .setRequired(false))
        .setDefaultMemberPermissions(PermissionFlagsBits.BanMembers),

    async execute(interaction) {
        if (!interaction.inGuild()) {
            return interaction.reply({ content: "Dieser Befehl funktioniert nur auf einem Server.", ephemeral: true });
        }
        if (!interaction.memberPermissions?.has(PermissionFlagsBits.BanMembers)) {
            return interaction.reply({ content: "Du brauchst die Berechtigung „Mitglieder bannen“.", ephemeral: true });
        }

        await interaction.deferReply({ ephemeral: true });
        try {
            const preview = await massBan.createPreview(interaction.guild, interaction.user.id, {
                limit: interaction.options.getInteger("limit"),
                reason: interaction.options.getString("grund")
            });
            const protectedCount = Object.values(preview.skipped).reduce((sum, count) => sum + count, 0);
            const lines = [
                `🔎 **Private Vorschau:** ${preview.targetCount} von ${preview.memberCount} Mitgliedern würden gebannt.`,
                `Geschützt/übersprungen: ${protectedCount} (Whitelist, Serverbesitzer, Admins, Bots, Rollenrang oder Bot-Rolle).`,
                preview.limited ? `Das Limit greift; insgesamt wären ${preview.totalEligible} Mitglieder passend.` : "Whitelist und Schutzregeln wurden berücksichtigt."
            ];
            if (preview.sample.length) lines.push(`Beispiele: ${preview.sample.join(", ")}`);
            lines.push("Nur du kannst diese Vorschau und die Bestätigung sehen. Die Bannaktionen selbst erscheinen im Audit-Log des Servers.");

            const row = new ActionRowBuilder().addComponents(
                new ButtonBuilder().setCustomId(`massban:confirm:${preview.token}`).setLabel("Bannvorgang starten").setStyle(ButtonStyle.Danger),
                new ButtonBuilder().setCustomId(`massban:discard:${preview.token}`).setLabel("Verwerfen").setStyle(ButtonStyle.Secondary)
            );
            return interaction.editReply({
                content: lines.join("\n"),
                components: [row],
                allowedMentions: { parse: [] }
            });
        } catch (error) {
            return interaction.editReply({ content: `❌ ${String(error.message || "Fehler").slice(0, 500)}`, components: [] });
        }
    }
};
