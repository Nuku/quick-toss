import { createCatalog } from "./catalog.js";
import { canReplaceCoreSound, playClatter, preloadClatter } from "./clatter.js";
import { getDice, MAX_ROLL_DICE } from "./results.js";
import { registerMlpInteriors } from "./mlp-interiors.js";
import { registerPonyfinderInteriors } from "./ponyfinder-interiors.js";
import { closePreview, mountPreview } from "./preview.js";
import { DEFAULT_DICE_SCALE, DICE_SCALE_RANGE } from "./scale.js";

const ID = "quick-toss";
const ROLL_QUERY = `${ID}.animateRoll`;
const LEGACY_MODES = { roll: "public", publicroll: "public", gmroll: "gm", blindroll: "blind", selfroll: "self" };
const HIDDEN = "quick-toss-pending";
const preferences = ["system", "colorset", "texture"];
const pending = new Map();
const rollCounts = new WeakMap();
let enabled = false;
let driver;
let renderer;
let settingsRefresh = false;

function refreshSettings() {
    if (!enabled || settingsRefresh) return;
    settingsRefresh = true;
    queueMicrotask(() => {
        settingsRefresh = false;
        const choices = catalog.choices(game.i18n.localize.bind(game.i18n));
        for (const key of preferences) {
            const config = game.settings.settings.get(`${ID}.${key}`);
            if (!config) continue;
            const saved = game.settings.get(ID, key);
            if (saved && !Object.hasOwn(choices[key], saved)) choices[key][saved] = `${saved} (unavailable)`;
            config.choices = choices[key];
        }
        preloadAppearance();
    });
}

const catalog = createCatalog(refreshSettings);
const setting = (key) => game.settings.get(ID, key);
const appearance = () => Object.fromEntries(preferences.map((key) => [key, setting(key)]));

function canAnimate() {
    return enabled && setting("animation") && !document.hidden && !api.messageHookDisabled;
}

function rendererPromise() {
    driver ??= import("../dist/renderer.js")
        .then(({ createRenderer }) => {
            renderer = createRenderer(playClatter, setting("diceScale"));
            return renderer;
        })
        .catch((error) => {
            console.warn("Quick Toss | Dice renderer unavailable", error);
            return null;
        });
    return driver;
}

function preloadAppearance() {
    if (!canAnimate()) return;
    const look = appearance();
    const die = catalog.previewDie(look.system);
    const spec = catalog.resolve(die, look);
    if (!spec.preset && !spec.texture) return;
    const prepare = async () => {
        if (!canAnimate() || preferences.some((key) => setting(key) !== look[key])) return;
        try {
            const instance = await rendererPromise();
            await instance?.preload({ ...die, ...spec });
        } catch (error) {
            console.debug("Quick Toss | Could not preload dice skin", error);
        }
    };
    if (globalThis.requestIdleCallback) requestIdleCallback(prepare, { timeout: 2000 });
    else setTimeout(prepare, 0);
}

function hide(entry, html) {
    if (!html?.classList || entry.elements.has(html)) return;
    entry.elements.add(html);
    html.classList.add(HIDDEN);
}

function renderedCards(id) {
    return document.querySelectorAll(`[data-message-id="${CSS.escape(id)}"]`);
}

function reveal(entry, shown) {
    if (pending.get(entry.id) !== entry) return;
    pending.delete(entry.id);
    clearTimeout(entry.timeout);
    entry.message._dice3danimating = false;
    const scrollTargets = new Set();
    for (const html of renderedCards(entry.id)) {
        if (html.classList.contains(HIDDEN)) entry.elements.add(html);
    }
    for (const html of entry.elements) {
        const scroll = html.closest(".chat-scroll");
        if (scroll && scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 60) scrollTargets.add(scroll);
        html.classList.remove(HIDDEN);
    }
    for (const scroll of scrollTargets) scroll.scrollTop = scroll.scrollHeight;
    entry.resolve(shown);
    Hooks.callAll("diceSoNiceRollComplete", entry.id);
}

async function toss(dice, count, look, entry) {
    const instance = await rendererPromise();
    if (!instance || !canAnimate() || (entry && pending.get(entry.id) !== entry)) return false;
    return instance.toss(dice.map((die) => ({ ...die, ...catalog.resolve(die, look) })), count, entry?.playSound);
}

function getInlineRolls(message) {
    if (!message.content?.includes("inline-result")) return [];
    const template = document.createElement("template");
    template.innerHTML = message.content;
    const rolls = [];
    const results = template.content.querySelectorAll(".inline-roll.inline-result[data-roll]:not(.inline-dsn-hidden)");
    for (const result of results) {
        if (!message.isAuthor && result.closest("section.secret:not(.revealed)")) continue;
        try {
            const data = result.dataset.roll;
            let json = data;
            if (!data.startsWith("{")) {
                try {
                    json = decodeURIComponent(data);
                } catch {
                    // Foundry also used legacy escaping for serialized rolls.
                    json = unescape(data);
                }
            }
            rolls.push(foundry.dice.Roll.fromJSON(json));
        } catch {
            // An invalid inline result should not block other dice in the message.
        }
    }
    return rolls;
}

function startChatToss(message, rolls) {
    if (!canAnimate() || !message.isContentVisible || pending.has(message.id)) return;
    const dsn = message.flags?.["dice-so-nice"];
    if (dsn?.enabled === false || dsn?.persistent) return;
    rolls ??= [...message.rolls, ...getInlineRolls(message)];
    const { dice, count } = getDice(rolls);
    if (!dice.length) return;
    const look = message.getFlag(ID, "appearance");
    const playSound = message.sound !== "sounds/dice.wav" || canReplaceCoreSound();
    const entry = { id: message.id, message, playSound, elements: new Set() };
    entry.promise = new Promise((resolve) => { entry.resolve = resolve; });
    pending.set(entry.id, entry);
    message._dice3danimating = true;
    entry.timeout = setTimeout(() => reveal(entry, false), 1800);
    for (const html of renderedCards(entry.id)) hide(entry, html);
    if (playSound && message.sound === "sounds/dice.wav") delete message.sound;
    Hooks.callAll("diceSoNiceMessageProcessed", entry.id, { willTrigger3DRoll: true });

    toss(dice, count, look, entry)
        .then((shown) => reveal(entry, shown))
        .catch((error) => {
            console.warn("Quick Toss | Could not show roll", error);
            reveal(entry, false);
        });
}

async function animateDirect({ dice, count, author, look }) {
    if (!canAnimate() || !Array.isArray(dice) || !dice.length || dice.length > MAX_ROLL_DICE
        || !Number.isInteger(count) || count < 1
        || !dice.every((die) => typeof die?.type === "string" && Number.isInteger(die.value))) return false;
    try {
        return await toss(dice, count, look ?? (author === game.user.id ? appearance() : {}));
    } catch (error) {
        console.warn("Quick Toss | Could not animate a direct roll", error);
        return false;
    }
}

const api = Object.assign(catalog.api, {
    messageHookDisabled: false,
    isEnabled: canAnimate,
    async waitFor3DAnimationByMessageID(id) {
        // Let the synchronous createChatMessage listeners set the gate first.
        await null;
        return pending.get(id)?.promise ?? true;
    },
    async showForRoll(roll, user = game.user, _synchronize = false, whisper = null, blind = false) {
        if (!canAnimate()) return false;
        if (whisper?.length && !whisper.includes(game.user.id) && (blind || user?.id !== game.user.id)) return false;
        if (blind && !whisper?.includes(game.user.id)) return false;
        const { dice, count } = getDice([roll]);
        return dice.length ? toss(dice, count, user?.id === game.user.id ? appearance() : {}) : false;
    },
    async animateRoll(roll, messageData = {}, { messageMode } = {}) {
        const { dice, count } = getDice([roll]);
        if (!dice.length) return false;

        const source = messageData?.toObject?.() ?? messageData ?? {};
        const author = source.author?.id ?? source.author ?? game.user.id;
        const visibility = {
            speaker: source.speaker,
            whisper: source.whisper?.map((user) => user?.id ?? user) ?? [],
            blind: Boolean(source.blind),
        };
        if (messageMode || (source.whisper === undefined && source.blind === undefined)) {
            ChatMessage.applyMode(visibility, LEGACY_MODES[messageMode] ?? messageMode);
        }
        const canSee = (user) => {
            if (user.id === author) return !visibility.blind || user.isGM;
            if (visibility.whisper.length) return visibility.whisper.includes(user.id);
            return !visibility.blind || user.isGM;
        };
        const data = { dice, count, author, look: author === game.user.id ? appearance() : undefined };

        // Send only to eligible users. Module socket broadcasts also reach users who cannot see private rolls.
        if (game.user.hasPermission("QUERY_USER")) {
            const recipients = game.users.filter((user) => user.active && user.id !== game.user.id && canSee(user));
            if (recipients.length) void game.user.constructor.queryMany(recipients, ROLL_QUERY, data, { timeout: 2500 })
                .catch((error) => console.debug("Quick Toss | Could not send direct roll", error));
        }
        return canSee(game.user) ? animateDirect(data) : false;
    },
});

Hooks.once("init", () => {
    CONFIG.queries[ROLL_QUERY] = animateDirect;
    game.settings.register(ID, "animation", {
        name: "Animate dice",
        hint: "Show dice tosses on this device.",
        scope: "client", config: true, type: Boolean, default: true,
        onChange: (value) => {
            if (!value) stopAnimations();
            else if (canAnimate()) {
                void preloadClatter();
                void rendererPromise();
                preloadAppearance();
            }
        },
    });
    const entries = {
        system: ["Dice preset", "The dice set other players see when you roll.", "standard"],
        colorset: ["Dice theme", "Override the preset’s color palette.", ""],
        texture: ["Dice texture", "Override the preset’s surface pattern.", ""],
    };
    for (const [key, [name, hint, defaultValue]] of Object.entries(entries)) {
        game.settings.register(ID, key, {
            name, hint, scope: "user", config: true, type: String, default: defaultValue, choices: {},
            onChange: preloadAppearance,
        });
    }
    game.settings.register(ID, "diceScale", {
        name: "Dice size (%)",
        hint: "Set the size of dice on your screen. Large rolls may shrink to fit.",
        scope: "user", config: true, type: Number, default: DEFAULT_DICE_SCALE, range: DICE_SCALE_RANGE,
        onChange: (value) => renderer?.setScale(value),
    });
});

Hooks.once("ready", () => {
    if (["dice-so-nice", "dicer"].some((id) => game.modules.get(id)?.active) || game.dice3d) {
        ui.notifications.warn("Quick Toss is idle because another dice renderer is active.");
        return;
    }
    enabled = true;
    game.modules.get(ID).api = api;
    game.dice3d = api;
    Hooks.callAll("diceSoNiceInit", api);
    Hooks.callAll("diceSoNiceReady", api);
    registerPonyfinderInteriors(catalog);
    void registerMlpInteriors(api);
    refreshSettings();
    if (canAnimate()) {
        void preloadClatter();
        if (globalThis.requestIdleCallback) requestIdleCallback(() => void rendererPromise(), { timeout: 2000 });
        else setTimeout(() => void rendererPromise(), 0);
    }
});

Hooks.on("renderSettingsConfig", (app, html) => {
    if (!enabled) return;
    mountPreview(app, html, catalog, async (spec, signal) => {
        if (signal.aborted) return null;
        const instance = await rendererPromise();
        return signal.aborted ? null : instance?.preview(spec, signal);
    });
});

Hooks.on("closeSettingsConfig", closePreview);

Hooks.on("preCreateChatMessage", (message) => {
    if (!enabled || (!message.isRoll && !message.content?.includes("inline-result"))) return;
    message.updateSource({ [`flags.${ID}.appearance`]: appearance() });
});

Hooks.on("createChatMessage", (message) => {
    if (!enabled) return;
    rollCounts.set(message, message.rolls.length);
    startChatToss(message);
});

Hooks.on("updateChatMessage", (message, changes) => {
    if (!enabled || !Object.hasOwn(changes, "rolls")) return;
    const previous = rollCounts.get(message);
    rollCounts.set(message, message.rolls.length);
    if (previous !== undefined && message.rolls.length > previous) {
        startChatToss(message, message.rolls.slice(previous));
    }
});

Hooks.on("renderChatMessageHTML", (message, html) => {
    if (!enabled) return;
    if (!rollCounts.has(message)) rollCounts.set(message, message.rolls.length);
    const entry = pending.get(message.id);
    if (entry) hide(entry, html);
});

Hooks.on("deleteChatMessage", (message) => {
    const entry = pending.get(message.id);
    if (entry) reveal(entry, false);
});

function stopAnimations() {
    renderer?.clear();
    for (const entry of pending.values()) reveal(entry, false);
}

document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopAnimations();
});
