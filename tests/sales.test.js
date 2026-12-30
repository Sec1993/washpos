'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { customerStats } = require('../customers');
const createOrders = require('../washOrders');
const { cashHistory } = require('../cashHistory');
const { OUTLET, usageHolder, countMotors, reconcileShampoo, pauseVersion,
    changeUsagePause, archiveUsagePauses, handoffEquipment, readAssignments, countAssignment,
    requireCurrentAssignment, checkHolder, applyInventoryRelease } = require('../inventoryUsage');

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

test('Bahan habis pakai selalu untuk outlet, peralatan tetap bisa dibagikan', () => {
    for (const requested of ['Admin','ALL_PENCUCI',undefined]) {
        assert.equal(usageHolder('Bahan Habis Pakai',requested), OUTLET);
    }
    assert.equal(usageHolder('Peralatan','Budi'),'Budi');
    assert.equal(usageHolder('Peralatan','ALL_PENCUCI'),'ALL_PENCUCI');
    assert.equal(usageHolder('Peralatan',''),OUTLET);
});

test('Penarikan alat setelah resign, simpan, alihkan dan tutup tanpa mengubah stok baru', async t => {
    const { db } = fixture(t);
    const owner = {role:'owner', username:'pemilik'};
    const cutoff = '2026-12-23 16:00:00';
    const now = '2026-12-30 05:00:00';
    const later = '2026-12-30 07:00:00';
    const start = '2026-12-01 00:00:00';
    await db.runTransaction(async tx => {
        await tx.run(`INSERT INTO workers (id,name,resigned_on) VALUES (71,'Lama','2026-12-23'),(72,'Baru',NULL)`);
        await tx.run("INSERT INTO inventory (id,name,category,stock,active_qty) VALUES (11,'Kain','Peralatan',6,3)");
        await tx.run(`INSERT INTO inventory_active_assignments (id,inventory_id,holder_name,quantity,started_at)
            VALUES (101,11,'Lama',2,?),(102,11,'Baru',1,?)`,[start,start]);
        await tx.run(`INSERT INTO sale_commissions (sale_id,worker_name,motor_index,date)
            VALUES (1,'Lama',1,'2026-12-23 15:59:59'),(2,'Lama',1,?),(3,'Baru',1,?)`,[cutoff,cutoff]);
    });
    const get = (at=now,id=101) => db.readCommitted(async tx => (await readAssignments(tx,at,id))[0]);
    const count = a => db.readCommitted(tx => countAssignment(tx,a));
    const move = (a,action,worker_id,at=now,user=owner) => db.runTransaction(tx =>
        handoffEquipment(tx,{assignment_id:a.id,version:a.handoffVersion,action,worker_id},user,at));
    const before = await get('2026-12-23 15:59:59');
    assert.equal(before.pending,false);
    const pending = await get(cutoff);
    assert.equal(pending.pending,true);
    assert.equal(pending.stoppedAt,cutoff);
    assert.equal(await count(pending),1);
    await assert.rejects(db.readCommitted(tx => checkHolder(tx,'Lama','2026-12-24')),{statusCode:400});
    await assert.rejects(db.readCommitted(tx => requireCurrentAssignment(tx,101,now,true)),{statusCode:409});
    await assert.rejects(move(before,'store'),{statusCode:409});
    await assert.rejects(move(pending,'store',null,now,{role:'admin'}),{statusCode:403});
    await move(pending,'store');
    const stored = await get();
    assert.equal(stored.stored,true);
    assert.equal(stored.pending,false);
    assert.equal(await count(stored),1);
    await assert.rejects(move(pending,'store'),{statusCode:409});
    await assert.rejects(move(stored,'transfer',71),{statusCode:400});
    await move(stored,'transfer',72);
    const assigned = await get();
    assert.equal(assigned.holder_name,'Baru');
    assert.equal(assigned.paused,false);
    assert.equal(await count(assigned),1);
    await db.runTransaction(async tx => {
        await tx.run(`INSERT INTO sale_commissions (sale_id,worker_name,motor_index,date)
            VALUES (4,'Baru',1,?),(5,'Lama',1,?),(6,'Baru',1,'2026-12-30 06:00:00')`,[now,now]);
    });
    assert.equal(await count(assigned),3);
    assert.equal(await count(await get(later,102)),3);
    const pause = effective_at => db.runTransaction(tx => changeUsagePause(tx,{
        action:'pause',assignment_id:101,started_at:start,version:assigned.pauseVersion,effective_at
    },owner,later));
    await assert.rejects(pause('2026-12-30T12:59'),{statusCode:400});
    await pause('2026-12-30T14:00');
    const paused = await get(later);
    assert.equal(await count(paused),2);
    await move(paused,'discard',null,later);
    assert.equal(await get(),undefined);
    await db.readCommitted(async tx => {
        assert.deepEqual(await tx.get('SELECT stock,active_qty FROM inventory WHERE id=11'),{stock:6,active_qty:1});
        const cycle = await tx.get('SELECT * FROM inventory_usage_cycles WHERE inventory_id=11');
        assert.equal(cycle.status,'discarded');
        assert.equal(cycle.motors_used,2);
        assert.deepEqual(await tx.all('SELECT action FROM inventory_handoffs WHERE cycle_id=? ORDER BY id',[cycle.id]),
            [{action:'store'},{action:'transfer'},{action:'discard'}]);
        assert.ok(await tx.get('SELECT id FROM inventory_usage_pauses WHERE cycle_id=?',[cycle.id]));
    });
});

test('Jeda berulang mengecualikan motor selama jeda saja, tanpa mutasi stok', async t => {
    const { db } = fixture(t);
    const started_at = '2026-12-05 16:00:00';
    const now = '2026-12-30 05:00:00';
    const user = {username:'owner',role:'owner'};
    await db.runTransaction(async tx => {
        await tx.run("INSERT INTO inventory (id,name,category,stock,active_qty) VALUES (18,'Sabun colek','Bahan Habis Pakai',9,1)");
        await tx.run(`INSERT INTO inventory_active_assignments (id,inventory_id,holder_name,quantity,started_at)
            VALUES (13,18,?,1,?)`, [OUTLET,started_at]);
        const dates = ['2026-12-14 15:59:59','2026-12-14 16:00:00','2026-12-15 15:59:59',
            '2026-12-15 16:00:00','2026-12-18 16:00:00','2026-12-30 05:00:00'];
        for (const date of dates) {
            await tx.run('INSERT INTO sale_commissions (sale_id,worker_name,motor_index,date) VALUES (1,?,1,?)',['A',date]);
        }
    });
    const latest = () => db.readCommitted(async tx => pauseVersion(await tx.get(
        'SELECT * FROM inventory_usage_pauses WHERE assignment_id=13 AND cycle_id IS NULL ORDER BY id DESC LIMIT 1')));
    const count = () => db.readCommitted(tx => countMotors(tx,started_at,null,OUTLET,13));
    const change = async (action,effective_at,actor=user,version) => {
        const body = {action,effective_at,assignment_id:13,started_at,version:version ?? await latest()};
        return db.runTransaction(tx => changeUsagePause(tx,body,actor,now));
    };
    await assert.rejects(change('pause','2026-12-05T20:00'),{statusCode:400});
    await assert.rejects(change('pause','2026-12-31T00:00'),{statusCode:400});
    await change('pause','2026-12-15T00:00');
    assert.equal(await count(),1);
    await assert.rejects(change('pause','2026-12-15T00:00',user,'0'),{statusCode:409});
    await assert.rejects(change('correct','2026-12-16T00:00',{role:'admin'}),{statusCode:403});
    await assert.rejects(change('resume','2026-12-14T23:59'),{statusCode:400});
    const first = await latest();
    await assert.rejects(db.runTransaction(tx => archiveUsagePauses(tx,13,9,now,first)),{statusCode:409});
    await change('correct','2026-12-16T00:00');
    assert.equal(await count(),3);
    await assert.rejects(change('resume','',user,first),{statusCode:409});
    await change('correct','2026-12-15T00:00');
    await change('resume','2026-12-16T00:00');
    assert.equal(await count(),4);
    await assert.rejects(change('pause','2026-12-15T01:00'),{statusCode:400});
    await change('pause','2026-12-19T00:00');
    assert.equal(await count(),2);
    await change('resume','');
    assert.equal(await count(),3);
    const last = await latest();
    await db.runTransaction(async tx => {
        assert.equal(await countMotors(tx,started_at,null,OUTLET,14),6);
        assert.deepEqual(await tx.get('SELECT stock,active_qty FROM inventory WHERE id=18'),{stock:9,active_qty:1});
        assert.equal((await tx.get('SELECT COUNT(*) n FROM stock_history WHERE inventory_id=18')).n,0);
        const cycle = await tx.run(`INSERT INTO inventory_usage_cycles (inventory_id,quantity,started_at,ended_at,motors_used)
            VALUES(18,1,?,?,2)`,[started_at,now]);
        await archiveUsagePauses(tx,13,cycle.lastID,now,last);
        assert.equal(await countMotors(tx,now,null,OUTLET,13),1);
        await tx.run('DELETE FROM inventory_active_assignments WHERE id=13');
        assert.equal((await tx.get('SELECT COUNT(*) n FROM inventory_usage_pauses WHERE cycle_id=?',[cycle.lastID])).n,2);
        await tx.run('DELETE FROM inventory_usage_cycles WHERE id=?',[cycle.lastID]);
        assert.equal((await tx.get('SELECT COUNT(*) n FROM inventory_usage_pauses')).n,0);
    });
});

test('Migrasi stok hanya memproses pegangan yang cocok dan tidak mengulang setelah restart', async t => {
    const { db } = fixture(t);
    const now = '2026-12-30 09:00:00';
    await db.runTransaction(async tx => {
        await tx.run("INSERT INTO workers (id,name,resigned_on) VALUES (11,'Lama','2026-12-23')");
        await tx.run(`INSERT INTO inventory (id,name,category,stock) VALUES
            (18,'Sabun colek','Bahan Habis Pakai',9),(12,'Kain','Peralatan',6),(14,'Sikat','Peralatan',0)`);
        await tx.run(`INSERT INTO inventory_active_assignments (id,inventory_id,quantity,holder_name,started_at,created_at)
            VALUES (13,18,1,?,'2026-12-05 16:00:00','2026-12-06 05:04:12'),
            (2,12,2,'Lama','2026-11-27 16:00:00','2026-11-28 11:16:06'),
            (4,14,1,'Lama','2026-12-01 16:00:00','2026-11-28 11:16:06')`,[OUTLET]);
    });
    const migrate = () => db.runTransaction(tx => applyInventoryRelease(tx,now));
    assert.deepEqual(await migrate(),{shampoo:false,soap:true,stored:2});
    await db.runTransaction(async tx => {
        const rows = await readAssignments(tx,now);
        assert.equal(rows.find(a => a.id === 2).stored,true);
        assert.equal(rows.find(a => a.id === 4).pending,true);
        const soap = rows.find(a => a.id === 13);
        assert.equal(soap.stoppedAt,'2026-12-14 16:00:00');
        await changeUsagePause(tx,{assignment_id:13,action:'resume',version:soap.pauseVersion,
            started_at:soap.started_at},{role:'admin',username:'kasir'},now);
    });
    assert.equal(await migrate(),false);
    await db.readCommitted(async tx => {
        assert.equal((await readAssignments(tx,now,13))[0].paused,false);
        assert.equal((await tx.get('SELECT COUNT(*) n FROM inventory_handoffs')).n,1);
        assert.equal((await tx.get('SELECT SUM(stock) n FROM inventory')).n,15);
    });
});

test('Koreksi sampo hanya sekali, tanpa pengurangan kedua dan tanpa hitung motor dua kali', async t => {
    const { db } = fixture(t);
    const start = '2026-12-15 04:11:44';
    const replacement = '2026-12-26 07:20:00';
    const recorded = '2026-12-27 09:21:57';
    await db.runTransaction(async tx => {
        await tx.run(`INSERT INTO inventory (id,name,category,stock,active_qty)
            VALUES (8,'shampo 5 liter','Bahan Habis Pakai',2,2)`);
        await tx.run(`INSERT INTO inventory_active_assignments
            (id,inventory_id,holder_name,quantity,started_at,created_at,assigned_by)
            VALUES (11,8,?,1,?,?,'owner'),(14,8,'Admin',1,?,?,'owner')`,[OUTLET,start,start,replacement,recorded]);
        await tx.run(`INSERT INTO sale_commissions (sale_id,worker_name,motor_index,date)
            VALUES (1,'A',1,?),(2,'B',1,?),(2,'B',0,?),(3,'A',1,?)`,[start,replacement,replacement,replacement]);
        await tx.run(`INSERT INTO inventory_usage_cycles (inventory_id,quantity,started_at,ended_at,motors_used)
            VALUES(8,1,'2026-12-01',?,110)`,[start]);
        assert.equal(await reconcileShampoo(tx),false);
        await tx.run(`INSERT INTO stock_history
            (id,inventory_id,type,quantity,stock_before,stock_after,admin_name,date,holder_name,reason)
            VALUES (28,8,'out',1,3,2,'owner',?,'Admin','Mulai Dipakai (Admin)')`,[recorded]);
    });
    assert.equal(await db.runTransaction(reconcileShampoo),true);
    assert.equal(await db.runTransaction(reconcileShampoo),false);
    await db.readCommitted(async tx => {
        assert.deepEqual(await tx.get('SELECT stock,active_qty FROM inventory WHERE id=8'),{stock:2,active_qty:1});
        assert.deepEqual(await tx.all('SELECT holder_name,started_at FROM inventory_active_assignments WHERE inventory_id=8'),
            [{holder_name:OUTLET,started_at:replacement}]);
        assert.deepEqual(await tx.all('SELECT holder_name,stock_before,stock_after,motors_at_event FROM stock_history WHERE inventory_id=8'),
            [{holder_name:OUTLET,stock_before:3,stock_after:2,motors_at_event:1}]);
        assert.deepEqual(await tx.all('SELECT motors_used,target_expected,ended_at FROM inventory_usage_cycles WHERE started_at=?',[start]),
            [{motors_used:1,target_expected:110,ended_at:replacement}]);
        assert.equal(await countMotors(tx,replacement),2);
        assert.equal(await countMotors(tx,replacement,null,'B'),1);
    });
});

test('Riwayat kas membawa saldo awal melewati tengah malam WITA dan pergantian halaman', async t => {
    const { db } = fixture(t);
    await db.runTransaction(async tx => {
        await tx.run("INSERT INTO journals (date,account_type,debit) VALUES ('2026-12-25 15:59:59','Kas',100000)");
        for (let i = 0; i < 11; i++) {
            await tx.run("INSERT INTO journals (date,account_type,debit) VALUES ('2026-12-25 16:00:00','Kas Kecil',15000)");
        }
        await tx.run(`INSERT INTO journals (date,account_type,credit) VALUES
            ('2026-12-26 15:59:59','Kas Kecil',20000), ('2026-12-26 16:00:00','Kas Kecil',5000)`);
    });
    const read = query => db.readCommitted(tx => cashHistory(tx, false, query, '2026-12-27'));
    const query = { from:'2026-12-26', to:'2026-12-26', limit:'10', tab:'mutasi' };
    const first = await read(query);
    assert.deepEqual(first.balance, {
        opening:100000, incoming:165000, outgoing:20000, closing:245000, currentBalance:240000, movements:12
    });
    assert.equal(first.rows[0].clock, '23:59:59');
    assert.equal(first.rows[0].running, 245000);
    const second = await read({ ...query, page:'2' });
    assert.deepEqual(second.balance, first.balance);
    assert.deepEqual(second.rows.map(row => row.running), [130000,115000]);
    assert.equal(second.rows[1].clock, '00:00:00');
    const empty = await read({ from:'2026-12-28' });
    assert.equal(empty.balance.opening, 240000);
    assert.equal(empty.balance.closing, 240000);
    await assert.rejects(read({from:'2026-02-30'}), { statusCode:400 });
    await assert.rejects(read({from:'2026-12-27', to:'2026-12-26'}), { statusCode:400 });
});

test('Riwayat QRIS mencakup akun QRIS lain dan memisahkan struk gratis dari mutasi', async t => {
    const { db } = fixture(t);
    await db.runTransaction(async tx => {
        await tx.run("INSERT INTO accounts (name,type) VALUES ('QR Outlet','QRIS')");
        await tx.run(`INSERT INTO sales (date,akun_kas,price) VALUES
            ('2026-12-25 15:59:59','QRIS',10000), ('2026-12-25 16:00:00','QR Outlet',15000),
            ('2026-12-26 00:00:00','QRIS',0), ('2026-12-26 00:00:00','Kas Kecil',20000)`);
        await tx.run(`INSERT INTO journals (date,account_type,debit,credit) VALUES
            ('2026-12-25 15:59:59','QRIS',10000,0), ('2026-12-25 16:00:00','QR Outlet',15000,0),
            ('2026-12-26 01:00:00','QRIS',0,5000), ('2026-12-26 01:00:00','Kas Kecil',5000,0)`);
    });
    const history = await db.readCommitted(tx => cashHistory(tx, true,
        {from:'2026-12-26', to:'2026-12-26'}, '2026-12-27'));
    assert.deepEqual(history.salesSummary, { transactions:2, free:1, nominal:15000 });
    assert.deepEqual(history.rows.map(row => row.price), [0,15000]);
    assert.equal(history.balance.opening, 10000);
    assert.equal(history.balance.outgoing, 5000);
    assert.equal(history.balance.closing, 20000);
});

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

const { checkEndDate, payrollReport, paySalary } = require('../payroll');

async function salaryFixture(t) {
    const { db } = fixture(t);
    const rules = { lateFineEnabled: true, lateFineAmount: 2000, lateGraceTime: '07:35', lateFineStepMinutes: 5 };
    await db.runTransaction(async tx => {
        await tx.run("INSERT INTO workers (name,join_date,daily_salary) VALUES ('Raka','2026-11-01',30000)");
        await tx.run("INSERT INTO accounts (name,type) VALUES ('Kas Uji','Kas')");
        await tx.run(`INSERT INTO attendance (worker_name,date,time,type) VALUES
            ('Raka','2026-12-01','07:36','masuk'),('Raka','2026-12-01','07:50','masuk')`);
        await tx.run(`INSERT INTO sale_commissions (sale_id,date,worker_name,commission)
            VALUES (1,'2026-11-30 16:00:00',' RAKA ',4000)`);
    });
    const accounting = {
        getAccountSaldo:async () => 100000,
        getCurrentUtcSqlTimestamp:() => '2026-12-23 00:20:53',
        recordDoubleEntryJournal:async (tx,r) => tx.run(
            'INSERT INTO journals (account_type,debit,credit) VALUES (?,?,0),(?,0,?)',
            [r.debitAccount,r.amount,r.creditAccount,r.amount])
    };
    const read = (from='2026-12-01',to='2026-12-30') => db.readCommitted(tx => payrollReport(tx,from,to,'Raka',rules));
    const body = {worker_name:'Raka',period_from:'2026-12-01',period_to:'2026-12-23',akun_kas:'Kas Uji',
        expected_due:'32000',last_payment_id:'0',total_paid:'32000',bonus:'0',late_fine:'2.000',kasbon:'0'};
    const pay = changes => db.runTransaction(tx => paySalary(tx,{ ...body,...changes },rules,'owner',accounting));
    return {db,read,pay};
}

test('Gaji yang dibayar sebelum akhir bulan tetap lunas, riwayat resign tetap tersedia', async t => {
    const {db,read,pay} = await salaryFixture(t);
    const end = day => db.runTransaction(async tx => {
        const w = await tx.get("SELECT * FROM workers WHERE name='Raka'");
        await checkEndDate(tx,w,w.join_date,day,'2026-12-30');
        await tx.run("UPDATE workers SET resigned_on=? WHERE id=?",[day,w.id]);
    });
    await assert.rejects(end('2026-11-30'),/absen atau komisi/);
    await assert.rejects(end('2026-12-31'),/hari ini/);
    await pay();
    assert.equal((await read()).grandDue,0);
    await end('2026-12-23');
    await db.runTransaction(tx => tx.run("UPDATE workers SET daily_salary=40000 WHERE name='Raka'"));
    const report = await read();
    assert.equal(report.grandDue,0);
    assert.equal(report.grandPaid,32000);
    assert.equal(report.payrollSummary[0].status,'Lunas');
    assert.equal(report.payrollSummary[0].days_present,1);
    assert.equal(report.payrollSummary[0].period_to,'2026-12-23');
    assert.equal((await read('2026-12-24')).payrollSummary.length,0);
    assert.equal((await read('2027-01-01','2027-01-31')).workers.some(w => w.name==='Raka'),false);
    await assert.rejects(pay({period_to:'2026-12-30'}),/lunas/);
    await assert.rejects(pay({period_from:'2026-12-02'}),/memotong/);
    await assert.rejects(pay({period_to:'2026-12-20'}),/memotong/);
    await assert.rejects(read('2026-12-31'),/tanggal/);
});

test('Pembayaran sebagian, pengiriman serentak, kasbon, pelunasan, dan jurnal sesuai kas keluar', async t => {
    const {db,read,pay} = await salaryFixture(t);
    const first = {total_paid:'10000',kasbon:'5000',bonus:'1000'};
    const results = await Promise.allSettled([pay(first),pay(first)]);
    assert.equal(results.filter(r => r.status==='fulfilled').length,1);
    assert.match(results.find(r => r.status==='rejected').reason.message,/berubah/);
    const p = (await read()).payrollSummary[0];
    assert.equal(p.status,'Dibayar Sebagian');
    assert.equal(p.remaining,18000);
    const next = {...first,expected_due:'18000',last_payment_id:String(p.last_payment_id),period_to:'2026-12-30'};
    await assert.rejects(pay({...next,total_paid:'18001'}),/sisa/);
    await assert.rejects(pay({...next,total_paid:'-1000'}),/rupiah/);
    await assert.rejects(pay({...next,bonus:'10000'}),/diubah/);
    await pay({...next,total_paid:'18000'});
    const full = await read();
    assert.equal(full.grandPaid,28000);
    assert.equal(full.grandDue,0);
    assert.equal(full.payrollSummary[0].kasbon,5000);
    assert.equal(full.payrollSummary[0].status,'Lunas');
    const counts = await db.readCommitted(tx => tx.get(`SELECT (SELECT COUNT(*) FROM payroll_records) payments,
        (SELECT COUNT(*) FROM expenses) expenses, SUM(debit) debit, SUM(credit) credit FROM journals`));
    assert.deepEqual(counts,{payments:2,expenses:2,debit:28000,credit:28000});
});

test('Periode diperpanjang hanya menagih hak tambahan dan mengabaikan pembayaran batal', async t => {
    const {db,read,pay} = await salaryFixture(t);
    await pay();
    await db.runTransaction(async tx => {
        await tx.run("INSERT INTO attendance (worker_name,date,time,type) VALUES ('Raka','2026-12-24','07:30','masuk')");
        await tx.run(`INSERT INTO payroll_records (worker_name,period_from,period_to,total_paid,status)
            VALUES ('Raka','2026-12-01','2026-12-30',30000,'cancelled')`);
    });
    const p = (await read()).payrollSummary[0];
    assert.equal(p.remaining,30000);
    assert.equal(p.status,'Dibayar Sebagian');
    assert.equal((await read('2026-12-24')).grandPaid,0);
    await pay({period_to:'2026-12-30',expected_due:'30000',last_payment_id:String(p.last_payment_id),total_paid:'30000'});
    assert.equal((await read()).grandDue,0);
    assert.equal((await read()).grandPaid,62000);
});
