'use strict';

const WEEKDAY_NAMES_ID = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];

function normalizeOffDay(val) {
    if (!val) return '';
    const s = String(val).trim().toLowerCase();
    const match = WEEKDAY_NAMES_ID.find(d => d.toLowerCase() === s);
    return match || '';
}

function getDateWeekdayName(dateStr) {
    if (!dateStr || !/^\d{4}-\d{2}-\d{2}/.test(String(dateStr).trim())) return '';
    const parts = String(dateStr).trim().slice(0, 10).split('-').map(n => parseInt(n, 10));
    if (parts.length !== 3 || parts.some(isNaN)) return '';
    const d = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
    return WEEKDAY_NAMES_ID[d.getUTCDay()] || '';
}

function computeAttendanceTarget(from, to, offDay = '') {
    const parseYmdUtc = (str) => {
        const p = String(str || '').trim().slice(0, 10).split('-').map(n => parseInt(n, 10));
        if (p.length !== 3 || p.some(isNaN)) return null;
        return Date.UTC(p[0], p[1] - 1, p[2]);
    };
    const msFrom = parseYmdUtc(from);
    const msTo = parseYmdUtc(to);
    if (msFrom === null || msTo === null || msTo < msFrom) {
        return { totalCalendarDays: 1, offDays: 0, targetWorkingDays: 1 };
    }
    const dayMs = 24 * 60 * 60 * 1000;
    const totalCalendarDays = Math.round((msTo - msFrom) / dayMs) + 1;
    const normOff = normalizeOffDay(offDay);
    let offDays = 0;
    if (normOff) {
        const targetIdx = WEEKDAY_NAMES_ID.indexOf(normOff);
        for (let t = msFrom; t <= msTo; t += dayMs) {
            if (new Date(t).getUTCDay() === targetIdx) offDays += 1;
        }
    } else {
        offDays = Math.floor(totalCalendarDays / 7);
    }
    const targetWorkingDays = Math.max(1, totalCalendarDays - offDays);
    return { totalCalendarDays, offDays, targetWorkingDays };
}

function parseTimeToMinutes(timeStr, fallbackMinutes = 455) {
    if (!timeStr) return fallbackMinutes;
    const m = String(timeStr).trim().match(/^(\d{1,2}):(\d{2})/);
    if (!m) return fallbackMinutes;
    const h = parseInt(m[1], 10);
    const min = parseInt(m[2], 10);
    if (isNaN(h) || isNaN(min) || h < 0 || h > 23 || min < 0 || min > 59) return fallbackMinutes;
    return h * 60 + min;
}

function evaluateLateFineForAttendance(row, rules, workerOffDay = '') {
    const res = {
        applicable: false,
        beforeStartDate: false,
        isScheduledOffDay: false,
        onTime: true,
        lateMinutes: 0,
        lateBlocks: 0,
        fineAmount: 0,
        rawFineAmount: 0,
        waived: Number(row && row.late_fine_waived) === 1
    };
    if (!row || row.type !== 'masuk') return res;
    const attDate = String(row.date || '').trim().slice(0, 10);
    const normOff = normalizeOffDay(workerOffDay);
    if (normOff && attDate && getDateWeekdayName(attDate) === normOff) {
        res.isScheduledOffDay = true;
        return res;
    }
    if (!rules || !rules.lateFineEnabled) return res;
    if (!attDate || attDate < (rules.lateFineStartDate || '2026-12-01')) {
        res.beforeStartDate = true;
        return res;
    }
    res.applicable = true;

    const checkInMins = parseTimeToMinutes(row.time, 0);
    const graceMins = parseTimeToMinutes(rules.lateGraceTime, 7 * 60 + 35);
    const step = Math.max(1, parseInt(rules.lateFineStepMinutes || 5, 10) || 5);
    const rate = Math.max(0, parseInt(rules.lateFineAmount || 2000, 10) || 0);

    const diffMins = checkInMins - graceMins;
    if (diffMins <= 0) return res;

    res.onTime = false;
    res.lateMinutes = diffMins;
    res.lateBlocks = Math.ceil(diffMins / step);
    const rawFine = res.lateBlocks * rate;
    res.rawFineAmount = rawFine;
    res.fineAmount = res.waived ? 0 : rawFine;
    return res;
}

function validDate(day) {
    return typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) &&
        Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0,10) === day;
}

function check(condition, message) {
    if (!condition) throw Object.assign(new Error(message), { statusCode: 400 });
}

const key = name => String(name || '').trim().toLowerCase();
const sum = (rows, field) => rows.reduce((n, row) => n + Number(row[field] || 0), 0);

async function checkEndDate(tx, worker, joinDate, endDate, today) {
    if (!endDate) return;
    check(validDate(endDate) && endDate <= today && (!validDate(joinDate) || endDate >= joinDate),
        'Hari terakhir kerja harus antara tanggal masuk dan hari ini.');
    const later = await tx.get(`SELECT 1 FROM (
        SELECT date(date) day, COALESCE(NULLIF(TRIM(worker_name),''),username) name FROM attendance
        UNION ALL SELECT date(date,'+8 hours'),worker_name FROM sale_commissions
        UNION ALL SELECT date(date),worker_name FROM content_commissions
    ) WHERE LOWER(TRIM(name))=LOWER(TRIM(?)) AND day>? LIMIT 1`, [worker.name,endDate]);
    check(!later, 'Masih ada absen atau komisi setelah hari terakhir kerja. Periksa tanggalnya.');
}

// Setiap pembayaran menyimpan nominal kas yang benar-benar keluar. Rincian gaji,
// bonus, denda dan kasbon adalah rekap kumulatif untuk seluruh periode di struk.
function settle(p, records, from, to) {
    const complete = records.filter(r => r.period_from >= from && r.period_to <= to);
    const cut = complete.length !== records.length;
    const snapshots = [];
    for (const r of complete) { // id terbaru lebih dulu
        if (!snapshots.some(s => s.period_from <= r.period_from && s.period_to >= r.period_to)) snapshots.push(r);
    }
    const covers = day => snapshots.some(r => r.period_from <= day && r.period_to >= day);
    if (snapshots.length) {
        // Pertahankan tarif lama untuk hari yang sudah masuk rekap pembayaran.
        const savedDays = sum(snapshots,'days_present');
        if (savedDays > 0 && savedDays <= p.days_present) {
            const salary = sum(snapshots,'total_daily_salary') + (p.days_present - savedDays) * p.daily_rate;
            p.mixed_rates = salary !== p.total_daily_salary;
            p.total_daily_salary = salary;
        }
        const extraFine = p.late_details.filter(row => !covers(row.date));
        p.total_late_fine = sum(snapshots, 'late_fine') + sum(extraFine, 'fine_amount');
        p.kasbon = sum(snapshots, 'kasbon');
        const savedBonus = sum(snapshots, 'bonus');
        const covered = savedDays === p.days_present || snapshots.some(r => r.period_from === from && r.period_to >= p.period_to);
        p.auto_bonus = covered ? savedBonus : Math.max(savedBonus, p.auto_bonus);
    }
    p.total_gaji = Math.max(0, p.total_daily_salary + p.total_komisi + p.auto_bonus - p.kasbon - p.total_late_fine);
    p.payments = records;
    p.last_payment_id = records[0]?.id || 0;
    p.paid_amount = cut ? null : sum(complete,'total_paid');
    p.remaining = cut ? null : Math.max(0,p.total_gaji - p.paid_amount);
    p.is_paid = !cut && !!complete.length && p.remaining === 0;
    p.status = cut ? 'Periksa periode' : p.is_paid ? 'Lunas' : p.paid_amount > 0 ? 'Dibayar Sebagian'
        : p.remaining > 0 ? 'Belum Bayar' : 'Tanpa tagihan';
    if (cut) {
        // Jangan menebak alokasi harian jika filter memotong periode yang sudah dibayar.
        p.review_from = records.reduce((d,r) => r.period_from < d ? r.period_from : d, from);
        p.review_to = records.reduce((d,r) => r.period_to > d ? r.period_to : d, to);
    }
    return p;
}

function summarize(w, from, to, rules, attendance, sales, contents, payments) {
    const end = w.resigned_on && w.resigned_on < to ? w.resigned_on : to;
    const offDay = normalizeOffDay(w.off_day);
    const target = computeAttendanceTarget(from,end,offDay);
    const seen = new Set();
    const lateDetails = [];
    for (const r of attendance) {
        if (seen.has(r.date)) continue;
        seen.add(r.date);
        const late = evaluateLateFineForAttendance(r,rules,offDay);
        if (!late.onTime) lateDetails.push({
            id:r.id, worker_name:w.name, date:r.date, time:r.time, late_minutes:late.lateMinutes,
            fine_amount:late.fineAmount, raw_fine_amount:late.rawFineAmount, waived:late.waived, note:r.late_fine_note || ''
        });
    }
    const fined = lateDetails.filter(r => !r.waived);
    const full = Number(w.bonus_enabled) === 1 && seen.size >= target.targetWorkingDays && target.totalCalendarDays >= 14;
    const bonus = w.bonus_rajin ?? rules.fullBonusNominal;
    const wash = sum(sales,'commission'), content = sum(contents,'total_commission');
    return settle({
        id:w.id, name:w.name, role:w.role || 'Pencuci', phone:w.phone || '', off_day:offDay,
        resigned_on:w.resigned_on, period_to:end, off_days_count:target.offDays, target_working_days:target.targetWorkingDays,
        calendar_days:target.totalCalendarDays, days_present:seen.size, daily_rate:w.daily_salary || 0,
        total_daily_salary:seen.size * (w.daily_salary || 0),
        late_count:fined.length, total_late_minutes:sum(fined,'late_minutes'), total_late_fine:sum(fined,'fine_amount'),
        late_details:lateDetails, bonus_rajin:bonus, bonus_enabled:Number(w.bonus_enabled) === 1,
        is_full_attendance:full, auto_bonus:full ? bonus : 0, kasbon:0,
        total_motor:sales.filter(r => r.motor_index > 0).length, total_omzet:sum(sales,'price'),
        total_content_count:sum(contents,'content_count'), total_content_komisi:content,
        total_komisi_cuci:wash, total_komisi:wash + content
    },payments,from,to);
}

// Gunakan perhitungan yang sama untuk halaman, slip, dan transaksi pembayaran.
async function payrollReport(tx, from, to, worker, rules) {
    check(validDate(from) && validDate(to) && from <= to, 'Rentang tanggal gaji tidak valid.');
    const selected = worker && worker !== 'all' ? key(worker) : '';
    const roster = await tx.all("SELECT * FROM workers ORDER BY CASE WHEN role='Admin' THEN 1 ELSE 2 END, name");
    const attendance = await tx.all(`SELECT id,COALESCE(NULLIF(TRIM(worker_name),''),username) worker_name,
        date,time,type,late_fine_waived,late_fine_note FROM attendance
        WHERE type='masuk' AND date(date) BETWEEN ? AND ? ORDER BY date,time,id`,[from,to]);
    const sales = await tx.all(`SELECT sc.*,COALESCE(s.customer_name,'Pelanggan') customer_name,
        COALESCE(NULLIF(TRIM(sc.motor_name),''),s.motor_name,'') motor_name,COALESCE(s.admin_name,'Kasir') admin_name
        FROM sale_commissions sc LEFT JOIN sales s ON sc.sale_id=s.id
        WHERE date(sc.date,'+8 hours') BETWEEN ? AND ? ORDER BY datetime(sc.date) DESC,sc.id DESC`,[from,to]);
    const contents = await tx.all('SELECT * FROM content_commissions WHERE date(date) BETWEEN ? AND ? ORDER BY date DESC,id DESC',[from,to]);
    const payments = await tx.all(`SELECT id,worker_name,date(period_from) period_from,date(period_to) period_to,
        paid_at,total_paid,days_present,total_daily_salary,bonus,kasbon,late_fine,akun_kas FROM payroll_records
        WHERE status='paid' AND date(period_from)<=? AND date(period_to)>=? ORDER BY id DESC`,[to,from]);

    // Pertahankan nama pada riwayat lama walau pekerja sudah dihapus dari master.
    const names = new Set(roster.map(w => key(w.name)));
    for (const row of [...attendance,...sales,...contents,...payments]) {
        const k = key(row.worker_name);
        if (k && !names.has(k)) {
            names.add(k);
            roster.push({name:row.worker_name.trim()});
        }
    }
    const workers = roster.filter(w => !w.resigned_on || w.resigned_on >= from);
    const visible = new Set(workers.map(w => key(w.name)).filter(k => !selected || k === selected));
    const matches = row => visible.has(key(row.worker_name));
    const trxDetails = sales.filter(matches), contentRows = contents.filter(matches);
    const payrollSummary = [], workerSummary = [];
    for (const w of workers) {
        const name = key(w.name);
        if (!visible.has(name)) continue;
        const belongs = r => key(r.worker_name) === name;
        const washes = trxDetails.filter(belongs);
        const p = summarize(w,from,to,rules,attendance.filter(belongs),washes,contentRows.filter(belongs),payments.filter(belongs));
        payrollSummary.push(p);
        if (washes.length) workerSummary.push({worker_name:p.name,total_motor:p.total_motor,total_omzet:p.total_omzet,total_komisi:p.total_komisi_cuci});
    }
    workerSummary.sort((a,b) => b.total_komisi - a.total_komisi || b.total_motor - a.total_motor);
    const allLateRows = payrollSummary.flatMap(p => p.late_details).sort((a,b) => (b.date+b.time).localeCompare(a.date+a.time));
    const total = field => sum(payrollSummary,field);
    return {
        workers, payrollSummary, workerSummary, trxDetails, contentRows, allLateRows, lateRules:rules,
        targetWorkingDays:computeAttendanceTarget(from,to).targetWorkingDays, adminContentCommission:rules.adminContentCommission,
        grandTotalHariHadir:total('days_present'), grandTotalGajiKehadiran:total('total_daily_salary'),
        grandTotalBonus:total('auto_bonus'), grandTotalLateFine:total('total_late_fine'), grandTotalGajiBersih:total('total_gaji'),
        grandTotalMotor:total('total_motor'), grandTotalOmzet:total('total_omzet'), grandTotalKomisi:total('total_komisi'),
        grandTotalContentCount:total('total_content_count'), grandTotalContentKomisi:total('total_content_komisi'),
        hasReview:payrollSummary.some(p => p.remaining === null), grandPaid:total('paid_amount'), grandDue:total('remaining')
    };
}

function amount(value) {
    const text = String(value ?? '').trim();
    check(/^(?:\d+|\d{1,3}(?:\.\d{3})+)$/.test(text), 'Nominal harus berupa rupiah bulat.');
    const n = Number(text.replace(/\./g,''));
    check(Number.isSafeInteger(n), 'Nominal tidak valid.');
    return n;
}

async function paySalary(tx, body, rules, user, {getAccountSaldo,recordDoubleEntryJournal,getCurrentUtcSqlTimestamp}) {
    const {period_from:from,period_to:to,worker_name:name,akun_kas:account} = body;
    check(typeof name === 'string' && key(name), 'Pilih karyawan.');
    const report = await payrollReport(tx,from,to,name,rules);
    const p = report.payrollSummary.find(row => key(row.name) === key(name));
    check(p && p.id, 'Karyawan tidak aktif dalam periode ini atau tidak terdaftar di Master.');
    check(p.remaining !== null, 'Rentang ini memotong periode pembayaran. Buka periode lengkap.');
    check(!p.is_paid, 'Gaji sudah lunas. Pembayaran tidak dicatat ulang.');
    check(p.remaining > 0 && String(p.last_payment_id) === body.last_payment_id && String(p.remaining) === body.expected_due,
        'Data gaji sudah berubah. Muat ulang halaman dan periksa sisa gaji.');
    const bonus = amount(body.bonus), kasbon = amount(body.kasbon), fine = amount(body.late_fine);
    if (p.payments.length) {
        check(bonus === p.auto_bonus && kasbon === p.kasbon && fine === p.total_late_fine,
            'Rincian pembayaran sebelumnya tidak dapat diubah saat pelunasan.');
    }
    const due = p.total_daily_salary + p.total_komisi + bonus - kasbon - fine - p.paid_amount;
    const paid = amount(body.total_paid);
    check(paid <= due && (paid > 0 || due === 0), 'Nominal harus sesuai dengan sisa gaji atau lebih kecil untuk pembayaran sebagian.');
    check(await tx.get('SELECT id FROM accounts WHERE name=?',[account]), 'Pilih akun kas yang valid.');
    check(!paid || await getAccountSaldo(tx,account) >= paid, 'Saldo akun tidak mencukupi untuk pembayaran ini.');
    const date = getCurrentUtcSqlTimestamp();
    const end = p.payments.reduce((d,r) => r.period_to > d ? r.period_to : d,p.period_to);
    const label = paid < due ? 'Sebagian' : p.payments.length ? 'Pelunasan' : 'Lunas';
    const desc = `Gaji & Komisi: ${p.name} (${p.days_present} hari hadir, ${p.total_motor} motor, ${p.total_content_count} konten) - Periode ${from} s/d ${end} (${label})`;
    const exp = await tx.run(`INSERT INTO expenses (category,amount,description,admin_name,date)
        VALUES ('Gaji',?,?,?,?)`,[paid,desc,user,date]);
    if (paid) await recordDoubleEntryJournal(tx,{
        date,description:`Beban Gaji & Komisi: ${p.name} ← ${account}`,debitAccount:'Biaya',creditAccount:account,amount:paid
    });
    await tx.run(`INSERT INTO payroll_records (worker_name,period_from,period_to,days_present,daily_rate,
        total_daily_salary,total_motor,total_commission,bonus,kasbon,late_count,late_minutes,late_fine,
        total_paid,status,paid_at,paid_by,akun_kas,expense_id,notes)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'paid',?,?,?,?,?)`,[
        p.name,from,end,p.days_present,p.daily_rate,p.total_daily_salary,p.total_motor,p.total_komisi,
        bonus,kasbon,p.late_count,p.total_late_minutes,fine,paid,date,user,account,exp.lastID,String(body.notes || '')
    ]);
}

module.exports = { normalizeOffDay, getDateWeekdayName, evaluateLateFineForAttendance, checkEndDate, payrollReport, paySalary };
