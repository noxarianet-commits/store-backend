/**
 * Preset tema tampilan toko yang diizinkan untuk setting `active_theme`.
 *
 * Daftar ID ini harus sinkron dengan frontend/src/utils/themePresets.js.
 * Preset yang tidak dikenal ditolak agar value di database selalu valid.
 */
const THEME_PRESET_IDS = Object.freeze([
    'default',
    'christmas',
    'newyear',
    'islamic',
    'nationalist',
    'imlek',
    'cyber',
    'halloween',
    'ocean',
    'emerald',
    'sunset',
    'royal',
]);

const DEFAULT_THEME_ID = 'default';

// Tema default tidak punya banner/badge ucapan.
const THEME_GREETING_IDS = Object.freeze(
    THEME_PRESET_IDS.filter((id) => id !== DEFAULT_THEME_ID)
);

const THEME_GREETING_MAX_LENGTH = 200;

/**
 * Normalisasi nilai setting active_theme.
 * @param {unknown} value
 * @returns {string|null} ID preset valid (lowercase) atau null bila tidak dikenal.
 */
function normalizeThemeId(value) {
    if (typeof value !== 'string') return null;
    const id = value.trim().toLowerCase();
    return THEME_PRESET_IDS.includes(id) ? id : null;
}

/**
 * Validasi & normalisasi setting `theme_greeting_texts`:
 * objek `{ [presetId]: "teks ucapan" }`. Entri kosong / tidak dikenal dibuang,
 * nilai string di-trim, dan panjang dibatasi.
 *
 * @param {unknown} value
 * @returns {{ greetings: Record<string, string>|null, error: string|null }}
 */
function sanitizeThemeGreetingTexts(value) {
    if (value === null || value === undefined) {
        return { greetings: {}, error: null };
    }
    if (typeof value !== 'object' || Array.isArray(value)) {
        return { greetings: null, error: 'Format teks ucapan tidak valid' };
    }

    const greetings = {};
    for (const id of THEME_GREETING_IDS) {
        const raw = value[id];
        if (typeof raw !== 'string') continue;
        const text = raw.trim();
        if (!text) continue;
        if (text.length > THEME_GREETING_MAX_LENGTH) {
            return {
                greetings: null,
                error: `Teks ucapan maksimal ${THEME_GREETING_MAX_LENGTH} karakter`,
            };
        }
        greetings[id] = text;
    }

    return { greetings, error: null };
}

module.exports = {
    THEME_PRESET_IDS,
    DEFAULT_THEME_ID,
    THEME_GREETING_IDS,
    THEME_GREETING_MAX_LENGTH,
    normalizeThemeId,
    sanitizeThemeGreetingTexts,
};
