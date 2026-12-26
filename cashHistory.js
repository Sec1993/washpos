'use strict';

const QRIS_JOURNALS = "(account_type='QRIS' OR account_type IN (SELECT name FROM accounts WHERE type='QRIS'))";

function parsePeriod(query, today) {
    const from = query.from || '';
    const to = query.to || '';
    for (const date of [from, to]) {
        if (!date) continue;
        if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
            !Number.isFinite(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) {
            throw Object.assign(new Error('Tanggal tidak valid.'), { statusCode: 400 });
        }
    }
    if (from && to && from > to) {
        throw Object.assign(new Error('Tanggal awal harus sebelum atau sama dengan tanggal akhir.'), { statusCode: 400 });
    }
    const yesterday = new Date(Date.parse(today) - 86400000).toISOString().slice(0, 10);
    const limit = [10, 20, 50, 100].includes(Number(query.limit)) ? Number(query.limit) : 20;
    const page = Math.max(1, parseInt(query.page, 10) || 1);
    return { from, to, today, yesterday, limit, page, ledger: query.tab === 'mutasi' };
}

// Gunakan sumber terpisah. Jurnal juga memuat transfer, modal, dan pembatalan.
// Satu struk bisa mencakup beberapa motor atau tidak menggerakkan kas (voucher penuh).
async function cashHistory(tx, qris, query, today) {
    const period = parsePeriod(query, today);
    const { from, to, ledger, limit } = period;
    const journalAccount = qris ? QRIS_JOURNALS : "account_type IN ('Kas Kecil','Kas')";
    const saleAccount = qris
        ? "(akun_kas='QRIS' OR akun_kas IN (SELECT name FROM accounts WHERE type='QRIS'))"
        : "COALESCE(NULLIF(akun_kas,''),'Kas Kecil') IN ('Kas Kecil','Kas')";
    const inPeriod = "(?='' OR day>=?) AND (?='' OR day<=?)";
    const dates = [from, from, to, to];
    const journal = `SELECT id,date,description,account_type,COALESCE(debit,0) AS incoming,
        COALESCE(credit,0) AS outgoing,date(date,'+8 hours') AS day,time(date,'+8 hours') AS clock
        FROM journals WHERE ${journalAccount}`;
    const sales = `SELECT id,date,license_plate,motor_name,customer_name,worker_name,service_name,
        admin_name,price,akun_kas,photo,date(date,'+8 hours') AS day,time(date,'+8 hours') AS clock FROM sales WHERE ${saleAccount}`;

    const balance = await tx.get(`WITH entries AS (${journal})
        SELECT COALESCE(SUM(CASE WHEN day < ? THEN incoming-outgoing ELSE 0 END),0) opening,
            COALESCE(SUM(incoming-outgoing),0) currentBalance,
            COALESCE(SUM(incoming) FILTER (WHERE ${inPeriod}),0) incoming,
            COALESCE(SUM(outgoing) FILTER (WHERE ${inPeriod}),0) outgoing,
            COUNT(*) FILTER (WHERE ${inPeriod}) movements
        FROM entries`, [from, ...dates, ...dates, ...dates]);
    balance.closing = balance.opening + balance.incoming - balance.outgoing;

    const salesSummary = await tx.get(`WITH receipts AS (${sales})
        SELECT COUNT(*) transactions, COUNT(*) FILTER (WHERE price=0) free,
            COALESCE(SUM(price),0) nominal FROM receipts WHERE ${inPeriod}`, dates);

    const total = ledger ? balance.movements : salesSummary.transactions;
    const pages = Math.max(1, Math.ceil(total / limit));
    const page = Math.min(period.page, pages);
    const offset = (page - 1) * limit;
    // Hitung saldo seluruh periode dalam urutan asli sebelum membalik urutan dan memotong halaman.
    const rows = ledger
        ? await tx.all(`WITH entries AS (${journal})
            SELECT *, ? + SUM(incoming-outgoing) OVER (
                ORDER BY datetime(date), id ROWS UNBOUNDED PRECEDING
            ) AS running FROM entries WHERE ${inPeriod}
            ORDER BY datetime(date) DESC, id DESC LIMIT ? OFFSET ?`,
            [balance.opening, ...dates, limit, offset])
        : await tx.all(`WITH receipts AS (${sales}) SELECT * FROM receipts WHERE ${inPeriod}
            ORDER BY datetime(date) DESC, id DESC LIMIT ? OFFSET ?`, [...dates, limit, offset]);
    return { ...period, page, pages, offset, total, qris, balance, salesSummary, rows };
}

module.exports = { cashHistory, QRIS_JOURNALS };
