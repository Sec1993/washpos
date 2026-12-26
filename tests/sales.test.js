'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { customerStats } = require('../customers');
const createOrders = require('../washOrders');

test('Pelanggan baru menggunakan riwayat penuh, satu kali per plat dan hari', () => {
    const stats = customerStats([
        { day: '2026-12-26', license_plate: 'DD4746PW / dd 1-a' },
        { day: '2026-11-26', license_plate: 'DD 4746 PW' },
        { day: '2026-12-26', license_plate: 'DD 1 A / DD 1 A' },
        { day: '2026-12-26', license_plate: '-' }
    ], '2026-12-26', '2026-12-25');
    assert.equal(stats.total, 2);
    assert.equal(stats.newToday, 1);
    assert.deepEqual(stats.daily.map(d => d.count), [0, 1]);
    assert.deepEqual(stats.daily[1].fresh, ['DD 1 A']);
    assert.equal(stats.daily[1].returning, 1);
    assert.deepEqual(stats.top.map(p => p.visits), [2, 2]);
});

test('Peringkat tetap mencakup kunjungan di luar periode dan dibatasi sepuluh plat', () => {
    const rows = Array.from({ length: 15 }, (_, i) => ({
        day: '2026-12-01', license_plate: 'DD' + (2000 + i)
    }));
    rows.push({ day: '2026-12-02', license_plate: 'DD 2014' });
    const stats = customerStats(rows, '2026-12-26', '2026-12-26');
    assert.equal(stats.top.length, 10);
    assert.equal(stats.top[0].plate, 'DD2014');
    assert.equal(stats.newToday, 0);
    assert.equal(stats.total, 15);
    assert.equal(customerStats([], '2026-12-26', '1970-01-01').daily.length, 1);
});

// Gunakan migrasi dan transaksi SQLite asli dalam direktori terpisah.
// Modul cloud di fixture tidak memiliki kredensial maupun akses jaringan.
function fixture(t) {
    const dir = fs.mkdtempSync(path.join(__dirname, 'wash-test-'));
    fs.copyFileSync(require.resolve('../database'), path.join(dir, 'database.js'));
    fs.writeFileSync(path.join(dir, 'cloudSync.js'), 'exports.scheduleUpload = () => {};');
    const db = require(path.join(dir, 'database.js'));
    t.after(async () => {
        await new Promise((resolve, reject) => db.close(e => e ? reject(e) : resolve()));
        if (path.dirname(dir) === __dirname && path.basename(dir).startsWith('wash-test-')) {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
    const cloud = { uploadDbNow: async () => true };
    const orders = createOrders(db, cloud);
    const res = {
        req: { get: () => '1' },
        status(code) { this.code = code; return this; },
        json(data) { this.data = data; return data; }
    };
    return { orders, db, res, cloud };
}

test('Kirim ulang sesudah cloud gagal dan dua kasir membayar pekerjaan yang sama', async t => {
    const { orders, db, res, cloud } = fixture(t);
    const id = 'test-queue';
    const details = { license_plate: 'DD 1000 AA / DD 1001 AA', service_names: ['Cuci', 'Cuci'] };
    cloud.uploadDbNow = async () => false;
    await orders.start(res, id, details, 'kasir');
    assert.equal(res.code, 503);
    assert.equal(res.data.ok, undefined);
    cloud.uploadDbNow = async () => true;
    await orders.start(res, id, details, 'kasir');
    assert.equal(res.data.order.id, id);
    assert.equal((await orders.list()).length, 1);
    await assert.rejects(orders.start(res, 'lain', {license_plate:'dd1001aa'}, 'kasir'), {statusCode:409});
    const counts = () => db.readCommitted(tx => tx.get(
        'SELECT (SELECT COUNT(*) FROM sales) sales,(SELECT COUNT(*) FROM journals) journals,(SELECT COUNT(*) FROM sale_commissions) commissions'));
    assert.deepEqual(await counts(), {sales:0, journals:0, commissions:0});
    const body = {order_id:id, client_tx_id:id, intent:'pay', price:'30.000', akun_kas:'Kas Kecil'};
    assert.ok(await orders.prepare({body}, res, () => {}));
    assert.equal(body.license_plate, details.license_plate);
    const pay = (forceRollback = false) => db.runTransaction(async tx => {
        const previous = await orders.guardPayment(tx, body, id);
        if (previous) return previous;
        const result = await tx.run('INSERT INTO sales (license_plate, price, akun_kas, client_tx_id) VALUES(?,30000,?,?)',
            [body.license_plate, body.akun_kas, id]);
        await orders.finish(tx, id, result.lastID, 'kasir');
        if (forceRollback) throw new Error('rollback');
        return result.lastID;
    });
    await assert.rejects(pay(true), /rollback/);
    assert.equal((await orders.list()).length, 1);
    const [a,b] = await Promise.all([pay(),pay()]);
    assert.equal(a,b);
    assert.equal((await counts()).sales, 1);
    assert.equal((await orders.list()).length, 0);
    assert.equal(await orders.prepare({body}, res, () => {}), false);
    assert.equal(res.data.saleId, a);
    await assert.rejects(orders.prepare({body:{...body,akun_kas:'QRIS'}},res,()=>{}), {statusCode:409});
    await db.runTransaction(async tx => {
        await orders.voidSale(tx, {client_tx_id:id}, 'owner');
        await tx.run('DELETE FROM sales WHERE id=?', [a]);
    });
    await assert.rejects(orders.prepare({body}, res, () => {}), {statusCode:409});
});

test('Hanya pembuat dan owner dapat membatalkan antrean, kiriman lama tidak bisa membuka kembali', async t => {
    const {orders,res} = fixture(t);
    const id = 'test-cancel';
    await orders.start(res, id, {license_plate:'DD 1234 Z'}, 'kasir');
    const cancel = (role, username) => orders.cancel({params:{id}, session:{user:{role,username}}},res);
    await cancel('admin', 'kasir2');
    assert.equal(res.code, 403);
    assert.equal((await orders.list()).length, 1);
    await cancel('owner', 'owner');
    assert.equal((await orders.list()).length, 0);
    await assert.rejects(orders.start(res, id, {license_plate:'DD 1234 Z'}, 'kasir'), {statusCode:409});
});
