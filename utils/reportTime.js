/**
 * Batas hari untuk laporan harian.
 *
 * Bisnis berjalan di WIB (UTC+7). WIB tidak memakai DST, jadi offset tetap
 * aman dipakai untuk menghitung rentang tanggal tanpa dependensi timezone.
 *
 * Contoh: report_date '2026-11-22' mencakup
 *   2026-11-22T00:00:00+07:00  s/d  2026-11-23T00:00:00+07:00
 *   = 2026-11-21T17:00:00Z     s/d  2026-11-22T17:00:00Z
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const WIB_OFFSET_MS = 7 * 60 * 60 * 1000;
const REPORT_TIMEZONE = 'Asia/Jakarta';

/**
 * Tanggal kalender WIB (YYYY-MM-DD) untuk sebuah instant.
 * Contoh: 2026-11-22T17:05:00Z -> '2026-11-23'.
 */
function wibDateString(date = new Date()) {
    return new Date(date.getTime() + WIB_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * Tanggal WIB kemarin. Dipakai cron 00:05 WIB: pada 2026-11-22T17:05:00Z
 * (00:05 WIB tanggal 23) hasilnya '2026-11-22'.
 */
function previousWibDate(date = new Date()) {
    return wibDateString(new Date(date.getTime() - DAY_MS));
}

/**
 * Rentang UTC [start, end) untuk satu tanggal WIB.
 * `end` eksklusif supaya order tepat tengah malam tidak terhitung dua kali.
 */
function wibDateRange(dateStr) {
    const start = new Date(`${dateStr}T00:00:00.000+07:00`);
    if (Number.isNaN(start.getTime())) {
        throw new TypeError(`Tanggal laporan tidak valid: ${dateStr}`);
    }

    const end = new Date(start.getTime() + DAY_MS);

    return {
        start,
        end,
        startIso: start.toISOString(),
        endIso: end.toISOString(),
    };
}

module.exports = {
    DAY_MS,
    WIB_OFFSET_MS,
    REPORT_TIMEZONE,
    wibDateString,
    previousWibDate,
    wibDateRange,
};
