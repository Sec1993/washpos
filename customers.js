'use strict';

// Penjualan rombongan menggunakan "/" di antara plat. Satu plat dalam satu
// struk tetap satu kunjungan, walaupun ada beberapa layanan tambahan.
function plateKey(plate) {
    return String(plate || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function plateKeys(plates) {
    return [...new Set(String(plates || '').split(/[/,&]/).map(plateKey).filter(Boolean))];
}

function displayPlate(key) {
    return key.replace(/^([A-Z]+)(\d+)([A-Z]*)$/, '$1 $2 $3').trim();
}

function customerStats(rows, today, from) {
    const byPlate = new Map();
    const days = new Map();
    let earliest = today;
    for (const row of rows) {
        if (!row.day || row.day > today) continue;
        if (row.day < earliest) earliest = row.day;
        if (!days.has(row.day)) days.set(row.day, new Set());
        for (const plate of plateKeys(row.license_plate)) {
            if (!/\d/.test(plate)) continue; // abaikan penanda tanpa nomor seperti "-" / "BELUM ADA"
            const customer = byPlate.get(plate) || { plate, visits: 0, first: row.day, last: row.day };
            customer.visits++;
            if (row.day < customer.first) customer.first = row.day;
            if (row.day > customer.last) customer.last = row.day;
            byPlate.set(plate, customer);
            days.get(row.day).add(plate);
        }
    }
    const ranked = Array.from(byPlate.values()).sort((a, b) =>
        b.visits - a.visits || b.last.localeCompare(a.last) || a.plate.localeCompare(b.plate));
    const daily = [];
    const start = from && from !== '1970-01-01' ? from : earliest;
    const date = new Date(start + 'T00:00:00Z');
    while (date.toISOString().slice(0, 10) <= today) {
        const day = date.toISOString().slice(0, 10);
        const plates = Array.from(days.get(day) || []);
        const fresh = plates.filter(p => byPlate.get(p).first === day).sort().map(displayPlate);
        daily.push({ day, fresh, count: fresh.length, returning: plates.length - fresh.length });
        date.setUTCDate(date.getUTCDate() + 1);
    }
    return {
        earliest, total: ranked.length,
        top: ranked.slice(0, 10).map(c => ({ ...c, label: displayPlate(c.plate) })),
        daily, newToday: daily.at(-1)?.count || 0,
        newInRange: daily.reduce((sum, d) => sum + d.count, 0)
    };
}

module.exports = { plateKey, plateKeys, customerStats };
