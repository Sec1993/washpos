'use strict';

const { plateKeys } = require('./customers');

function problem(message, statusCode = 409) {
    return Object.assign(new Error(message), { statusCode });
}

function asOrder(row) {
    return { id: row.id, openedAt: row.opened_at, openedBy: row.opened_by, ...JSON.parse(row.details) };
}

const openSql = "SELECT * FROM wash_orders WHERE status='open' ORDER BY opened_at, rowid";

function checkPlates(open, plates) {
    const keys = plateKeys(plates);
    if (open.some(row => plateKeys(asOrder(row).license_plate).some(p => keys.includes(p)))) {
        throw problem('Plat masih dalam antrean. Pilih Bayar pada pekerjaan yang sudah ada.');
    }
}

function checkPayment(previous, body) {
    if ((body.akun_kas && previous.akun_kas !== body.akun_kas) ||
        (body.intent === 'pay' && Number(String(body.price || '').replace(/\D/g,'')) !== previous.price) ||
        (body.intent === 'pay' && Number(body.voucher_number || 0) !== Number(previous.voucher_number || 0)) ||
        (body.license_plate && plateKeys(body.license_plate).join('/') !== plateKeys(previous.license_plate).join('/'))) {
        throw problem(`Sudah ada pembayaran dengan data berbeda. Periksa struk #${previous.id}.`);
    }
}

function createWashOrders(db, cloud) {
    const saleSql = 'SELECT id,license_plate,akun_kas,price,voucher_number FROM sales WHERE client_tx_id=?';
    const list = async () => db.readCommitted(async tx => (await tx.all(openSql)).map(asOrder));

    // Hapus kiriman di perangkat hanya setelah commit dan konfirmasi dari penyimpanan cloud.
    async function confirm(res, result) {
        if (!await cloud.uploadDbNow()) {
            return res.status(503).json({ error: 'Sinkronisasi cloud belum selesai. Jangan input ulang.' });
        }
        if (result.saleId && res.req.get('X-WashPOS-Queue') !== '1') {
            return res.redirect('/receipt/' + result.saleId);
        }
        return res.json({ ok: true, ...result });
    }

    function fail(res, err) {
        if (!err.statusCode) console.error('[Penjualan]', err);
        return res.status(err.statusCode || 500).json({
            error: err.statusCode ? err.message : 'Penyimpanan belum terkonfirmasi. Coba lagi.'
        });
    }

    async function start(res, id, details, username) {
        const order = await db.runTransaction(async tx => {
            const existing = await tx.get('SELECT * FROM wash_orders WHERE id=?', [id]);
            if (existing) {
                if (existing.status !== 'open') throw problem('Pekerjaan ini sudah ditutup.');
                return asOrder(existing);
            }
            if (await tx.get('SELECT id FROM sales WHERE client_tx_id=?', [id])) {
                throw problem('Transaksi ini sudah dibayar.');
            }
            checkPlates(await tx.all(openSql), details.license_plate);
            await tx.run('INSERT INTO wash_orders(id,details,opened_by) VALUES(?,?,?)',
                [id, JSON.stringify(details), username]);
            return asOrder(await tx.get('SELECT * FROM wash_orders WHERE id=?', [id]));
        });
        return confirm(res, { order });
    }

    async function cancel(req, res) {
        try {
            const actor = req.session.user;
            await db.runTransaction(async tx => {
                const order = await tx.get('SELECT * FROM wash_orders WHERE id=?', [req.params.id]);
                if (!order) throw problem('Pekerjaan tidak ditemukan.', 404);
                if (actor.role !== 'owner' && order.opened_by !== actor.username) {
                    throw problem('Hanya pembuat pekerjaan atau owner yang bisa membatalkannya.', 403);
                }
                if (order.status === 'cancelled') return;
                if (order.status !== 'open') throw problem('Pekerjaan sudah ditutup.');
                await tx.run(`UPDATE wash_orders SET status='cancelled',closed_at=CURRENT_TIMESTAMP,
                    closed_by=? WHERE id=? AND status='open'`, [actor.username, order.id]);
            });
            await confirm(res, { cancelled: req.params.id });
        } catch (err) { fail(res, err); }
    }

    // Periksa sebelum mengunggah foto, lalu cek lagi di dalam transaksi penjualan.
    // Kunci untuk pembayaran pekerjaan selalu sama, termasuk dari dua perangkat.
    async function prepare(req, res, cleanup) {
        const body = req.body;
        const starting = body.intent === 'start';
        const id = typeof body.client_tx_id === 'string' ? body.client_tx_id.trim() : '';
        if (body.intent && !['start', 'pay'].includes(body.intent)) throw problem('Pilihan transaksi tidak valid.', 400);
        if (starting && body.order_id) throw problem('Pekerjaan tidak dapat dibuka dua kali.', 400);
        if ((body.intent || body.order_id || req.get('X-WashPOS-Queue') === '1' || id) && !/^[\w-]{1,80}$/.test(id)) {
            throw problem('ID pengiriman tidak valid.', 400);
        }
        if (!id) return true; // formulir lama
        if (body.order_id && body.order_id !== id) throw problem('ID pembayaran tidak sesuai.', 400);
        const [order, sold] = await db.readCommitted(tx => Promise.all([
            tx.get('SELECT * FROM wash_orders WHERE id=?', [id]), tx.get(saleSql, [id])
        ]));
        if (order && ['cancelled','void'].includes(order.status)) throw problem('Transaksi sudah dibatalkan.');
        if (body.order_id && !order) throw problem('Pekerjaan tidak ditemukan. Periksa antrean dan riwayat.');
        if (order && !starting && !body.order_id) throw problem('Pilih Bayar dari antrean pekerjaan.');
        if (sold) {
            if (!starting) checkPayment(sold, body);
            cleanup();
            await confirm(res, { saleId: sold.id, duplicate: true });
            return false;
        }
        if (order && order.status !== 'open') throw problem('Pekerjaan sudah ditutup.');
        if (starting && order) {
            cleanup();
            await confirm(res, { order: asOrder(order) });
            return false;
        }
        if (body.order_id) {
            // Data pekerjaan bersumber dari antrean server. Hanya pembayaran yang diisi sekarang.
            const { subtotal, ...details } = JSON.parse(order.details);
            Object.assign(body, details);
        }
        return true;
    }

    async function guardPayment(tx, body, id) {
        if (id) {
            const sold = await tx.get(saleSql, [id]);
            if (sold) {
                checkPayment(sold, body);
                return sold.id;
            }
            const order = await tx.get('SELECT status FROM wash_orders WHERE id=?', [id]);
            if (body.order_id ? order?.status !== 'open' : order) throw problem('Pekerjaan sudah berubah. Periksa antrean.');
        }
        if (!body.order_id) checkPlates(await tx.all(openSql), body.license_plate);
        return null;
    }

    async function finish(tx, orderId, saleId, username) {
        if (!orderId) return;
        const result = await tx.run(`UPDATE wash_orders SET status='paid', sale_id=?,
            closed_at=CURRENT_TIMESTAMP,closed_by=? WHERE id=? AND status='open'`, [saleId, username, orderId]);
        if (result.changes !== 1) throw problem('Pekerjaan tidak lagi terbuka.');
    }

    async function voidSale(tx, sale, username) {
        if (!sale.client_tx_id) return;
        // Kiriman luring yang masih tertunda tidak boleh menghidupkan kembali penjualan yang dihapus.
        await tx.run(`INSERT INTO wash_orders(id,details,opened_by,status,closed_by,closed_at)
            VALUES(?,'{}',?,'void',?,CURRENT_TIMESTAMP)
            ON CONFLICT(id) DO UPDATE SET status='void',closed_by=excluded.closed_by,closed_at=CURRENT_TIMESTAMP`,
            [sale.client_tx_id, sale.admin_name || username, username]);
    }

    return { list, start, prepare, guardPayment, finish, confirm, cancel, voidSale, fail };
}

module.exports = createWashOrders;
