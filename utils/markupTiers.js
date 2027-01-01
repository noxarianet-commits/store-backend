/**
 * Markup-by-range tiers, shared by Flash Sale bulk adds and per-vendor
 * markup settings.
 *
 * A tier is `{ min, max, markup }` matched against a variant's base_price:
 * the tier applies when `min <= base_price <= max`. `max: null` means
 * open-ended and is only allowed on the top tier. Ranges may have gaps
 * (variants in a gap simply do not match), but they must never overlap.
 */

const MAX_TIERS = 20;
const MAX_MARKUP = 100000000;

class MarkupTierError extends Error {
    constructor(message) {
        super(message);
        this.name = 'MarkupTierError';
        this.status = 400;
        this.code = 'VALIDATION_ERROR';
    }
}

function parseTierInt(value, label) {
    if (value === null || value === undefined || value === '') return null;
    const num = typeof value === 'number' ? value : Number(String(value).trim());
    if (!Number.isFinite(num) || !Number.isInteger(num)) {
        throw new MarkupTierError(`${label} harus berupa angka bulat.`);
    }
    return num;
}

/**
 * Validate and normalize raw tiers input into a sorted array of
 * `{ min, max, markup }` integers (`max: null` = open-ended).
 * Throws MarkupTierError on any invalid input.
 */
function normalizeTiers(input) {
    if (!Array.isArray(input) || input.length === 0) {
        throw new MarkupTierError('Minimal 1 range markup.');
    }
    if (input.length > MAX_TIERS) {
        throw new MarkupTierError(`Maksimal ${MAX_TIERS} range markup.`);
    }

    const tiers = input.map((raw, idx) => {
        if (!raw || typeof raw !== 'object') {
            throw new MarkupTierError(`Range markup ke-${idx + 1} tidak valid.`);
        }
        const min = parseTierInt(raw.min, `Range dari ke-${idx + 1}`);
        const markup = parseTierInt(raw.markup, `Markup range ke-${idx + 1}`);
        const max = parseTierInt(raw.max, `Range sampai ke-${idx + 1}`);

        if (min === null || min < 0) {
            throw new MarkupTierError(`Range dari ke-${idx + 1} minimal Rp 0.`);
        }
        if (markup === null || markup < 0 || markup > MAX_MARKUP) {
            throw new MarkupTierError(`Markup range ke-${idx + 1} harus antara Rp 0 dan Rp ${MAX_MARKUP.toLocaleString('id-ID')}.`);
        }
        if (max !== null && max < min) {
            throw new MarkupTierError(`Range sampai ke-${idx + 1} tidak boleh lebih kecil dari range dari.`);
        }
        return { min, max, markup };
    });

    tiers.sort((a, b) => a.min - b.min);

    for (let i = 1; i < tiers.length; i++) {
        const prev = tiers[i - 1];
        const curr = tiers[i];
        if (prev.max === null) {
            throw new MarkupTierError('Range dengan batas atas terbuka (tanpa batas) hanya boleh berada di urutan terakhir.');
        }
        if (curr.min <= prev.max) {
            throw new MarkupTierError(
                `Range markup overlap: range mulai Rp ${curr.min.toLocaleString('id-ID')} tumpang tindih dengan range sebelumnya (maks Rp ${prev.max.toLocaleString('id-ID')}).`
            );
        }
    }

    return tiers;
}

/** Find the tier matching a base_price, or null when it falls in a gap. */
function findTier(tiers, basePrice) {
    const base = Number(basePrice);
    if (!Number.isFinite(base)) return null;
    for (const tier of tiers || []) {
        if (base >= tier.min && (tier.max === null || base <= tier.max)) return tier;
    }
    return null;
}

function findTierMarkup(tiers, basePrice) {
    const tier = findTier(tiers, basePrice);
    return tier ? tier.markup : null;
}

function tierLabel(tier) {
    if (!tier) return '-';
    const from = `Rp ${Number(tier.min).toLocaleString('id-ID')}`;
    const to = tier.max === null ? '∞' : `Rp ${Number(tier.max).toLocaleString('id-ID')}`;
    return `${from} – ${to}`;
}

module.exports = {
    MarkupTierError,
    MAX_TIERS,
    normalizeTiers,
    findTier,
    findTierMarkup,
    tierLabel,
};
