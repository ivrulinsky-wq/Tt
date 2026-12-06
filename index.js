/**
 * Dynamic Story HUD & Relationship Tracker (Mobile Edition v1.1.1)
 * SillyTavern Third-Party Extension (`st-story-hud`)
 *
 * Mobile-first floating status pill + swipeable bottom sheet drawer with:
 * - Multi-character tracking for SillyTavern Group Chats & ad-hoc NPCs
 * - Event-sourced forward replay for swipe/edit/delete timeline rollbacks
 * - Prompt injection supporting compact per-speaker or full multi-character JSON
 * - Non-destructive DOM hiding with debug toggle
 * - Touch-friendly inline manual overrides persisted per branch
 */

import {
    getContext,
    extension_settings,
    saveMetadataDebounced,
} from '../../../extensions.js';

import {
    eventSource,
    event_types,
    setExtensionPrompt,
    extension_prompt_types,
    saveSettingsDebounced,
} from '../../../../script.js';

// ============================================================================
// Constants & Default Prompt Templates
// ============================================================================

const MODULE_NAME = 'st_story_hud';
const PROMPT_KEY = 'st_story_hud_injector';
const SETTINGS_HTML_URL = new URL('./settings.html', import.meta.url).href;
const PROMPT_ROLES = Object.freeze({ SYSTEM: 0, USER: 1, ASSISTANT: 2 });

const DEFAULT_SOLO_PROMPT = `[Story HUD System Instruction]
At the very end of every response, append an updated status block wrapped strictly in <st_hud> and </st_hud> tags containing valid JSON (no markdown code fences, no commentary after </st_hud>).

Current HUD State:
{{state}}

Required JSON schema:
<st_hud>
{
  "location": "String",
  "time": "String (e.g., 23:15, Day 2)",
  "mood": "String",
  "affinity": 0,
  "affinity_delta": 0,
  "thought": "Short hidden inner monologue (max 15 words)",
  "flags": ["Array of active status tags or key items"]
}
</st_hud>
Rules:
- Keep "affinity" between -100 and 100; set "affinity_delta" to the integer change from the previous turn.
- Keep "thought" concise (max 15 words), reflecting {{char}}'s private feelings.
- Update "flags" only with relevant active statuses, quests, or key inventory items.`;

const DEFAULT_GROUP_SPEAKER_PROMPT = `[Story HUD System Instruction — Group Mode]
At the very end of every response, append an updated status block for {{char}} and the shared scene, wrapped strictly in <st_hud> and </st_hud> tags containing valid JSON (no markdown code fences, no commentary after </st_hud>).

Current Group HUD State:
{{state}}

Required JSON schema (update shared scene + {{char}}'s personal stats):
<st_hud>
{
  "character": "{{char}}",
  "location": "String",
  "time": "String (e.g., 23:15, Day 2)",
  "mood": "String",
  "affinity": 0,
  "affinity_delta": 0,
  "thought": "Short hidden inner monologue for {{char}} (max 15 words)",
  "flags": ["Array of shared active status tags or key items"]
}
</st_hud>
Rules:
- Always set "character" to "{{char}}" and base "affinity" / "affinity_delta" on {{char}}'s prior affinity above (-100 to 100).
- Keep "thought" private to {{char}} (max 15 words).
- Keep "location", "time", and "flags" consistent across the group scene.`;

const DEFAULT_GROUP_ALL_PROMPT = `[Story HUD System Instruction — Multi-Character Mode]
At the very end of every response, append an updated group status block wrapped strictly in <st_hud> and </st_hud> tags containing valid JSON (no markdown code fences, no commentary after </st_hud>).

Current Group HUD State:
{{state}}

Required JSON schema:
<st_hud>
{
  "location": "String",
  "time": "String (e.g., 23:15, Day 2)",
  "flags": ["Array of shared active status tags or key items"],
  "characters": {
    "{{char}}": {
      "mood": "String",
      "affinity": 0,
      "affinity_delta": 0,
      "thought": "Short hidden inner monologue (max 15 words)"
    }
  }
}
</st_hud>
Rules:
- Include "{{char}}" and any other characters who reacted or changed state in this turn under "characters".
- Keep every character's "affinity" between -100 and 100, and set "affinity_delta" to their change on this turn.
- Keep each character's "thought" concise (max 15 words).`;

const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    pillPosition: 'top-right',       // 'top-right' | 'top-center' | 'above-input'
    groupPromptMode: 'speaker',      // 'speaker' | 'all'
    groupAutoFollow: true,
    injectionDepth: 1,
    injectionRole: 'system',         // 'system' | 'user'
    promptTemplate: '',              // Blank => dynamically uses built-in solo/group template
    debugShowRaw: false,
});

const DEFAULT_SCENE_STATE = Object.freeze({
    location: 'Unknown',
    time: 'Day 1, 12:00',
    flags: [],
});

const DEFAULT_CHAR_STATE = Object.freeze({
    mood: 'Neutral',
    affinity: 0,
    affinity_delta: 0,
    thought: 'No inner thoughts recorded yet.',
});

const MOOD_PRESETS = [
    'Neutral', 'Happy', 'Playful', 'Flirty', 'Shy',
    'Calm', 'Curious', 'Suspicious', 'Anxious', 'Sad', 'Angry',
];

const HUD_TAG_REGEX = /<st_hud\b[^>]*>([\s\S]*?)<\/st_hud>/gi;
const HUD_PARTIAL_REGEX = /<st_hud\b[^>]*>[\s\S]*$/i;

// ============================================================================
// Runtime State
// ============================================================================

let hudState = createEmptyHudState();
let selectedCharacterName = '';
let isManualOverrideActive = false;
let isSheetOpen = false;
let activeEditorField = null;
let chatObserver = null;
let domScanTimer = null;

// Cache of known avatar paths for current chat characters (name -> url)
let characterAvatarMap = new Map();

// Drag gesture state for Bottom Sheet
const dragState = {
    active: false,
    startY: 0,
    currentY: 0,
    startTime: 0,
};

// ============================================================================
// Utility & Character Resolution Helpers
// ============================================================================

function createEmptyHudState() {
    return {
        location: DEFAULT_SCENE_STATE.location,
        time: DEFAULT_SCENE_STATE.time,
        flags: [],
        activeCharacter: '',
        characters: {}, // { [name]: { mood, affinity, affinity_delta, thought, isGroupMember? } }
    };
}

function clampInt(value, min, max, fallback = 0) {
    const num = Number(value);
    if (!Number.isFinite(num)) return fallback;
    return Math.max(min, Math.min(max, Math.round(num)));
}

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function cloneCharState(charObj) {
    return {
        mood: typeof charObj?.mood === 'string' && charObj.mood.trim()
            ? charObj.mood.trim()
            : DEFAULT_CHAR_STATE.mood,
        affinity: clampInt(charObj?.affinity, -100, 100, 0),
        affinity_delta: clampInt(charObj?.affinity_delta, -100, 100, 0),
        thought: typeof charObj?.thought === 'string' && charObj.thought.trim()
            ? charObj.thought.trim()
            : DEFAULT_CHAR_STATE.thought,
    };
}

function sanitizeFlags(flags) {
    if (!Array.isArray(flags)) return [];
    return flags
        .map((f) => String(f ?? '').trim())
        .filter((f) => f.length > 0);
}

/**
 * Case-insensitive character key lookup to prevent duplicates like "Alice" vs "alice".
 */
function findCharKey(charactersMap, candidateName) {
    if (!candidateName || typeof candidateName !== 'string') return null;
    const trimmed = candidateName.trim();
    if (!trimmed) return null;
    if (Object.prototype.hasOwnProperty.call(charactersMap, trimmed)) {
        return trimmed;
    }
    const lower = trimmed.toLowerCase();
    for (const existingKey of Object.keys(charactersMap)) {
        if (existingKey.toLowerCase() === lower) {
            return existingKey;
        }
    }
    return null;
}

function getSettings() {
    if (!extension_settings[MODULE_NAME]) {
        extension_settings[MODULE_NAME] = { ...DEFAULT_SETTINGS };
    }
    const settings = extension_settings[MODULE_NAME];
    for (const [key, val] of Object.entries(DEFAULT_SETTINGS)) {
        if (settings[key] === undefined) {
            settings[key] = val;
        }
    }
    return settings;
}

/**
 * Detects whether the active SillyTavern chat is a group chat and returns
 * roster metadata (names + avatar URLs) from SillyTavern's context.
 */
function getChatRosterInfo() {
    const context = getContext();
    const isGroup = Boolean(context?.groupId);
    const roster = [];
    const seen = new Set();

    characterAvatarMap = new Map();

    const addMember = (name, avatarFile, isNative = true) => {
        const cleanName = String(name || '').trim();
        if (!cleanName || seen.has(cleanName.toLowerCase())) return;
        seen.add(cleanName.toLowerCase());
        const avatarUrl = avatarFile ? `/characters/${encodeURIComponent(avatarFile)}` : '';
        if (avatarUrl) {
            characterAvatarMap.set(cleanName.toLowerCase(), avatarUrl);
        }
        roster.push({ name: cleanName, avatarUrl, isNative });
    };

    if (isGroup && Array.isArray(context?.groups)) {
        const activeGroup = context.groups.find((g) => String(g.id) === String(context.groupId));
        const memberAvatars = Array.isArray(activeGroup?.members) ? activeGroup.members : [];
        const allChars = Array.isArray(context?.characters) ? context.characters : [];

        for (const avatarFile of memberAvatars) {
            const charObj = allChars.find((c) => c?.avatar === avatarFile);
            if (charObj?.name) {
                addMember(charObj.name, charObj.avatar, true);
            }
        }
    } else if (context) {
        const charIdx = context.characterId;
        const charObj = Array.isArray(context.characters) ? context.characters[charIdx] : null;
        const soloName = charObj?.name || context.name2 || 'Character';
        addMember(soloName, charObj?.avatar || '', true);
    }

    // Also inspect chat history for avatars of speakers (e.g. removed group members)
    const chat = Array.isArray(context?.chat) ? context.chat : [];
    for (const msg of chat) {
        if (!msg || msg.is_user || msg.is_system) continue;
        const speaker = String(msg.name || '').trim();
        if (!speaker) continue;
        const avatarFile = msg.original_avatar || '';
        if (avatarFile && !characterAvatarMap.has(speaker.toLowerCase())) {
            characterAvatarMap.set(speaker.toLowerCase(), `/characters/${encodeURIComponent(avatarFile)}`);
        }
    }

    return {
        isGroup,
        roster,
        nativeNames: new Set(roster.map((r) => r.name.toLowerCase())),
        fallbackName: roster[0]?.name || context?.name2 || 'Character',
    };
}

function isMultiCharacterMode() {
    const context = getContext();
    return Boolean(context?.groupId) || Object.keys(hudState.characters).length > 1;
}

function getCharacterInitials(name) {
    const parts = String(name || '?').trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return '?';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[1][0]).toUpperCase();
}

function getMoodEmoji(mood) {
    const m = String(mood || '').toLowerCase();
    if (/love|ador|devot|affection|smitten/.test(m)) return '🥰';
    if (/flirt|seduc|teas|smirk|cheeky|horny|lust/.test(m)) return '😏';
    if (/blush|shy|embarrass|fluster/.test(m)) return '😳';
    if (/happy|joy|cheer|delight|excit|glad|elated/.test(m)) return '😊';
    if (/playful|amus|mischiev|gidd/.test(m)) return '😄';
    if (/furi|enrag|hatred|hostil|livid/.test(m)) return '🤬';
    if (/angr|annoy|irritat|mad|frustrat|grump/.test(m)) return '😠';
    if (/cry|sob|heartbr|devastat|grief/.test(m)) return '😭';
    if (/sad|melanchol|down|lonely|gloom|hurt/.test(m)) return '😢';
    if (/scar|terrif|fear|panic|dread/.test(m)) return '😨';
    if (/anxi|nerv|worr|tens|uneas|stress/.test(m)) return '😰';
    if (/shock|surpris|stun|astonish/.test(m)) return '😲';
    if (/suspici|skeptic|distrust|wary|guard/.test(m)) return '🤨';
    if (/curio|intrig|interest|wonder/.test(m)) return '🧐';
    if (/thought|pensiv|contemplat|ponder|focus/.test(m)) return '🤔';
    if (/calm|seren|peace|relax|content/.test(m)) return '😌';
    if (/tired|sleep|exhaust|bored|weary/.test(m)) return '😴';
    if (/cold|stoic|aloof|indiffer|distant/.test(m)) return '🧊';
    if (/determin|resolv|confid|proud|smug/.test(m)) return '😤';
    return '✨';
}

function getAffinityMeta(score) {
    if (score <= -60) return { tier: 'Hostile', gradient: 'linear-gradient(90deg, #991b1b, #ef4444)', color: '#f87171' };
    if (score <= -20) return { tier: 'Cold', gradient: 'linear-gradient(90deg, #b91c1c, #f97316)', color: '#fb923c' };
    if (score < 20)   return { tier: 'Neutral', gradient: 'linear-gradient(90deg, #d97706, #fbbf24)', color: '#fbbf24' };
    if (score < 55)   return { tier: 'Warm', gradient: 'linear-gradient(90deg, #059669, #34d399)', color: '#34d399' };
    if (score < 80)   return { tier: 'Close', gradient: 'linear-gradient(90deg, #2563eb, #60a5fa)', color: '#60a5fa' };
    return { tier: 'Devoted', gradient: 'linear-gradient(90deg, #db2777, #f472b6)', color: '#f472b6' };
}

// ============================================================================
// Safe JSON Extraction & Parsing
// ============================================================================

function parseHudJsonPayload(rawPayload) {
    if (!rawPayload || typeof rawPayload !== 'string') return null;

    let cleaned = rawPayload.trim();
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();

    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
        return null;
    }
    cleaned = cleaned.slice(firstBrace, lastBrace + 1);

    try {
        const parsed = JSON.parse(cleaned);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed;
        }
    } catch {
        // Proceed to sanitized retry
    }

    try {
        const repaired = cleaned
            .replace(/[\u201C\u201D]/g, '"')
            .replace(/[\u2018\u2019]/g, "'")
            .replace(/,\s*([}\]])/g, '$1')
            .replace(/\r?\n/g, ' ');

        const parsed = JSON.parse(repaired);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed;
        }
    } catch {
        return null;
    }

    return null;
}

function extractHudFromMessageText(text) {
    if (!text || typeof text !== 'string') return null;

    const regex = new RegExp(HUD_TAG_REGEX.source, 'gi');
    let match;
    let lastValid = null;

    while ((match = regex.exec(text)) !== null) {
        const parsed = parseHudJsonPayload(match[1]);
        if (parsed) {
            lastValid = parsed;
        }
    }
    return lastValid;
}

function getActiveMessageText(msg) {
    if (!msg) return '';
    if (typeof msg.mes === 'string') return msg.mes;
    if (Array.isArray(msg.swipes) && typeof msg.swipe_id === 'number') {
        return msg.swipes[msg.swipe_id] || '';
    }
    return '';
}

// ============================================================================
// Event-Sourced Multi-Character State Engine (Swipe & Rollback Aware)
// ============================================================================

function getCurrentBranchAnchor() {
    const context = getContext();
    const chat = Array.isArray(context?.chat) ? context.chat : [];
    if (chat.length === 0) {
        return { index: -1, swipeId: 0, key: '-1:0' };
    }
    const lastIdx = chat.length - 1;
    const lastMsg = chat[lastIdx];
    const swipeId = typeof lastMsg?.swipe_id === 'number' ? lastMsg.swipe_id : 0;
    return { index: lastIdx, swipeId, key: `${lastIdx}:${swipeId}` };
}

function ensureChatHudMetadata() {
    const context = getContext();
    if (!context || !context.chatMetadata) return null;

    if (!context.chatMetadata.story_hud || typeof context.chatMetadata.story_hud !== 'object') {
        context.chatMetadata.story_hud = {
            overrides: {},
        };
    }
    if (!context.chatMetadata.story_hud.overrides || typeof context.chatMetadata.story_hud.overrides !== 'object') {
        context.chatMetadata.story_hud.overrides = {};
    }
    return context.chatMetadata.story_hud;
}

/**
 * Merges a character stats patch into `state.characters[resolvedName]`.
 */
function mergeCharacterStats(state, rawCharName, patch, fallbackName) {
    const candidate = String(rawCharName || fallbackName || 'Character').trim();
    if (!candidate) return null;

    const existingKey = findCharKey(state.characters, candidate) || candidate;
    const prev = state.characters[existingKey]
        ? cloneCharState(state.characters[existingKey])
        : cloneCharState(DEFAULT_CHAR_STATE);

    const next = { ...prev };

    if (typeof patch.mood === 'string' && patch.mood.trim()) {
        next.mood = patch.mood.trim();
    }
    if (typeof patch.thought === 'string' && patch.thought.trim()) {
        next.thought = patch.thought.trim();
    }
    if (patch.affinity !== undefined && patch.affinity !== null && patch.affinity !== '') {
        const nextAffinity = clampInt(patch.affinity, -100, 100, prev.affinity);
        next.affinity = nextAffinity;
        if (patch.affinity_delta !== undefined && patch.affinity_delta !== null && patch.affinity_delta !== '') {
            next.affinity_delta = clampInt(patch.affinity_delta, -100, 100, nextAffinity - prev.affinity);
        } else {
            next.affinity_delta = nextAffinity - prev.affinity;
        }
    } else if (patch.affinity_delta !== undefined && patch.affinity_delta !== null && patch.affinity_delta !== '') {
        const delta = clampInt(patch.affinity_delta, -100, 100, 0);
        next.affinity = clampInt(prev.affinity + delta, -100, 100, prev.affinity);
        next.affinity_delta = delta;
    }

    state.characters[existingKey] = next;
    return existingKey;
}

/**
 * Applies a parsed <st_hud> JSON payload from a chat message onto `state`.
 * Handles both v1.0 flat speaker JSON and v1.1 multi-character `characters` map.
 */
function applyParsedHudPayload(state, parsed, msgSpeakerName, fallbackName) {
    if (!parsed || typeof parsed !== 'object') return;

    // 1. Shared scene fields
    if (typeof parsed.location === 'string' && parsed.location.trim()) {
        state.location = parsed.location.trim();
    }
    if (typeof parsed.time === 'string' && parsed.time.trim()) {
        state.time = parsed.time.trim();
    }
    if (Array.isArray(parsed.flags)) {
        state.flags = sanitizeFlags(parsed.flags);
    }

    // 2. Multi-character object format: { characters: { "Alice": { ... }, "Bob": { ... } } }
    if (parsed.characters && typeof parsed.characters === 'object' && !Array.isArray(parsed.characters)) {
        let lastUpdatedChar = null;
        for (const [charName, charPatch] of Object.entries(parsed.characters)) {
            if (charPatch && typeof charPatch === 'object') {
                const key = mergeCharacterStats(state, charName, charPatch, fallbackName);
                if (key) lastUpdatedChar = key;
            }
        }
        // Prefer the actual speaking character as active if present in the payload
        const speakerKey = msgSpeakerName ? findCharKey(state.characters, msgSpeakerName) : null;
        if (speakerKey) {
            state.activeCharacter = speakerKey;
        } else if (lastUpdatedChar) {
            state.activeCharacter = lastUpdatedChar;
        }
        return;
    }

    // 3. Flat single-character format (Solo chat OR Group Speaker-Only mode)
    const hasCharFields =
        parsed.mood !== undefined ||
        parsed.affinity !== undefined ||
        parsed.affinity_delta !== undefined ||
        parsed.thought !== undefined;

    if (hasCharFields) {
        const targetChar =
            (typeof parsed.character === 'string' && parsed.character.trim())
                ? parsed.character.trim()
                : (msgSpeakerName || fallbackName);
        const key = mergeCharacterStats(state, targetChar, parsed, fallbackName);
        if (key) {
            state.activeCharacter = key;
        }
    }
}

/**
 * Applies a branch-anchored manual override (supports both v1.1 patch format
 * and legacy v1.0 flat snapshot overrides).
 */
function applyManualOverride(state, overrideObj, fallbackName) {
    if (!overrideObj || typeof overrideObj !== 'object') return;

    // v1.1 structured patch format
    if (overrideObj.__v === 2) {
        if (overrideObj.scene && typeof overrideObj.scene === 'object') {
            if (typeof overrideObj.scene.location === 'string' && overrideObj.scene.location.trim()) {
                state.location = overrideObj.scene.location.trim();
            }
            if (typeof overrideObj.scene.time === 'string' && overrideObj.scene.time.trim()) {
                state.time = overrideObj.scene.time.trim();
            }
            if (Array.isArray(overrideObj.scene.flags)) {
                state.flags = sanitizeFlags(overrideObj.scene.flags);
            }
        }
        if (Array.isArray(overrideObj.removedCharacters)) {
            for (const name of overrideObj.removedCharacters) {
                const key = findCharKey(state.characters, name);
                if (key) delete state.characters[key];
            }
        }
        if (overrideObj.characters && typeof overrideObj.characters === 'object') {
            for (const [charName, charPatch] of Object.entries(overrideObj.characters)) {
                if (charPatch && typeof charPatch === 'object') {
                    mergeCharacterStats(state, charName, charPatch, fallbackName);
                }
            }
        }
        return;
    }

    // Legacy v1.0 flat override compatibility
    applyParsedHudPayload(state, overrideObj, fallbackName, fallbackName);
}

/**
 * Rebuilds the entire HUD state by replaying messages 0..N along the active
 * swipe branch, preserving independent per-character stats and branch overrides.
 */
function recalculateHudState({ pulse = false, followSpeaker = false } = {}) {
    const context = getContext();
    const settings = getSettings();
    const chat = Array.isArray(context?.chat) ? context.chat : [];
    const rosterInfo = getChatRosterInfo();
    const meta = ensureChatHudMetadata();
    const overrides = meta?.overrides || {};

    const nextState = createEmptyHudState();

    // Seed initial character entries from group roster or solo character
    for (const member of rosterInfo.roster) {
        nextState.characters[member.name] = cloneCharState(DEFAULT_CHAR_STATE);
    }
    if (Object.keys(nextState.characters).length === 0) {
        nextState.characters[rosterInfo.fallbackName] = cloneCharState(DEFAULT_CHAR_STATE);
    }
    nextState.activeCharacter = rosterInfo.fallbackName;

    let anyOverrideApplied = false;

    // Apply pre-chat override if present ("-1:0")
    if (overrides['-1:0']) {
        applyManualOverride(nextState, overrides['-1:0'], rosterInfo.fallbackName);
        anyOverrideApplied = true;
    }

    let lastAiSpeaker = '';

    // Forward replay through the active timeline branch
    for (let i = 0; i < chat.length; i++) {
        const msg = chat[i];
        if (!msg) continue;

        const isAiSpeaker = !msg.is_user && !msg.is_system && typeof msg.name === 'string' && msg.name.trim();
        const speakerName = isAiSpeaker ? msg.name.trim() : '';
        if (speakerName) {
            lastAiSpeaker = speakerName;
            // Ensure speaking character exists in group tracking even if their message omitted <st_hud>
            const existingKey = findCharKey(nextState.characters, speakerName);
            if (!existingKey && rosterInfo.isGroup) {
                nextState.characters[speakerName] = cloneCharState(DEFAULT_CHAR_STATE);
            }
        }

        const parsed = extractHudFromMessageText(getActiveMessageText(msg));
        if (parsed) {
            applyParsedHudPayload(
                nextState,
                parsed,
                speakerName || lastAiSpeaker,
                rosterInfo.fallbackName,
            );
        } else if (speakerName) {
            const key = findCharKey(nextState.characters, speakerName);
            if (key) nextState.activeCharacter = key;
        }

        const swipeId = typeof msg.swipe_id === 'number' ? msg.swipe_id : 0;
        const branchKey = `${i}:${swipeId}`;
        if (overrides[branchKey]) {
            applyManualOverride(nextState, overrides[branchKey], speakerName || rosterInfo.fallbackName);
            anyOverrideApplied = true;
        }
    }

    // Ensure at least one character always exists
    const charNames = Object.keys(nextState.characters);
    if (charNames.length === 0) {
        nextState.characters[rosterInfo.fallbackName] = cloneCharState(DEFAULT_CHAR_STATE);
    }

    // Resolve which character is currently focused in the UI
    const resolvedActive =
        findCharKey(nextState.characters, nextState.activeCharacter) ||
        findCharKey(nextState.characters, lastAiSpeaker) ||
        Object.keys(nextState.characters)[0];
    nextState.activeCharacter = resolvedActive;

    const existingSelected = findCharKey(nextState.characters, selectedCharacterName);
    if (!existingSelected || (followSpeaker && settings.groupAutoFollow)) {
        selectedCharacterName = resolvedActive;
    } else {
        selectedCharacterName = existingSelected;
    }

    const prevSerialized = JSON.stringify(hudState);
    hudState = nextState;
    isManualOverrideActive = anyOverrideApplied;

    renderHudUI({ pulse: pulse && prevSerialized !== JSON.stringify(hudState) });
    syncExtensionPrompt();
}

/**
 * Returns the currently selected character's name & stats object.
 */
function getSelectedCharacter() {
    const names = Object.keys(hudState.characters);
    const key = findCharKey(hudState.characters, selectedCharacterName)
        || findCharKey(hudState.characters, hudState.activeCharacter)
        || names[0];
    if (!key) {
        return { name: 'Character', stats: cloneCharState(DEFAULT_CHAR_STATE) };
    }
    return {
        name: key,
        stats: hudState.characters[key] || cloneCharState(DEFAULT_CHAR_STATE),
    };
}

/**
 * Persists a branch-anchored manual override patch to chat_metadata.story_hud.
 */
function saveManualPatch({ scene = null, characterName = null, charPatch = null, removeCharacter = null }) {
    const meta = ensureChatHudMetadata();
    const anchor = getCurrentBranchAnchor();

    if (meta) {
        const existing = meta.overrides[anchor.key];
        const patch = (existing && existing.__v === 2)
            ? existing
            : { __v: 2, scene: {}, characters: {}, removedCharacters: [] };

        if (scene) {
            patch.scene = { ...(patch.scene || {}), ...scene };
        }
        if (characterName && charPatch) {
            patch.characters = patch.characters || {};
            const prevChar = hudState.characters[characterName] || cloneCharState(DEFAULT_CHAR_STATE);
            const mergedCharPatch = { ...(patch.characters[characterName] || {}), ...charPatch };

            // Compute delta automatically if affinity was manually adjusted
            if (typeof charPatch.affinity === 'number' && charPatch.affinity !== prevChar.affinity) {
                mergedCharPatch.affinity_delta = charPatch.affinity - prevChar.affinity;
            }
            patch.characters[characterName] = mergedCharPatch;

            // If re-adding a previously removed character, unmark removal
            if (Array.isArray(patch.removedCharacters)) {
                patch.removedCharacters = patch.removedCharacters.filter(
                    (n) => n.toLowerCase() !== characterName.toLowerCase(),
                );
            }
        }
        if (removeCharacter) {
            patch.removedCharacters = Array.isArray(patch.removedCharacters) ? patch.removedCharacters : [];
            if (!patch.removedCharacters.some((n) => n.toLowerCase() === removeCharacter.toLowerCase())) {
                patch.removedCharacters.push(removeCharacter);
            }
            if (patch.characters) {
                delete patch.characters[removeCharacter];
            }
        }

        meta.overrides[anchor.key] = patch;
        saveMetadataDebounced();
    }

    recalculateHudState({ pulse: true, followSpeaker: false });
}

function resetCurrentChatHudState() {
    const meta = ensureChatHudMetadata();
    if (meta) {
        meta.overrides = {};
        saveMetadataDebounced();
    }
    recalculateHudState({ pulse: true, followSpeaker: true });
    if (window.toastr) {
        window.toastr.info('Cleared manual HUD overrides for the current chat.', 'Story HUD');
    }
}

// ============================================================================
// Prompt Injection (Solo & Group Aware)
// ============================================================================

function getEffectiveDefaultPrompt(isMulti, groupPromptMode) {
    if (!isMulti) return DEFAULT_SOLO_PROMPT;
    return groupPromptMode === 'all' ? DEFAULT_GROUP_ALL_PROMPT : DEFAULT_GROUP_SPEAKER_PROMPT;
}

function buildInjectedStateJson(isMulti) {
    if (!isMulti) {
        const { stats } = getSelectedCharacter();
        return JSON.stringify({
            location: hudState.location,
            time: hudState.time,
            mood: stats.mood,
            affinity: stats.affinity,
            affinity_delta: stats.affinity_delta,
            thought: stats.thought,
            flags: hudState.flags,
        }, null, 2);
    }

    return JSON.stringify({
        location: hudState.location,
        time: hudState.time,
        flags: hudState.flags,
        characters: hudState.characters,
    }, null, 2);
}

function syncExtensionPrompt() {
    const settings = getSettings();

    if (!settings.enabled) {
        setExtensionPrompt(PROMPT_KEY, '', extension_prompt_types.IN_CHAT, 0);
        return;
    }

    const isMulti = isMultiCharacterMode();
    const stateJson = buildInjectedStateJson(isMulti);
    const customTemplate = (settings.promptTemplate || '').trim();
    const template = customTemplate || getEffectiveDefaultPrompt(isMulti, settings.groupPromptMode);

    const finalPrompt = template.includes('{{state}}')
        ? template.replace(/\{\{state\}\}/g, stateJson)
        : `${template}\n\nCurrent HUD State:\n${stateJson}`;

    const depth = clampInt(settings.injectionDepth, 0, 99, 1);
    const roleEnum = settings.injectionRole === 'user'
        ? PROMPT_ROLES.USER
        : PROMPT_ROLES.SYSTEM;

    setExtensionPrompt(
        PROMPT_KEY,
        finalPrompt,
        extension_prompt_types.IN_CHAT,
        depth,
        false,
        roleEnum,
    );
}

// ============================================================================
// Non-Destructive Visual Hiding in #chat DOM
// ============================================================================

function hideHudBlocksInMessageEl(mesEl) {
    if (!mesEl) return;
    const mesText = mesEl.querySelector('.mes_text');
    if (!mesText) return;

    const customTags = mesText.querySelectorAll('st_hud');
    customTags.forEach((tagEl) => {
        if (!tagEl.classList.contains('st-hud-hidden-block')) {
            tagEl.classList.add('st-hud-hidden-block');
        }
    });

    const rawHtml = mesText.innerHTML;
    const hasEncodedTag = /&lt;st_hud\b/i.test(rawHtml);
    const hasRawTag = /<st_hud\b/i.test(rawHtml);

    if (hasEncodedTag) {
        let updated = rawHtml.replace(
            /(<p>\s*)?&lt;st_hud\b[^&]*&gt;[\s\S]*?&lt;\/st_hud&gt;(\s*<\/p>)?/gi,
            (match) => {
                if (match.includes('st-hud-hidden-block')) return match;
                return `<div class="st-hud-hidden-block">${match}</div>`;
            },
        );

        if (/&lt;st_hud\b(?![\s\S]*&lt;\/st_hud&gt;)/i.test(updated)) {
            updated = updated.replace(
                /(<p>\s*)?&lt;st_hud\b[\s\S]*$/i,
                (match) => {
                    if (match.includes('st-hud-hidden-block')) return match;
                    return `<div class="st-hud-hidden-block">${match}</div>`;
                },
            );
        }

        if (updated !== rawHtml) {
            mesText.innerHTML = updated;
            return;
        }
    }

    if (!hasRawTag && !hasEncodedTag && !mesText.querySelector('.st-hud-hidden-block')) {
        const mesIdAttr = mesEl.getAttribute('mesid');
        if (mesIdAttr !== null) {
            const context = getContext();
            const msg = context?.chat?.[Number(mesIdAttr)];
            const rawMes = getActiveMessageText(msg);

            if (rawMes && (HUD_TAG_REGEX.test(rawMes) || HUD_PARTIAL_REGEX.test(rawMes))) {
                HUD_TAG_REGEX.lastIndex = 0;
                wrapTrailingStrippedHudJson(mesText);
            }
        }
    }
}

function wrapTrailingStrippedHudJson(mesText) {
    const children = Array.from(mesText.children);
    for (let i = children.length - 1; i >= 0; i--) {
        const el = children[i];
        if (el.classList.contains('st-hud-hidden-block')) break;
        const txt = (el.textContent || '').trim();
        if (!txt) continue;

        const looksLikeHudJson =
            txt.startsWith('{') &&
            (/"location"\s*:/.test(txt) || /"characters"\s*:/.test(txt) || /"character"\s*:/.test(txt)) &&
            (/"affinity"\s*:/.test(txt) || /"mood"\s*:/.test(txt) || /"time"\s*:/.test(txt) || /"characters"\s*:/.test(txt));

        if (looksLikeHudJson) {
            el.classList.add('st-hud-hidden-block');
            break;
        }

        const inlineMatch = el.innerHTML.match(/(\{\s*(?:&quot;|")(?:character|location|characters)(?:&quot;|")\s*:[\s\S]*)$/);
        if (inlineMatch) {
            const idx = inlineMatch.index;
            const before = el.innerHTML.slice(0, idx);
            const hudPart = el.innerHTML.slice(idx);
            el.innerHTML = `${before}<span class="st-hud-hidden-block">${hudPart}</span>`;
            break;
        }

        break;
    }
}

function hideAllHudBlocksInChat() {
    const chatEl = document.getElementById('chat');
    if (!chatEl) return;
    chatEl.querySelectorAll('.mes').forEach(hideHudBlocksInMessageEl);
}

function scheduleDomScan() {
    if (domScanTimer) return;
    domScanTimer = window.setTimeout(() => {
        domScanTimer = null;
        hideAllHudBlocksInChat();
    }, 60);
}

function startChatMutationObserver() {
    const chatEl = document.getElementById('chat');
    if (!chatEl) return;

    if (chatObserver) chatObserver.disconnect();

    chatObserver = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
            if (mutation.type === 'childList' || mutation.type === 'characterData') {
                scheduleDomScan();
                break;
            }
        }
    });

    chatObserver.observe(chatEl, {
        childList: true,
        subtree: true,
        characterData: true,
    });
}

// ============================================================================
// Dynamic Layout Offsets (Safe Areas, Top Bar, Input Bar, Virtual Keyboard)
// ============================================================================

function updateLayoutMetrics() {
    const root = document.documentElement;

    const topBar = document.getElementById('top-settings-holder') || document.getElementById('top-bar');
    if (topBar) {
        const rect = topBar.getBoundingClientRect();
        if (rect.height > 0 && rect.bottom > 0) {
            root.style.setProperty('--st-hud-top-offset', `${Math.ceil(rect.bottom)}px`);
        }
    }

    const sendForm = document.getElementById('send_form') || document.getElementById('form_sheld');
    if (sendForm) {
        const rect = sendForm.getBoundingClientRect();
        if (rect.height > 0) {
            root.style.setProperty('--st-hud-bottom-offset', `${Math.ceil(rect.height)}px`);
        }
    }

    if (window.visualViewport) {
        const vv = window.visualViewport;
        const keyboardHeight = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
        root.style.setProperty('--st-hud-vvh', `${Math.round(vv.height)}px`);
        root.style.setProperty('--st-hud-keyboard-offset', `${Math.round(keyboardHeight)}px`);

        const pill = document.getElementById('st-hud-pill');
        if (pill) {
            const activeTag = document.activeElement?.id;
            const tightWithKeyboard = keyboardHeight > 120 && activeTag === 'send_textarea' && vv.height < 460;
            pill.classList.toggle('st-hud-keyboard-suppressed', tightWithKeyboard);
        }
    }
}

function bindViewportWatchers() {
    updateLayoutMetrics();
    window.addEventListener('resize', updateLayoutMetrics, { passive: true });
    window.addEventListener('orientationchange', () => setTimeout(updateLayoutMetrics, 200), { passive: true });

    if (window.visualViewport) {
        window.visualViewport.addEventListener('resize', updateLayoutMetrics, { passive: true });
        window.visualViewport.addEventListener('scroll', updateLayoutMetrics, { passive: true });
    }

    if (typeof ResizeObserver !== 'undefined') {
        const ro = new ResizeObserver(updateLayoutMetrics);
        const topBar = document.getElementById('top-settings-holder');
        const sendForm = document.getElementById('send_form');
        if (topBar) ro.observe(topBar);
        if (sendForm) ro.observe(sendForm);
    }
}

// ============================================================================
// Mobile-First UI Construction (Pill + Multi-Char Strip + Bottom Sheet)
// ============================================================================

function mountHudElements() {
    if (document.getElementById('st-hud-pill')) return;

    const html = `
        <!-- Collapsed Floating Pill -->
        <button id="st-hud-pill" type="button" class="pos-top-right" aria-label="Open Dynamic Story HUD" aria-expanded="false">
            <span class="st-hud-pill-char hidden" id="st-hud-pill-char">
                <span class="st-hud-pill-char-dot" id="st-hud-pill-char-dot">?</span>
                <span class="st-hud-pill-char-name" id="st-hud-pill-char-name"></span>
            </span>
            <span class="st-hud-pill-mood" id="st-hud-pill-mood">✨</span>
            <span class="st-hud-pill-sep"></span>
            <span class="st-hud-pill-affinity">
                <span class="st-hud-pill-heart" id="st-hud-pill-heart">♥</span>
                <span id="st-hud-pill-score">0</span>
                <span class="st-hud-delta neutral" id="st-hud-pill-delta"></span>
            </span>
            <span class="st-hud-pill-sep"></span>
            <span class="st-hud-pill-time" id="st-hud-pill-time">Day 1, 12:00</span>
            <i class="fa-solid fa-chevron-up st-hud-pill-chevron"></i>
        </button>

        <!-- Bottom Sheet Backdrop -->
        <div id="st-hud-backdrop" aria-hidden="true"></div>

        <!-- Mobile Bottom Sheet Drawer -->
        <section id="st-hud-sheet" role="dialog" aria-modal="true" aria-label="Dynamic Story HUD">
            <div class="st-hud-sheet-handle-zone" id="st-hud-drag-zone">
                <div class="st-hud-drag-bar"></div>
                <div class="st-hud-sheet-header">
                    <div class="st-hud-sheet-title-wrap">
                        <span class="st-hud-sheet-title">Story HUD</span>
                        <span class="st-hud-mode-badge" id="st-hud-group-badge">
                            <i class="fa-solid fa-users"></i>
                            <span id="st-hud-group-count">Group</span>
                        </span>
                        <span class="st-hud-override-badge" id="st-hud-override-badge">Edited</span>
                    </div>
                    <button type="button" class="st-hud-icon-btn" id="st-hud-close-btn" aria-label="Close Story HUD">
                        <i class="fa-solid fa-xmark"></i>
                    </button>
                </div>
            </div>

            <!-- Horizontal Character Switcher Strip (Visible in Group / Multi-Character Chats) -->
            <div class="st-hud-char-strip-wrap" id="st-hud-char-strip-wrap">
                <div class="st-hud-char-strip" id="st-hud-char-strip" role="tablist" aria-label="Tracked Characters"></div>
            </div>

            <div class="st-hud-sheet-body" id="st-hud-sheet-body">
                <!-- Inline Manual Override Editor -->
                <div id="st-hud-editor"></div>

                <!-- Character-Specific Section -->
                <div class="st-hud-section-heading">
                    <span id="st-hud-char-section-title">Character Status</span>
                    <button type="button" class="st-hud-char-remove-btn" id="st-hud-remove-char-btn">
                        <i class="fa-solid fa-user-minus"></i> Remove NPC
                    </button>
                </div>

                <!-- Mood Card -->
                <button type="button" class="st-hud-card" data-edit-field="mood">
                    <span class="st-hud-card-label">
                        <span>Current Mood</span>
                        <i class="fa-solid fa-pen st-hud-card-edit-icon"></i>
                    </span>
                    <div class="st-hud-mood-row">
                        <span class="st-hud-mood-emoji" id="st-hud-val-mood-emoji">✨</span>
                        <span class="st-hud-card-value" id="st-hud-val-mood">Neutral</span>
                    </div>
                </button>

                <!-- Tap-to-Reveal Inner Thought Spoiler -->
                <div class="st-hud-thought-card">
                    <div class="st-hud-thought-header">
                        <span class="st-hud-card-label">
                            <span><i class="fa-solid fa-brain"></i> Inner Thought</span>
                        </span>
                        <div class="st-hud-thought-actions">
                            <button type="button" class="st-hud-mini-btn" id="st-hud-edit-thought-btn" aria-label="Edit Inner Thought">
                                <i class="fa-solid fa-pen"></i> Edit
                            </button>
                        </div>
                    </div>
                    <div
                        class="st-hud-thought-spoiler"
                        id="st-hud-thought-spoiler"
                        role="button"
                        tabindex="0"
                        aria-pressed="false"
                    >
                        <span class="st-hud-thought-text" id="st-hud-val-thought">No inner thoughts recorded yet.</span>
                        <span class="st-hud-thought-overlay">
                            <i class="fa-solid fa-eye"></i>
                            <span>Tap to reveal</span>
                        </span>
                    </div>
                </div>

                <!-- Animated Affinity Card (-100 to +100) -->
                <button type="button" class="st-hud-card" data-edit-field="affinity">
                    <div class="st-hud-affinity-top">
                        <span class="st-hud-card-label">
                            <span><i class="fa-solid fa-heart"></i> Affinity</span>
                        </span>
                        <span class="st-hud-affinity-score-wrap">
                            <span class="st-hud-affinity-tier" id="st-hud-val-affinity-tier">Neutral</span>
                            <span class="st-hud-affinity-num" id="st-hud-val-affinity">0</span>
                            <span class="st-hud-delta neutral" id="st-hud-val-delta"></span>
                            <i class="fa-solid fa-pen st-hud-card-edit-icon"></i>
                        </span>
                    </div>
                    <div class="st-hud-affinity-track">
                        <div class="st-hud-affinity-zero"></div>
                        <div class="st-hud-affinity-fill" id="st-hud-affinity-fill"></div>
                    </div>
                    <div class="st-hud-affinity-scale">
                        <span>-100</span>
                        <span>0</span>
                        <span>+100</span>
                    </div>
                </button>

                <!-- Shared Scene Section -->
                <div class="st-hud-section-heading">
                    <span>Shared Scene</span>
                    <button type="button" class="st-hud-mini-btn" id="st-hud-add-npc-inline-btn" title="Track an additional character or NPC">
                        <i class="fa-solid fa-user-plus"></i> Track NPC
                    </button>
                </div>

                <!-- Location & Time Cards -->
                <div class="st-hud-grid-2">
                    <button type="button" class="st-hud-card" data-edit-field="location">
                        <span class="st-hud-card-label">
                            <span><i class="fa-solid fa-location-dot"></i> Location</span>
                            <i class="fa-solid fa-pen st-hud-card-edit-icon"></i>
                        </span>
                        <span class="st-hud-card-value" id="st-hud-val-location">Unknown</span>
                    </button>

                    <button type="button" class="st-hud-card" data-edit-field="time">
                        <span class="st-hud-card-label">
                            <span><i class="fa-regular fa-clock"></i> Time</span>
                            <i class="fa-solid fa-pen st-hud-card-edit-icon"></i>
                        </span>
                        <span class="st-hud-card-value" id="st-hud-val-time">Day 1, 12:00</span>
                    </button>
                </div>

                <!-- Status & Inventory Chips -->
                <div class="st-hud-flags-card">
                    <div class="st-hud-flags-header">
                        <span class="st-hud-card-label">
                            <span><i class="fa-solid fa-tags"></i> Status &amp; Inventory</span>
                        </span>
                        <button type="button" class="st-hud-chip-add" id="st-hud-add-flag-btn">
                            <i class="fa-solid fa-plus"></i> Add
                        </button>
                    </div>
                    <div class="st-hud-flags-list" id="st-hud-flags-list"></div>
                </div>
            </div>
        </section>
    `;

    document.body.insertAdjacentHTML('beforeend', html);
    bindHudInteractions();
}

function renderDeltaBadge(el, delta) {
    if (!el) return;
    const d = clampInt(delta, -100, 100, 0);
    el.classList.remove('positive', 'negative', 'neutral');
    if (d > 0) {
        el.textContent = `+${d}`;
        el.classList.add('positive');
    } else if (d < 0) {
        el.textContent = `${d}`;
        el.classList.add('negative');
    } else {
        el.textContent = '';
        el.classList.add('neutral');
    }
}

function buildAvatarHtml(name, avatarUrl) {
    const initials = escapeHtml(getCharacterInitials(name));
    if (!avatarUrl) return initials;
    // Falls back gracefully to initials if the avatar file isn't available
    return `<img src="${escapeHtml(avatarUrl)}" alt="" onerror="this.remove();" />${initials}`;
}

function renderCharacterStrip(selectedName) {
    const stripWrap = document.getElementById('st-hud-char-strip-wrap');
    const stripEl = document.getElementById('st-hud-char-strip');
    const groupBadge = document.getElementById('st-hud-group-badge');
    const groupCount = document.getElementById('st-hud-group-count');
    const addNpcInlineBtn = document.getElementById('st-hud-add-npc-inline-btn');
    if (!stripWrap || !stripEl) return;

    const charNames = Object.keys(hudState.characters);
    const showStrip = isMultiCharacterMode();

    stripWrap.classList.toggle('visible', showStrip);
    if (groupBadge) groupBadge.classList.toggle('visible', showStrip);
    if (groupCount) groupCount.textContent = `${charNames.length} Chars`;
    if (addNpcInlineBtn) addNpcInlineBtn.style.display = showStrip ? 'none' : 'inline-flex';

    if (!showStrip) {
        stripEl.innerHTML = '';
        return;
    }

    const tabsHtml = charNames.map((name) => {
        const stats = hudState.characters[name] || cloneCharState(DEFAULT_CHAR_STATE);
        const isActive = name === selectedName;
        const emoji = getMoodEmoji(stats.mood);
        const affMeta = getAffinityMeta(stats.affinity);
        const affText = stats.affinity > 0 ? `+${stats.affinity}` : `${stats.affinity}`;
        const avatarUrl = characterAvatarMap.get(name.toLowerCase()) || '';

        return `
            <button
                type="button"
                class="st-hud-char-tab${isActive ? ' active' : ''}"
                role="tab"
                aria-selected="${isActive}"
                data-select-char="${escapeHtml(name)}"
            >
                <span class="st-hud-char-avatar">${buildAvatarHtml(name, avatarUrl)}</span>
                <span class="st-hud-char-tab-meta">
                    <span class="st-hud-char-tab-name">${escapeHtml(name)}</span>
                    <span class="st-hud-char-tab-sub">
                        <span>${emoji}</span>
                        <span style="color:${affMeta.color}">♥ ${affText}</span>
                    </span>
                </span>
            </button>
        `;
    }).join('');

    stripEl.innerHTML = `${tabsHtml}
        <button type="button" class="st-hud-char-add-btn" id="st-hud-strip-add-npc" aria-label="Track new NPC">
            <i class="fa-solid fa-plus"></i> NPC
        </button>
    `;

    // Scroll active chip gently into view
    const activeTab = stripEl.querySelector('.st-hud-char-tab.active');
    if (activeTab) {
        activeTab.scrollIntoView({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
    }
}

function renderHudUI({ pulse = false, resetThoughtReveal = false } = {}) {
    const settings = getSettings();
    const pill = document.getElementById('st-hud-pill');
    if (!pill) return;

    pill.classList.toggle('st-hud-hidden', !settings.enabled);
    pill.classList.remove('pos-top-right', 'pos-top-center', 'pos-above-input');
    pill.classList.add(`pos-${settings.pillPosition || 'top-right'}`);

    document.body.classList.toggle('st-hud-debug-mode', Boolean(settings.debugShowRaw));

    const { name: charName, stats: charStats } = getSelectedCharacter();
    const isMulti = isMultiCharacterMode();
    const emoji = getMoodEmoji(charStats.mood);
    const affMeta = getAffinityMeta(charStats.affinity);
    const avatarUrl = characterAvatarMap.get(charName.toLowerCase()) || '';

    // Collapsed Pill character badge (visible in group / multi-character chats)
    const pillCharWrap = document.getElementById('st-hud-pill-char');
    const pillCharDot = document.getElementById('st-hud-pill-char-dot');
    const pillCharName = document.getElementById('st-hud-pill-char-name');
    if (pillCharWrap) pillCharWrap.classList.toggle('hidden', !isMulti);
    if (pillCharDot) pillCharDot.innerHTML = buildAvatarHtml(charName, avatarUrl);
    if (pillCharName) pillCharName.textContent = charName;

    // Collapsed Pill stats
    const pillMood = document.getElementById('st-hud-pill-mood');
    const pillHeart = document.getElementById('st-hud-pill-heart');
    const pillScore = document.getElementById('st-hud-pill-score');
    const pillDelta = document.getElementById('st-hud-pill-delta');
    const pillTime = document.getElementById('st-hud-pill-time');

    if (pillMood) pillMood.textContent = emoji;
    if (pillHeart) pillHeart.style.color = affMeta.color;
    if (pillScore) {
        pillScore.textContent = charStats.affinity > 0 ? `+${charStats.affinity}` : `${charStats.affinity}`;
        pillScore.style.color = affMeta.color;
    }
    renderDeltaBadge(pillDelta, charStats.affinity_delta);
    if (pillTime) pillTime.textContent = hudState.time;

    if (pulse && settings.enabled) {
        pill.classList.remove('st-hud-updated');
        void pill.offsetWidth;
        pill.classList.add('st-hud-updated');
    }

    // Header badges & character strip
    const overrideBadge = document.getElementById('st-hud-override-badge');
    if (overrideBadge) overrideBadge.classList.toggle('visible', isManualOverrideActive);

    renderCharacterStrip(charName);

    // Character section title & custom NPC removal button
    const charSectionTitle = document.getElementById('st-hud-char-section-title');
    if (charSectionTitle) {
        charSectionTitle.textContent = isMulti ? `${charName} — Personal Status` : 'Character Status';
    }

    const rosterInfo = getChatRosterInfo();
    const canRemoveChar =
        Object.keys(hudState.characters).length > 1 &&
        !rosterInfo.nativeNames.has(charName.toLowerCase());
    const removeCharBtn = document.getElementById('st-hud-remove-char-btn');
    if (removeCharBtn) {
        removeCharBtn.classList.toggle('visible', canRemoveChar);
    }

    // Character Cards (Mood, Thought, Affinity)
    const moodEmojiEl = document.getElementById('st-hud-val-mood-emoji');
    const moodEl = document.getElementById('st-hud-val-mood');
    const thoughtEl = document.getElementById('st-hud-val-thought');
    const thoughtSpoiler = document.getElementById('st-hud-thought-spoiler');

    if (moodEmojiEl) moodEmojiEl.textContent = emoji;
    if (moodEl) moodEl.textContent = charStats.mood;

    if (thoughtEl && (thoughtEl.textContent !== charStats.thought || resetThoughtReveal)) {
        thoughtEl.textContent = charStats.thought;
        if (thoughtSpoiler) {
            thoughtSpoiler.classList.remove('revealed');
            thoughtSpoiler.setAttribute('aria-pressed', 'false');
        }
    }

    const affTierEl = document.getElementById('st-hud-val-affinity-tier');
    const affNumEl = document.getElementById('st-hud-val-affinity');
    const affDeltaEl = document.getElementById('st-hud-val-delta');
    const affFillEl = document.getElementById('st-hud-affinity-fill');

    if (affTierEl) {
        affTierEl.textContent = affMeta.tier;
        affTierEl.style.color = affMeta.color;
    }
    if (affNumEl) {
        affNumEl.textContent = charStats.affinity > 0 ? `+${charStats.affinity}` : `${charStats.affinity}`;
        affNumEl.style.color = affMeta.color;
    }
    renderDeltaBadge(affDeltaEl, charStats.affinity_delta);

    if (affFillEl) {
        const pct = ((charStats.affinity + 100) / 200) * 100;
        affFillEl.style.width = `${Math.max(2, Math.min(100, pct))}%`;
        affFillEl.style.background = affMeta.gradient;
    }

    // Shared Scene Cards (Location, Time, Flags)
    const locEl = document.getElementById('st-hud-val-location');
    const timeEl = document.getElementById('st-hud-val-time');
    if (locEl) locEl.textContent = hudState.location;
    if (timeEl) timeEl.textContent = hudState.time;

    renderFlagsList();
}

function renderFlagsList() {
    const listEl = document.getElementById('st-hud-flags-list');
    if (!listEl) return;

    if (!hudState.flags.length) {
        listEl.innerHTML = '<span class="st-hud-empty-note">No active statuses or key items.</span>';
        return;
    }

    listEl.innerHTML = hudState.flags
        .map((flag, idx) => `
            <span class="st-hud-chip">
                <span>${escapeHtml(flag)}</span>
                <button
                    type="button"
                    class="st-hud-chip-remove"
                    data-remove-flag="${idx}"
                    aria-label="Remove ${escapeHtml(flag)}"
                >
                    <i class="fa-solid fa-xmark"></i>
                </button>
            </span>
        `)
        .join('');
}

// ============================================================================
// Bottom Sheet Open / Close & Touch Drag-Down Gesture
// ============================================================================

function openSheet() {
    const sheet = document.getElementById('st-hud-sheet');
    const backdrop = document.getElementById('st-hud-backdrop');
    const pill = document.getElementById('st-hud-pill');
    if (!sheet || !backdrop) return;

    isSheetOpen = true;
    updateLayoutMetrics();
    sheet.style.transform = '';
    sheet.classList.add('open');
    backdrop.classList.add('open');
    backdrop.setAttribute('aria-hidden', 'false');
    if (pill) pill.setAttribute('aria-expanded', 'true');
}

function closeSheet() {
    const sheet = document.getElementById('st-hud-sheet');
    const backdrop = document.getElementById('st-hud-backdrop');
    const pill = document.getElementById('st-hud-pill');
    if (!sheet || !backdrop) return;

    isSheetOpen = false;
    closeInlineEditor();
    sheet.classList.remove('open', 'dragging');
    sheet.style.transform = '';
    backdrop.classList.remove('open');
    backdrop.setAttribute('aria-hidden', 'true');
    if (pill) pill.setAttribute('aria-expanded', 'false');
}

function bindSheetTouchGestures() {
    const sheet = document.getElementById('st-hud-sheet');
    const dragZone = document.getElementById('st-hud-drag-zone');
    const sheetBody = document.getElementById('st-hud-sheet-body');
    if (!sheet || !dragZone || !sheetBody) return;

    const beginDrag = (touchY) => {
        dragState.active = true;
        dragState.startY = touchY;
        dragState.currentY = touchY;
        dragState.startTime = performance.now();
        sheet.classList.add('dragging');
    };

    const moveDrag = (touchY, event) => {
        if (!dragState.active) return;
        const deltaY = touchY - dragState.startY;
        if (deltaY > 0) {
            if (event.cancelable) event.preventDefault();
            dragState.currentY = touchY;
            sheet.style.transform = `translateY(${deltaY}px)`;
        }
    };

    const endDrag = () => {
        if (!dragState.active) return;
        dragState.active = false;
        sheet.classList.remove('dragging');

        const deltaY = Math.max(0, dragState.currentY - dragState.startY);
        const elapsed = Math.max(1, performance.now() - dragState.startTime);
        const velocity = deltaY / elapsed;

        if (deltaY > 80 || velocity > 0.45) {
            closeSheet();
        } else {
            sheet.style.transform = '';
        }
    };

    dragZone.addEventListener('touchstart', (e) => {
        if (e.touches.length !== 1) return;
        if (e.target.closest('#st-hud-close-btn')) return;
        beginDrag(e.touches[0].clientY);
    }, { passive: true });

    dragZone.addEventListener('touchmove', (e) => {
        if (!dragState.active || e.touches.length !== 1) return;
        moveDrag(e.touches[0].clientY, e);
    }, { passive: false });

    dragZone.addEventListener('touchend', endDrag, { passive: true });
    dragZone.addEventListener('touchcancel', endDrag, { passive: true });

    sheetBody.addEventListener('touchstart', (e) => {
        if (e.touches.length !== 1) return;
        if (e.target.closest('input, textarea, select, .st-hud-char-strip')) return;
        if (sheetBody.scrollTop <= 0) {
            dragState.startY = e.touches[0].clientY;
            dragState.currentY = e.touches[0].clientY;
            dragState.startTime = performance.now();
        }
    }, { passive: true });

    sheetBody.addEventListener('touchmove', (e) => {
        if (e.touches.length !== 1) return;
        if (e.target.closest('input, textarea, select, .st-hud-char-strip')) return;
        const y = e.touches[0].clientY;
        const deltaY = y - dragState.startY;
        if (!dragState.active && sheetBody.scrollTop <= 0 && deltaY > 12) {
            dragState.active = true;
            sheet.classList.add('dragging');
        }
        if (dragState.active) {
            moveDrag(y, e);
        }
    }, { passive: false });

    sheetBody.addEventListener('touchend', endDrag, { passive: true });
    sheetBody.addEventListener('touchcancel', endDrag, { passive: true });
}

// ============================================================================
// Touch-Friendly Inline Manual Override Editor
// ============================================================================

function closeInlineEditor() {
    const editor = document.getElementById('st-hud-editor');
    if (!editor) return;
    editor.classList.remove('open');
    editor.innerHTML = '';
    activeEditorField = null;
}

function openInlineEditor(field) {
    const editor = document.getElementById('st-hud-editor');
    const sheetBody = document.getElementById('st-hud-sheet-body');
    if (!editor) return;

    if (activeEditorField === field) {
        closeInlineEditor();
        return;
    }

    activeEditorField = field;
    const { name: charName, stats: charStats } = getSelectedCharacter();
    const isMulti = isMultiCharacterMode();
    const charTag = isMulti ? ` (${escapeHtml(charName)})` : '';
    let bodyHtml = '';

    if (field === 'location') {
        bodyHtml = `
            <div class="st-hud-editor-title"><span>Edit Shared Location</span></div>
            <input id="st-hud-edit-input" class="st-hud-editor-input" type="text" value="${escapeHtml(hudState.location)}" placeholder="e.g., Neon Alleyway, Tavern..." />
            <div class="st-hud-editor-actions">
                <button type="button" class="st-hud-btn" id="st-hud-edit-cancel">Cancel</button>
                <button type="button" class="st-hud-btn st-hud-btn-primary" id="st-hud-edit-save">Save</button>
            </div>
        `;
    } else if (field === 'time') {
        bodyHtml = `
            <div class="st-hud-editor-title"><span>Edit In-Game Time</span></div>
            <input id="st-hud-edit-input" class="st-hud-editor-input" type="text" value="${escapeHtml(hudState.time)}" placeholder="e.g., 23:15, Day 2" />
            <div class="st-hud-editor-actions">
                <button type="button" class="st-hud-btn" id="st-hud-edit-cancel">Cancel</button>
                <button type="button" class="st-hud-btn st-hud-btn-primary" id="st-hud-edit-save">Save</button>
            </div>
        `;
    } else if (field === 'mood') {
        const presetButtons = MOOD_PRESETS.map((m) => `
            <button type="button" class="st-hud-preset-btn" data-mood-preset="${escapeHtml(m)}">
                ${getMoodEmoji(m)} ${escapeHtml(m)}
            </button>
        `).join('');
        bodyHtml = `
            <div class="st-hud-editor-title"><span>Edit Mood${charTag}</span></div>
            <input id="st-hud-edit-input" class="st-hud-editor-input" type="text" value="${escapeHtml(charStats.mood)}" placeholder="Enter mood..." />
            <div class="st-hud-preset-wrap">${presetButtons}</div>
            <div class="st-hud-editor-actions">
                <button type="button" class="st-hud-btn" id="st-hud-edit-cancel">Cancel</button>
                <button type="button" class="st-hud-btn st-hud-btn-primary" id="st-hud-edit-save">Save</button>
            </div>
        `;
    } else if (field === 'thought') {
        bodyHtml = `
            <div class="st-hud-editor-title"><span>Edit Inner Thought${charTag}</span></div>
            <textarea id="st-hud-edit-input" class="st-hud-editor-input" rows="2" placeholder="Short inner monologue...">${escapeHtml(charStats.thought)}</textarea>
            <div class="st-hud-editor-actions">
                <button type="button" class="st-hud-btn" id="st-hud-edit-cancel">Cancel</button>
                <button type="button" class="st-hud-btn st-hud-btn-primary" id="st-hud-edit-save">Save</button>
            </div>
        `;
    } else if (field === 'affinity') {
        bodyHtml = `
            <div class="st-hud-editor-title"><span>Edit Affinity${charTag}</span></div>
            <div class="st-hud-stepper-row">
                <button type="button" class="st-hud-stepper-btn" data-step="-10">-10</button>
                <button type="button" class="st-hud-stepper-btn" data-step="-5">-5</button>
                <button type="button" class="st-hud-stepper-btn" data-step="5">+5</button>
                <button type="button" class="st-hud-stepper-btn" data-step="10">+10</button>
            </div>
            <input id="st-hud-edit-range" class="st-hud-affinity-range" type="range" min="-100" max="100" step="1" value="${charStats.affinity}" />
            <input id="st-hud-edit-input" class="st-hud-editor-input" type="number" min="-100" max="100" step="1" value="${charStats.affinity}" />
            <div class="st-hud-editor-actions">
                <button type="button" class="st-hud-btn" id="st-hud-edit-cancel">Cancel</button>
                <button type="button" class="st-hud-btn st-hud-btn-primary" id="st-hud-edit-save">Save</button>
            </div>
        `;
    } else if (field === 'add-flag') {
        bodyHtml = `
            <div class="st-hud-editor-title"><span>Add Status or Inventory Tag</span></div>
            <input id="st-hud-edit-input" class="st-hud-editor-input" type="text" value="" placeholder="e.g., Silver Key, Poisoned, Secret Ally..." />
            <div class="st-hud-editor-actions">
                <button type="button" class="st-hud-btn" id="st-hud-edit-cancel">Cancel</button>
                <button type="button" class="st-hud-btn st-hud-btn-primary" id="st-hud-edit-save">Add Tag</button>
            </div>
        `;
    } else if (field === 'add-npc') {
        bodyHtml = `
            <div class="st-hud-editor-title"><span>Track New Character / NPC</span></div>
            <input id="st-hud-edit-input" class="st-hud-editor-input" type="text" value="" placeholder="Character or NPC name..." />
            <div class="st-hud-editor-actions">
                <button type="button" class="st-hud-btn" id="st-hud-edit-cancel">Cancel</button>
                <button type="button" class="st-hud-btn st-hud-btn-primary" id="st-hud-edit-save">Add Character</button>
            </div>
        `;
    }

    editor.innerHTML = bodyHtml;
    editor.classList.add('open');

    if (sheetBody) {
        sheetBody.scrollTo({ top: 0, behavior: 'smooth' });
    }

    const inputEl = document.getElementById('st-hud-edit-input');
    const rangeEl = document.getElementById('st-hud-edit-range');

    if (field === 'affinity' && inputEl && rangeEl) {
        rangeEl.addEventListener('input', () => {
            inputEl.value = rangeEl.value;
        });
        inputEl.addEventListener('input', () => {
            rangeEl.value = String(clampInt(inputEl.value, -100, 100, 0));
        });
        editor.querySelectorAll('[data-step]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const step = Number(btn.getAttribute('data-step')) || 0;
                const next = clampInt((Number(inputEl.value) || 0) + step, -100, 100, 0);
                inputEl.value = String(next);
                rangeEl.value = String(next);
            });
        });
    }

    if (field === 'mood' && inputEl) {
        editor.querySelectorAll('[data-mood-preset]').forEach((btn) => {
            btn.addEventListener('click', () => {
                inputEl.value = btn.getAttribute('data-mood-preset') || '';
            });
        });
    }

    const commitEdit = () => {
        if (!inputEl) return;
        const rawVal = inputEl.value.trim();

        if (field === 'location') {
            if (rawVal) saveManualPatch({ scene: { location: rawVal } });
        } else if (field === 'time') {
            if (rawVal) saveManualPatch({ scene: { time: rawVal } });
        } else if (field === 'mood') {
            if (rawVal) saveManualPatch({ characterName: charName, charPatch: { mood: rawVal } });
        } else if (field === 'thought') {
            if (rawVal) saveManualPatch({ characterName: charName, charPatch: { thought: rawVal } });
        } else if (field === 'affinity') {
            const clamped = clampInt(rawVal, -100, 100, charStats.affinity);
            saveManualPatch({ characterName: charName, charPatch: { affinity: clamped } });
        } else if (field === 'add-flag') {
            if (rawVal && !hudState.flags.includes(rawVal)) {
                saveManualPatch({ scene: { flags: [...hudState.flags, rawVal] } });
            }
        } else if (field === 'add-npc') {
            if (rawVal) {
                const existing = findCharKey(hudState.characters, rawVal);
                const targetName = existing || rawVal;
                selectedCharacterName = targetName;
                if (!existing) {
                    saveManualPatch({
                        characterName: targetName,
                        charPatch: cloneCharState(DEFAULT_CHAR_STATE),
                    });
                } else {
                    renderHudUI({ resetThoughtReveal: true });
                }
            }
        }
        closeInlineEditor();
    };

    document.getElementById('st-hud-edit-cancel')?.addEventListener('click', closeInlineEditor);
    document.getElementById('st-hud-edit-save')?.addEventListener('click', commitEdit);

    if (inputEl && inputEl.tagName === 'INPUT') {
        inputEl.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') {
                e.preventDefault();
                commitEdit();
            }
        });
    }

    if (inputEl && field !== 'affinity') {
        setTimeout(() => inputEl.focus(), 60);
    }
}

function bindHudInteractions() {
    const pill = document.getElementById('st-hud-pill');
    const backdrop = document.getElementById('st-hud-backdrop');
    const closeBtn = document.getElementById('st-hud-close-btn');
    const sheet = document.getElementById('st-hud-sheet');
    const charStrip = document.getElementById('st-hud-char-strip');
    const thoughtSpoiler = document.getElementById('st-hud-thought-spoiler');
    const editThoughtBtn = document.getElementById('st-hud-edit-thought-btn');
    const addFlagBtn = document.getElementById('st-hud-add-flag-btn');
    const addNpcInlineBtn = document.getElementById('st-hud-add-npc-inline-btn');
    const removeCharBtn = document.getElementById('st-hud-remove-char-btn');
    const flagsList = document.getElementById('st-hud-flags-list');

    pill?.addEventListener('click', () => {
        if (isSheetOpen) closeSheet();
        else openSheet();
    });

    backdrop?.addEventListener('click', closeSheet);
    closeBtn?.addEventListener('click', closeSheet);

    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && isSheetOpen) {
            closeSheet();
        }
    });

    // Character switcher strip delegation (select character or add NPC)
    charStrip?.addEventListener('click', (e) => {
        if (e.target.closest('#st-hud-strip-add-npc')) {
            openInlineEditor('add-npc');
            return;
        }
        const tab = e.target.closest('[data-select-char]');
        if (!tab) return;
        const targetChar = tab.getAttribute('data-select-char');
        if (targetChar && targetChar !== selectedCharacterName) {
            selectedCharacterName = targetChar;
            closeInlineEditor();
            renderHudUI({ resetThoughtReveal: true });
        }
    });

    addNpcInlineBtn?.addEventListener('click', () => openInlineEditor('add-npc'));

    removeCharBtn?.addEventListener('click', () => {
        const { name } = getSelectedCharacter();
        const confirmed = window.confirm(`Stop tracking "${name}" from this point forward?`);
        if (!confirmed) return;
        closeInlineEditor();
        saveManualPatch({ removeCharacter: name });
    });

    // Tap-to-Reveal Inner Thought spoiler
    const toggleThoughtSpoiler = () => {
        if (!thoughtSpoiler) return;
        const revealed = thoughtSpoiler.classList.toggle('revealed');
        thoughtSpoiler.setAttribute('aria-pressed', String(revealed));
    };

    thoughtSpoiler?.addEventListener('click', toggleThoughtSpoiler);
    thoughtSpoiler?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            toggleThoughtSpoiler();
        }
    });

    editThoughtBtn?.addEventListener('click', () => openInlineEditor('thought'));
    addFlagBtn?.addEventListener('click', () => openInlineEditor('add-flag'));

    sheet?.querySelectorAll('[data-edit-field]').forEach((card) => {
        card.addEventListener('click', () => {
            const field = card.getAttribute('data-edit-field');
            if (field) openInlineEditor(field);
        });
    });

    flagsList?.addEventListener('click', (e) => {
        const removeBtn = e.target.closest('[data-remove-flag]');
        if (!removeBtn) return;
        const idx = Number(removeBtn.getAttribute('data-remove-flag'));
        if (!Number.isInteger(idx) || idx < 0 || idx >= hudState.flags.length) return;
        const nextFlags = hudState.flags.filter((_, i) => i !== idx);
        saveManualPatch({ scene: { flags: nextFlags } });
    });

    bindSheetTouchGestures();
}

// ============================================================================
// Extension Settings Panel Integration
// ============================================================================

async function loadSettingsPanel() {
    const resp = await fetch(SETTINGS_HTML_URL);
    if (!resp.ok) {
        throw new Error(`Failed to load settings.html (${resp.status}) from ${SETTINGS_HTML_URL}`);
    }
    const settingsHtml = await resp.text();
    const container = $('#extensions_settings2').length
        ? $('#extensions_settings2')
        : $('#extensions_settings');
    container.append(settingsHtml);

    const settings = getSettings();

    $('#st_hud_enabled')
        .prop('checked', Boolean(settings.enabled))
        .on('change', function () {
            settings.enabled = $(this).prop('checked');
            saveSettingsDebounced();
            if (!settings.enabled && isSheetOpen) closeSheet();
            renderHudUI();
            syncExtensionPrompt();
        });

    $('#st_hud_pill_position')
        .val(settings.pillPosition)
        .on('change', function () {
            settings.pillPosition = String($(this).val() || 'top-right');
            saveSettingsDebounced();
            updateLayoutMetrics();
            renderHudUI();
        });

    $('#st_hud_group_prompt_mode')
        .val(settings.groupPromptMode)
        .on('change', function () {
            settings.groupPromptMode = $(this).val() === 'all' ? 'all' : 'speaker';
            saveSettingsDebounced();
            syncExtensionPrompt();
        });

    $('#st_hud_group_auto_follow')
        .prop('checked', Boolean(settings.groupAutoFollow))
        .on('change', function () {
            settings.groupAutoFollow = $(this).prop('checked');
            saveSettingsDebounced();
        });

    $('#st_hud_injection_depth')
        .val(settings.injectionDepth)
        .on('change input', function () {
            settings.injectionDepth = clampInt($(this).val(), 0, 99, 1);
            saveSettingsDebounced();
            syncExtensionPrompt();
        });

    $('#st_hud_injection_role')
        .val(settings.injectionRole)
        .on('change', function () {
            settings.injectionRole = $(this).val() === 'user' ? 'user' : 'system';
            saveSettingsDebounced();
            syncExtensionPrompt();
        });

    $('#st_hud_prompt_template')
        .val(settings.promptTemplate)
        .on('input', function () {
            settings.promptTemplate = String($(this).val() ?? '');
            saveSettingsDebounced();
            syncExtensionPrompt();
        });

    $('#st_hud_reset_prompt').on('click', () => {
        const defaultPrompt = getEffectiveDefaultPrompt(isMultiCharacterMode(), settings.groupPromptMode);
        settings.promptTemplate = '';
        $('#st_hud_prompt_template').val('');
        saveSettingsDebounced();
        syncExtensionPrompt();
        if (window.toastr) {
            window.toastr.success(
                `Restored auto-switching default prompt (${isMultiCharacterMode() ? 'Group' : 'Solo'} active).`,
                'Story HUD',
            );
        }
        // Populate placeholder preview subtly if user wants to inspect it
        $('#st_hud_prompt_template').attr('placeholder', defaultPrompt.slice(0, 120) + '...');
    });

    $('#st_hud_debug_raw')
        .prop('checked', Boolean(settings.debugShowRaw))
        .on('change', function () {
            settings.debugShowRaw = $(this).prop('checked');
            saveSettingsDebounced();
            renderHudUI();
            hideAllHudBlocksInChat();
        });

    $('#st_hud_reset_chat_state').on('click', () => {
        const confirmed = window.confirm('Reset all manual HUD overrides for the current chat?');
        if (confirmed) {
            resetCurrentChatHudState();
        }
    });
}

// ============================================================================
// SillyTavern Event Subscriptions & Bootstrap
// ============================================================================

function registerSillyTavernEvents() {
    const onTimelineUpdate = (shouldPulse = false, shouldFollow = false) => {
        recalculateHudState({ pulse: shouldPulse, followSpeaker: shouldFollow });
        scheduleDomScan();
    };

    eventSource.on(event_types.MESSAGE_RECEIVED, () => onTimelineUpdate(true, true));
    eventSource.on(event_types.MESSAGE_SWIPED, () => onTimelineUpdate(true, true));
    eventSource.on(event_types.MESSAGE_EDITED, () => onTimelineUpdate(false, false));
    eventSource.on(event_types.MESSAGE_DELETED, () => onTimelineUpdate(false, true));

    eventSource.on(event_types.CHAT_CHANGED, () => {
        if (isSheetOpen) closeSheet();
        selectedCharacterName = '';
        recalculateHudState({ pulse: false, followSpeaker: true });
        setTimeout(() => {
            hideAllHudBlocksInChat();
            updateLayoutMetrics();
        }, 120);
    });

    if (event_types.GROUP_UPDATED) {
        eventSource.on(event_types.GROUP_UPDATED, () => onTimelineUpdate(false, false));
    }
    if (event_types.CHARACTER_MESSAGE_RENDERED) {
        eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, () => scheduleDomScan());
    }
    if (event_types.USER_MESSAGE_RENDERED) {
        eventSource.on(event_types.USER_MESSAGE_RENDERED, () => scheduleDomScan());
    }
}

jQuery(async () => {
    try {
        getSettings();
        try {
            await loadSettingsPanel();
        } catch (settingsErr) {
            console.error('[st-story-hud] Failed to mount settings panel:', settingsErr);
        }
        mountHudElements();
        bindViewportWatchers();
        registerSillyTavernEvents();
        startChatMutationObserver();

        recalculateHudState({ pulse: false, followSpeaker: true });
        hideAllHudBlocksInChat();
    } catch (err) {
        console.error('[st-story-hud] Initialization error:', err);
    }
});
