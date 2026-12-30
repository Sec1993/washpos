'use strict';

const OUTLET = 'Outlet (Umum)';

function usageHolder(category, requested) {
    return category === 'Peralatan' ? String(requested || '').trim() || OUTLET : OUTLET;
}

function cycleStatusFor(motors, expected) {
    if (!(expected > 0)) return 'kalibrasi';
    if (motors < Math.ceil(expected * 0.8)) return 'boros';
    return motors < expected ? 'mendekati' : 'normal';
}

// Batas akhir eksklusif. Motor tepat di waktu penggantian masuk ke unit baru.
async function countMotors(reader, start, end = null, holder = OUTLET, assignmentId = null) {
    if (!start) return 0;
    const conditions = ['motor_index > 0', 'date >= ?'];
    const values = [start];
    if (end) {
        conditions.push('date < ?');
        values.push(end);
    }
    if (holder && holder.trim() !== OUTLET) {
        conditions.push('LOWER(TRIM(worker_name)) = LOWER(TRIM(?))');
        values.push(holder);
    }
    if (assignmentId != null) {
        // Jeda berlaku mulai detik jeda sampai tepat sebelum detik dilanjutkan.
        conditions.push(`NOT EXISTS (SELECT 1 FROM inventory_usage_pauses p
            WHERE p.assignment_id = ? AND p.cycle_id IS NULL AND p.paused_at <= sale_commissions.date
              AND (p.resumed_at IS NULL OR sale_commissions.date < p.resumed_at))`);
        values.push(assignmentId);
    }
    const row = await reader.get('SELECT COUNT(*) AS motors FROM sale_commissions WHERE ' + conditions.join(' AND '), values);
    return row.motors;
}

function fail(message, statusCode = 400) {
    throw Object.assign(new Error(message), {statusCode});
}

// Token untuk menolak kiriman ulang dari halaman sebelum jeda/lanjut/koreksi.
function pauseVersion(last, move) {
    const version = last ? [last.id, last.paused_at, last.resumed_at].join('|') : '0';
    return move ? version + '|m' + move.id : version;
}

// Hari terakhir masih dihitung penuh. Tengah malam WITA berikutnya = pukul 16 UTC.
// Hitung saat membaca agar pergantian hari tidak bergantung pada proses terjadwal.
async function readAssignments(tx, now, id = null) {
    const rows = await tx.all(`SELECT a.*, i.name AS item_name, i.category, i.unit, w.resigned_on,
        datetime(w.resigned_on, '+16 hours') AS cutoff
        FROM inventory_active_assignments a JOIN inventory i ON i.id=a.inventory_id
        LEFT JOIN workers w ON LOWER(TRIM(w.name))=LOWER(TRIM(a.holder_name)) AND a.holder_name<>?
        WHERE (? IS NULL OR a.id=?) ORDER BY a.inventory_id, (a.holder_name=?) DESC, a.holder_name, a.id`,
        [OUTLET,id,id,OUTLET]);
    const events = table => tx.all(`SELECT * FROM ${table} WHERE cycle_id IS NULL
        AND (? IS NULL OR assignment_id=?) ORDER BY id DESC`,[id,id]);
    const pauses = await events('inventory_usage_pauses');
    const moves = await events('inventory_handoffs');
    for (const a of rows) {
        a.pauses = pauses.filter(p => p.assignment_id === a.id);
        a.moves = moves.filter(m => m.assignment_id === a.id);
        const last = a.moves[0];
        a.stored = last?.action === 'store';
        a.pending = a.category === 'Peralatan' && !a.stored && !!a.cutoff && a.cutoff <= now;
        a.paused = a.stored || a.pending || (!!a.pauses.length && !a.pauses[0].resumed_at);
        a.pauseVersion = pauseVersion(a.pauses[0],last);
        a.inUseSince = last?.recorded_at || a.started_at;
        a.stoppedAt = a.stored ? last.stopped_at : a.pending ? a.cutoff : null;
        if (!a.stored && a.pauses.length && !a.pauses[0].resumed_at &&
            (!a.stoppedAt || a.pauses[0].paused_at < a.stoppedAt)) a.stoppedAt = a.pauses[0].paused_at;
        a.handoffVersion = JSON.stringify([a.id,a.started_at,a.quantity,a.holder_name,a.pauseVersion,a.pending,a.stoppedAt]);
    }
    return rows;
}

async function countAssignment(tx, a, end = null) {
    // Setiap mutasi membekukan total kumulatif. Hanya tambahkan motor
    // penerima sejak waktu serah terima terakhir.
    const carried = a.moves[0]?.motors_used || 0;
    if (a.stored) return carried;
    if (a.pending && (!end || a.cutoff < end)) end = a.cutoff;
    return carried + await countMotors(tx, a.inUseSince, end, a.holder_name, a.id);
}

async function requireCurrentAssignment(tx, id, now, allowTransferred = false) {
    if (!id) fail('Pilih pemakaian barang.');
    const [a] = await readAssignments(tx, now, id);
    if (!a) fail('Pemakaian tidak ditemukan.',404);
    if (a.pending || a.stored || (!allowTransferred && a.moves.length)) {
        fail('Gunakan menu Penarikan Barang untuk perlengkapan ini.',409);
    }
    return a;
}

async function checkHolder(tx, holder, today) {
    if (holder === OUTLET) return;
    const retired = await tx.get(`SELECT id FROM workers WHERE LOWER(TRIM(name))=LOWER(TRIM(?))
        AND resigned_on < ?`,[holder,today]);
    if (retired) fail('Tidak dapat membagikan barang kepada karyawan yang sudah berhenti.');
}

async function existingAssignment(tx, item, holder, now, exceptId = null) {
    const rows = await readAssignments(tx,now);
    return rows.find(a => a.inventory_id === item.id && a.id !== exceptId && !a.stored &&
        (item.category !== 'Peralatan' || a.holder_name.trim().toLowerCase() === holder.trim().toLowerCase()));
}

function pauseTime(input, now) {
    if (!input) return now;
    if (typeof input !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(input)) {
        fail('Format waktu tidak valid.');
    }
    const local = input.length === 16 ? input + ':00' : input;
    const stamp = Date.parse(local + 'Z');
    if (!Number.isFinite(stamp) || new Date(stamp).toISOString().slice(0,19) !== local) fail('Tanggal tidak valid.');
    const utc = new Date(stamp - 8 * 3600000).toISOString().slice(0,19).replace('T',' ');
    if (utc > now) fail('Waktu tidak boleh melewati saat ini.');
    return utc;
}

async function changeUsagePause(tx, body, user, now) {
    const { assignment_id:id, action, started_at, version } = body;
    if (!['pause','resume','correct'].includes(action)) fail('Pilihan tidak valid.');
    if (action === 'correct' && user.role !== 'owner') fail('Hanya pemilik yang dapat mengoreksi waktu jeda.',403);
    if (!id) fail('Pilih pemakaian barang.');
    const row = await requireCurrentAssignment(tx,id,now,true);
    const [last, previous] = row.pauses;
    const paused = last && !last.resumed_at;
    if (row.started_at !== started_at || row.pauseVersion !== version || Boolean(paused) !== (action !== 'pause')) {
        fail('Status pemakaian sudah berubah. Muat ulang halaman stok.',409);
    }
    if (action === 'correct' && !body.effective_at) fail('Isi waktu jeda yang benar.');
    const at = pauseTime(body.effective_at, now);
    if (at < row.inUseSince) fail('Waktu tidak boleh sebelum awal pemakaian pemegang saat ini.');
    const note = String(body.note || '').trim().slice(0,160);
    if (action === 'resume') {
        if (at < last.paused_at) fail('Waktu lanjut tidak boleh sebelum waktu jeda.');
        await tx.run('UPDATE inventory_usage_pauses SET resumed_at=?, resumed_by=? WHERE id=?', [at,user.username,last.id]);
    } else {
        const prior = action === 'correct' ? previous : last;
        if (prior && at < prior.resumed_at) fail('Waktu jeda bertumpuk dengan jeda sebelumnya.');
        if (action === 'correct') {
            await tx.run('UPDATE inventory_usage_pauses SET paused_at=?, note=?, corrected_by=? WHERE id=?',
                [at,note,user.username,last.id]);
        } else {
            await tx.run('INSERT INTO inventory_usage_pauses (assignment_id,paused_at,paused_by,note) VALUES (?,?,?,?)',
                [id,at,user.username,note]);
        }
    }
    return row.item_name;
}

async function archiveUsagePauses(tx, assignmentId, cycleId, end, version) {
    const last = await tx.get(`SELECT * FROM inventory_usage_pauses
        WHERE assignment_id=? AND cycle_id IS NULL ORDER BY id DESC LIMIT 1`,[assignmentId]);
    if (last && !last.resumed_at) fail('Lanjutkan pemakaian sebelum menutup siklus.',409);
    const move = await tx.get('SELECT * FROM inventory_handoffs WHERE assignment_id=? AND cycle_id IS NULL ORDER BY id DESC LIMIT 1',[assignmentId]);
    if (pauseVersion(last,move) !== version) fail('Riwayat pemakaian berubah. Muat ulang halaman stok.',409);
    if (move && end < move.recorded_at) fail('Waktu selesai mendahului pengalihan terakhir.');
    if (last && end < last.resumed_at) fail('Waktu selesai mendahului waktu lanjut terakhir.');
    await tx.run('UPDATE inventory_usage_pauses SET cycle_id=? WHERE assignment_id=? AND cycle_id IS NULL',[cycleId,assignmentId]);
    await tx.run('UPDATE inventory_handoffs SET cycle_id=? WHERE assignment_id=? AND cycle_id IS NULL',[cycleId,assignmentId]);
}

async function handoffEquipment(tx, body, user, now) {
    if (user.role !== 'owner') fail('Khusus pemilik.',403);
    const { assignment_id:id, action, version, worker_id } = body;
    if (!id || !['store','transfer','discard'].includes(action)) fail('Pilihan penarikan tidak valid.');
    const [a] = await readAssignments(tx, now, id);
    if (!a || a.handoffVersion !== version || (a.stored && action === 'store')) {
        fail('Pegangan sudah berubah. Muat ulang stok.',409);
    }
    if (a.category !== 'Peralatan' || a.holder_name === OUTLET) fail('Pilih peralatan karyawan.');
    if (a.inUseSince > now) fail('Pemakaian belum dimulai.');
    let recipient = null;
    if (action === 'transfer') {
        const worker = await tx.get(`SELECT name FROM workers WHERE id=? AND (resigned_on IS NULL OR resigned_on >= date(?,'+8 hours'))
            AND (join_date IS NULL OR join_date <= date(?,'+8 hours'))`,[worker_id,now,now]);
        if (!worker || (!a.stored && worker.name.toLowerCase() === a.holder_name.toLowerCase())) {
            fail('Pilih karyawan aktif lain sebagai penerima.');
        }
        recipient = worker.name;
    }
    const motors = await countAssignment(tx,a,now);
    const result = await tx.run(`INSERT INTO inventory_handoffs
        (assignment_id,action,from_holder,to_holder,stopped_at,recorded_at,motors_used,recorded_by)
        VALUES (?,?,?,?,?,?,?,?)`,[a.id,action,a.holder_name,recipient,a.stoppedAt || now,now,motors,user.username]);
    if (action === 'store') return 'Barang disimpan sebagai bekas layak pakai.';

    const pause = a.pauses[0];
    if (pause && !pause.resumed_at) {
        await tx.run('UPDATE inventory_usage_pauses SET resumed_at=?, resumed_by=? WHERE id=?',[now,user.username,pause.id]);
        pause.resumed_at = now;
    }
    if (action === 'transfer') {
        await tx.run('UPDATE inventory_active_assignments SET holder_name=?, assigned_by=? WHERE id=?',
            [recipient,user.username,a.id]);
        return 'Barang dialihkan ke ' + recipient + '.';
    }
    const cycle = await tx.run(`INSERT INTO inventory_usage_cycles
        (inventory_id,item_name,holder_name,quantity,started_at,ended_at,motors_used,motors_per_unit,status,reason,recorded_by)
        VALUES (?,?,?,?,?,?,?,?,'discarded','Rusak / Buang',?)`,
        [a.inventory_id,a.item_name,a.holder_name,a.quantity,a.started_at,now,motors,Math.round(motors/a.quantity*10)/10,user.username]);
    await archiveUsagePauses(tx,a.id,cycle.lastID,now,pauseVersion(pause,{id:result.lastID}));
    await tx.run('DELETE FROM inventory_active_assignments WHERE id=?',[a.id]);
    await tx.run(`UPDATE inventory SET active_qty=COALESCE((SELECT SUM(quantity) FROM inventory_active_assignments
        WHERE inventory_id=?),0) WHERE id=?`,[a.inventory_id,a.inventory_id]);
    return 'Siklus ditutup sebagai rusak / dibuang.';
}

// Koreksi satu kali untuk mutasi #28. Jalankan dalam satu transaksi dan pertahankan
// jumlah serta waktu stok keluar. ID, waktu dan kedua pegangan harus masih cocok.
async function reconcileShampoo(tx) {
    const pair = await tx.get(`SELECT i.name, i.target_motors, old.started_at AS start, replacement.started_at AS end,
            h.admin_name, h.reason
        FROM inventory i
        JOIN inventory_active_assignments old ON old.inventory_id = i.id
        JOIN inventory_active_assignments replacement ON replacement.inventory_id = i.id
        JOIN stock_history h ON h.inventory_id = i.id AND h.holder_name = replacement.holder_name
        WHERE i.id = 8 AND LOWER(i.name) = 'shampo 5 liter' AND i.category = 'Bahan Habis Pakai'
          AND old.id = 11 AND old.holder_name = ? AND old.quantity = 1 AND old.started_at = '2026-12-15 04:11:44'
          AND replacement.id = 14 AND replacement.holder_name <> ? AND replacement.quantity = 1
          AND replacement.started_at = '2026-12-26 07:20:00' AND replacement.created_at = '2026-12-27 09:21:57'
          AND h.id = 28 AND h.date = replacement.created_at AND h.type = 'out' AND h.quantity = 1
          AND h.stock_before = 3 AND h.stock_after = 2 AND h.admin_name = replacement.assigned_by
          AND (SELECT COUNT(*) FROM inventory_active_assignments WHERE inventory_id = i.id) = 2
          AND NOT EXISTS (SELECT 1 FROM inventory_usage_cycles WHERE inventory_id = i.id AND ended_at > old.started_at)`,
    [OUTLET, OUTLET]);
    if (!pair) return false;

    const motors = await countMotors(tx, pair.start, pair.end);
    const history = await tx.get(`SELECT SUM(motors_used) AS motors, SUM(quantity) AS units
        FROM inventory_usage_cycles WHERE inventory_id = 8`);
    const target = pair.target_motors || (history.units ? Math.round(history.motors / history.units) : 0);
    await tx.run(`INSERT INTO inventory_usage_cycles
        (inventory_id,item_name,holder_name,quantity,started_at,ended_at,motors_used,motors_per_unit,
         target_expected,status,reason,notes,recorded_by)
        VALUES (8,?,?,1,?,?,?,?,?,?,?,?,?)`,
    [pair.name, OUTLET, pair.start, pair.end, motors, motors, target, cycleStatusFor(motors,target),
        'Habis / Ganti baru', 'Koreksi pemegang sesuai konfirmasi pemilik. Catatan awal #28: ' + pair.reason, pair.admin_name]);
    await tx.run('DELETE FROM inventory_active_assignments WHERE id = 11');
    await tx.run('UPDATE inventory_active_assignments SET holder_name = ? WHERE id = 14', [OUTLET]);
    await tx.run('UPDATE inventory SET active_qty = 1 WHERE id = 8');
    await tx.run(`UPDATE stock_history SET holder_name = ?, reason = ?, motors_at_event = ? WHERE id = 28`,
        [OUTLET, 'Ganti Baru [Outlet (Umum)] (koreksi pemegang)', motors]);
    return true;
}

// Konfirmasi pemilik 30 Desember. Hanya sentuh pegangan yang masih sama
// dengan yang ditinjau. Penanda dan perubahan disimpan dalam satu transaksi.
async function applyInventoryRelease(tx, now) {
    const key = 'migration_inventory_20261230';
    if (await tx.get('SELECT 1 FROM settings WHERE key=?',[key])) return false;
    const actor = {role:'owner',username:'Migrasi stok 30/12/2026'};
    const shampoo = await reconcileShampoo(tx);
    const rows = await readAssignments(tx,now);
    const soap = rows.find(a => a.id === 13 && a.inventory_id === 18 && a.item_name.toLowerCase() === 'sabun colek'
        && a.category === 'Bahan Habis Pakai' && a.holder_name === OUTLET && a.quantity === 1
        && a.started_at === '2026-12-05 16:00:00' && a.created_at === '2026-12-06 05:04:12' && a.pauseVersion === '0');
    if (soap) {
        await changeUsagePause(tx,{assignment_id:soap.id,started_at:soap.started_at,version:'0',action:'pause',
            effective_at:'2026-12-15T00:00',note:'Beralih ke sabun jerigen. Tanggal mulai jeda diperkirakan.'},actor,now);
    }
    const worker = await tx.get("SELECT name FROM workers WHERE id=11 AND resigned_on='2026-12-23'");
    const expected = [[2,12,2],[4,14,1],[6,13,1],[8,16,1],[10,15,1]];
    let stored = 0;
    for (const [id,item,qty] of expected) {
        const a = rows.find(row => row.id === id);
        if (!worker || !a || a.holder_name !== worker.name || !a.pending || a.pauseVersion !== '0'
            || a.inventory_id !== item || a.quantity !== qty
            || a.started_at !== (id === 10 ? '2026-12-15 09:37:07' : '2026-11-27 16:00:00')
            || a.created_at !== (id === 10 ? '2026-11-29 02:59:29' : '2026-11-28 11:16:06')) continue;
        await handoffEquipment(tx,{assignment_id:id,version:a.handoffVersion,action:'store'},actor,now);
        stored += qty;
    }
    const result = {shampoo,soap:!!soap,stored};
    await tx.run('INSERT INTO settings (key,value) VALUES (?,?)',[key,JSON.stringify(result)]);
    return result;
}

module.exports = { OUTLET, usageHolder, cycleStatusFor, countMotors, reconcileShampoo, applyInventoryRelease,
    pauseVersion, changeUsagePause, archiveUsagePauses, readAssignments, countAssignment,
    requireCurrentAssignment, checkHolder, existingAssignment, handoffEquipment };
